/**
 * Outbound CRM webhooks (GoHighLevel "Inbound Webhook" workflow triggers).
 *
 * One URL per event, set in System settings → CRM webhooks. An event with no URL is a no-op.
 *
 * - Never blocks or fails the caller: emit only records the event and returns; delivery runs
 *   in the background and every error is swallowed and logged without the URL or body.
 * - Idempotent: each event has a stable dedupe key stored in `content` (kind+slug is unique), so
 *   Stripe retries, replays and double-clicks send at most one webhook per real event.
 * - Durable: undelivered rows are retried with backoff by the sweeper for 48 hours.
 * - Payloads are flat JSON so GoHighLevel can map each field. They carry the contact details the
 *   CRM needs (name, email, phone) and order facts, never card data, tokens or Stripe secrets.
 */
import {BadRequestException, Body, Controller, Get, Inject, Injectable, NotFoundException, OnModuleDestroy, OnModuleInit, Param, Post, Put, Req, UseGuards} from '@nestjs/common';
import {Throttle} from '@nestjs/throttler';
import {createHash, randomUUID} from 'node:crypto';
import {AuthGuard, Db, Roles} from './core';
import {logEvent} from './redact';
import {CRM_FIELD_INFO, CRM_SITE_VALUES} from './crm-events';

import {CRM_EVENTS, type CrmEvent} from './crm-events';
export {CRM_EVENTS, type CrmEvent};
export type CrmPayload = Record<string, string | number | boolean | null | undefined | string[]>;

const KIND = 'private-crm-webhook';
const CONFIG_KIND = 'private-crm-webhook-config';
const RESERVED = new Set(['event', 'event_label', 'event_id', 'occurred_at', 'source', 'test']);
const RETENTION_MS = 30 * 86400000;

/* ───────────── Per-event admin settings: on/off and custom values ───────────── */

/** A custom value: `field:<payload field>`, `site:<site value>` or `static` with fixed text. */
export type CrmCustomValue = {key: string; source: string; value?: string};
export type CrmEventConfig = {enabled: boolean; custom: CrmCustomValue[]; updatedAt?: string; updatedBy?: string};
const DEFAULT_CONFIG: CrmEventConfig = {enabled: true, custom: []};
let configCache: {at: number; map: Map<string, CrmEventConfig>} | null = null;

export async function crmConfigs(db: Db): Promise<Map<string, CrmEventConfig>> {
  if (configCache && Date.now() - configCache.at < 30000) return configCache.map;
  const rows = await db.content.findMany({where: {kind: CONFIG_KIND}});
  const map = new Map<string, CrmEventConfig>();
  for (const r of rows) { const c = r.content as Partial<CrmEventConfig>; map.set(r.slug, {enabled: c?.enabled !== false, custom: Array.isArray(c?.custom) ? c.custom : [], updatedAt: c?.updatedAt, updatedBy: c?.updatedBy}); }
  configCache = {at: Date.now(), map};
  return map;
}
export function resetCrmConfigCache() { configCache = null; }
export async function crmConfig(db: Db, event: CrmEvent): Promise<CrmEventConfig> {
  try { return (await crmConfigs(db)).get(event) ?? DEFAULT_CONFIG; } catch { return DEFAULT_CONFIG; }
}

/** Fields an event sends by default (envelope + its payload). */
export function crmEventFields(event: CrmEvent): string[] {
  return [...new Set(['event', 'event_label', 'event_id', 'occurred_at', 'source', ...Object.keys(sampleCrmPayload(event)).filter(k => k !== 'test')])];
}

/** Validates admin input. Throws a readable message. */
export function validateCustom(event: CrmEvent, list: unknown): CrmCustomValue[] {
  if (!Array.isArray(list)) throw new Error('Custom values must be a list.');
  if (list.length > 25) throw new Error('Up to 25 custom values per webhook.');
  const fields = new Set(crmEventFields(event)), seen = new Set<string>();
  return list.map((raw, i) => {
    const row = raw as Record<string, unknown>;
    const key = String(row?.key ?? '').trim();
    const source = String(row?.source ?? '').trim();
    const n = 'Row ' + (i + 1) + ': ';
    if (!/^[a-z][a-z0-9_]{0,39}$/.test(key)) throw new Error(n + 'field name must be lower case letters, numbers or _ (max 40), starting with a letter.');
    if (RESERVED.has(key) || fields.has(key)) throw new Error(n + '"' + key + '" is already sent by default. Pick another name.');
    if (seen.has(key)) throw new Error(n + '"' + key + '" is used twice.');
    seen.add(key);
    if (source === 'static') {
      const value = String(row?.value ?? '');
      if (value.length > 500) throw new Error(n + 'fixed text is limited to 500 characters.');
      return {key, source, value};
    }
    if (source.startsWith('field:') && fields.has(source.slice(6))) return {key, source};
    if (source.startsWith('site:') && source.slice(5) in CRM_SITE_VALUES) return {key, source};
    throw new Error(n + 'choose a value from the list.');
  });
}

export function applyCustom(body: Record<string, unknown>, custom: CrmCustomValue[]) {
  const out: Record<string, unknown> = {...body};
  for (const c of custom) {
    if (RESERVED.has(c.key)) continue;
    if (c.source === 'static') out[c.key] = c.value ?? '';
    else if (c.source.startsWith('field:')) { const v = body[c.source.slice(6)]; out[c.key] = v === undefined || v === null ? '' : v; }
    else if (c.source.startsWith('site:')) out[c.key] = CRM_SITE_VALUES[c.source.slice(5)]?.value() ?? '';
  }
  return out;
}
const MAX_ATTEMPTS = 8;
const RETRY_WINDOW_MS = 48 * 3600000;
const inFlight = new Set<string>();

/** https only. Anything else is treated as not configured. */
export function crmWebhookUrl(event: CrmEvent, env: Record<string, string | undefined> = process.env): string | null {
  const raw = env[CRM_EVENTS[event].env]?.trim();
  if (!raw) return null;
  try { const url = new URL(raw); return url.protocol === 'https:' ? url.toString() : null; } catch { return null; }
}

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
    else if (typeof v === 'string') out[k] = clip(v);
    else out[k] = v;
  }
  return out;
}

export function envelope(event: CrmEvent, eventId: string, data: CrmPayload, occurredAt = new Date()) {
  return {event, event_label: CRM_EVENTS[event].label, event_id: eventId, occurred_at: occurredAt.toISOString(), source: 'workspacejunction.com', ...cleanPayload(data)};
}

export const crmEventId = (event: CrmEvent, dedupeKey: string) => createHash('sha256').update(event + '|' + dedupeKey).digest('hex').slice(0, 32);

async function post(url: string, body: object): Promise<{ok: boolean; status: number}> {
  const r = await fetch(url, {method: 'POST', headers: {'content-type': 'application/json', 'user-agent': 'WorkspaceJunction-Webhooks/1.0'}, body: JSON.stringify(body), signal: AbortSignal.timeout(10000)});
  await r.arrayBuffer().catch(() => undefined);
  return {ok: r.ok, status: r.status};
}

async function deliverRow(db: Db, id: string, event: CrmEvent, body: object, attempts: number) {
  if (inFlight.has(id)) return;
  inFlight.add(id);
  let result: {ok: boolean; status: number} = {ok: false, status: 0};
  let error = '';
  try {
    const url = crmWebhookUrl(event);
    if (!url) { error = 'NOT_CONFIGURED'; }
    else { result = await post(url, body); if (!result.ok) error = 'HTTP_' + result.status; }
  } catch (e) {
    error = e instanceof Error ? (e.name === 'TimeoutError' ? 'TIMEOUT' : e.name) : 'Error';
  } finally {
    inFlight.delete(id);
  }
  const tries = attempts + 1;
  /* Only a malformed request or a deleted/forbidden trigger is permanent. GoHighLevel answers 422
     "Billing failure" transiently, so 422, 408 and 429 are retried like 5xx. */
  const permanent = error === 'NOT_CONFIGURED' || [400, 401, 403, 404, 410, 413].includes(result.status);
  const done = result.ok || permanent || tries >= MAX_ATTEMPTS;
  if (!result.ok) logEvent(done ? 'error' : 'warn', 'crm_webhook.failed', {event, eventId: id, attempts: tries, reason: error});
  await db.content.update({
    where: {kind_slug: {kind: KIND, slug: id}},
    data: {enabled: !done, content: {event, body, attempts: tries, delivered: result.ok, status: result.ok ? 'DELIVERED' : done ? 'DEAD' : 'RETRYING', lastError: error || null, lastAttemptAt: new Date().toISOString()} as object},
  }).catch(() => undefined);
}

/**
 * Record and send one CRM webhook. `build` runs only when the event has a URL, so unconfigured
 * events cost nothing. Never throws.
 */
export async function emitCrmWebhook(db: Db | undefined | null, event: CrmEvent, dedupeKey: string, build: () => Promise<CrmPayload | null> | CrmPayload | null): Promise<void> {
  try {
    if (!db || !crmWebhookUrl(event) || !dedupeKey) return;
    const config = await crmConfig(db, event);
    if (!config.enabled) return;
    const data = await build();
    if (!data) return;
    const id = crmEventId(event, dedupeKey);
    const body = applyCustom(envelope(event, id, data), config.custom);
    try {
      await db.content.create({data: {kind: KIND, slug: id, title: event, status: 'DRAFT', enabled: true, content: {event, body, attempts: 0, delivered: false, status: 'PENDING'} as object}});
    } catch (e) {
      if ((e as {code?: string})?.code === 'P2002') return; // already recorded: never send twice
      throw e;
    }
    setImmediate(() => void deliverRow(db, id, event, body, 0).catch(() => undefined));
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
  return {
    ...customerFields(o.customer, {name: o.contactName, email: o.contactEmail, phone: o.contactPhone}),
    order_id: o.id, order_status: o.status, order_type: o.mode === 'SUBSCRIPTION' ? 'subscription' : 'one_time',
    amount: dollars(o.dueNowAmount), amount_cents: o.dueNowAmount, subtotal: dollars(o.subtotalAmount), discount: dollars(o.discountAmount), tax: dollars(o.taxAmount),
    currency: o.currency.toUpperCase(), recurring_amount: dollars(o.recurringAmount), recurring_interval: o.recurringInterval ? o.recurringInterval.toLowerCase() : '',
    coupon_code: o.couponCode, payment_method: o.paymentMethod.toLowerCase(), items: items.join('; '), item_list: items, item_count: o.items.length,
    order_created_at: o.createdAt.toISOString(), paid_at: o.paidAt ? o.paidAt.toISOString() : '',
  };
}

export async function subscriptionPayload(db: Db, subscriptionId: string | null | undefined): Promise<CrmPayload | null> {
  if (!subscriptionId) return null;
  const s = await db.subscription.findUnique({where: {id: subscriptionId}, include: {plan: {select: {name: true, serviceType: true}}, customer: {select: {id: true, email: true, name: true, phone: true, company: true, accountStatus: true, marketingOptIn: true}}}});
  if (!s) return null;
  const meta = (s.metadata ?? {}) as {planName?: unknown};
  return {
    ...customerFields(s.customer),
    subscription_id: s.id, plan_name: s.plan?.name || (typeof meta.planName === 'string' ? meta.planName : ''), service_type: s.plan?.serviceType || '',
    subscription_status: s.stripeStatus, access_status: s.accessStatus, interval: s.interval.toLowerCase(), price: dollars(s.unitAmount * s.quantity), currency: s.currency.toUpperCase(),
    current_period_end: s.currentPeriodEnd ? s.currentPeriodEnd.toISOString() : '', cancel_at_period_end: s.cancelAtPeriodEnd, cancel_at: s.cancelAt ? s.cancelAt.toISOString() : '', order_id: s.orderId,
  };
}

/** Example payloads used to teach each GoHighLevel trigger its fields. Marked test: true. */
export function sampleCrmPayload(event: CrmEvent): CrmPayload {
  const person = {customer_id: 'test-customer-0001', email: 'webhook.test@workspacejunction.com', full_name: 'Webhook Test', first_name: 'Webhook', last_name: 'Test', phone: '+16305550100', company: 'Test Company LLC', account_status: 'ACTIVE', marketing_opt_in: false};
  const order = {order_id: 'test-order-0001', order_status: 'PAID', order_type: 'subscription', amount: 199, amount_cents: 19900, subtotal: 199, discount: 0, tax: 0, currency: 'USD', recurring_amount: 199, recurring_interval: 'month', coupon_code: '', payment_method: 'stripe', items: 'Virtual Office Plus', item_list: ['Virtual Office Plus'], item_count: 1, order_created_at: '2026-12-05T15:00:00.000Z', paid_at: '2026-12-05T15:02:00.000Z'};
  const sub = {subscription_id: 'test-subscription-0001', plan_name: 'Virtual Office Plus', service_type: 'virtual-office', subscription_status: 'active', access_status: 'ACTIVE', interval: 'month', price: 199, currency: 'USD', current_period_end: '2027-01-05T15:00:00.000Z', cancel_at_period_end: false, cancel_at: '', order_id: 'test-order-0001'};
  const base: CrmPayload = {test: true};
  switch (event) {
    case 'account.created': return {...base, ...person, account_status: 'PENDING_SETUP', order_id: 'test-order-0001', setup_email_sent: true};
    case 'account.activated': return {...base, ...person, activated_at: '2026-12-05T15:10:00.000Z'};
    case 'checkout.started': return {...base, ...person, ...order, order_status: 'PENDING', paid_at: '', checkout_status: 'pending_payment'};
    case 'checkout.abandoned': return {...base, ...person, ...order, order_status: 'EXPIRED', paid_at: '', checkout_status: 'expired'};
    case 'payment.succeeded': return {...base, ...person, ...order, stripe_reference: 'cs_test_sample'};
    case 'payment.failed': return {...base, ...person, ...order, order_status: 'FAILED', paid_at: '', failure_source: 'invoice', invoice_id: 'in_test_sample', amount_due: 199, plan_name: 'Virtual Office Plus', grace_ends_at: '2026-12-12T15:00:00.000Z'};
    case 'subscription.renewed': return {...base, ...person, ...sub, invoice_id: 'in_test_sample', amount_paid: 199, invoice_url: 'https://invoice.stripe.com/i/test'};
    case 'subscription.cancelled': return {...base, ...person, ...sub, subscription_status: 'canceled', cancel_at_period_end: true, cancel_at: '2027-01-05T15:00:00.000Z', cancellation_status: 'cancellation_scheduled'};
    case 'refund.issued': return {...base, ...person, ...order, refund_id: 're_test_sample', refund_amount: 199, refund_currency: 'USD', refund_status: 'succeeded'};
    case 'inquiry.submitted': return {...base, ...person, inquiry_id: 'test-inquiry-0001', service: 'Virtual Office', message: 'Test inquiry from the website contact form.', inquiry_source: 'website contact form'};
    case 'newsletter.subscribed': return {...base, ...person, subscriber_id: 'test-subscriber-0001', signup_source: 'footer', confirmed_at: '2026-12-05T15:00:00.000Z'};
    case 'support.requested': return {...base, ...person, request_id: 'test-request-0001', request_type: 'GENERAL', subject: 'Test support request', message: 'Test message from the customer dashboard.', reference: ''};
  }
}

/** Sends the sample payload (with this event's custom values) now and waits for the answer. */
export async function sendCrmTest(db: Db, event: CrmEvent) {
  if (!crmWebhookUrl(event)) throw new Error('No webhook URL is set for this event. Add it in System settings → CRM webhooks.');
  const config = await crmConfig(db, event);
  const id = 'test-' + randomUUID().replace(/-/g, '').slice(0, 27);
  const body = applyCustom(envelope(event, id, sampleCrmPayload(event)), config.custom);
  await db.content.create({data: {kind: KIND, slug: id, title: event, status: 'DRAFT', enabled: true, content: {event, body, attempts: 0, delivered: false, status: 'PENDING', test: true} as object}});
  await deliverRow(db, id, event, body, 0);
  const row = await db.content.findUnique({where: {kind_slug: {kind: KIND, slug: id}}});
  const c = (row?.content ?? {}) as {status?: string; lastError?: string | null};
  return {status: c.status ?? 'UNKNOWN', error: c.lastError ?? null, body};
}

function maskUrl(url: string | null) {
  if (!url) return null;
  try { const u = new URL(url); const tail = u.pathname.replace(/\/+$/, '').slice(-6); return u.host + '/…' + tail; } catch { return 'set'; }
}

/** Everything the admin page shows. */
export async function crmOverview(db: Db) {
  const configs = await crmConfigs(db);
  const since = new Date(Date.now() - 7 * 86400000);
  const rows = await db.content.findMany({where: {kind: KIND}, orderBy: {createdAt: 'desc'}, take: 400, select: {slug: true, title: true, createdAt: true, content: true}});
  const site = Object.entries(CRM_SITE_VALUES).map(([k, v]) => ({value: 'site:' + k, label: v.label, example: v.value()}));
  return {
    siteValues: site,
    events: (Object.keys(CRM_EVENTS) as CrmEvent[]).map(event => {
      const meta = CRM_EVENTS[event];
      const url = crmWebhookUrl(event);
      const sample = envelope(event, 'example', sampleCrmPayload(event)) as Record<string, unknown>;
      const mine = rows.filter(r => r.title === event);
      const week = mine.filter(r => r.createdAt >= since);
      const st = (r: typeof mine[number]) => (r.content as {status?: string}).status;
      const config = configs.get(event) ?? DEFAULT_CONFIG;
      return {
        event, label: meta.label, help: meta.help, settingKey: meta.env, configured: !!url, urlPreview: maskUrl(url), config,
        fields: crmEventFields(event).map(name => ({name, description: CRM_FIELD_INFO[name] || '', example: sample[name] === undefined ? '' : sample[name]})),
        stats: {sent7d: week.filter(r => st(r) === 'DELIVERED').length, failed7d: week.filter(r => st(r) === 'DEAD').length, retrying: mine.filter(r => st(r) === 'RETRYING' || st(r) === 'PENDING').length, lastSentAt: mine.find(r => st(r) === 'DELIVERED')?.createdAt ?? null},
        recent: mine.slice(0, 10).map(r => { const c = r.content as {status?: string; attempts?: number; lastError?: string | null; lastAttemptAt?: string; test?: boolean; body?: Record<string, unknown>}; return {id: r.slug, at: r.createdAt, status: c.status, attempts: c.attempts ?? 0, error: c.lastError ?? null, test: !!(c.test || c.body?.test), email: String(c.body?.email ?? ''), body: c.body ?? {}}; }),
      };
    }),
  };
}

type Actor = {user: {id: string; email: string}};
@Controller('admin/crm-webhooks')
@UseGuards(AuthGuard)
@Roles('ADMIN')
export class CrmWebhooksAdminController {
  constructor(@Inject(Db) private readonly db: Db) {}
  @Get() overview() { return crmOverview(this.db); }
  @Put(':event') async save(@Param('event') event: string, @Body() body: {enabled?: unknown; custom?: unknown}, @Req() req: Actor) {
    if (!(event in CRM_EVENTS)) throw new NotFoundException('Unknown event');
    let custom: CrmCustomValue[];
    try { custom = validateCustom(event as CrmEvent, body?.custom ?? []); } catch (e) { throw new BadRequestException(e instanceof Error ? e.message : 'Invalid custom values'); }
    const config: CrmEventConfig = {enabled: body?.enabled !== false, custom, updatedAt: new Date().toISOString(), updatedBy: req.user?.email};
    await this.db.content.upsert({where: {kind_slug: {kind: CONFIG_KIND, slug: event}}, create: {kind: CONFIG_KIND, slug: event, title: event, status: 'DRAFT', content: config as object}, update: {content: config as object}});
    configCache = null;
    return {saved: true, config};
  }
  @Post(':event/test') @Throttle({default: {limit: 10, ttl: 60000}}) async test(@Param('event') event: string) {
    if (!(event in CRM_EVENTS)) throw new NotFoundException('Unknown event');
    try { return await sendCrmTest(this.db, event as CrmEvent); } catch (e) { throw new BadRequestException(e instanceof Error ? e.message : 'Test failed'); }
  }
}

/** Retries undelivered webhooks with backoff. One sweep every 2 minutes, 48-hour window. */
@Injectable()
export class CrmWebhookWorker implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  constructor(@Inject(Db) private readonly db: Db) {}
  onModuleInit() {
    if (process.env.NODE_ENV === 'test' || process.env.CRM_WEBHOOK_WORKER === 'off') return;
    this.timer = setInterval(() => void this.sweep().catch(() => undefined), 120000);
    this.timer.unref();
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
  private lastPrune = 0;
  async sweep(now = Date.now()) {
    /* Delivery log is kept for 30 days. */
    if (now - this.lastPrune > 3600000) { this.lastPrune = now; try { await this.db.content.deleteMany({where: {kind: KIND, createdAt: {lt: new Date(now - RETENTION_MS)}}}); } catch { /* next hour */ } }
    const rows = await this.db.content.findMany({where: {kind: KIND, enabled: true, createdAt: {gte: new Date(now - RETRY_WINDOW_MS)}}, orderBy: {createdAt: 'asc'}, take: 25});
    for (const row of rows) {
      const c = row.content as {event?: CrmEvent; body?: object; attempts?: number; lastAttemptAt?: string};
      if (!c?.event || !c.body || !(c.event in CRM_EVENTS)) continue;
      const attempts = Number(c.attempts || 0);
      const last = c.lastAttemptAt ? Date.parse(c.lastAttemptAt) : row.createdAt.getTime();
      if (attempts > 0 && now - last < Math.min(6 * 3600000, 60000 * 2 ** attempts)) continue;
      await deliverRow(this.db, row.slug, c.event, c.body, attempts);
    }
  }
}
