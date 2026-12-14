/*
 * sales_by_day: the shop's orders that count as sales, summed per day of the order's creation, in the shop's own time.
 * Only sums per day and in all leave here: no order, customer, line or address. The grouping and the sums are pure
 * functions, so they can be tested with any "today".
 *
 * Why the orders and not GET /reports/sales: the legacy report gives no currency and adds orders in every currency
 * together, counts refunded orders and subtracts refunds on the day they were made, and leaves out of its own counts
 * what a plugin adds to its status list. Reading the orders gives the statuses, the currency and the day of each order,
 * so the sums can be told honestly. The page limit is said with `complete`.
 */
import { z } from 'zod/v4';
import type { QueryValue, UpstreamClient } from './client.js';
import { page } from './resources.js';
import { isIsoDate } from './values.js';

/** The longest span sales_by_day reads, in days from fromDate to toDate, both counted. */
export const SALES_MAX_DAYS = 31;
/** The span when the input gives none: the last 7 days, today included. */
export const SALES_DEFAULT_DAYS = 7;
/** Orders per page. */
export const SALES_PER_PAGE = 100;
/** The most pages of orders read in one call; past it the answer says complete: false. */
export const SALES_PAGES = 10;

/**
 * The statuses counted as a sale: paid and being handled (processing) and done (completed). on-hold is not counted:
 * the order waits for a payment that may never come (such as a bank transfer); pending (not paid), cancelled, failed,
 * refunded, trash and checkout-draft are not counted either.
 */
export const SALES_STATUSES = ['processing', 'completed'] as const;

/** The fields read from each order; nothing else is asked for. */
const SALES_FIELDS = 'id,status,currency,total,date_created,date_created_gmt';

/** An order as far as sales_by_day reads it. */
const salesOrder = z.object({
  id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  status: z.string().max(64),
  currency: z.string().max(10).optional(),
  total: z.union([z.string().max(40), z.number()]).optional(),
  date_created: z.string().max(40).nullable().optional(),
  date_created_gmt: z.string().max(40).nullable().optional(),
});
type SalesOrder = z.infer<typeof salesOrder>;

export interface SalesDay {
  date: string;
  amount: number;
  count: number;
}

export interface SalesByDay {
  currency: string | null;
  asOf: string;
  fromDate: string;
  toDate: string;
  complete: boolean;
  notInCurrency: number;
  totals: { amount: number; count: number };
  byDay: SalesDay[];
}

/** The fixed form of the answer (MCP outputSchema). Every object is strict. */
const OUTPUT_DATE = /^\d{4}-\d{2}-\d{2}$/;
const amountOut = z.number().describe("Amount in the answer's currency, rounded to two decimals.");
const countOut = z.number().int().min(0);
export const salesByDayOutputShape = {
  currency: z
    .string()
    .nullable()
    .describe('ISO 4217 code of every sum: the currency most of the orders in the span are in, or null when there are none.'),
  asOf: z.string().regex(OUTPUT_DATE).describe("Today in the shop's time (as its orders show it), or in Denmark (Europe/Copenhagen) when no order shows it."),
  fromDate: z.string().regex(OUTPUT_DATE).describe('The first day counted.'),
  toDate: z.string().regex(OUTPUT_DATE).describe('The last day counted.'),
  complete: z
    .boolean()
    .describe(
      `False when the span has more orders than the server reads in one call (${SALES_PAGES * SALES_PER_PAGE}), or an order could not be read: the sums then cover only the orders read.`,
    ),
  notInCurrency: countOut.describe('Orders in another currency than currency, left out of every sum and count.'),
  totals: z
    .strictObject({
      amount: amountOut.describe('The orders\' totals added up: VAT, shipping and fees included, as WooCommerce shows the total.'),
      count: countOut.describe('The number of orders.'),
    })
    .describe('Every order counted in the span.'),
  byDay: z
    .array(z.strictObject({ date: z.string().regex(OUTPUT_DATE), amount: amountOut, count: countOut }))
    .max(SALES_MAX_DAYS)
    .describe("Every day from fromDate to toDate, oldest first, also days without sales. An order's day is the day it was created, in the shop's time."),
};

/** Whole hundredths, rounded once per order, so every sum adds up whichever way it is grouped. */
const toCents = (value: number): number => Math.round(Number((value * 100).toFixed(6)));
const fromCents = (cents: number): number => (cents === 0 ? 0 : cents / 100);

/** Today in Denmark, YYYY-MM-DD. */
export function todayInDenmark(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Copenhagen', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** A WooCommerce date without a zone (YYYY-MM-DDTHH:MM:SS) as minutes since the epoch, read as if it were UTC. */
function minutesOf(value: unknown): number | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) return undefined;
  const ms = Date.parse(`${value}Z`);
  return Number.isFinite(ms) ? ms / 60_000 : undefined;
}

/** Denmark's offset from UTC in minutes at the given time (60 in winter, 120 in summer). */
export function denmarkOffsetMinutes(at: Date): number {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: 'Europe/Copenhagen',
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
      .formatToParts(at)
      .map(part => [part.type, part.value]),
  );
  const local = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute));
  return Math.round((local - Math.floor(at.getTime() / 60_000) * 60_000) / 60_000);
}

/**
 * The shop's offset from UTC now, in minutes, as its orders show it. date_created (the shop's time) less
 * date_created_gmt is the shop's offset when the order was made; the first order that has both is used (the newest,
 * as the orders are read newest first), rounded to a quarter of an hour. Undefined when no order shows it or the
 * offset is not a real one.
 *
 * The clocks may have changed since that order. A shop at UTC+0 to UTC+3 is taken to be in Europe, where every time
 * zone changes to and from summer time at the same moment as Denmark: its distance from Denmark's time is kept and
 * added to Denmark's offset now. Any other shop keeps the order's offset. So a shop in a zone that changes its clocks
 * on other days than Europe can be a day off in the hour around midnight in the weeks between the two changes. The
 * REST keys give no better source: system_status's default_timezone is PHP's, which WordPress keeps at UTC.
 */
export function shopOffsetNow(
  orders: readonly { date_created?: string | null; date_created_gmt?: string | null }[],
  now: Date = new Date(),
): number | undefined {
  for (const order of orders) {
    const local = minutesOf(order.date_created);
    const gmt = minutesOf(order.date_created_gmt);
    if (local === undefined || gmt === undefined) continue;
    const offset = Math.round((local - gmt) / 15) * 15;
    if (Math.abs(offset) > 14 * 60) return undefined;
    if (offset < 0 || offset > 180) return offset;
    return offset - denmarkOffsetMinutes(new Date(gmt * 60_000)) + denmarkOffsetMinutes(now);
  }
  return undefined;
}

/** Today at the given offset from UTC, YYYY-MM-DD. */
export function todayAtOffset(offsetMinutes: number, now: Date = new Date()): string {
  return new Date(now.getTime() + offsetMinutes * 60_000).toISOString().slice(0, 10);
}

/** The date `days` after `date` (negative for before). */
export function addDays(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/** Days from `from` to `to` (0 for the same day). */
export function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** The refusal of an input the schema allows but sales_by_day does not, or undefined. */
export function salesArgsRefusal(input: Record<string, unknown>): string | undefined {
  const { fromDate, toDate, days } = input;
  if (days !== undefined && (fromDate !== undefined || toDate !== undefined)) return 'Give days, or fromDate and toDate, not both.';
  if ((fromDate === undefined) !== (toDate === undefined)) return 'Give both fromDate and toDate.';
  if (typeof fromDate === 'string' && typeof toDate === 'string') {
    if (toDate < fromDate) return 'toDate must not be before fromDate.';
    if (daysBetween(fromDate, toDate) + 1 > SALES_MAX_DAYS) return `The span may be at most ${SALES_MAX_DAYS} days.`;
  }
  return undefined;
}

/** The span to count: fromDate and toDate as given, or the last `days` days (default 7) to and with today. */
export function salesSpan(input: { fromDate?: string; toDate?: string; days?: number }, today: string): { fromDate: string; toDate: string } {
  if (input.fromDate !== undefined && input.toDate !== undefined) return { fromDate: input.fromDate, toDate: input.toDate };
  const days = input.days ?? SALES_DEFAULT_DAYS;
  return { fromDate: addDays(today, -(days - 1)), toDate: today };
}

/** An order total ("1234.50", or a number in some versions) as a finite number, or undefined. */
function totalOf(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value !== 'string' || !/^-?\d{1,15}(\.\d{1,8})?$/.test(value.trim())) return undefined;
  return Number(value.trim());
}

/** The day an order was created, in the shop's time: the date part of date_created (which WooCommerce gives in it). */
function dayOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const date = value.slice(0, 10);
  return isIsoDate(date) ? date : undefined;
}

/**
 * Sums the orders that count as sales per day from fromDate to toDate. An order with another status, or created on a
 * day outside the span, is not counted. Of the rest, the currency most orders are in is the answer's currency (on a
 * tie, the one with the larger sum, then the first in alphabetical order); orders in another currency or without one
 * are counted in notInCurrency only. An order whose total or day cannot be read makes the answer incomplete.
 */
export function salesByDay(
  orders: readonly SalesOrder[],
  options: { today: string; fromDate: string; toDate: string; complete: boolean },
): SalesByDay {
  const counted = new Set<string>(SALES_STATUSES);
  const days = daysBetween(options.fromDate, options.toDate) + 1;
  let complete = options.complete;
  const seen = new Set<number>();
  const rows: { currency: string | null; cents: number; day: number }[] = [];
  for (const order of orders) {
    if (seen.has(order.id)) continue;
    seen.add(order.id);
    if (!counted.has(order.status)) continue;
    const date = dayOf(order.date_created);
    if (date === undefined) {
      complete = false;
      continue;
    }
    if (date < options.fromDate || date > options.toDate) continue;
    const total = totalOf(order.total);
    if (total === undefined) {
      complete = false;
      continue;
    }
    const currency = typeof order.currency === 'string' && /^[A-Z]{3}$/.test(order.currency) ? order.currency : null;
    rows.push({ currency, cents: toCents(total), day: daysBetween(options.fromDate, date) });
  }

  const byCurrency = new Map<string, { count: number; cents: number }>();
  for (const row of rows) {
    if (row.currency === null) continue;
    const entry = byCurrency.get(row.currency) ?? { count: 0, cents: 0 };
    entry.count += 1;
    entry.cents += row.cents;
    byCurrency.set(row.currency, entry);
  }
  const [currency] = [...byCurrency.entries()]
    .sort(([codeA, a], [codeB, b]) => b.count - a.count || b.cents - a.cents || codeA.localeCompare(codeB))
    .map(([code]) => code);

  const byDay = Array.from({ length: days }, (_, i) => ({ date: addDays(options.fromDate, i), cents: 0, count: 0 }));
  let notInCurrency = 0;
  for (const row of rows) {
    if (currency === undefined || row.currency !== currency) {
      notInCurrency += 1;
      continue;
    }
    const day = byDay[row.day]!;
    day.cents += row.cents;
    day.count += 1;
  }
  return {
    currency: currency ?? null,
    asOf: options.today,
    fromDate: options.fromDate,
    toDate: options.toDate,
    complete,
    notInCurrency,
    totals: {
      amount: fromCents(byDay.reduce((sum, day) => sum + day.cents, 0)),
      count: byDay.reduce((sum, day) => sum + day.count, 0),
    },
    byDay: byDay.map(day => ({ date: day.date, amount: fromCents(day.cents), count: day.count })),
  };
}

/**
 * GET /orders with the counted statuses, created in the span (after the last second of the day before and before the
 * first second of the day after, both in the shop's time, which is how WooCommerce reads dates without a zone), newest
 * first, 100 per page and only the fields the sums need. Up to SALES_PAGES pages; the pages after the first are read
 * together once the first has said how many there are.
 *
 * Today is the shop's: WooCommerce's REST keys do not give the shop's time zone, so it is read from the orders
 * (see shopOffsetNow), and Denmark's time is used when no order shows it. With `days`, the span hangs
 * on today, so one more day is read on each side of Denmark's span (no shop is more than a day from it) and the span is
 * then counted from the shop's today; the orders outside it are not counted.
 */
export async function getSalesByDay(
  client: UpstreamClient,
  input: { fromDate?: string; toDate?: string; days?: number },
  now: Date = new Date(),
): Promise<SalesByDay> {
  const denmark = todayInDenmark(now);
  const byDays = input.fromDate === undefined || input.toDate === undefined;
  const read = salesSpan(input, denmark);
  const after = byDays ? addDays(read.fromDate, -1) : read.fromDate;
  const before = byDays ? addDays(read.toDate, 1) : read.toDate;
  const query = (pageNo: number): Record<string, QueryValue> => ({
    status: SALES_STATUSES.join(','),
    after: `${addDays(after, -1)}T23:59:59`,
    before: `${addDays(before, 1)}T00:00:00`,
    orderby: 'date',
    order: 'desc',
    per_page: SALES_PER_PAGE,
    page: pageNo,
    _fields: SALES_FIELDS,
  });
  const first = await page(client, '/orders', salesOrder, query(1));
  const orders: SalesOrder[] = [...first.rows];
  let complete: boolean;
  if (first.paging.totalPages !== undefined) {
    const last = Math.min(first.paging.totalPages, SALES_PAGES);
    const rest = await Promise.all(
      Array.from({ length: Math.max(0, last - 1) }, (_, i) => page(client, '/orders', salesOrder, query(i + 2))),
    );
    for (const { rows } of rest) orders.push(...rows);
    complete = first.paging.totalPages <= SALES_PAGES;
  } else {
    // Without X-WP-TotalPages: page by page until one is short.
    let rows = first.rows;
    let pageNo = 1;
    while (rows.length === SALES_PER_PAGE && pageNo < SALES_PAGES) {
      pageNo += 1;
      rows = (await page(client, '/orders', salesOrder, query(pageNo))).rows;
      orders.push(...rows);
    }
    complete = rows.length < SALES_PER_PAGE;
  }
  const offset = shopOffsetNow(orders, now);
  const today = offset === undefined ? denmark : todayAtOffset(offset, now);
  const { fromDate, toDate } = salesSpan(input, today);
  return salesByDay(orders, { today, fromDate, toDate, complete });
}
