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
import {Inject, Injectable, OnModuleDestroy, OnModuleInit} from '@nestjs/common';
import {createHash} from 'node:crypto';
import {Db} from './core';
import {logEvent} from './redact';

import {CRM_EVENTS, type CrmEvent} from './crm-events';
export {CRM_EVENTS, type CrmEvent};
export type CrmPayload = Record<string, string | number | boolean | null | undefined | string[]>;

const KIND = 'private-crm-webhook';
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
    const data = await build();
    if (!data) return;
    const id = crmEventId(event, dedupeKey);
    const body = envelope(event, id, data);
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
  async sweep(now = Date.now()) {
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
