import {test} from 'node:test';
import assert from 'node:assert/strict';
import {bookingFields, sampleCrmPayload, dayText} from '../src/crm-webhooks';
import {validateDeskStart, deskWindow} from '../src/desk-start';
import {CRM_FIELD_INFO} from '../src/crm-events';

const db = (rows: any[] = [], minutes: number | null = null) => ({
  coworkingDay: {findMany: async () => rows},
  catalogPlan: {findUnique: async () => (minutes ? {durationMinutes: minutes} : null)},
  $queryRaw: async () => [],
}) as any;
const d = (s: string) => new Date(s + 'T00:00:00Z');

test('coworking: live days (after moves) with window, readable text and next day', async () => {
  const f = await bookingFields(db([{day: d('2030-01-07'), windowStart: d('2030-01-07'), windowEnd: d('2030-02-05')}, {day: d('2030-01-09'), windowStart: d('2030-01-07'), windowEnd: d('2030-02-05')}]), {id: 'o1', metadata: {}, items: [{description: 'Coworking Silver', quantity: 1, metadata: {slug: 'coworking-silver', serviceType: 'coworking'}}]});
  assert.deepEqual(f.coworking_days, ['2030-01-07', '2030-01-09']); assert.equal(f.coworking_days_count, 2);
  assert.equal(f.coworking_window_end, '2030-02-05'); assert.equal(f.coworking_next_day, '2030-01-07');
  assert.match(String(f.coworking_days_text), /Mon, Jan 7, 2030; Wed, Jan 9, 2030/);
  assert.deepEqual(f.booking_types, ['coworking_days']); assert.deepEqual(f.service_types, ['coworking']);
});

test('dedicated desk: start and end date from the order', async () => {
  const f = await bookingFields(db(), {id: 'o2', metadata: {deskStart: deskWindow('dedicated-desk-classic', '2030-03-04', 30)}, items: [{description: 'Dedicated Desk Classic', quantity: 1, metadata: {slug: 'dedicated-desk-classic', serviceType: 'dedicated'}}]});
  assert.equal(f.desk_start_date, '2030-03-04'); assert.equal(f.desk_end_date, '2030-04-02'); assert.equal(f.desk_days, 30);
  assert.deepEqual(f.booking_types, ['dedicated_desk']); assert.match(String(f.booking_summary), /Dedicated desk: Mon, Mar 4, 2030 to Tue, Apr 2, 2030/);
});

test('timed booking: start, end and hours (per hour or plan duration)', async () => {
  const hourly = await bookingFields(db(), {id: 'o3', metadata: {schedule: [{planSlug: 'meeting-room', startAt: '2030-05-06T15:00:00.000Z'}]}, items: [{description: 'Meeting room', quantity: 2, metadata: {slug: 'meeting-room', billingUnit: 'PER_HOUR', serviceType: 'meeting-rooms'}}]});
  assert.equal(hourly.booking_hours, 2); assert.equal(hourly.booking_end, '2030-05-06T17:00:00.000Z'); assert.match(String(hourly.booking_start_text), /10:00 AM CDT/);
  const fixed = await bookingFields(db([], 180), {id: 'o4', metadata: {schedule: [{planSlug: 'podcast-3h', startAt: '2030-05-06T15:00:00.000Z'}]}, items: [{description: 'Podcast 3h', quantity: 1, metadata: {slug: 'podcast-3h', serviceType: 'podcast-studio'}}]});
  assert.equal(fixed.booking_hours, 3); assert.deepEqual(fixed.booking_types, ['time_slot']);
  const none = await bookingFields(db(), {id: 'o5', metadata: {}, items: [{description: 'Virtual Office', quantity: 1, metadata: {serviceType: 'virtual-office'}}]});
  assert.deepEqual(none.booking_types, []); assert.equal(none.booking_summary, '');
});

test('desk start date rules: today or later, within 90 days, valid date', async () => {
  const now = new Date('2030-01-10T18:00:00Z');
  assert.equal(await validateDeskStart(db(), '2030-01-10', now), '2030-01-10');
  assert.equal(await validateDeskStart(db(), '2030-04-09', now), '2030-04-09');
  await assert.rejects(validateDeskStart(db(), '2030-01-09', now), /passed/);
  await assert.rejects(validateDeskStart(db(), '2030-04-11', now), /90 days/);
  await assert.rejects(validateDeskStart(db(), '2030-02-30', now), /Choose the date/);
  await assert.rejects(validateDeskStart(db(), undefined, now), /Choose the date/);
});

test('new events have samples and every field is described', () => {
  for (const e of ['booking.confirmed', 'booking.day_changed', 'subscription.auto_renew_changed'] as const) {
    const s = sampleCrmPayload(e);
    for (const k of Object.keys(s)) assert.ok(k === 'test' || CRM_FIELD_INFO[k], e + ': ' + k + ' has no description');
  }
  assert.equal(sampleCrmPayload('subscription.auto_renew_changed').auto_renew, 'off');
  assert.equal(dayText('2030-01-07'), 'Mon, Jan 7, 2030');
});
