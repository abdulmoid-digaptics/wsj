import {test} from 'node:test';
import assert from 'node:assert/strict';
import {BillingService} from '../src/billing';
import {resetCrmCache, setCrmResolver, validateWebhook} from '../src/crm-webhooks';

function fakeDb() {
  const rows = new Map<string, any>();
  const key = (k: string, s: string) => k + '|' + s;
  const sub = {id: 'sub1', customerId: 'c1', orderId: 'o1', stripeStatus: 'past_due', accessStatus: 'PAST_DUE', interval: 'MONTH', unitAmount: 19900, quantity: 1, currency: 'usd', currentPeriodEnd: new Date('2030-02-01T00:00:00Z'), graceEndsAt: new Date('2030-01-08T00:00:00Z'), latestInvoiceUrl: 'https://invoice.stripe.com/i/x', cancelAtPeriodEnd: false, cancelAt: null, metadata: {}, plan: {name: 'Virtual Office Plus', serviceType: 'virtual-office'}, customer: {id: 'c1', email: 'jane@example.com', name: 'Jane Doe', phone: null, company: null, accountStatus: 'ACTIVE', marketingOptIn: false}};
  return {
    rows,
    subscription: {findUnique: async () => sub, findFirst: async () => sub},
    content: {
      create: async ({data}: any) => { const k = key(data.kind, data.slug); if (rows.has(k)) { const e: any = new Error('dup'); e.code = 'P2002'; throw e; } rows.set(k, {...data, createdAt: new Date()}); },
      update: async ({where, data}: any) => Object.assign(rows.get(key(where.kind_slug.kind, where.kind_slug.slug)), data),
      upsert: async ({where, create}: any) => { const k = key(where.kind_slug.kind, where.kind_slug.slug); if (!rows.has(k)) rows.set(k, {...create, createdAt: new Date()}); return rows.get(k); },
      findUnique: async ({where}: any) => rows.get(key(where.kind_slug.kind, where.kind_slug.slug)) ?? null,
      findMany: async ({where}: any = {}) => [...rows.values()].filter(r => !where.kind || r.kind === where.kind),
    },
  } as any;
}

test('access changes send one webhook per transition with reason and grace details', async () => {
  resetCrmCache(); setCrmResolver(async () => ['93.184.216.34']);
  const db = fakeDb();
  const hook = {...validateWebhook({name: 'Access', event: 'subscription.access_changed', url: 'https://hooks.example.com/a'}, null), id: 'wh-a', builtIn: null, createdAt: '', updatedAt: '', updatedBy: null};
  db.rows.set('private-crm-webhook-seed|v1', {kind: 'private-crm-webhook-seed', slug: 'v1', content: {}});
  db.rows.set('private-crm-webhook-endpoint|wh-a', {kind: 'private-crm-webhook-endpoint', slug: 'wh-a', content: hook});
  const calls: any[] = []; const original = globalThis.fetch;
  globalThis.fetch = (async (_u: string, init: any) => { calls.push(JSON.parse(init.body)); return new Response('{}', {status: 200}); }) as any;
  try {
    const billing = new BillingService(db, {} as never);
    await billing.emitAccessChange('sub1', 'ACTIVE', 'PAST_DUE');
    await billing.emitAccessChange('sub1', 'ACTIVE', 'PAST_DUE'); // Stripe retry / second path: same change
    await billing.emitAccessChange('sub1', 'PAST_DUE', 'PAST_DUE'); // no change
    await billing.emitAccessChange('sub1', 'PAST_DUE', 'SUSPENDED', 'grace_period_ended');
    await new Promise(r => setTimeout(r, 40));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].event, 'subscription.access_changed');
    assert.equal(calls[0].access_from, 'ACTIVE'); assert.equal(calls[0].access_to, 'PAST_DUE'); assert.equal(calls[0].access_reason, 'payment_failed');
    assert.equal(calls[0].has_access, true); assert.equal(calls[0].grace_ends_at, '2030-01-08T00:00:00.000Z'); assert.equal(calls[0].email, 'jane@example.com');
    assert.equal(calls[1].access_to, 'SUSPENDED'); assert.equal(calls[1].has_access, false); assert.equal(calls[1].access_reason, 'grace_period_ended');
    assert.deepEqual(await billing.accessFields('o1'), {subscription_id: 'sub1', access_status: 'PAST_DUE', has_access: true, paid_until: '2030-02-01T00:00:00.000Z'});
  } finally { globalThis.fetch = original; resetCrmCache(); }
});
