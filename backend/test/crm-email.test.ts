import {test, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {emailData, emailHtml, emailRoutes, resetEmailRouteCache, routeOutboxEmail} from '../src/crm-email';
import {resetCrmCache, setCrmResolver, validateWebhook} from '../src/crm-webhooks';
import {CRM_EMAIL_EVENTS} from '../src/crm-events';
import {renderMail} from '../src/mail';

function fakeDb(routes: Record<string, string> = {}) {
  const rows = new Map<string, any>();
  const key = (k: string, s: string) => k + '|' + s;
  rows.set(key('private-crm-email-routing', 'v1'), {kind: 'private-crm-email-routing', slug: 'v1', content: {routes}, createdAt: new Date()});
  rows.set(key('private-crm-webhook-seed', 'v1'), {kind: 'private-crm-webhook-seed', slug: 'v1', content: {}, createdAt: new Date()});
  return {
    rows,
    customer: {findUnique: async () => ({id: 'c1', name: 'Jane Doe', phone: '+16305550100', company: 'Acme'})},
    content: {
      create: async ({data}: any) => { const k = key(data.kind, data.slug); if (rows.has(k)) { const e: any = new Error('dup'); e.code = 'P2002'; throw e; } const r = {enabled: true, ...data, createdAt: new Date()}; rows.set(k, r); return r; },
      update: async ({where, data}: any) => { const r = rows.get(key(where.kind_slug.kind, where.kind_slug.slug)); Object.assign(r, data); return r; },
      upsert: async ({where, create, update}: any) => { const k = key(where.kind_slug.kind, where.kind_slug.slug); const r = rows.get(k); if (r) { Object.assign(r, update); return r; } const n = {enabled: true, ...create, createdAt: new Date()}; rows.set(k, n); return n; },
      findUnique: async ({where}: any) => rows.get(key(where.kind_slug.kind, where.kind_slug.slug)) ?? null,
      findMany: async ({where}: any = {}) => [...rows.values()].filter(r => !where.kind || r.kind === where.kind),
    },
  } as any;
}
async function addHook(db: any, event: string, url = 'https://hooks.example.com/e') {
  const data = validateWebhook({name: 'GHL ' + event, event, url}, null);
  const hook = {...data, id: 'wh-' + event, builtIn: null, createdAt: '', updatedAt: '', updatedBy: null};
  await db.content.upsert({where: {kind_slug: {kind: 'private-crm-webhook-endpoint', slug: hook.id}}, create: {kind: 'private-crm-webhook-endpoint', slug: hook.id, title: hook.name, status: 'DRAFT', content: hook}, update: {}});
  resetCrmCache();
}
function stubFetch(status = 200) {
  const calls: any[] = []; const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => { calls.push({url, body: JSON.parse(init.body)}); return new Response('{}', {status}); }) as any;
  return {calls, restore: () => { globalThis.fetch = original; }};
}
const row = (template: string, payload: Record<string, unknown> = {}) => ({id: 'o-' + template + Math.random().toString(36).slice(2, 6), customerId: 'c1', toEmail: 'Jane@Example.com', template, payload});
const rendered = {subject: 'Reset your Workspace Junction password', text: 'Hello Jane,\n\nChoose a new one here:\n\nhttps://workspacejunction.com/reset-password/?t=abc\n\nWorkspace Junction'};

beforeEach(() => { resetEmailRouteCache(); resetCrmCache(); setCrmResolver(async () => ['93.184.216.34']); });

test('defaults: existing emails stay on the website, new invoice emails start off', async () => {
  const r = await emailRoutes(fakeDb());
  assert.equal(r.password_reset, 'site'); assert.equal(r.purchase_receipt, 'site'); assert.equal(r.invoice_due, 'off'); assert.equal(r.invoice_reminder, 'off');
  assert.equal(Object.keys(r).length, Object.keys(CRM_EMAIL_EVENTS).length);
});

test('a sign-in email can never be off, even if stored that way', async () => {
  const db = fakeDb({password_reset: 'off', renewal_reminder: 'off'});
  assert.equal((await emailRoutes(db)).password_reset, 'site');
  assert.deepEqual(await routeOutboxEmail(db, row('renewal_reminder'), rendered), {sendSite: false, note: 'OFF'});
});

test('GoHighLevel mode: delivered to the webhook, the website does not send', async () => {
  const db = fakeDb({password_reset: 'ghl'}); const f = stubFetch();
  try {
    await addHook(db, 'email.password_reset');
    const r = await routeOutboxEmail(db, row('password_reset', {name: 'Jane Doe'}), rendered);
    assert.deepEqual(r, {sendSite: false, note: 'GHL'});
    const b = f.calls[0].body;
    assert.equal(b.event, 'email.password_reset'); assert.equal(b.to_email, 'jane@example.com'); assert.equal(b.first_name, 'Jane');
    assert.equal(b.email_subject, rendered.subject); assert.equal(b.action_url, 'https://workspacejunction.com/reset-password/?t=abc'); assert.equal(b.link_expires, '30 minutes');
    assert.match(b.email_html, /\/email\/logo-white\.png/); assert.doesNotMatch(b.email_html, /cid:/);
  } finally { f.restore(); }
});

test('GoHighLevel mode falls back to the website when GoHighLevel fails or no webhook exists', async () => {
  const f = stubFetch(500);
  try {
    const db = fakeDb({purchase_receipt: 'ghl'});
    assert.deepEqual(await routeOutboxEmail(db, row('purchase_receipt'), rendered), {sendSite: true, note: 'SITE_NO_GHL_WEBHOOK'});
    await addHook(db, 'email.purchase_receipt');
    assert.deepEqual(await routeOutboxEmail(db, row('purchase_receipt'), rendered), {sendSite: true, note: 'SITE_FALLBACK'});
  } finally { f.restore(); }
});

test('both mode sends through GoHighLevel and the website; staff and unknown mail stay on the website', async () => {
  const db = fakeDb({booking_reminder: 'both'}); const f = stubFetch();
  try {
    await addHook(db, 'email.booking_reminder');
    assert.deepEqual(await routeOutboxEmail(db, row('booking_reminder'), rendered), {sendSite: true, note: 'GHL_AND_SITE'});
    assert.deepEqual(await routeOutboxEmail(db, row('support_request'), rendered), {sendSite: true, note: 'SITE'});
  } finally { f.restore(); }
});

test('email data: money in dollars, invoice fields, item list, no secrets copied from the payload', async () => {
  const d = await emailData(fakeDb(), row('purchase_receipt', {name: 'Jane Doe', orderId: 'o1', currency: 'usd', dueNowAmount: 19900, recurringAmount: 9900, recurringDescription: 'every month', items: [{description: 'Virtual Office', quantity: 1}, {description: 'Mail scan', quantity: 2}]}), rendered);
  assert.equal(d.amount, 199); assert.equal(d.recurring_amount, 99); assert.equal(d.currency, 'USD'); assert.equal(d.order_id, 'o1'); assert.equal(d.recurring_interval, 'every month');
  assert.deepEqual(d.item_list, ['Virtual Office', 'Mail scan x2']); assert.equal(d.phone, '+16305550100');
  const i = await emailData(fakeDb(), row('invoice_reminder', {number: 'WSJ-7', amountDue: 5000, currency: 'usd', hostedUrl: 'https://invoice.stripe.com/i/x', pdfUrl: 'https://pay.stripe.com/x/pdf', stage: 'overdue', daysUntilDue: -3, dueDate: 'January 5, 2027'}), {subject: 's', text: 't'});
  assert.equal(i.invoice_number, 'WSJ-7'); assert.equal(i.amount_due, 50); assert.equal(i.invoice_url, 'https://invoice.stripe.com/i/x'); assert.equal(i.action_url, 'https://invoice.stripe.com/i/x'); assert.equal(i.reminder_stage, 'overdue'); assert.equal(i.days_until_due, -3);
  assert.equal((await emailData(fakeDb(), row('newsletter_confirm', {confirmUrl: 'https://workspacejunction.com/newsletter/confirm/?t=x'}), {subject: 's', text: 'Confirm my subscription: https://workspacejunction.com/newsletter/confirm/?t=x'})).confirm_url, undefined);
  assert.match(emailHtml('Hi', 'Hello'), /<html/i);
});

test('new email texts render: inquiry acknowledgement keeps its wording, invoice emails carry the pay link', async () => {
  const db = {} as any;
  const ack = await renderMail(db, {customerId: null, template: 'inquiry_received', payload: {name: 'Jane', service: 'Virtual Office'}});
  assert.equal(ack.subject, 'We received your message'); assert.match(ack.text, /^Hello Jane,\n\nThank you for contacting Workspace Junction\. Our team has your message about Virtual Office and will reply within 1-2 business days\./);
  const due = await renderMail(db, {customerId: null, template: 'invoice_due', payload: {name: 'Jane', number: 'WSJ-7', amountDue: 5000, currency: 'usd', dueDate: 'January 5, 2027', hostedUrl: 'https://invoice.stripe.com/i/x'}});
  assert.match(due.subject, /WSJ-7/); assert.match(due.text, /\$50\.00/); assert.match(due.text, /https:\/\/invoice\.stripe\.com\/i\/x/);
  for (const stage of ['before_due', 'due_today', 'overdue']) {
    const r = await renderMail(db, {customerId: null, template: 'invoice_reminder', payload: {number: 'WSJ-7', amountDue: 5000, currency: 'usd', dueDate: 'January 5, 2027', hostedUrl: 'https://invoice.stripe.com/i/x', stage}});
    assert.match(r.text, /https:\/\/invoice\.stripe\.com\/i\/x/); assert.match(r.subject, /WSJ-7/);
  }
});

test('the full email reaches GoHighLevel: long HTML is never truncated and keeps its links', async () => {
  const db = fakeDb({account_setup: 'ghl'}); const f = stubFetch();
  try {
    await addHook(db, 'email.account_setup');
    const long = {subject: 'Set up your Workspace Junction account', text: 'Hello Jane,\n\n' + 'Lorem ipsum dolor sit amet. '.repeat(150) + '\n\nhttps://workspacejunction.com/activate/#token=abc\n\nWorkspace Junction'};
    await routeOutboxEmail(db, row('account_setup'), long);
    const b = f.calls[0].body;
    assert.ok(b.email_html.length > 5000); assert.match(b.email_html, /activate\/#token=abc/); assert.match(b.email_html, /<\/html>\s*$/i);
    assert.equal(b.email_text, long.text);
  } finally { f.restore(); }
});
