import {test, beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import {CRM_EVENTS, CrmWebhookWorker, crmMatches, crmWebhooks, emitCrmWebhook, resetCrmCache, sampleCrmPayload, setCrmResolver, shapeBody, splitName, validateWebhook, envelope, type CrmEvent} from '../src/crm-webhooks';
import {CRM_FIELD_INFO} from '../src/crm-events';

function fakeDb() {
  const rows = new Map<string, any>();
  const key = (kind: string, slug: string) => kind + '|' + slug;
  const match = (r: any, where: any = {}) => (!where.kind || r.kind === where.kind) && (where.enabled === undefined || r.enabled === where.enabled) && (!where.createdAt?.gte || r.createdAt >= where.createdAt.gte) && (!where.createdAt?.lt || r.createdAt < where.createdAt.lt);
  return {
    rows,
    content: {
      create: async ({data}: any) => { const k = key(data.kind, data.slug); if (rows.has(k)) { const e: any = new Error('dup'); e.code = 'P2002'; throw e; } const row = {enabled: true, ...data, id: k, createdAt: new Date()}; rows.set(k, row); return row; },
      update: async ({where, data}: any) => { const row = rows.get(key(where.kind_slug.kind, where.kind_slug.slug)); if (!row) throw new Error('missing'); Object.assign(row, data); return row; },
      upsert: async ({where, create, update}: any) => { const k = key(where.kind_slug.kind, where.kind_slug.slug); const row = rows.get(k); if (row) { Object.assign(row, update); return row; } const n = {enabled: true, ...create, id: k, createdAt: new Date()}; rows.set(k, n); return n; },
      findUnique: async ({where}: any) => rows.get(key(where.kind_slug.kind, where.kind_slug.slug)) ?? null,
      findMany: async ({where}: any = {}) => [...rows.values()].filter(r => match(r, where)),
      delete: async ({where}: any) => { const k = key(where.kind_slug.kind, where.kind_slug.slug); const r = rows.get(k); rows.delete(k); return r; },
      deleteMany: async ({where}: any) => { let count = 0; for (const [k, r] of rows) if (match(r, where)) { rows.delete(k); count++; } return {count}; },
    },
  } as any;
}
const settle = () => new Promise(r => setTimeout(r, 30));
const deliveries = (db: any) => [...db.rows.values()].filter((r: any) => r.kind === 'private-crm-webhook');
function stubFetch() {
  const calls: any[] = []; const original = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: any) => { calls.push({url, method: init.method, headers: init.headers, body: JSON.parse(init.body)}); return new Response('{}', {status: 200}); }) as any;
  return {calls, restore: () => { globalThis.fetch = original; }};
}
async function addHook(db: any, input: Record<string, unknown>) {
  const data = validateWebhook({name: 'Hook', method: 'POST', ...input}, null);
  const hook = {...data, id: 'wh-' + Math.random().toString(36).slice(2, 10), builtIn: null, createdAt: '', updatedAt: '', updatedBy: null};
  await db.content.upsert({where: {kind_slug: {kind: 'private-crm-webhook-endpoint', slug: hook.id}}, create: {kind: 'private-crm-webhook-endpoint', slug: hook.id, title: hook.name, status: 'DRAFT', content: hook}, update: {content: hook}});
  resetCrmCache();
  return hook;
}

beforeEach(() => { resetCrmCache(); setCrmResolver(async () => ['93.184.216.34']); for (const e of Object.values(CRM_EVENTS)) delete process.env[e.env]; });

test('no webhooks: nothing is built, stored or sent', async () => {
  const db = fakeDb(); let built = false;
  await emitCrmWebhook(db, 'payment.succeeded', 'order:1', () => { built = true; return {email: 'a@b.co'}; });
  assert.equal(built, false); assert.equal(deliveries(db).length, 0);
});

test('original env URLs are imported once as editable webhooks', async () => {
  process.env.CRM_WEBHOOK_INQUIRY_SUBMITTED = 'https://services.leadconnectorhq.com/hooks/x/webhook-trigger/y';
  const db = fakeDb();
  const hooks = await crmWebhooks(db, true);
  assert.equal(hooks.length, 1); assert.equal(hooks[0].event, 'inquiry.submitted'); assert.equal(hooks[0].builtIn, 'inquiry.submitted'); assert.match(hooks[0].name, /Contact Form Inquiry/);
  await db.content.delete({where: {kind_slug: {kind: 'private-crm-webhook-endpoint', slug: hooks[0].id}}});
  resetCrmCache();
  assert.equal((await crmWebhooks(db, true)).length, 0, 'a deleted seeded webhook does not come back');
});

test('sends once per dedupe key with method, headers and a flat payload', async () => {
  const db = fakeDb(); const f = stubFetch();
  try {
    await addHook(db, {event: 'inquiry.submitted', url: 'https://hooks.example.com/in', method: 'PUT', headers: [{key: 'Authorization', value: 'Bearer abc', secret: true}]});
    await emitCrmWebhook(db, 'inquiry.submitted', 'inquiry:1', () => ({email: 'Jane@Example.com', full_name: 'Jane Doe', ...splitName('Jane Doe'), phone: null}));
    await emitCrmWebhook(db, 'inquiry.submitted', 'inquiry:1', () => ({email: 'jane@example.com'}));
    await settle();
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0].method, 'PUT'); assert.equal(f.calls[0].headers.Authorization, 'Bearer abc');
    assert.equal(f.calls[0].body.event, 'inquiry.submitted'); assert.equal(f.calls[0].body.first_name, 'Jane'); assert.equal(f.calls[0].body.phone, '');
    assert.equal(deliveries(db)[0].content.status, 'DELIVERED');
  } finally { f.restore(); }
});

test('several webhooks on one event, "every event" webhooks, disabled ones and conditions', async () => {
  const db = fakeDb(); const f = stubFetch();
  try {
    await addHook(db, {event: 'payment.succeeded', url: 'https://a.example.com/1'});
    await addHook(db, {event: '*', url: 'https://b.example.com/2'});
    await addHook(db, {event: 'payment.succeeded', url: 'https://c.example.com/3', enabled: false});
    await addHook(db, {event: 'payment.succeeded', url: 'https://d.example.com/4', filters: [{field: 'amount', op: 'gt', value: '500'}]});
    await emitCrmWebhook(db, 'payment.succeeded', 'order:7', () => ({email: 'a@b.co', amount: 199}));
    await emitCrmWebhook(db, 'inquiry.submitted', 'inquiry:7', () => ({email: 'a@b.co'}));
    await settle();
    assert.deepEqual(f.calls.map(c => new URL(c.url).host).sort(), ['a.example.com', 'b.example.com', 'b.example.com']);
  } finally { f.restore(); }
});

test('field selection, renames and custom values shape the payload', () => {
  const v = validateWebhook({name: 'X', event: 'payment.succeeded', url: 'https://x.example.com', fieldMode: 'selected', fields: ['email', 'amount', 'first_name'], rename: {amount: 'deal_value', email: 'contact.email'}, custom: [{key: 'pipeline', source: 'static', value: 'Website'}, {key: 'biz', source: 'site:site.name'}, {key: 'plan', source: 'field:items'}]}, null);
  const body = shapeBody(v, envelope('payment.succeeded', 'id', sampleCrmPayload('payment.succeeded')) as any);
  assert.deepEqual(Object.keys(body).sort(), ['biz', 'contact.email', 'deal_value', 'first_name', 'pipeline', 'plan', 'test']);
  assert.equal(body.deal_value, 199); assert.equal(body.pipeline, 'Website'); assert.equal(body.biz, 'Workspace Junction'); assert.equal(body.plan, 'Virtual Office Plus');
});

test('validation rejects unsafe or ambiguous webhooks with readable messages', () => {
  const ok = {name: 'X', event: 'payment.succeeded', url: 'https://x.example.com/h'};
  assert.throws(() => validateWebhook({...ok, url: 'http://x.example.com'}, null), /https/);
  assert.throws(() => validateWebhook({...ok, url: 'https://127.0.0.1/h'}, null), /Private/);
  assert.throws(() => validateWebhook({...ok, url: 'https://localhost/h'}, null), /Private/);
  assert.throws(() => validateWebhook({...ok, url: 'https://user:pw@x.example.com'}, null), /header/);
  assert.throws(() => validateWebhook({...ok, event: 'nope'}, null), /event/);
  assert.throws(() => validateWebhook({...ok, name: ''}, null), /name/);
  assert.throws(() => validateWebhook({...ok, headers: [{key: 'Host', value: 'x'}]}, null), /automatically/);
  assert.throws(() => validateWebhook({...ok, headers: [{key: 'X-A', value: 'a\nb'}]}, null), /line breaks/);
  assert.throws(() => validateWebhook({...ok, rename: {amount: 'email'}}, null), /Two fields/);
  assert.throws(() => validateWebhook({...ok, custom: [{key: 'email', source: 'static'}]}, null), /already sent/);
  assert.throws(() => validateWebhook({...ok, custom: [{key: 'x', source: 'field:message'}]}, null), /choose a value/);
  assert.throws(() => validateWebhook({...ok, filters: [{field: 'amount', op: 'gt', value: 'abc'}]}, null), /number/);
  assert.throws(() => validateWebhook({...ok, fieldMode: 'selected', fields: []}, null), /at least one/);
  const existing = {...validateWebhook({...ok, headers: [{key: 'X-Key', value: 'secret-1', secret: true}]}, null), id: 'a', builtIn: null, createdAt: '', updatedAt: '', updatedBy: null};
  assert.equal(validateWebhook({...ok, headers: [{key: 'X-Key', value: '__KEEP__', secret: true}]}, existing).headers[0].value, 'secret-1');
});

test('conditions: all / any and every operator', () => {
  const base = {amount: 199, service_type: 'virtual-office', coupon_code: '', items: ['Virtual Office Plus']};
  const m = (filters: any[], filterMatch: 'all' | 'any' = 'all') => crmMatches({filters, filterMatch}, base);
  assert.equal(m([{field: 'amount', op: 'gt', value: '100'}, {field: 'service_type', op: 'equals', value: 'Virtual-Office'}]), true);
  assert.equal(m([{field: 'amount', op: 'lt', value: '100'}, {field: 'coupon_code', op: 'empty', value: ''}], 'any'), true);
  assert.equal(m([{field: 'amount', op: 'lt', value: '100'}, {field: 'coupon_code', op: 'not_empty', value: ''}], 'any'), false);
  assert.equal(m([{field: 'items', op: 'contains', value: 'office'}, {field: 'service_type', op: 'not_contains', value: 'podcast'}, {field: 'service_type', op: 'not_equals', value: 'x'}]), true);
});

test('404 is permanent; a 422 billing hiccup is retried by the worker', async () => {
  const db = fakeDb(); let status = 422, n = 0; const original = globalThis.fetch;
  globalThis.fetch = (async () => { n++; return new Response('', {status}); }) as any;
  try {
    await addHook(db, {event: 'payment.failed', url: 'https://hooks.example.com/pf'});
    await emitCrmWebhook(db, 'payment.failed', 'invoice:1', () => ({email: 'a@b.co'}));
    await settle();
    const row = deliveries(db)[0];
    assert.equal(row.enabled, true); assert.equal(row.content.status, 'RETRYING');
    status = 404;
    await new CrmWebhookWorker(db).sweep(Date.now() + 10 * 60000);
    assert.equal(n, 2); assert.equal(row.content.status, 'DEAD'); assert.equal(row.content.httpStatus, 404);
  } finally { globalThis.fetch = original; }
});

test('a host that resolves to a private address is never called', async () => {
  const db = fakeDb(); const f = stubFetch();
  try {
    setCrmResolver(async () => ['10.0.0.5']);
    await addHook(db, {event: 'refund.issued', url: 'https://sneaky.example.com/x'});
    await emitCrmWebhook(db, 'refund.issued', 'refund:1', () => ({email: 'a@b.co'}));
    await settle();
    assert.equal(f.calls.length, 0); assert.equal(deliveries(db)[0].content.lastError, 'BLOCKED_ADDRESS'); assert.equal(deliveries(db)[0].content.status, 'DEAD');
  } finally { f.restore(); }
});

test('a broken store never throws into the caller', async () => {
  await emitCrmWebhook({content: {findUnique: async () => { throw new Error('db down'); }}} as any, 'account.created', 'customer:1', () => ({email: 'a@b.co'}));
  await emitCrmWebhook({} as any, 'account.created', 'customer:2', () => { throw new Error('builder failed'); });
});

test('every event has a sample payload and every field is described', () => {
  for (const event of Object.keys(CRM_EVENTS) as CrmEvent[]) {
    const sample = sampleCrmPayload(event);
    assert.equal(sample.test, true); assert.ok(sample.email); assert.ok(sample.first_name);
    for (const k of Object.keys(envelope(event, 'x', sample))) assert.ok(k === 'test' || CRM_FIELD_INFO[k], event + ': ' + k + ' has no description');
  }
});

test('delivered webhooks are never sent again by the retry worker', async () => {
  const db = fakeDb(); const f = stubFetch();
  try {
    await addHook(db, {event: 'payment.succeeded', url: 'https://a.example.com/1'});
    await emitCrmWebhook(db, 'payment.succeeded', 'order:42', () => ({email: 'a@b.co'}));
    await settle();
    assert.equal(f.calls.length, 1);
    const worker = new CrmWebhookWorker(db);
    for (const h of [0.5, 2, 6, 12, 30]) await worker.sweep(Date.now() + h * 3600000);
    assert.equal(f.calls.length, 1);
  } finally { f.restore(); }
});
