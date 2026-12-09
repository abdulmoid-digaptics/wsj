import {test} from 'node:test';
import assert from 'node:assert/strict';
import {applyStripeMode, stripeMode, stripeModeError, testModeMissing} from '../src/stripe-mode';
import {crossCheck, normaliseSetting} from '../src/settings-vault';

const base = () => ({
  DATABASE_URL: 'postgres://u:p@db/wsj', DATABASE_URL_TEST: 'postgres://u:p@db/wsj_test',
  STRIPE_SECRET_KEY: 'sk_live_' + 'a'.repeat(24), STRIPE_PUBLISHABLE_KEY: 'pk_live_' + 'a'.repeat(24), STRIPE_WEBHOOK_SECRET: 'whsec_' + 'a'.repeat(24),
  STRIPE_TEST_SECRET_KEY: 'sk_test_' + 'b'.repeat(24), STRIPE_TEST_PUBLISHABLE_KEY: 'pk_test_' + 'b'.repeat(24), STRIPE_TEST_WEBHOOK_SECRET: 'whsec_' + 'b'.repeat(24),
  KISI_ENABLED: 'true', KISI_LIVE_WRITES: 'true', KISI_API_KEY: 'kisi_key_1234567890abcd', FRONTEND_URL: 'https://workspacejunction.com',
} as Record<string, string | undefined>);

test('live mode (default) changes nothing', () => {
  const env = base();
  applyStripeMode(env as NodeJS.ProcessEnv);
  assert.equal(stripeMode(env), 'live'); assert.equal(env.DATABASE_URL, 'postgres://u:p@db/wsj'); assert.equal(env.KISI_LIVE_WRITES, 'true');
});

test('test mode: test database, Kisi off, live keys untouched', () => {
  const env = {...base(), STRIPE_MODE: 'test'};
  applyStripeMode(env as NodeJS.ProcessEnv);
  assert.equal(stripeMode(env), 'test');
  assert.equal(env.DATABASE_URL, 'postgres://u:p@db/wsj_test'); assert.equal(env.DATABASE_URL_LIVE, 'postgres://u:p@db/wsj');
  assert.equal(env.KISI_ENABLED, 'false'); assert.equal(env.KISI_LIVE_WRITES, 'false');
  assert.match(env.STRIPE_SECRET_KEY!, /^sk_live_/, 'live key stays in its own field');
});

test('test mode with something missing stays LIVE and explains why', () => {
  const env = {...base(), STRIPE_MODE: 'test', STRIPE_TEST_WEBHOOK_SECRET: undefined, DATABASE_URL_TEST: undefined};
  applyStripeMode(env as NodeJS.ProcessEnv);
  assert.equal(stripeMode(env), 'live'); assert.equal(env.DATABASE_URL, 'postgres://u:p@db/wsj'); assert.equal(env.KISI_LIVE_WRITES, 'true');
  assert.match(stripeModeError(env)!, /STRIPE_TEST_WEBHOOK_SECRET.*DATABASE_URL_TEST/);
});

test('the test database must differ from live, and test keys must really be test keys', () => {
  assert.deepEqual(testModeMissing({...base(), DATABASE_URL_TEST: 'postgres://u:p@db/wsj'}), ['DATABASE_URL_TEST (must be a different database from live)']);
  assert.ok(testModeMissing({...base(), STRIPE_TEST_SECRET_KEY: 'sk_live_' + 'x'.repeat(24)}).includes('STRIPE_TEST_SECRET_KEY'));
  assert.throws(() => normaliseSetting('STRIPE_TEST_SECRET_KEY', 'sk_live_' + 'x'.repeat(24)), /sk_test_/);
  assert.throws(() => normaliseSetting('STRIPE_MODE', 'maybe'), /live or test/);
  assert.equal(normaliseSetting('STRIPE_MODE', 'test'), 'test');
});

test('once test keys have their own fields, the live fields must hold live keys', () => {
  assert.throws(() => crossCheck({...base(), STRIPE_SECRET_KEY: 'sk_test_' + 'c'.repeat(24), STRIPE_PUBLISHABLE_KEY: 'pk_test_' + 'c'.repeat(24)}), /live key/);
  crossCheck(base());
});
