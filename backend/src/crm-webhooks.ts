/**
 * Outbound webhooks (GoHighLevel "Inbound Webhook" triggers or any https endpoint).
 *
 * Webhooks are managed in Admin → CRM webhooks and stored in `content` (kind `private-crm-webhook-endpoint`).
 * Each webhook listens to one website event (or every event) and has its own URL, method, headers,
 * field selection and renames, custom values and conditions. Any number of webhooks can listen to the
 * same event. The 12 original GoHighLevel webhooks are seeded once from CRM_WEBHOOK_* in the server env.
 *
 * - Never blocks or fails the caller: emit records a delivery row and returns; delivery runs in the
 *   background and is retried with backoff for 48 hours.
 * - Idempotent per webhook and event (dedupe key), so Stripe retries never send twice.
 * - Only public https destinations: private, loopback and link-local addresses are refused.
 * - Payloads carry contact details and order facts, never card data or secrets.
 */
import {BadRequestException, Body, Controller, Delete, Get, Inject, Injectable, NotFoundException, OnModuleDestroy, OnModuleInit, Param, Post, Put, Req, UseGuards} from '@nestjs/common';
import {Throttle} from '@nestjs/throttler';
import {createHash, randomUUID} from 'node:crypto';
import {lookup} from 'node:dns/promises';
import {isIP} from 'node:net';
import {AuthGuard, Db, Roles} from './core';
import {logEvent} from './redact';
import {CRM_EMAIL_EVENTS, CRM_EVENTS, CRM_FIELD_INFO, CRM_SITE_VALUES, packageSheetName, type CrmEmailEvent, type CrmEvent} from './crm-events';
export {CRM_EVENTS, CRM_EMAIL_EVENTS, type CrmEvent, type CrmEmailEvent};
export const isEmailEvent = (t: string): t is CrmEmailEvent => t in CRM_EMAIL_EVENTS;
export const isTrigger = (t: string): t is CrmTrigger => t === '*' || t in CRM_EVENTS || t in CRM_EMAIL_EVENTS;
export const triggerInfo = (t: string): {label: string; help: string} => t === '*' ? {label: 'Every event', help: 'All 12 website events (not emails).'} : (CRM_EVENTS as Record<string, {label: string; help: string}>)[t] ?? (CRM_EMAIL_EVENTS as Record<string, {label: string; help: string}>)[t] ?? {label: t, help: ''};
export type CrmPayload = Record<string, string | number | boolean | null | undefined | string[]>;

const KIND = 'private-crm-webhook';
const ENDPOINT_KIND = 'private-crm-webhook-endpoint';
const SEED_KIND = 'private-crm-webhook-seed';
const LEGACY_CONFIG_KIND = 'private-crm-webhook-config';
const RETENTION_MS = 30 * 86400000;
const MAX_ATTEMPTS = 8;
const RETRY_WINDOW_MS = 48 * 3600000;
const KEEP = '__KEEP__';
const inFlight = new Set<string>();

/** Exact workflow names in the GoHighLevel "Webhooks From Website" folder (seeded webhooks). */
const GHL_WORKFLOW: Partial<Record<CrmEvent, string>> = {'payment.succeeded': 'Payment Received', 'account.created': 'Account Created', 'account.activated': 'Account Activated', 'checkout.started': 'Checkout Started', 'checkout.abandoned': 'Checkout Abandoned', 'payment.failed': 'Payment Failed', 'subscription.renewed': 'Subscription Renewed', 'subscription.cancelled': 'Subscription Cancelled', 'refund.issued': 'Refund Issued', 'inquiry.submitted': 'Contact Form Inquiry', 'newsletter.subscribed': 'Newsletter Subscribed', 'support.requested': 'Support Request'};

/* ───────────── Types ───────────── */

/** A custom value: `field:<payload field>`, `site:<site value>` or `static` with fixed text. */
export type CrmCustomValue = {key: string; source: string; value?: string};
export type CrmHeader = {key: string; value: string; secret: boolean};
export const CRM_FILTER_OPS = {equals: 'is', not_equals: 'is not', contains: 'contains', not_contains: 'does not contain', gt: 'is greater than', lt: 'is less than', empty: 'is empty', not_empty: 'is not empty'} as const;
export type CrmFilter = {field: string; op: keyof typeof CRM_FILTER_OPS; value: string};
export type CrmTrigger = CrmEvent | CrmEmailEvent | '*';
export type CrmWebhook = {
  id: string; name: string; description: string; event: CrmTrigger; url: string; method: 'POST' | 'PUT' | 'PATCH';
  headers: CrmHeader[]; fieldMode: 'all' | 'selected'; fields: string[]; rename: Record<string, string>;
  custom: CrmCustomValue[]; filters: CrmFilter[]; filterMatch: 'all' | 'any'; enabled: boolean;
  builtIn: string | null; createdAt: string; updatedAt: string; updatedBy: string | null;
};

const clip = (v: unknown, n = 2000) => String(v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').slice(0, n);
export const dollars = (minor: number | null | undefined) => Math.round(Number(minor || 0)) / 100;
export function splitName(full: string | null | undefined) {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  return {first_name: parts[0] || '', last_name: parts.slice(1).join(' ')};
}
/** Flat, stable shape: null/undefined become '' so every field always exists for mapping. */
export function cleanPayload(data: CrmPayload): Record<string, string | number | boolean | string[]> {
  const out: Record<string, string | number | boolean | string[]> = {};
  for (const [k, v] of Object.entries(data)) {
    if (v === null || v === undefined) out[k] = '';
    else if (Array.isArray(v)) out[k] = v.slice(0, 50).map(x => clip(x, 300));
    /* Whole email bodies must never be cut: a truncated email_html breaks the email and drops its links. */
    else if (typeof v === 'string') out[k] = clip(v, LONG_FIELDS.has(k) ? 200000 : 2000);
    else out[k] = v;
  }
  return out;
}
const LONG_FIELDS = new Set(['email_html', 'email_text', 'message']);

export function envelope(event: CrmEvent | CrmEmailEvent, eventId: string, data: CrmPayload, occurredAt = new Date()) {
  return {event, event_label: triggerInfo(event).label, event_id: eventId, occurred_at: occurredAt.toISOString(), source: 'workspacejunction.com', ...cleanPayload(data)};
}

export const crmEventId = (event: CrmEvent | CrmEmailEvent, dedupeKey: string) => createHash('sha256').update(event + '|' + dedupeKey).digest('hex').slice(0, 32);

/* ───────────── Fields, shaping and conditions ───────────── */

const ENVELOPE = ['event', 'event_label', 'event_id', 'occurred_at', 'source'];
/** Fields an event sends (envelope + its payload). '*' = every field of every event. */
export function crmEventFields(event: CrmTrigger): string[] {
  const events = event === '*' ? Object.keys(CRM_EVENTS) as CrmEvent[] : [event];
  return [...new Set([...ENVELOPE, ...events.flatMap(e => Object.keys(samplePayload(e)).filter(k => k !== 'test'))])];
}

const asText = (v: unknown) => v === null || v === undefined ? '' : Array.isArray(v) ? v.join(', ') : String(v);
function check(f: CrmFilter, raw: unknown) {
  const v = asText(raw).trim(), want = String(f.value ?? '').trim();
  switch (f.op) {
    case 'equals': return v.toLowerCase() === want.toLowerCase();
    case 'not_equals': return v.toLowerCase() !== want.toLowerCase();
    case 'contains': return v.toLowerCase().includes(want.toLowerCase());
    case 'not_contains': return !v.toLowerCase().includes(want.toLowerCase());
    case 'gt': return v !== '' && Number(v) > Number(want);
    case 'lt': return v !== '' && Number(v) < Number(want);
    case 'empty': return v === '';
    case 'not_empty': return v !== '';
  }
  return false;
}
/** True when the event passes this webhook's conditions (no conditions = always). */
export function crmMatches(hook: Pick<CrmWebhook, 'filters' | 'filterMatch'>, base: Record<string, unknown>) {
  if (!hook.filters.length) return true;
  const results = hook.filters.map(f => check(f, base[f.field]));
  return hook.filterMatch === 'any' ? results.some(Boolean) : results.every(Boolean);
}
/** Builds what the webhook receives: chosen fields (renamed), then custom values. */
export function shapeBody(hook: Pick<CrmWebhook, 'fieldMode' | 'fields' | 'rename' | 'custom'>, base: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  const keys = hook.fieldMode === 'all' ? Object.keys(base).filter(k => k !== 'test') : hook.fields.filter(k => k in base);
  for (const k of keys) out[hook.rename[k] || k] = base[k];
  for (const c of hook.custom) {
    if (c.source === 'static') out[c.key] = c.value ?? '';
    else if (c.source.startsWith('field:')) { const v = base[c.source.slice(6)]; out[c.key] = v === undefined || v === null ? '' : v; }
    else if (c.source.startsWith('site:')) out[c.key] = CRM_SITE_VALUES[c.source.slice(5)]?.value() ?? '';
  }
  if (base.test === true) out.test = true;
  return out;
}

/* ───────────── Validation ───────────── */

const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'content-type', 'connection', 'transfer-encoding', 'te', 'upgrade', 'keep-alive', 'proxy-authorization', 'expect']);
export function privateIp(ip: string) {
  const v = ip.toLowerCase().replace(/^::ffff:/, '');
  if (isIP(v) === 4) {
    const [a, b] = v.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  return v === '::' || v === '::1' || /^f[cd]/.test(v) || /^fe[89ab]/.test(v);
}
function checkUrl(raw: string) {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('Enter a full URL starting with https://'); }
  if (u.protocol !== 'https:') throw new Error('The webhook URL must start with https://');
  if (u.username || u.password) throw new Error('Put credentials in a header, not in the URL.');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (/^(localhost|.*\.local|.*\.internal|.*\.localhost)$/i.test(host) || (isIP(host) && privateIp(host))) throw new Error('Private or local addresses are not allowed.');
  if (raw.length > 2000) throw new Error('The URL is too long.');
  return u.toString();
}
type Resolver = (host: string) => Promise<string[]>;
const dnsResolver: Resolver = async host => (await lookup(host, {all: true})).map(a => a.address);
let resolveHost: Resolver = dnsResolver;
/** Tests replace DNS. */
export function setCrmResolver(r: Resolver | null) { resolveHost = r ?? dnsResolver; }

const NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,59}$/;
export function validateWebhook(input: unknown, existing: CrmWebhook | null, opts: {preview?: boolean} = {}): Omit<CrmWebhook, 'id' | 'createdAt' | 'updatedAt' | 'updatedBy' | 'builtIn'> {
  const b = (input ?? {}) as Record<string, unknown>;
  const name = String(b.name ?? '').trim();
  if (!opts.preview && (!name || name.length > 80)) throw new Error('Give the webhook a name (up to 80 characters).');
  const description = String(b.description ?? '').trim().slice(0, 300);
  const event = String(b.event ?? '') as CrmTrigger;
  if (!isTrigger(event)) throw new Error('Choose the website event or email that triggers this webhook.');
  const rawUrl = String(b.url ?? '').trim();
  const url = opts.preview && !rawUrl ? '' : checkUrl(rawUrl);
  const method = String(b.method ?? 'POST').toUpperCase();
  if (!['POST', 'PUT', 'PATCH'].includes(method)) throw new Error('Method must be POST, PUT or PATCH.');
  const headersIn = Array.isArray(b.headers) ? b.headers : [];
  if (headersIn.length > 15) throw new Error('Up to 15 headers.');
  const seenH = new Set<string>();
  const headers: CrmHeader[] = headersIn.map((h, i) => {
    const r = h as Record<string, unknown>, key = String(r?.key ?? '').trim(), secret = r?.secret === true;
    let value = String(r?.value ?? '');
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,60}$/.test(key)) throw new Error('Header ' + (i + 1) + ': enter a valid header name.');
    if (FORBIDDEN_HEADERS.has(key.toLowerCase())) throw new Error('Header ' + (i + 1) + ': "' + key + '" is set automatically.');
    if (seenH.has(key.toLowerCase())) throw new Error('Header "' + key + '" is listed twice.');
    seenH.add(key.toLowerCase());
    if (value === KEEP) { const old = existing?.headers.find(x => x.key.toLowerCase() === key.toLowerCase()); if (!old) throw new Error('Header "' + key + '": enter its value.'); value = old.value; }
    if (/[\r\n]/.test(value) || value.length > 1000) throw new Error('Header "' + key + '": the value is too long or has line breaks.');
    return {key, value, secret};
  });
  const available = new Set(crmEventFields(event));
  const fieldMode = b.fieldMode === 'selected' ? 'selected' : 'all';
  const fields = [...new Set((Array.isArray(b.fields) ? b.fields : []).map(String).filter(f => available.has(f)))];
  const customIn = Array.isArray(b.custom) ? b.custom : [];
  if (fieldMode === 'selected' && !fields.length && !customIn.length) throw new Error('Pick at least one field to send, or add a custom value.');
  const renameIn = (b.rename && typeof b.rename === 'object' ? b.rename : {}) as Record<string, unknown>;
  const rename: Record<string, string> = {};
  for (const [k, v] of Object.entries(renameIn)) {
    const to = String(v ?? '').trim();
    if (!to || to === k || !available.has(k)) continue;
    if (!NAME.test(to)) throw new Error('"' + k + '" can be renamed to letters, numbers, _ . or - (max 60), starting with a letter.');
    rename[k] = to;
  }
  const outNames = new Set<string>();
  for (const k of fieldMode === 'all' ? [...available] : fields) { const n = rename[k] || k; if (outNames.has(n)) throw new Error('Two fields would be sent as "' + n + '". Rename one of them.'); outNames.add(n); }
  if (customIn.length > 25) throw new Error('Up to 25 custom values.');
  const custom: CrmCustomValue[] = customIn.map((raw, i) => {
    const r = raw as Record<string, unknown>, key = String(r?.key ?? '').trim(), source = String(r?.source ?? '').trim(), n = 'Custom value ' + (i + 1) + ': ';
    if (!NAME.test(key)) throw new Error(n + 'the name must be letters, numbers, _ . or - (max 60), starting with a letter.');
    if (outNames.has(key) || key === 'test') throw new Error(n + '"' + key + '" is already sent. Pick another name.');
    outNames.add(key);
    if (source === 'static') { const value = String(r?.value ?? ''); if (value.length > 500) throw new Error(n + 'fixed text is limited to 500 characters.'); return {key, source, value}; }
    if (source.startsWith('field:') && available.has(source.slice(6))) return {key, source};
    if (source.startsWith('site:') && source.slice(5) in CRM_SITE_VALUES) return {key, source};
    throw new Error(n + 'choose a value from the list.');
  });
  const filtersIn = Array.isArray(b.filters) ? b.filters : [];
  if (filtersIn.length > 10) throw new Error('Up to 10 conditions.');
  const filters: CrmFilter[] = filtersIn.map((raw, i) => {
    const r = raw as Record<string, unknown>, field = String(r?.field ?? ''), op = String(r?.op ?? '') as CrmFilter['op'];
    if (!available.has(field)) throw new Error('Condition ' + (i + 1) + ': choose a field.');
    if (!(op in CRM_FILTER_OPS)) throw new Error('Condition ' + (i + 1) + ': choose a rule.');
    const value = String(r?.value ?? '').slice(0, 200);
    if ((op === 'gt' || op === 'lt') && (value.trim() === '' || !Number.isFinite(Number(value)))) throw new Error('Condition ' + (i + 1) + ': enter a number.');
    return {field, op, value: op === 'empty' || op === 'not_empty' ? '' : value};
  });
  return {name: name || 'Untitled webhook', description, event, url, method: method as CrmWebhook['method'], headers, fieldMode, fields, rename, custom, filters, filterMatch: b.filterMatch === 'any' ? 'any' : 'all', enabled: b.enabled !== false};
}

/* ───────────── Storage ───────────── */

let hookCache: {at: number; list: CrmWebhook[]} | null = null;
let seeded = false;
export function resetCrmCache() { hookCache = null; seeded = false; }

/** One-time import of the original env-configured GoHighLevel webhooks (and their old custom values). */
async function ensureSeeded(db: Db) {
  if (seeded) return;
  const marker = await db.content.findUnique({where: {kind_slug: {kind: SEED_KIND, slug: 'v1'}}});
  if (!marker) {
    const legacy = new Map<string, {enabled?: boolean; custom?: CrmCustomValue[]}>();
    try { for (const r of await db.content.findMany({where: {kind: LEGACY_CONFIG_KIND}})) legacy.set(r.slug, r.content as never); } catch { /* none */ }
    const now = new Date().toISOString();
    for (const event of Object.keys(CRM_EVENTS) as CrmEvent[]) {
      const raw = process.env[CRM_EVENTS[event].env]?.trim();
      if (!raw) continue;
      let url: string; try { url = checkUrl(raw); } catch { continue; }
      const old = legacy.get(event) ?? {};
      const hook: CrmWebhook = {id: 'ghl-' + event.replace('.', '-'), name: 'GoHighLevel: ' + GHL_WORKFLOW[event], description: 'Workflow "Website: ' + GHL_WORKFLOW[event] + '" in the GoHighLevel folder "Webhooks From Website". Creates or updates the contact.', event, url, method: 'POST', headers: [], fieldMode: 'all', fields: [], rename: {}, custom: Array.isArray(old.custom) ? old.custom : [], filters: [], filterMatch: 'all', enabled: old.enabled !== false, builtIn: event, createdAt: now, updatedAt: now, updatedBy: 'system'};
      await db.content.upsert({where: {kind_slug: {kind: ENDPOINT_KIND, slug: hook.id}}, create: {kind: ENDPOINT_KIND, slug: hook.id, title: hook.name, status: 'DRAFT', content: hook as object}, update: {}});
    }
    await db.content.upsert({where: {kind_slug: {kind: SEED_KIND, slug: 'v1'}}, create: {kind: SEED_KIND, slug: 'v1', title: 'seeded', status: 'DRAFT', content: {at: now} as object}, update: {}});
  }
  seeded = true;
}

export async function crmWebhooks(db: Db, fresh = false): Promise<CrmWebhook[]> {
  if (!fresh && hookCache && Date.now() - hookCache.at < 30000) return hookCache.list;
  await ensureSeeded(db);
  const rows = await db.content.findMany({where: {kind: ENDPOINT_KIND}, orderBy: {createdAt: 'asc'}});
  const list = rows.map(r => r.content as unknown as CrmWebhook).filter(h => h && h.id);
  hookCache = {at: Date.now(), list};
  return list;
}
async function saveHook(db: Db, hook: CrmWebhook) {
  await db.content.upsert({where: {kind_slug: {kind: ENDPOINT_KIND, slug: hook.id}}, create: {kind: ENDPOINT_KIND, slug: hook.id, title: hook.name, status: 'DRAFT', content: hook as object}, update: {title: hook.name, content: hook as object}});
  hookCache = null;
}

/* ───────────── Delivery ───────────── */

async function post(hook: CrmWebhook, body: object): Promise<{ok: boolean; status: number}> {
  const host = new URL(hook.url).hostname.replace(/^\[|\]$/g, '');
  const addrs = isIP(host) ? [host] : await resolveHost(host);
  if (!addrs.length || addrs.some(privateIp)) throw Object.assign(new Error('blocked'), {name: 'BLOCKED_ADDRESS'});
  const headers: Record<string, string> = {'content-type': 'application/json', 'user-agent': 'WorkspaceJunction-Webhooks/2.0'};
  for (const h of hook.headers) headers[h.key] = h.value;
  const r = await fetch(hook.url, {method: hook.method, headers, body: JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(10000)});
  await r.arrayBuffer().catch(() => undefined);
  return {ok: r.ok, status: r.status};
}

async function deliverRow(db: Db, id: string, webhookId: string, event: string, body: object, attempts: number) {
  if (inFlight.has(id)) return;
  inFlight.add(id);
  let result = {ok: false, status: 0}, error = '';
  try {
    const hook = (await crmWebhooks(db)).find(h => h.id === webhookId);
    if (!hook) error = 'WEBHOOK_DELETED';
    else if (!hook.enabled) error = 'WEBHOOK_OFF';
    else { result = await post(hook, body); if (!result.ok) error = 'HTTP_' + result.status; }
  } catch (e) {
    error = e instanceof Error ? (e.name === 'TimeoutError' ? 'TIMEOUT' : e.name) : 'Error';
  } finally { inFlight.delete(id); }
  const tries = attempts + 1;
  /* A malformed request, missing/forbidden trigger, redirect, removed webhook or blocked address is permanent.
     GoHighLevel answers 422 "Billing failure" transiently, so 422, 408, 429 and 5xx are retried. */
  const permanent = ['WEBHOOK_DELETED', 'WEBHOOK_OFF', 'BLOCKED_ADDRESS'].includes(error) || [400, 401, 403, 404, 405, 410, 413].includes(result.status) || (result.status >= 300 && result.status < 400);
  const done = result.ok || permanent || tries >= MAX_ATTEMPTS;
  if (!result.ok) logEvent(done ? 'error' : 'warn', 'crm_webhook.failed', {event, webhookId, deliveryId: id, attempts: tries, reason: error});
  await db.content.update({
    where: {kind_slug: {kind: KIND, slug: id}},
    data: {enabled: !done, content: {event, webhookId, body, attempts: tries, delivered: result.ok, status: result.ok ? 'DELIVERED' : done ? 'DEAD' : 'RETRYING', httpStatus: result.status || null, lastError: error || null, lastAttemptAt: new Date().toISOString()} as object},
  }).catch(() => undefined);
}

/**
 * Sends one website event to every enabled webhook listening to it. `build` runs only when at least
 * one webhook listens, so unused events cost nothing. Never throws.
 */
const listens = (h: CrmWebhook, event: string) => h.enabled && (h.event === event || (h.event === '*' && event in CRM_EVENTS));

/**
 * Email path: sends to every matching webhook now and waits, so the caller knows whether GoHighLevel
 * accepted the email. A retry of the same email reuses its delivery row with the freshly rendered body.
 */
export async function deliverCrmNow(db: Db, event: CrmEmailEvent, dedupeKey: string, data: CrmPayload): Promise<{hooks: number; delivered: number; skipped: number}> {
  const hooks = (await crmWebhooks(db)).filter(h => listens(h, event));
  const base = envelope(event, crmEventId(event, dedupeKey), data) as Record<string, unknown>;
  let delivered = 0, skipped = 0;
  for (const hook of hooks) {
    if (!crmMatches(hook, base)) { skipped++; continue; }
    const body = shapeBody(hook, base);
    const id = createHash('sha256').update(hook.id + '|' + event + '|' + dedupeKey).digest('hex').slice(0, 32);
    const existing = await db.content.findUnique({where: {kind_slug: {kind: KIND, slug: id}}});
    if (existing) {
      const c = existing.content as {status?: string; attempts?: number};
      if (c.status === 'DELIVERED') { delivered++; continue; }
      await db.content.update({where: {kind_slug: {kind: KIND, slug: id}}, data: {enabled: true, content: {...(existing.content as object), body} as object}});
      await deliverRow(db, id, hook.id, event, body, Number(c.attempts || 0));
    } else {
      await db.content.create({data: {kind: KIND, slug: id, title: event, status: 'DRAFT', enabled: true, content: {event, webhookId: hook.id, body, attempts: 0, delivered: false, status: 'PENDING'} as object}});
      await deliverRow(db, id, hook.id, event, body, 0);
    }
    const after = await db.content.findUnique({where: {kind_slug: {kind: KIND, slug: id}}});
    if ((after?.content as {status?: string} | undefined)?.status === 'DELIVERED') delivered++;
    /* The email outbox owns retries for emails (and the website sends it meanwhile): never retry this row here. */
    else if (after) await db.content.update({where: {kind_slug: {kind: KIND, slug: id}}, data: {content: {...(after.content as object), status: 'FALLBACK'} as object}}).catch(() => undefined);
  }
  return {hooks: hooks.length, delivered, skipped};
}

export async function emitCrmWebhook(db: Db | undefined | null, event: CrmEvent, dedupeKey: string, build: () => Promise<CrmPayload | null> | CrmPayload | null): Promise<void> {
  try {
    if (!db || !dedupeKey) return;
    const hooks = (await crmWebhooks(db)).filter(h => listens(h, event));
    if (!hooks.length) return;
    const data = await build();
    if (!data) return;
    const base = envelope(event, crmEventId(event, dedupeKey), data) as Record<string, unknown>;
    for (const hook of hooks) {
      if (!crmMatches(hook, base)) continue;
      const body = shapeBody(hook, base);
      const id = createHash('sha256').update(hook.id + '|' + event + '|' + dedupeKey).digest('hex').slice(0, 32);
      try {
        await db.content.create({data: {kind: KIND, slug: id, title: event, status: 'DRAFT', enabled: true, content: {event, webhookId: hook.id, body, attempts: 0, delivered: false, status: 'PENDING'} as object}});
      } catch (e) {
        if ((e as {code?: string})?.code === 'P2002') continue; // already recorded: never send twice
        throw e;
      }
      setImmediate(() => void deliverRow(db, id, hook.id, event, body, 0).catch(() => undefined));
    }
  } catch {
    logEvent('warn', 'crm_webhook.emit_failed', {event});
  }
}

/* ───────────── Payload builders (shared by callers) ───────────── */

type CustomerLike = {id: string; email: string; name: string; phone?: string | null; company?: string | null; accountStatus?: string; marketingOptIn?: boolean} | null | undefined;
export function customerFields(c: CustomerLike, override: {name?: string | null; email?: string | null; phone?: string | null} = {}): CrmPayload {
  const name = override.name || c?.name || '';
  return {customer_id: c?.id, email: (override.email || c?.email || '').toLowerCase(), full_name: name, ...splitName(name), phone: override.phone || c?.phone || '', company: c?.company || '', account_status: c?.accountStatus || '', marketing_opt_in: c?.marketingOptIn ?? false};
}

export async function customerPayload(db: Db, customerId: string | null | undefined): Promise<CrmPayload | null> {
  if (!customerId) return null;
  const c = await db.customer.findUnique({where: {id: customerId}, select: {id: true, email: true, name: true, phone: true, company: true, accountStatus: true, marketingOptIn: true}});
  return c ? customerFields(c) : null;
}

export async function orderPayload(db: Db, orderId: string | null | undefined): Promise<CrmPayload | null> {
  if (!orderId) return null;
  const o = await db.order.findUnique({where: {id: orderId}, include: {items: true, customer: {select: {id: true, email: true, name: true, phone: true, company: true, accountStatus: true, marketingOptIn: true}}}});
  if (!o) return null;
  const items = o.items.map(i => i.description + (i.quantity > 1 ? ' x' + i.quantity : ''));
  /* Packages only (add-ons are extras, not a Packages-sheet row), named exactly as in the Packages sheet. */
  const packageNames = [...new Set(o.items.map(i => ({m: (i.metadata ?? {}) as {slug?: string; serviceType?: string}, name: i.description})).filter(({m}) => m.slug && !m.slug.startsWith('addon-')).map(({m, name}) => packageSheetName(m.slug, m.serviceType, name)).filter(Boolean))];
  return {
    ...customerFields(o.customer, {name: o.contactName, email: o.contactEmail, phone: o.contactPhone}),
    order_id: o.id, order_status: o.status, order_type: o.mode === 'SUBSCRIPTION' ? 'subscription' : 'one_time',
    amount: dollars(o.dueNowAmount), amount_cents: o.dueNowAmount, subtotal: dollars(o.subtotalAmount), discount: dollars(o.discountAmount), tax: dollars(o.taxAmount),
    currency: o.currency.toUpperCase(), recurring_amount: dollars(o.recurringAmount), recurring_interval: o.recurringInterval ? o.recurringInterval.toLowerCase() : '',
    coupon_code: o.couponCode, payment_method: o.paymentMethod.toLowerCase(), items: items.join('; '), item_list: items, item_count: o.items.length,
    order_created_at: o.createdAt.toISOString(), paid_at: o.paidAt ? o.paidAt.toISOString() : '',
    auto_renew: o.mode === 'SUBSCRIPTION' ? 'on' : '',
    subscription_type: packageNames[0] ?? '', subscription_types: packageNames,
    ...(await bookingFields(db, o)),
  };
}

/* ───────────── What an order books: coworking days, dedicated desk dates, timed bookings ───────────── */

const VENUE_TZ = 'America/Chicago';
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
export const dayText = (d: string) => /^\d{4}-\d{2}-\d{2}$/.test(d) ? new Intl.DateTimeFormat('en-US', {timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric'}).format(new Date(d + 'T00:00:00Z')) : '';
const timeText = (d: Date) => new Intl.DateTimeFormat('en-US', {timeZone: VENUE_TZ, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short'}).format(d);
const venueToday = () => new Intl.DateTimeFormat('sv-SE', {timeZone: VENUE_TZ, year: 'numeric', month: '2-digit', day: '2-digit'}).format(new Date());

type OrderLike = {id: string; metadata: unknown; items: Array<{description: string; quantity: number; metadata: unknown}>};
export async function bookingFields(db: Db, o: OrderLike): Promise<CrmPayload> {
  const meta = (o.metadata ?? {}) as {coworkingDays?: {days?: unknown; windowStart?: string; windowEnd?: string}; deskStart?: {date?: string; endDate?: string; days?: number; planSlug?: string}; schedule?: Array<{planSlug?: string; startAt?: string | null}>};
  const itemMeta = (i: {metadata: unknown}) => (i.metadata ?? {}) as {slug?: string; serviceType?: string; billingUnit?: string};
  const types: string[] = [], summary: string[] = [];
  const out: CrmPayload = {service_types: [...new Set(o.items.map(i => itemMeta(i).serviceType).filter((s): s is string => !!s))]};

  /* Coworking: the live days (after any moves), else what was chosen at checkout. */
  let days: string[] = [];
  try {
    const rows = await db.coworkingDay.findMany({where: {orderId: o.id, status: 'ACTIVE'}, orderBy: {day: 'asc'}, select: {day: true, windowStart: true, windowEnd: true}});
    if (rows.length) { days = rows.map(r => isoDay(r.day)); out.coworking_window_start = isoDay(rows[0].windowStart); out.coworking_window_end = isoDay(rows[0].windowEnd); }
  } catch { /* table unavailable */ }
  if (!days.length && Array.isArray(meta.coworkingDays?.days)) { days = (meta.coworkingDays!.days as unknown[]).map(String).sort(); out.coworking_window_start = meta.coworkingDays!.windowStart ?? ''; out.coworking_window_end = meta.coworkingDays!.windowEnd ?? ''; }
  if (days.length) {
    types.push('coworking_days');
    const today = venueToday();
    Object.assign(out, {coworking_days: days, coworking_days_text: days.map(dayText).join('; '), coworking_days_count: days.length, coworking_first_day: days[0], coworking_next_day: days.find(d => d >= today) ?? ''});
    summary.push('Coworking days: ' + (days.length > 6 ? dayText(days[0]) + ' to ' + dayText(days[days.length - 1]) + ' (' + days.length + ' days)' : days.map(dayText).join(', ')));
  }

  /* Dedicated desk: start date chosen at checkout (or changed later). */
  if (meta.deskStart?.date) {
    types.push('dedicated_desk');
    Object.assign(out, {desk_start_date: meta.deskStart.date, desk_end_date: meta.deskStart.endDate ?? '', desk_start_text: dayText(meta.deskStart.date), desk_end_text: dayText(meta.deskStart.endDate ?? ''), desk_days: meta.deskStart.days ?? ''});
    summary.push('Dedicated desk: ' + dayText(meta.deskStart.date) + (meta.deskStart.endDate ? ' to ' + dayText(meta.deskStart.endDate) : ''));
  }

  /* Studios, meeting rooms and other timed bookings. */
  const sched = Array.isArray(meta.schedule) ? meta.schedule.filter(s => s?.startAt && Number.isFinite(Date.parse(String(s.startAt)))) : [];
  if (sched.length) {
    const first = sched[0];
    const item = o.items.find(i => itemMeta(i).slug === first.planSlug) ?? o.items[0];
    let minutes = itemMeta(item ?? {metadata: {}}).billingUnit === 'PER_HOUR' ? 60 * (item?.quantity || 1) : 0;
    if (!minutes && first.planSlug) { try { minutes = Number((await db.catalogPlan.findUnique({where: {slug: first.planSlug}, select: {durationMinutes: true}}))?.durationMinutes) || 0; } catch { /* unknown */ } }
    const start = new Date(String(first.startAt));
    const end = minutes ? new Date(start.getTime() + minutes * 60000) : null;
    types.push('time_slot');
    Object.assign(out, {booking_service: item?.description ?? '', booking_start: start.toISOString(), booking_start_text: timeText(start), booking_end: end ? end.toISOString() : '', booking_end_text: end ? timeText(end) : '', booking_hours: minutes ? minutes / 60 : ''});
    summary.push((item?.description ? item.description + ': ' : '') + timeText(start) + (end ? ' (' + minutes / 60 + ' h)' : ''));
  }
  out.booking_types = types;
  out.booking_summary = summary.join(' | ');
  return out;
}

/** booking.confirmed: only for orders that actually book days or times. */
export async function emitBookingConfirmed(db: Db, orderId: string) {
  await emitCrmWebhook(db, 'booking.confirmed', 'order:' + orderId, async () => {
    const p = await orderPayload(db, orderId);
    return p && Array.isArray(p.booking_types) && p.booking_types.length ? p : null;
  });
}

/** booking.day_changed: a coworking day was moved or a dedicated desk start date changed. */
export async function emitBookingChanged(db: Db, orderId: string, change: {type: 'coworking_day' | 'desk_start_date'; from: string; to: string; by: string; ref: string}) {
  await emitCrmWebhook(db, 'booking.day_changed', 'change:' + change.ref, async () => {
    const p = await orderPayload(db, orderId);
    return p && {...p, change_type: change.type, changed_from: change.from, changed_to: change.to, changed_from_text: dayText(change.from), changed_to_text: dayText(change.to), changed_by: change.by, changed_at: new Date().toISOString()};
  });
}

export async function subscriptionPayload(db: Db, subscriptionId: string | null | undefined): Promise<CrmPayload | null> {
  if (!subscriptionId) return null;
  const s = await db.subscription.findUnique({where: {id: subscriptionId}, include: {plan: {select: {name: true, serviceType: true, slug: true}}, customer: {select: {id: true, email: true, name: true, phone: true, company: true, accountStatus: true, marketingOptIn: true}}}});
  if (!s) return null;
  const meta = (s.metadata ?? {}) as {planName?: unknown};
  return {
    ...customerFields(s.customer),
    subscription_id: s.id, plan_name: s.plan?.name || (typeof meta.planName === 'string' ? meta.planName : ''), subscription_type: packageSheetName(s.plan?.slug ?? (typeof (meta as {planSlug?: unknown}).planSlug === 'string' ? (meta as {planSlug: string}).planSlug : null), s.plan?.serviceType, s.plan?.name || (typeof meta.planName === 'string' ? meta.planName : '')), service_type: s.plan?.serviceType || '',
    subscription_status: s.stripeStatus, access_status: s.accessStatus, interval: s.interval.toLowerCase(), price: dollars(s.unitAmount * s.quantity), currency: s.currency.toUpperCase(),
    current_period_end: s.currentPeriodEnd ? s.currentPeriodEnd.toISOString() : '', cancel_at_period_end: s.cancelAtPeriodEnd, auto_renew: s.cancelAtPeriodEnd || s.stripeStatus === 'canceled' ? 'off' : 'on', cancel_at: s.cancelAt ? s.cancelAt.toISOString() : '', order_id: s.orderId,
  };
}

/** Example payloads used to teach each GoHighLevel trigger its fields. Marked test: true. */
export function sampleCrmPayload(event: CrmEvent): CrmPayload {
  const person = {customer_id: 'test-customer-0001', email: 'webhook.test@workspacejunction.com', full_name: 'Webhook Test', first_name: 'Webhook', last_name: 'Test', phone: '+16305550100', company: 'Test Company LLC', account_status: 'ACTIVE', marketing_opt_in: false};
  const order = {order_id: 'test-order-0001', order_status: 'PAID', order_type: 'subscription', amount: 199, amount_cents: 19900, subtotal: 199, discount: 0, tax: 0, currency: 'USD', recurring_amount: 199, recurring_interval: 'month', coupon_code: '', payment_method: 'stripe', items: 'Virtual Office Plus', item_list: ['Virtual Office Plus'], item_count: 1, order_created_at: '2026-12-05T15:00:00.000Z', paid_at: '2026-12-05T15:02:00.000Z', subscription_type: 'Virtual Office Plus', subscription_types: ['Virtual Office Plus']};
  const sub = {subscription_id: 'test-subscription-0001', plan_name: 'Virtual Office Plus', subscription_type: 'Virtual Office Plus', service_type: 'virtual-office', subscription_status: 'active', access_status: 'ACTIVE', interval: 'month', price: 199, currency: 'USD', current_period_end: '2027-01-05T15:00:00.000Z', cancel_at_period_end: false, cancel_at: '', order_id: 'test-order-0001'};
  const base: CrmPayload = {test: true};
  const booking = {service_types: ['coworking', 'dedicated', 'podcast-studio'], booking_types: ['coworking_days', 'dedicated_desk', 'time_slot'], booking_summary: 'Coworking days: Wed, Dec 9, 2026, Thu, Dec 10, 2026 | Dedicated desk: Mon, Dec 14, 2026 to Tue, Jan 12, 2027 | Podcast Studio - Solo: Fri, Dec 18, 2026, 10:00 AM CST (2 h)', coworking_days: ['2026-12-09', '2026-12-10', '2026-12-15'], coworking_days_text: 'Wed, Dec 9, 2026; Thu, Dec 10, 2026; Tue, Dec 15, 2026', coworking_days_count: 3, coworking_window_start: '2026-12-09', coworking_window_end: '2027-01-07', coworking_first_day: '2026-12-09', coworking_next_day: '2026-12-09', desk_start_date: '2026-12-14', desk_end_date: '2027-01-12', desk_start_text: 'Mon, Dec 14, 2026', desk_end_text: 'Tue, Jan 12, 2027', desk_days: 30, booking_service: 'Podcast Studio - Solo', booking_start: '2026-12-18T16:00:00.000Z', booking_start_text: 'Fri, Dec 18, 2026, 10:00 AM CST', booking_end: '2026-12-18T18:00:00.000Z', booking_end_text: 'Fri, Dec 18, 2026, 12:00 PM CST', booking_hours: 2};
  switch (event) {
    case 'account.created': return {...base, ...person, account_status: 'PENDING_SETUP', order_id: 'test-order-0001', setup_email_sent: true};
    case 'account.activated': return {...base, ...person, activated_at: '2026-12-05T15:10:00.000Z'};
    case 'checkout.started': return {...base, ...person, ...order, ...booking, order_status: 'PENDING', paid_at: '', checkout_status: 'pending_payment'};
    case 'checkout.abandoned': return {...base, ...person, ...order, ...booking, order_status: 'EXPIRED', paid_at: '', checkout_status: 'expired'};
    case 'payment.succeeded': return {...base, ...person, ...order, ...booking, auto_renew: 'on', subscription_id: 'test-subscription-0001', access_status: 'ACTIVE', has_access: true, paid_until: '2027-01-05T15:00:00.000Z', stripe_reference: 'cs_test_sample'};
    case 'payment.failed': return {...base, ...person, ...order, order_status: 'FAILED', paid_at: '', failure_source: 'invoice', invoice_id: 'in_test_sample', amount_due: 199, plan_name: 'Virtual Office Plus', grace_ends_at: '2026-12-12T15:00:00.000Z'};
    case 'subscription.renewed': return {...base, ...person, ...sub, auto_renew: 'on', invoice_id: 'in_test_sample', amount_paid: 199, invoice_url: 'https://invoice.stripe.com/i/test'};
    case 'subscription.cancelled': return {...base, ...person, ...sub, auto_renew: 'off', subscription_status: 'canceled', cancel_at_period_end: true, cancel_at: '2027-01-05T15:00:00.000Z', cancellation_status: 'cancellation_scheduled'};
    case 'refund.issued': return {...base, ...person, ...order, refund_id: 're_test_sample', refund_amount: 199, refund_currency: 'USD', refund_status: 'succeeded'};
    case 'inquiry.submitted': return {...base, ...person, inquiry_id: 'test-inquiry-0001', service: 'Virtual Office', message: 'Test inquiry from the website contact form.', inquiry_source: 'website contact form'};
    case 'newsletter.subscribed': return {...base, ...person, subscriber_id: 'test-subscriber-0001', signup_source: 'footer', confirmed_at: '2026-12-05T15:00:00.000Z'};
    case 'booking.confirmed': return {...base, ...person, ...order, ...booking};
    case 'booking.day_changed': return {...base, ...person, ...order, ...booking, coworking_days: ['2026-12-09', '2026-12-11', '2026-12-15'], coworking_days_text: 'Wed, Dec 9, 2026; Fri, Dec 11, 2026; Tue, Dec 15, 2026', change_type: 'coworking_day', changed_from: '2026-12-10', changed_to: '2026-12-11', changed_from_text: 'Thu, Dec 10, 2026', changed_to_text: 'Fri, Dec 11, 2026', changed_by: 'customer', changed_at: '2026-12-07T15:00:00.000Z'};
    case 'subscription.access_changed': return {...base, ...person, ...sub, access_status: 'PAST_DUE', access_from: 'ACTIVE', access_to: 'PAST_DUE', access_reason: 'payment_failed', has_access: true, grace_ends_at: '2026-12-12T15:00:00.000Z', paid_until: '2027-01-05T15:00:00.000Z', latest_invoice_url: 'https://invoice.stripe.com/i/test', auto_renew: 'on'};
    case 'subscription.auto_renew_changed': return {...base, ...person, ...sub, cancel_at_period_end: true, auto_renew: 'off', auto_renew_changed_at: '2026-12-07T15:00:00.000Z', renews_on: '', access_ends_on: '2027-01-05T15:00:00.000Z'};
    case 'support.requested': return {...base, ...person, request_id: 'test-request-0001', request_type: 'GENERAL', subject: 'Test support request', message: 'Test message from the customer dashboard.', reference: ''};
  }
}


/** Sample event for a webhook (its own event, or the chosen one for "every event"). */
function sampleBase(hook: Pick<CrmWebhook, 'event'>, chosen?: string) {
  const event = (hook.event !== '*' ? hook.event : chosen && chosen in CRM_EVENTS ? chosen : 'payment.succeeded') as CrmEvent | CrmEmailEvent;
  return {event, base: envelope(event, 'test-' + randomUUID().replace(/-/g, '').slice(0, 12), samplePayload(event)) as Record<string, unknown>};
}

/** Example data for any trigger. */
export function samplePayload(event: CrmEvent | CrmEmailEvent): CrmPayload {
  return isEmailEvent(event) ? sampleEmailPayload(event) : sampleCrmPayload(event);
}

/** Example email data: what a real email event carries (subject, text, HTML, link and details). */
export function sampleEmailPayload(event: CrmEmailEvent): CrmPayload {
  const t = CRM_EMAIL_EVENTS[event].template;
  const site = 'https://workspacejunction.com';
  const base: CrmPayload = {test: true, customer_id: 'test-customer-0001', email: 'webhook.test@workspacejunction.com', to_email: 'webhook.test@workspacejunction.com', full_name: 'Webhook Test', first_name: 'Webhook', last_name: 'Test', phone: '+16305550100', email_type: t, email_subject: 'Example: ' + CRM_EMAIL_EVENTS[event].label.replace(/^Email: /, ''), email_text: 'Hello Webhook Test,\n\nThis is example text. Real emails carry the exact wording the website writes.\n\nWorkspace Junction', email_html: '<!doctype html><html><body><p>Hello Webhook Test,</p><p>This is example text.</p></body></html>', action_url: site + '/account/', action_label: 'Open my account', link_expires: ''};
  const order = {order_id: 'test-order-0001', amount: 199, currency: 'USD', recurring_amount: 199, recurring_interval: 'month', items: 'Virtual Office Plus', item_list: ['Virtual Office Plus']};
  const invoice = {invoice_id: 'in_test_sample', invoice_number: 'WSJ-0001', amount_due: 199, currency: 'USD', due_date: 'January 5, 2027', invoice_url: 'https://invoice.stripe.com/i/test', invoice_pdf_url: 'https://pay.stripe.com/invoice/test/pdf', plan_name: 'Virtual Office Plus'};
  const extra: Record<string, CrmPayload> = {
    account_setup: {action_url: site + '/account/setup/?t=example', action_label: 'Set my password', link_expires: '24 hours'},
    login_link: {action_url: site + '/login/link/?t=example', action_label: 'Sign in', link_expires: '15 minutes'},
    password_reset: {action_url: site + '/reset-password/?t=example', action_label: 'Choose a new password', link_expires: '30 minutes'},
    password_changed: {action_url: site + '/forgot-password/', action_label: 'Reset my password'},
    email_change_verify: {action_url: site + '/account/email/?t=example', action_label: 'Confirm new email', link_expires: '60 minutes', new_email_masked: 'n•••@example.com'},
    email_change_notice: {action_url: site + '/login/', action_label: 'Sign in', new_email_masked: 'n•••@example.com'},
    email_changed: {new_email_masked: 'n•••@example.com'},
    claim_available: {action_url: site + '/login/', action_label: 'Sign in'},
    card_missing: {action_url: site + '/account/payment-methods/', action_label: 'Add a card'},
    purchase_receipt: {...order, action_url: site + '/account/billing/', action_label: 'View billing'},
    payment_failed: {plan_name: 'Virtual Office Plus', action_url: site + '/account/billing/', action_label: 'Update card'},
    plan_change: {summary: 'Your plan changes from Virtual Office to Virtual Office Plus on January 5, 2027.', action_url: site + '/account/subscriptions/', action_label: 'View subscriptions'},
    cancellation_scheduled: {plan_name: 'Virtual Office Plus', last_access: 'January 5, 2027', action_url: site + '/account/subscriptions/', action_label: 'View subscriptions'},
    cancellation_withdrawn: {plan_name: 'Virtual Office Plus'},
    renewal_reminder: {plan_name: 'Virtual Office Plus', date: 'January 5, 2027', amount: '$199.00', interval: 'month', action_url: site + '/account/subscriptions/', action_label: 'View subscriptions'},
    invoice_due: {...invoice, action_url: 'https://invoice.stripe.com/i/test', action_label: 'Pay invoice'},
    invoice_reminder: {...invoice, reminder_stage: 'before_due', days_until_due: 3, action_url: 'https://invoice.stripe.com/i/test', action_label: 'Pay invoice'},
    booking_reminder: {service_name: 'Podcast Studio - Solo', when: 'Monday, January 5 at 10:00 AM CST', duration: '2 hours', action_url: site + '/account/bookings/', action_label: 'View my bookings'},
    inquiry_received: {service: 'Virtual Office', inquiry_id: 'test-inquiry-0001', action_url: site + '/', action_label: 'Explore our spaces'},
    support_reply: {subject: 'Question about my mailbox', message: 'Hi, your mail is ready for pickup.', author_name: 'Mariam', action_url: site + '/account/', action_label: 'Open my account'},
    newsletter_confirm: {action_url: site + '/newsletter/confirm/?t=example', action_label: 'Confirm my subscription', link_expires: '7 days'},
  };
  return {...base, ...(extra[t] ?? {})};
}

/** Sends example data (marked test: true) to one webhook now and waits for the answer. Conditions are skipped. */
export async function sendCrmTest(db: Db, webhookId: string, chosen?: string) {
  const hook = (await crmWebhooks(db, true)).find(h => h.id === webhookId);
  if (!hook) throw new Error('Webhook not found.');
  if (!hook.enabled) throw new Error('Switch the webhook on before sending a test.');
  const {event, base} = sampleBase(hook, chosen);
  const body = shapeBody(hook, base);
  const id = 'test-' + randomUUID().replace(/-/g, '').slice(0, 27);
  await db.content.create({data: {kind: KIND, slug: id, title: event, status: 'DRAFT', enabled: true, content: {event, webhookId, body, attempts: 0, delivered: false, status: 'PENDING', test: true} as object}});
  await deliverRow(db, id, webhookId, event, body, 0);
  const row = await db.content.findUnique({where: {kind_slug: {kind: KIND, slug: id}}});
  const c = (row?.content ?? {}) as {status?: string; lastError?: string | null; httpStatus?: number | null};
  return {status: c.status ?? 'UNKNOWN', error: c.lastError ?? null, httpStatus: c.httpStatus ?? null, matched: crmMatches(hook, base), body};
}

const view = (h: CrmWebhook) => ({...h, headers: h.headers.map(x => x.secret ? {key: x.key, value: '', secret: true, saved: true} : {...x, saved: true})});

/** Everything the admin page shows. */
export async function crmOverview(db: Db) {
  const hooks = await crmWebhooks(db, true);
  const since = new Date(Date.now() - 7 * 86400000);
  const rows = await db.content.findMany({where: {kind: KIND}, orderBy: {createdAt: 'desc'}, take: 1000, select: {slug: true, title: true, createdAt: true, content: true}});
  return {
    siteValues: Object.entries(CRM_SITE_VALUES).map(([k, v]) => ({value: 'site:' + k, label: v.label, example: v.value()})),
    operators: Object.entries(CRM_FILTER_OPS).map(([value, label]) => ({value, label})),
    events: [
      ...(Object.keys(CRM_EVENTS) as CrmEvent[]).map(event => {
        const sample = envelope(event, 'example', sampleCrmPayload(event)) as Record<string, unknown>;
        return {event, label: CRM_EVENTS[event].label, help: CRM_EVENTS[event].help, fields: crmEventFields(event).map(name => ({name, description: CRM_FIELD_INFO[name] || '', example: sample[name] ?? ''}))};
      }),
      {event: '*', label: 'Every event', help: 'Sends all 12 website events to this webhook (not emails). The "event" field tells them apart.', fields: crmEventFields('*').map(name => ({name, description: CRM_FIELD_INFO[name] || '', example: ''}))},
      ...(Object.keys(CRM_EMAIL_EVENTS) as CrmEmailEvent[]).map(event => {
        const sample = envelope(event, 'example', sampleEmailPayload(event)) as Record<string, unknown>;
        return {event, group: 'email', label: CRM_EMAIL_EVENTS[event].label, help: CRM_EMAIL_EVENTS[event].help, fields: crmEventFields(event).map(name => ({name, description: CRM_FIELD_INFO[name] || '', example: sample[name] ?? ''}))};
      }),
    ],
    webhooks: hooks.map(h => {
      const mine = rows.filter(r => (r.content as {webhookId?: string}).webhookId === h.id);
      const st = (r: typeof mine[number]) => (r.content as {status?: string}).status;
      const week = mine.filter(r => r.createdAt >= since);
      return {
        ...view(h),
        stats: {sent7d: week.filter(r => st(r) === 'DELIVERED').length, failed7d: week.filter(r => st(r) === 'DEAD').length, retrying: mine.filter(r => st(r) === 'RETRYING' || st(r) === 'PENDING').length, lastSentAt: mine.find(r => st(r) === 'DELIVERED')?.createdAt ?? null},
        recent: mine.slice(0, 15).map(r => { const c = r.content as {status?: string; attempts?: number; lastError?: string | null; httpStatus?: number | null; test?: boolean; body?: Record<string, unknown>}; return {id: r.slug, event: r.title, at: r.createdAt, status: c.status, attempts: c.attempts ?? 0, httpStatus: c.httpStatus ?? null, error: c.lastError ?? null, test: !!(c.test || c.body?.test), email: String(c.body?.email ?? ''), body: c.body ?? {}}; }),
      };
    }),
  };
}

type Actor = {user: {id: string; email: string}};
const bad = (e: unknown) => new BadRequestException(e instanceof Error ? e.message : 'Invalid webhook');

@Controller('admin/crm-webhooks')
@UseGuards(AuthGuard)
@Roles('ADMIN')
export class CrmWebhooksAdminController {
  constructor(@Inject(Db) private readonly db: Db) {}
  @Get() overview() { return crmOverview(this.db); }

  @Post() async create(@Body() body: unknown, @Req() req: Actor) {
    let data; try { data = validateWebhook(body, null); } catch (e) { throw bad(e); }
    if ((await crmWebhooks(this.db, true)).length >= 100) throw new BadRequestException('Up to 100 webhooks.');
    const now = new Date().toISOString();
    const hook: CrmWebhook = {...data, id: 'wh-' + randomUUID().slice(0, 13), builtIn: null, createdAt: now, updatedAt: now, updatedBy: req.user?.email ?? null};
    await saveHook(this.db, hook);
    return view(hook);
  }

  /** Must be declared before ':id' routes. */
  @Post('preview') @Throttle({default: {limit: 120, ttl: 60000}}) async preview(@Body() body: {webhook?: unknown; id?: string; sampleEvent?: string}) {
    const old = body?.id ? (await crmWebhooks(this.db)).find(h => h.id === body.id) ?? null : null;
    let data; try { data = validateWebhook(body?.webhook, old, {preview: true}); } catch (e) { return {error: e instanceof Error ? e.message : 'Invalid', event: null, body: null, matched: false}; }
    const {event, base} = sampleBase(data, body?.sampleEvent);
    return {error: null, event, body: shapeBody(data, base), matched: crmMatches(data, base)};
  }

  @Put(':id') async update(@Param('id') id: string, @Body() body: unknown, @Req() req: Actor) {
    const old = (await crmWebhooks(this.db, true)).find(h => h.id === id);
    if (!old) throw new NotFoundException('Webhook not found');
    let data; try { data = validateWebhook(body, old); } catch (e) { throw bad(e); }
    const hook: CrmWebhook = {...old, ...data, updatedAt: new Date().toISOString(), updatedBy: req.user?.email ?? null};
    await saveHook(this.db, hook);
    return view(hook);
  }

  @Delete(':id') async remove(@Param('id') id: string) {
    const old = (await crmWebhooks(this.db, true)).find(h => h.id === id);
    if (!old) throw new NotFoundException('Webhook not found');
    await this.db.content.delete({where: {kind_slug: {kind: ENDPOINT_KIND, slug: id}}});
    hookCache = null;
    return {deleted: true};
  }

  @Post(':id/duplicate') async duplicate(@Param('id') id: string, @Req() req: Actor) {
    const old = (await crmWebhooks(this.db, true)).find(h => h.id === id);
    if (!old) throw new NotFoundException('Webhook not found');
    const now = new Date().toISOString();
    const hook: CrmWebhook = {...old, id: 'wh-' + randomUUID().slice(0, 13), name: (old.name + ' (copy)').slice(0, 80), enabled: false, builtIn: null, createdAt: now, updatedAt: now, updatedBy: req.user?.email ?? null};
    await saveHook(this.db, hook);
    return view(hook);
  }

  @Post(':id/test') @Throttle({default: {limit: 10, ttl: 60000}}) async test(@Param('id') id: string, @Body() body: {sampleEvent?: string}) {
    try { return await sendCrmTest(this.db, id, body?.sampleEvent); } catch (e) { throw bad(e); }
  }
}

/** Retries undelivered webhooks with backoff (every 2 minutes, 48-hour window) and prunes the 30-day log. */
@Injectable()
export class CrmWebhookWorker implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private lastPrune = 0;
  constructor(@Inject(Db) private readonly db: Db) {}
  onModuleInit() {
    if (process.env.NODE_ENV === 'test' || process.env.CRM_WEBHOOK_WORKER === 'off') return;
    this.timer = setInterval(() => void this.sweep().catch(() => undefined), 120000);
    this.timer.unref();
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
  async sweep(now = Date.now()) {
    if (now - this.lastPrune > 3600000) { this.lastPrune = now; try { await this.db.content.deleteMany({where: {kind: KIND, createdAt: {lt: new Date(now - RETENTION_MS)}}}); } catch { /* next hour */ } }
    /* Selected by delivery status. (The content table's "enabled" column is rewritten by a DB trigger from
       metadata, so it must never be used as a retry flag.) */
    const rows = await this.db.content.findMany({where: {kind: KIND, createdAt: {gte: new Date(now - RETRY_WINDOW_MS)}, OR: [{content: {path: ['status'], equals: 'RETRYING'}}, {content: {path: ['status'], equals: 'PENDING'}}]}, orderBy: {createdAt: 'asc'}, take: 25});
    for (const row of rows) {
      const c = row.content as {event?: string; webhookId?: string; body?: object; attempts?: number; lastAttemptAt?: string; status?: string};
      if (!c?.event || !c.body || !c.webhookId || (c.status !== 'RETRYING' && c.status !== 'PENDING')) continue;
      /* A PENDING row is normally being delivered right now; only pick it up if it was abandoned. */
      if (c.status === 'PENDING' && now - row.createdAt.getTime() < 5 * 60000) continue;
      const attempts = Number(c.attempts || 0);
      const last = c.lastAttemptAt ? Date.parse(c.lastAttemptAt) : row.createdAt.getTime();
      if (attempts > 0 && now - last < Math.min(6 * 3600000, 60000 * 2 ** attempts)) continue;
      await deliverRow(this.db, row.slug, c.webhookId, c.event, c.body, attempts);
    }
  }
}
