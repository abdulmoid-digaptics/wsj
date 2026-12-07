/**
 * Customer email routing: for each email the website sends, choose who delivers it.
 *
 *   site  – the website sends it (default for emails that existed before)
 *   ghl   – GoHighLevel sends it through the webhook(s) listening to its `email.*` event; if no
 *           webhook accepts it, the website sends it instead, so a customer is never left without it
 *   both  – both send it (for checking the GoHighLevel version during the switch)
 *   off   – nobody sends it (default for new email types; never allowed for sign-in/security emails)
 *
 * The website always renders the email (exact wording, secure links) in the outbox worker, so retries,
 * dedupe and preferences behave the same whoever delivers it. Staff emails are never routed.
 */
import {BadRequestException, Body, Controller, Get, Inject, Put, Req, UseGuards} from '@nestjs/common';
import {AuthGuard, Db, Roles} from './core';
import {CRM_EMAIL_EVENTS, EMAIL_TEMPLATES, type CrmEmailEvent} from './crm-events';
import {crmWebhooks, deliverCrmNow, dollars, splitName, type CrmPayload} from './crm-webhooks';
import {brandedHtml} from './email-layout';
import {LOGO_CID} from './brand-logo';
import {frontendOrigins} from './origins';
import {logEvent} from './redact';

export type EmailMode = 'off' | 'site' | 'ghl' | 'both';
const MODES: EmailMode[] = ['off', 'site', 'ghl', 'both'];
const KIND = 'private-crm-email-routing';
let cache: {at: number; routes: Record<string, EmailMode>} | null = null;
export function resetEmailRouteCache() { cache = null; }

const info = (template: string) => { const e = EMAIL_TEMPLATES[template]; return e ? CRM_EMAIL_EVENTS[e] as {template: string; label: string; help: string; group: string; critical?: boolean; isNew?: boolean} : null; };
export const defaultMode = (template: string): EmailMode => info(template)?.isNew ? 'off' : 'site';

export async function emailRoutes(db: Db): Promise<Record<string, EmailMode>> {
  if (cache && Date.now() - cache.at < 30000) return cache.routes;
  const row = await db.content.findUnique({where: {kind_slug: {kind: KIND, slug: 'v1'}}});
  const saved = ((row?.content as {routes?: Record<string, string>} | undefined)?.routes ?? {});
  const routes: Record<string, EmailMode> = {};
  for (const template of Object.keys(EMAIL_TEMPLATES)) {
    const m = saved[template] as EmailMode;
    routes[template] = MODES.includes(m) && !(m === 'off' && info(template)?.critical) ? m : defaultMode(template);
  }
  cache = {at: Date.now(), routes};
  return routes;
}
/** null = not a routable customer email (staff mail, unknown template). */
export async function emailMode(db: Db, template: string): Promise<EmailMode | null> {
  if (!(template in EMAIL_TEMPLATES)) return null;
  try { return (await emailRoutes(db))[template]; } catch { return defaultMode(template); }
}
export async function emailEnabled(db: Db, template: string) { return (await emailMode(db, template)) !== 'off'; }

/* ───────────── What the webhook carries ───────────── */

const ACTION_LABEL: Record<string, string> = {account_setup: 'Set my password', login_link: 'Sign in', password_reset: 'Choose a new password', password_changed: 'Reset my password', email_change_verify: 'Confirm new email', email_change_notice: 'Sign in', claim_available: 'Sign in', card_missing: 'Add a card', purchase_receipt: 'View billing', payment_failed: 'Update card', plan_change: 'View subscriptions', cancellation_scheduled: 'View subscriptions', renewal_reminder: 'View subscriptions', invoice_due: 'Pay invoice', invoice_reminder: 'Pay invoice', booking_reminder: 'View my bookings', inquiry_received: 'Explore our spaces', support_reply: 'Open my account', newsletter_confirm: 'Confirm my subscription'};
const EXPIRES: Record<string, string> = {account_setup: '24 hours', login_link: '15 minutes', password_reset: '30 minutes', email_change_verify: '60 minutes', newsletter_confirm: '7 days'};
/* Payload keys that hold money in cents and the field they become (in dollars). */
const CENTS: Record<string, string> = {dueNowAmount: 'amount', recurringAmount: 'recurring_amount', amountDue: 'amount_due'};
const RENAME: Record<string, string> = {hostedUrl: 'invoice_url', pdfUrl: 'invoice_pdf_url', number: 'invoice_number', stage: 'reminder_stage', recurringDescription: 'recurring_interval'};
const SKIP = new Set(['name', 'confirmUrl', 'newEmail', 'items', 'customerEmail', 'customerName']);
const snake = (k: string) => k.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();

/** The website's branded HTML with the logo as a public image (GoHighLevel cannot use inline attachments). */
export function emailHtml(subject: string, text: string) {
  const origin = frontendOrigins()[0] || 'https://workspacejunction.com';
  return brandedHtml(subject, text, {audience: 'customer'}).split('cid:' + LOGO_CID).join(origin.replace(/\/$/, '') + '/email/logo-white.png');
}

function mainLink(template: string, text: string, p: Record<string, unknown>) {
  if (typeof p.hostedUrl === 'string' && p.hostedUrl) return p.hostedUrl;
  const links = text.match(/https?:\/\/[^\s<>"')]+/g) || [];
  return links[0] || '';
}

export async function emailData(db: Db, row: {id?: string; customerId: string | null; toEmail: string; template: string; payload: unknown}, rendered: {subject: string; text: string}): Promise<CrmPayload> {
  const p = (row.payload && typeof row.payload === 'object' ? row.payload : {}) as Record<string, unknown>;
  const customer = row.customerId ? await db.customer.findUnique({where: {id: row.customerId}, select: {id: true, name: true, phone: true, company: true}}).catch(() => null) : null;
  const name = String((typeof p.name === 'string' && p.name) || customer?.name || '').trim();
  const data: CrmPayload = {
    customer_id: customer?.id ?? row.customerId ?? '', email: row.toEmail.toLowerCase(), to_email: row.toEmail.toLowerCase(), full_name: name, ...splitName(name), phone: customer?.phone ?? '', company: customer?.company ?? '',
    email_type: row.template, email_subject: rendered.subject, email_text: rendered.text, email_html: emailHtml(rendered.subject, rendered.text),
    action_url: mainLink(row.template, rendered.text, p), action_label: ACTION_LABEL[row.template] ?? '', link_expires: EXPIRES[row.template] ?? '',
  };
  for (const [k, v] of Object.entries(p)) {
    if (SKIP.has(k) || v === null || v === undefined) continue;
    if (k in CENTS && typeof v === 'number') { data[CENTS[k]] = dollars(v); continue; }
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') data[RENAME[k] ?? snake(k)] = typeof v === 'string' ? v.slice(0, 2000) : v;
  }
  if (typeof p.currency === 'string') data.currency = p.currency.toUpperCase();
  if (Array.isArray(p.items)) {
    const list = (p.items as Array<Record<string, unknown>>).slice(0, 20).map(i => String(i.description ?? '') + (Number(i.quantity) > 1 ? ' x' + Number(i.quantity) : ''));
    data.items = list.join('; '); data.item_list = list;
  }
  return data;
}

/**
 * Called by the outbox worker after rendering a customer email. Decides whether the website must still
 * send it. GoHighLevel failures never lose an email: the website sends it instead.
 */
export async function routeOutboxEmail(db: Db, row: {id: string; customerId: string | null; toEmail: string; template: string; payload: unknown}, rendered: {subject: string; text: string}): Promise<{sendSite: boolean; note: string}> {
  const mode = await emailMode(db, row.template);
  if (mode === null || mode === 'site') return {sendSite: true, note: 'SITE'};
  if (mode === 'off') return info(row.template)?.critical ? {sendSite: true, note: 'SITE'} : {sendSite: false, note: 'OFF'};
  let r = {hooks: 0, delivered: 0, skipped: 0};
  try { r = await deliverCrmNow(db, EMAIL_TEMPLATES[row.template], 'outbox:' + row.id, await emailData(db, row, rendered)); }
  catch { logEvent('warn', 'crm_email.ghl_failed', {template: row.template, outboxId: row.id}); }
  if (mode === 'both') return {sendSite: true, note: r.delivered ? 'GHL_AND_SITE' : 'SITE_GHL_FAILED'};
  if (r.delivered > 0) return {sendSite: false, note: 'GHL'};
  logEvent('warn', 'crm_email.fallback_to_site', {template: row.template, outboxId: row.id, webhooks: r.hooks});
  return {sendSite: true, note: r.hooks ? 'SITE_FALLBACK' : 'SITE_NO_GHL_WEBHOOK'};
}

/* ───────────── Admin ───────────── */

export async function emailRouteOverview(db: Db) {
  const [routes, hooks] = await Promise.all([emailRoutes(db), crmWebhooks(db, true)]);
  const since = new Date(Date.now() - 30 * 86400000);
  const sent = await db.emailOutbox.groupBy({by: ['template', 'status'], where: {createdAt: {gte: since}}, _count: {_all: true}}).catch(() => [] as Array<{template: string; status: string; _count: {_all: number}}>);
  return (Object.keys(CRM_EMAIL_EVENTS) as CrmEmailEvent[]).map(event => {
    const e = CRM_EMAIL_EVENTS[event] as {template: string; label: string; help: string; group: string; critical?: boolean; isNew?: boolean};
    const mine = sent.filter(s => s.template === e.template);
    return {
      template: e.template, event, label: e.label.replace(/^Email: /, ''), help: e.help, group: e.group, critical: !!e.critical, isNew: !!e.isNew, mode: routes[e.template],
      webhooks: hooks.filter(h => h.event === event).map(h => ({id: h.id, name: h.name, enabled: h.enabled})),
      sent30d: mine.filter(s => s.status === 'SENT').reduce((a, s) => a + s._count._all, 0),
      failed30d: mine.filter(s => s.status === 'DEAD' || s.status === 'FAILED').reduce((a, s) => a + s._count._all, 0),
    };
  });
}

type Actor = {user: {id: string; email: string}};
@Controller('admin/crm-email-routes')
@UseGuards(AuthGuard)
@Roles('ADMIN')
export class CrmEmailRoutesController {
  constructor(@Inject(Db) private readonly db: Db) {}
  @Get() list() { return emailRouteOverview(this.db); }
  @Put() async save(@Body() body: {routes?: Record<string, unknown>}, @Req() req: Actor) {
    const current = await emailRoutes(this.db);
    const next: Record<string, EmailMode> = {...current};
    for (const [template, raw] of Object.entries(body?.routes ?? {})) {
      const mode = String(raw) as EmailMode;
      const i = info(template);
      if (!i) throw new BadRequestException('Unknown email: ' + template);
      if (!MODES.includes(mode)) throw new BadRequestException('Choose Off, Website, GoHighLevel or Both for ' + i.label + '.');
      if (mode === 'off' && i.critical) throw new BadRequestException(i.label.replace(/^Email: /, '') + ' is needed to sign in, so it cannot be switched off.');
      next[template] = mode;
    }
    const content = {routes: next, updatedAt: new Date().toISOString(), updatedBy: req.user?.email ?? null};
    await this.db.content.upsert({where: {kind_slug: {kind: KIND, slug: 'v1'}}, create: {kind: KIND, slug: 'v1', title: 'email routing', status: 'DRAFT', content: content as object}, update: {content: content as object}});
    cache = null;
    return emailRouteOverview(this.db);
  }
}
