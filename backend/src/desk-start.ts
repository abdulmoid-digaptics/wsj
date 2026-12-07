/**
 * Dedicated desk start date.
 *
 * Dedicated desk plans are monthly, so they carry no schedule. The customer picks the day their desk
 * starts at checkout; the reservation runs the plan's durationDays (30) from that day. Before it
 * starts, the customer can move the start date from their account. The date lives on the order
 * (metadata.deskStart) and never uses coworking seats. Every change is recorded and sent to the CRM
 * (booking.day_changed).
 */
import {BadRequestException, Body, ConflictException, Controller, Get, HttpCode, Inject, Injectable, NotFoundException, Param, Post, Req, UseGuards} from '@nestjs/common';
import {Throttle} from '@nestjs/throttler';
import {Db} from './core';
import {CustomerGuard, type CustomerPrincipal} from './account-auth';
import {CardService} from './account-cards';
import {dayConflicts, venueDay} from './day-blocks';
import {DESK_SERVICE} from './catalog-core';
import {dayText, emitBookingChanged} from './crm-webhooks';

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const toDate = (d: string) => new Date(d + 'T00:00:00Z');
const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (d: string, n: number) => iso(new Date(toDate(d).getTime() + n * 86400000));
const isRealDay = (d: string) => DAY.test(d) && iso(toDate(d)) === d;
export const DESK_MAX_AHEAD_DAYS = 90;
export type DeskStart = {planSlug: string; date: string; endDate: string; days: number; history?: Array<{from: string; to: string; at: string; by: string}>};
type Q = Pick<Db, '$queryRaw' | '$executeRaw'> & Partial<Db>;

/** Checks a chosen start date: real, today or later, within 90 days, not a closed day. */
export async function validateDeskStart(db: Q, raw: unknown, now = new Date()): Promise<string> {
  const date = typeof raw === 'string' ? raw.trim() : '';
  if (!isRealDay(date)) throw new BadRequestException('Choose the date your dedicated desk starts.');
  const today = venueDay(now);
  if (date < today) throw new BadRequestException(dayText(date) + ' has already passed. Choose a start date from today on.');
  if (date > addDays(today, DESK_MAX_AHEAD_DAYS)) throw new BadRequestException('Choose a start date within the next ' + DESK_MAX_AHEAD_DAYS + ' days.');
  const conflicts = await dayConflicts(db as never, DESK_SERVICE, [date]);
  if (conflicts.length) throw new BadRequestException(dayText(date) + ': ' + conflicts[0].reason + ' Please choose another start date.');
  return date;
}
export const deskWindow = (planSlug: string, date: string, days: number): DeskStart => ({planSlug, date, endDate: addDays(date, Math.max(1, days) - 1), days: Math.max(1, days)});

type Req = {customer: CustomerPrincipal};

@Injectable()
export class DeskStartService {
  constructor(@Inject(Db) private readonly db: Db, @Inject(CardService) private readonly cards: CardService) {}

  private async orders(accountId: string) {
    const ids = await this.cards.ownedIds(accountId);
    const rows = await this.db.order.findMany({where: {customerId: {in: ids}, status: {in: ['PAID', 'PARTIALLY_PAID']}}, orderBy: {createdAt: 'desc'}, take: 100, select: {id: true, customerId: true, metadata: true, items: {select: {description: true, metadata: true}}}});
    return rows.filter(r => (r.metadata as {deskStart?: DeskStart} | null)?.deskStart?.date);
  }

  /** The customer's dedicated desks with their dates and whether the start can still move. */
  async forCustomer(accountId: string, now = new Date()) {
    const today = venueDay(now);
    return {maxAheadDays: DESK_MAX_AHEAD_DAYS, today, desks: (await this.orders(accountId)).map(o => {
      const d = (o.metadata as {deskStart: DeskStart}).deskStart;
      const item = o.items.find(i => (i.metadata as {slug?: string} | null)?.slug === d.planSlug) ?? o.items[0];
      const status = d.date > today ? 'UPCOMING' : d.endDate >= today ? 'ACTIVE' : 'ENDED';
      return {orderId: o.id, planName: item?.description ?? 'Dedicated desk', startDate: d.date, endDate: d.endDate, days: d.days, status, canChange: d.date > today, minDate: today, maxDate: addDays(today, DESK_MAX_AHEAD_DAYS), changes: (d.history ?? []).length};
    })};
  }

  /** Move a start date that has not begun yet. */
  async change(accountId: string, orderId: string, rawDate: string, now = new Date()) {
    const order = (await this.orders(accountId)).find(o => o.id === orderId);
    if (!order) throw new NotFoundException('Dedicated desk booking not found');
    const current = (order.metadata as {deskStart: DeskStart}).deskStart;
    if (current.date <= venueDay(now)) throw new ConflictException('This desk has already started, so the start date cannot be changed online. Please contact support.');
    const date = await validateDeskStart(this.db, rawDate, now);
    if (date === current.date) throw new BadRequestException('That is already your start date.');
    const next: DeskStart = {...deskWindow(current.planSlug, date, current.days), history: [...(current.history ?? []), {from: current.date, to: date, at: now.toISOString(), by: 'customer'}].slice(-20)};
    /* Compare-and-set on the old date so two quick changes cannot both apply. */
    const fresh = await this.db.order.findUnique({where: {id: orderId}, select: {metadata: true}});
    if ((fresh?.metadata as {deskStart?: DeskStart} | null)?.deskStart?.date !== current.date) throw new ConflictException('The start date was just changed. Refresh to see the current date.');
    await this.db.order.update({where: {id: orderId}, data: {metadata: {...((fresh?.metadata ?? {}) as object), deskStart: next} as object}});
    await this.db.billingEvent.create({data: {orderId, customerId: order.customerId, actorType: 'CUSTOMER', actorId: accountId, action: 'DESK_START_CHANGED', data: {from: current.date, to: date}}});
    await emitBookingChanged(this.db, orderId, {type: 'desk_start_date', from: current.date, to: date, by: 'customer', ref: orderId + ':' + current.date + '>' + date + ':' + now.getTime()});
    return {from: current.date, to: date, startDate: next.date, endDate: next.endDate};
  }
}

@Controller('account/desk-bookings') @UseGuards(CustomerGuard)
export class AccountDeskStartController {
  constructor(@Inject(DeskStartService) private readonly svc: DeskStartService) {}
  @Get() @Throttle({default: {limit: 120, ttl: 60000}})
  list(@Req() req: Req) { return this.svc.forCustomer(req.customer.id); }
  @Post(':orderId/start') @HttpCode(200) @Throttle({default: {limit: 10, ttl: 60000}})
  change(@Req() req: Req, @Param('orderId') orderId: string, @Body() body: {date?: string}) { return this.svc.change(req.customer.id, orderId, String(body?.date ?? '')); }
}
