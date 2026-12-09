/**
 * Stripe live / test mode switch (Admin → System settings → Payments → Stripe mode).
 *
 * Both key sets are stored side by side:
 *   live:  STRIPE_SECRET_KEY, STRIPE_PUBLISHABLE_KEY, STRIPE_WEBHOOK_SECRET
 *   test:  STRIPE_TEST_SECRET_KEY, STRIPE_TEST_PUBLISHABLE_KEY, STRIPE_TEST_WEBHOOK_SECRET
 * STRIPE_MODE (live | test) chooses which set the site uses. Saving it restarts the API.
 *
 * In test mode the API also:
 *   - uses the separate test database (DATABASE_URL_TEST, server-only), so test orders, customers
 *     and Stripe test IDs never touch live data;
 *   - switches Kisi door access off (KISI_ENABLED / KISI_LIVE_WRITES = false), so a test purchase
 *     can never open a real door.
 * If test mode is requested but anything it needs is missing, the site stays LIVE and System
 * settings shows why. Live keys are never overwritten.
 */
import {Controller, Get, Header} from '@nestjs/common';
import {Throttle} from '@nestjs/throttler';

export type StripeMode = 'live' | 'test';
const ACTIVE = 'WSJ_STRIPE_MODE_ACTIVE';
const ERROR = 'WSJ_STRIPE_MODE_ERROR';

/** What test mode needs, by setting key. Empty array = ready. */
export function testModeMissing(env: Record<string, string | undefined> = process.env): string[] {
  const missing: string[] = [];
  if (!/^(sk|rk)_test_/.test(env.STRIPE_TEST_SECRET_KEY?.trim() ?? '')) missing.push('STRIPE_TEST_SECRET_KEY');
  if (!/^pk_test_/.test(env.STRIPE_TEST_PUBLISHABLE_KEY?.trim() ?? '')) missing.push('STRIPE_TEST_PUBLISHABLE_KEY');
  if (!/^whsec_/.test(env.STRIPE_TEST_WEBHOOK_SECRET?.trim() ?? '')) missing.push('STRIPE_TEST_WEBHOOK_SECRET');
  const testDb = (env.DATABASE_URL_TEST ?? '').trim();
  if (!testDb) missing.push('DATABASE_URL_TEST');
  else if (testDb === (env.DATABASE_URL_LIVE ?? env.DATABASE_URL ?? '').trim()) missing.push('DATABASE_URL_TEST (must be a different database from live)');
  return missing;
}

/** Called once at boot, after the settings vault is applied and before anything reads the database. */
export function applyStripeMode(env: NodeJS.ProcessEnv = process.env) {
  delete env[ACTIVE]; delete env[ERROR];
  if ((env.STRIPE_MODE ?? '').trim().toLowerCase() !== 'test') { env[ACTIVE] = 'live'; return; }
  const missing = testModeMissing(env);
  if (missing.length) {
    env[ACTIVE] = 'live';
    env[ERROR] = 'Test mode is switched on but cannot start, so the site is running LIVE. Missing: ' + missing.join(', ') + '.';
    console.error('[stripe-mode] ' + env[ERROR]);
    return;
  }
  env.DATABASE_URL_LIVE = env.DATABASE_URL;
  env.DATABASE_URL = env.DATABASE_URL_TEST;
  env.KISI_ENABLED = 'false';
  env.KISI_LIVE_WRITES = 'false';
  env[ACTIVE] = 'test';
  console.warn('[stripe-mode] TEST MODE: Stripe test keys, test database, Kisi door access off.');
}

export const stripeMode = (env: Record<string, string | undefined> = process.env): StripeMode => env[ACTIVE] === 'test' ? 'test' : 'live';
export const stripeModeError = (env: Record<string, string | undefined> = process.env) => env[ERROR] ?? null;
const pick = (live: string, test: string) => (stripeMode() === 'test' ? process.env[test] : process.env[live])?.trim() || '';
export const stripeSecretKey = () => pick('STRIPE_SECRET_KEY', 'STRIPE_TEST_SECRET_KEY');
export const stripePublishableKey = () => pick('STRIPE_PUBLISHABLE_KEY', 'STRIPE_TEST_PUBLISHABLE_KEY');
export const stripeWebhookSecret = () => pick('STRIPE_WEBHOOK_SECRET', 'STRIPE_TEST_WEBHOOK_SECRET');

/** Public: lets the site and admin show a test-mode banner. Reveals nothing but the mode. */
@Controller('public/site-mode')
export class SiteModeController {
  @Get() @Header('Cache-Control', 'no-store') @Throttle({default: {limit: 120, ttl: 60000}})
  get() { return {stripeMode: stripeMode()}; }
}
