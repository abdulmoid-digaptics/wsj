import {test} from 'node:test';
import assert from 'node:assert/strict';
import {CRM_EVENTS, CrmWebhookWorker, crmWebhookUrl, emitCrmWebhook, sampleCrmPayload, splitName, type CrmEvent} from '../src/crm-webhooks';
import {SETTINGS} from '../src/settings-vault';

function fakeDb() {
  const rows = new Map<string, any>();
  return {
    rows,
    content: {
      create: async ({data}: any) => { const k = data.kind + '|' + data.slug; if (rows.has(k)) { const e: any = new Error('dup'); e.code = 'P2002'; throw e; } const row = {...data, createdAt: new Date()}; rows.set(k, row); return row; },
      update: async ({where, data}: any) => { const k = where.kind_slug.kind + '|' + where.kind_slug.slug; const row = rows.get(k); Object.assign(row, data); return row; },
      findMany: async ({where}: any) => [...rows.values()].filter(r => r.kind === where.kind && r.enabled === where.enabled),
    },
  } as any;
}
const settle = () => new Promise(r => setTimeout(r, 30));

test('no URL configured: nothing is built, stored or sent', async () => {
  delete process.env.CRM_WEBHOOK_PAYMENT_SUCCEEDED;
  const db = fakeDb(); let built = false;
  await emitCrmWebhook(db, 'payment.succeeded', 'order:1', () => { built = true; return {email: 'a@b.co'}; });
  assert.equal(built, false); assert.equal(db.rows.size, 0);
});

test('only https URLs count as configured', () => {
  assert.equal(crmWebhookUrl('inquiry.submitted', {CRM_WEBHOOK_INQUIRY_SUBMITTED: 'http://example.com/hook'}), null);
  assert.equal(crmWebhookUrl('inquiry.submitted', {CRM_WEBHOOK_INQUIRY_SUBMITTED: 'not a url'}), null);
  assert.match(crmWebhookUrl('inquiry.submitted', {CRM_WEBHOOK_INQUIRY_SUBMITTED: 'https://services.leadconnectorhq.com/hooks/abc/webhook-trigger/def'})!, /^https:/);
});

test('sends once per dedupe key with a flat payload, and records delivery', async () => {
  process.env.CRM_WEBHOOK_INQUIRY_SUBMITTED = 'https://hooks.example.com/in';
  const calls: any[] = []; const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => { calls.push({url, body: JSON.parse(init.body)}); return new Response('{}', {status: 200}); }) as any;
  try {
    const db = fakeDb();
    await emitCrmWebhook(db, 'inquiry.submitted', 'inquiry:1', () => ({email: 'Jane@Example.com', full_name: 'Jane Doe', ...splitName('Jane Doe'), phone: null}));
    await emitCrmWebhook(db, 'inquiry.submitted', 'inquiry:1', () => ({email: 'jane@example.com'}));
    await settle();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.event, 'inquiry.submitted');
    assert.equal(calls[0].body.first_name, 'Jane'); assert.equal(calls[0].body.last_name, 'Doe');
    assert.equal(calls[0].body.phone, '');
    const row = [...db.rows.values()][0];
    assert.equal(row.content.delivered, true); assert.equal(row.enabled, false);
  } finally { globalThis.fetch = original; delete process.env.CRM_WEBHOOK_INQUIRY_SUBMITTED; }
});

test('a 404 from the CRM is permanent; a 422 billing hiccup is retried by the worker', async () => {
  process.env.CRM_WEBHOOK_PAYMENT_FAILED = 'https://hooks.example.com/pf';
  let status = 422; let n = 0; const original = globalThis.fetch;
  globalThis.fetch = (async () => { n++; return new Response('', {status}); }) as any;
  try {
    const db = fakeDb();
    await emitCrmWebhook(db, 'payment.failed', 'invoice:1', () => ({email: 'a@b.co'}));
    await settle();
    const row = [...db.rows.values()][0];
    assert.equal(row.enabled, true); assert.equal(row.content.status, 'RETRYING');
    status = 404;
    await new CrmWebhookWorker(db).sweep(Date.now() + 10 * 60000);
    assert.equal(n, 2); assert.equal(row.enabled, false); assert.equal(row.content.status, 'DEAD');
  } finally { globalThis.fetch = original; delete process.env.CRM_WEBHOOK_PAYMENT_FAILED; }
});

test('a broken store never throws into the caller', async () => {
  process.env.CRM_WEBHOOK_ACCOUNT_CREATED = 'https://hooks.example.com/ac';
  try {
    await emitCrmWebhook({content: {create: async () => { throw new Error('db down'); }}} as any, 'account.created', 'customer:1', () => ({email: 'a@b.co'}));
    await emitCrmWebhook({} as any, 'account.created', 'customer:2', () => { throw new Error('builder failed'); });
  } finally { delete process.env.CRM_WEBHOOK_ACCOUNT_CREATED; }
});

test('every event has a sample payload with contact fields and a System settings field', () => {
  for (const event of Object.keys(CRM_EVENTS) as CrmEvent[]) {
    const sample = sampleCrmPayload(event);
    assert.equal(sample.test, true); assert.ok(sample.email); assert.ok(sample.first_name);
    assert.ok(SETTINGS.some(s => s.key === CRM_EVENTS[event].env && s.group === 'crm'), event);
  }
});

test('custom values: dropdown sources and fixed text are validated and applied', async () => {
  const {validateCustom, applyCustom, envelope: env, crmEventFields} = await import('../src/crm-webhooks');
  const custom = validateCustom('payment.succeeded', [
    {key: 'deal_value', source: 'field:amount'},
    {key: 'pipeline', source: 'static', value: 'Website sales'},
    {key: 'business', source: 'site:site.name'},
  ]);
  const body = applyCustom(env('payment.succeeded', 'x', sampleCrmPayload('payment.succeeded')), custom);
  assert.equal(body.deal_value, 199); assert.equal(body.pipeline, 'Website sales'); assert.equal(body.business, 'Workspace Junction');
  assert.ok(crmEventFields('payment.succeeded').includes('amount'));
  assert.throws(() => validateCustom('payment.succeeded', [{key: 'email', source: 'static', value: 'x'}]), /already sent/);
  assert.throws(() => validateCustom('payment.succeeded', [{key: 'Bad Key', source: 'static'}]), /lower case/);
  assert.throws(() => validateCustom('inquiry.submitted', [{key: 'x', source: 'field:amount'}]), /choose a value/);
  assert.throws(() => validateCustom('payment.succeeded', [{key: 'a', source: 'static'}, {key: 'a', source: 'static'}]), /twice/);
});

test('a disabled event is not sent; custom values reach the CRM', async () => {
  const mod = await import('../src/crm-webhooks');
  process.env.CRM_WEBHOOK_REFUND_ISSUED = 'https://hooks.example.com/r';
  process.env.CRM_WEBHOOK_INQUIRY_SUBMITTED = 'https://hooks.example.com/i';
  const calls: any[] = []; const original = globalThis.fetch;
  globalThis.fetch = (async (_u: string, init: any) => { calls.push(JSON.parse(init.body)); return new Response('{}', {status: 200}); }) as any;
  try {
    const db = fakeDb(); let built = false;
    const plain = db.content.findMany;
    db.content.findMany = async (q: any) => q.where.kind === 'private-crm-webhook-config'
      ? [{slug: 'refund.issued', content: {enabled: false, custom: []}}, {slug: 'inquiry.submitted', content: {enabled: true, custom: [{key: 'lead_source', source: 'static', value: 'Website'}, {key: 'interest', source: 'field:service'}]}}]
      : plain(q);
    mod.resetCrmConfigCache();
    await emitCrmWebhook(db, 'refund.issued', 'refund:1', () => { built = true; return {email: 'a@b.co'}; });
    assert.equal(built, false);
    await emitCrmWebhook(db, 'inquiry.submitted', 'inquiry:9', () => ({email: 'a@b.co', service: 'Podcast'}));
    await settle();
    assert.equal(calls.length, 1); assert.equal(calls[0].lead_source, 'Website'); assert.equal(calls[0].interest, 'Podcast');
  } finally { globalThis.fetch = original; mod.resetCrmConfigCache(); delete process.env.CRM_WEBHOOK_REFUND_ISSUED; delete process.env.CRM_WEBHOOK_INQUIRY_SUBMITTED; }
});
