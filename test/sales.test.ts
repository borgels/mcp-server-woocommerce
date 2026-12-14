// sales_by_day, against order lists shaped as the WooCommerce REST API v3 documentation shows them (money as strings,
// date_created in the shop's time without a zone, X-WP-Total and X-WP-TotalPages). The shop and the numbers are made up.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Ajv } from 'ajv';
import { createWooCommerceGateway, wooCommerceToolCatalog, type GatewayJsonObject } from '../src/gateway.js';
import { BASE, connect, SECRET, SHOP } from './helpers.js';
import { WooCommerceClient } from '../src/woocommerce/client.js';
import { addDays, getSalesByDay, salesByDay, salesSpan, SALES_PAGES, denmarkOffsetMinutes, shopOffsetNow, todayAtOffset, todayInDenmark } from '../src/woocommerce/sales.js';

const KEY = 'ck_tttt-gggg-wwww-vvvv-1';
const originalEnv = { ...process.env };

beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('WOOCOMMERCE_')) delete process.env[name];
});
afterEach(() => {
  process.env = { ...originalEnv };
});

type Order = { id: number; status: string; currency?: string; total?: string | number; date_created?: string | null; date_created_gmt?: string | null };

/** A shop whose GET /orders answers the given pages (1-based) with the totals headers, unless headers is false. */
function shop(pages: Order[][], options: { headers?: boolean } = {}) {
  const calls: URLSearchParams[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname !== `${new URL(BASE).pathname}/orders`) return Response.json({ code: 'rest_no_route' }, { status: 404 });
    calls.push(url.searchParams);
    const pageNo = Number(url.searchParams.get('page') ?? 1);
    const rows = pages[pageNo - 1] ?? [];
    const total = pages.reduce((sum, list) => sum + list.length, 0);
    const headers: Record<string, string> =
      options.headers === false ? {} : { 'X-WP-Total': String(total), 'X-WP-TotalPages': String(pages.length) };
    return Response.json(rows, { headers });
  });
  const gw = createWooCommerceGateway({
    consumerKey: KEY,
    consumerSecret: SECRET,
    shopUrl: SHOP,
    maxAttempts: 1,
    fetchImpl: fetchImpl as unknown as typeof fetch,
  });
  return { gw, calls };
}

const schema = () => {
  const entry = wooCommerceToolCatalog.find(tool => tool.name === 'sales_by_day');
  expect(entry?.outputSchema).toBeDefined();
  return new Ajv({ strict: false }).compile(entry!.outputSchema as object);
};

const order = (id: number, date: string, total: string, extra: Partial<Order> = {}): Order => ({
  id,
  status: 'processing',
  currency: 'DKK',
  total,
  date_created: `${date}T10:15:00`,
  ...extra,
});

describe('salesByDay (pure)', () => {
  const span = { today: '2026-12-14', fromDate: '2026-12-08', toDate: '2026-12-14', complete: true };

  it('sums in whole hundredths per day, with every day of the span, also those without sales', () => {
    const result = salesByDay(
      [order(1, '2026-12-08', '0.10'), order(2, '2026-12-08', '0.20'), order(3, '2026-12-10', '1249.95', { status: 'completed' })],
      span,
    );
    expect(result.totals).toEqual({ amount: 1250.25, count: 3 });
    expect(result.byDay).toHaveLength(7);
    expect(result.byDay[0]).toEqual({ date: '2026-12-08', amount: 0.3, count: 2 });
    expect(result.byDay[1]).toEqual({ date: '2026-12-09', amount: 0, count: 0 });
    expect(result.byDay[2]).toEqual({ date: '2026-12-10', amount: 1249.95, count: 1 });
    expect(result.byDay[6]!.date).toBe('2026-12-14');
    expect(result).toMatchObject({ currency: 'DKK', asOf: '2026-12-14', complete: true, notInCurrency: 0 });
  });

  it('counts processing and completed, and nothing else (not on-hold)', () => {
    const statuses = ['processing', 'completed', 'on-hold', 'pending', 'cancelled', 'failed', 'refunded', 'trash', 'checkout-draft', 'custom-x'];
    const result = salesByDay(statuses.map((status, i) => order(i + 1, '2026-12-09', '100.00', { status })), span);
    expect(result.totals).toEqual({ amount: 200, count: 2 });
  });

  it('puts an order on the day of its date_created, and leaves out days outside the span', () => {
    const result = salesByDay(
      [order(1, '2026-12-07', '50.00'), { ...order(2, '2026-12-08', '60.00'), date_created: '2026-12-08T00:00:00' }, { ...order(3, '2026-12-14', '70.00'), date_created: '2026-12-14T23:59:59' }, order(4, '2026-12-15', '80.00')],
      span,
    );
    expect(result.totals).toEqual({ amount: 130, count: 2 });
    expect(result.byDay[0]!.amount).toBe(60);
    expect(result.byDay[6]!.amount).toBe(70);
  });

  it('sums the currency most orders are in and counts the others in notInCurrency, never adding currencies', () => {
    const result = salesByDay(
      [
        order(1, '2026-12-09', '100.00'),
        order(2, '2026-12-09', '200.00'),
        order(3, '2026-12-09', '9999.00', { currency: 'EUR' }),
        order(4, '2026-12-09', '5.00', { currency: undefined }),
      ],
      span,
    );
    expect(result.currency).toBe('DKK');
    expect(result.totals).toEqual({ amount: 300, count: 2 });
    expect(result.notInCurrency).toBe(2);
  });

  it('breaks a tie in count by the larger sum', () => {
    const result = salesByDay([order(1, '2026-12-09', '100.00'), order(2, '2026-12-09', '20.00', { currency: 'EUR' })], span);
    expect(result.currency).toBe('DKK');
    expect(result.notInCurrency).toBe(1);
  });

  it('answers an empty span with currency null, zero sums and every day', () => {
    const result = salesByDay([], span);
    expect(result).toMatchObject({ currency: null, complete: true, notInCurrency: 0, totals: { amount: 0, count: 0 } });
    expect(result.byDay.every(day => day.amount === 0 && day.count === 0)).toBe(true);
    expect(result.byDay).toHaveLength(7);
  });

  it('makes the answer incomplete when an order has no readable total or day, rather than guess', () => {
    expect(salesByDay([order(1, '2026-12-09', 'n/a')], span).complete).toBe(false);
    expect(salesByDay([{ ...order(1, '2026-12-09', '1.00'), date_created: null }], span).complete).toBe(false);
    expect(salesByDay([{ ...order(1, '2026-12-09', '1.00'), total: undefined }], span).totals.count).toBe(0);
  });

  it('counts an order read twice (on two pages) once', () => {
    const result = salesByDay([order(1, '2026-12-09', '100.00'), order(1, '2026-12-09', '100.00')], span);
    expect(result.totals).toEqual({ amount: 100, count: 1 });
  });

  it('takes the last 7 days to and with today by default, or the dates given', () => {
    expect(salesSpan({}, '2026-12-14')).toEqual({ fromDate: '2026-12-08', toDate: '2026-12-14' });
    expect(salesSpan({ days: 1 }, '2026-12-14')).toEqual({ fromDate: '2026-12-14', toDate: '2026-12-14' });
    expect(salesSpan({ days: 31 }, '2026-03-01')).toEqual({ fromDate: '2026-01-30', toDate: '2026-03-01' });
    expect(salesSpan({ fromDate: '2026-11-01', toDate: '2026-11-30' }, '2026-12-14')).toEqual({ fromDate: '2026-11-01', toDate: '2026-11-30' });
    expect(addDays('2026-03-29', -1)).toBe('2026-03-28');
  });

  it("tells today in Denmark's time", () => {
    expect(todayInDenmark(new Date('2026-12-14T23:30:00Z'))).toBe('2026-12-15');
    expect(todayInDenmark(new Date('2026-07-01T21:59:00Z'))).toBe('2026-07-01');
    expect(todayInDenmark(new Date('2026-07-01T22:00:00Z'))).toBe('2026-07-02');
  });
});

describe('sales_by_day (gateway)', () => {
  it('reads the counted orders of the span with only the fields it needs, and answers in the fixed form', async () => {
    const { gw, calls } = shop([[order(11, '2026-11-02', '499.00'), order(12, '2026-11-02', '125.50', { status: 'completed' })]]);
    const result = await gw.callTool('sales_by_day', { fromDate: '2026-11-01', toDate: '2026-11-07' });
    expect(result.isError).toBeUndefined();
    expect(Object.fromEntries(calls[0]!)).toEqual({
      status: 'processing,completed',
      after: '2026-10-31T23:59:59',
      before: '2026-11-08T00:00:00',
      orderby: 'date',
      order: 'desc',
      per_page: '100',
      page: '1',
      _fields: 'id,status,currency,total,date_created,date_created_gmt',
    });
    const data = result.structuredContent as Record<string, unknown>;
    expect(data).toMatchObject({
      currency: 'DKK',
      fromDate: '2026-11-01',
      toDate: '2026-11-07',
      complete: true,
      notInCurrency: 0,
      totals: { amount: 624.5, count: 2 },
    });
    expect((data.byDay as unknown[])[1]).toEqual({ date: '2026-11-02', amount: 624.5, count: 2 });
    const validate = schema();
    expect(validate(data), JSON.stringify(validate.errors)).toBe(true);
    // The text holds the same data.
    expect(result.content[0]!.text).toContain(JSON.stringify(data));
  });

  it('reads the pages the shop has, and says complete: false past the page limit', async () => {
    const full = (pageNo: number) => Array.from({ length: 100 }, (_, i) => order(pageNo * 1000 + i, '2026-12-10', '10.00'));
    const few = shop([full(1), full(2), [order(9001, '2026-12-11', '1.00')]]);
    const fewResult = (await few.gw.callTool('sales_by_day', { fromDate: '2026-12-08', toDate: '2026-12-14' })).structuredContent;
    expect(fewResult).toMatchObject({ complete: true, totals: { amount: 2001, count: 201 } });
    expect(few.calls.map(query => query.get('page'))).toEqual(['1', '2', '3']);

    const many = shop(Array.from({ length: SALES_PAGES + 2 }, (_, i) => full(i + 1)));
    const manyResult = await many.gw.callTool('sales_by_day', { fromDate: '2026-12-08', toDate: '2026-12-14' });
    expect(manyResult.structuredContent).toMatchObject({ complete: false, totals: { count: SALES_PAGES * 100 } });
    expect(many.calls).toHaveLength(SALES_PAGES);
    const validate = schema();
    expect(validate(manyResult.structuredContent), JSON.stringify(validate.errors)).toBe(true);
  });

  it('pages until a short page when the shop sends no totals headers', async () => {
    const full = Array.from({ length: 100 }, (_, i) => order(i + 1, '2026-12-10', '1.00'));
    const { gw, calls } = shop([full, [order(500, '2026-12-10', '1.00')]], { headers: false });
    const result = await gw.callTool('sales_by_day', { fromDate: '2026-12-08', toDate: '2026-12-14' });
    expect(result.structuredContent).toMatchObject({ complete: true, totals: { amount: 101, count: 101 } });
    expect(calls).toHaveLength(2);
  });

  it('defaults to the last 7 days to and with today in Denmark', async () => {
    const { gw, calls } = shop([[]]);
    const result = await gw.callTool('sales_by_day', {});
    const today = todayInDenmark();
    expect(result.structuredContent).toMatchObject({ asOf: today, fromDate: addDays(today, -6), toDate: today, currency: null });
    // One more day on each side, as the shop's today may be a day from Denmark's.
    expect(calls[0]!.get('after')).toBe(`${addDays(today, -8)}T23:59:59`);
    expect(calls[0]!.get('before')).toBe(`${addDays(today, 2)}T00:00:00`);
  });

  it("counts the default span from the shop's today, read from its orders", async () => {
    // 05:30 UTC on 14.12 is still 13.12 in a shop at UTC-8, and already 14.12 in Denmark.
    const now = new Date('2026-12-14T05:30:00Z');
    const west = (id: number, local: string, gmt: string): Order => ({ ...order(id, '2026-12-13', '10.00'), date_created: local, date_created_gmt: gmt });
    const rows = [
      west(3, '2026-12-13T21:00:00', '2026-12-14T05:00:00'),
      west(2, '2026-12-07T09:00:00', '2026-12-07T17:00:00'),
      west(1, '2026-12-06T09:00:00', '2026-12-06T17:00:00'),
    ];
    const calls: URLSearchParams[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      calls.push(new URL(String(input)).searchParams);
      return Response.json(rows, { headers: { 'X-WP-Total': '3', 'X-WP-TotalPages': '1' } });
    });
    const client = new WooCommerceClient({ consumerKey: KEY, consumerSecret: SECRET, shopUrl: SHOP, maxAttempts: 1, fetchImpl: fetchImpl as unknown as typeof fetch });
    const result = await getSalesByDay(client, { days: 7 }, now);
    // Denmark's span is 08.12-14.12; one more day is read on each side.
    expect(calls[0]!.get('after')).toBe('2026-12-06T23:59:59');
    expect(calls[0]!.get('before')).toBe('2026-12-16T00:00:00');
    expect(result).toMatchObject({ asOf: '2026-12-13', fromDate: '2026-12-07', toDate: '2026-12-13', totals: { amount: 20, count: 2 } });
    expect(result.byDay.at(-1)).toEqual({ date: '2026-12-13', amount: 10, count: 1 });

    // Without orders that show the shop's time, Denmark's today.
    expect(shopOffsetNow([order(1, '2026-12-13', '1.00')], now)).toBeUndefined();
    expect(shopOffsetNow([{ date_created: '2026-12-13T10:00:00', date_created_gmt: '2026-12-10T10:00:00' }], now)).toBeUndefined();
    // Finland in July (UTC+3) is UTC+2 in December, as Denmark goes from +2 to +1.
    expect(shopOffsetNow([{ date_created: '2026-07-01T13:00:00', date_created_gmt: '2026-07-01T10:00:00' }], now)).toBe(120);
    expect(denmarkOffsetMinutes(new Date('2026-07-01T10:00:00Z'))).toBe(120);
    expect(denmarkOffsetMinutes(new Date('2026-12-01T10:00:00Z'))).toBe(60);
    expect(todayAtOffset(120, new Date('2026-07-01T22:30:00Z'))).toBe('2026-07-02');
  });

  it("keeps the shop's today right when the clocks have changed since the order", async () => {
    const answer = async (rows: Order[], now: Date, input: { days?: number; fromDate?: string; toDate?: string }) => {
      const fetchImpl = vi.fn(async () => Response.json(rows, { headers: { 'X-WP-Total': String(rows.length), 'X-WP-TotalPages': '1' } }));
      const client = new WooCommerceClient({ consumerKey: KEY, consumerSecret: SECRET, shopUrl: SHOP, maxAttempts: 1, fetchImpl: fetchImpl as unknown as typeof fetch });
      return getSalesByDay(client, input, now);
    };
    // A Danish shop on 25.10 at 23.30 (22.30 UTC, after the change to winter time), the newest order from 24.10 at UTC+2.
    const danish: Order[] = [
      { ...order(2, '2026-10-24', '10.00'), date_created: '2026-10-24T12:00:00', date_created_gmt: '2026-10-24T10:00:00' },
      { ...order(1, '2026-10-19', '5.00'), date_created: '2026-10-19T12:00:00', date_created_gmt: '2026-10-19T10:00:00' },
    ];
    expect(await answer(danish, new Date('2026-10-25T22:30:00Z'), { days: 7 })).toMatchObject({
      asOf: '2026-10-25',
      fromDate: '2026-10-19',
      toDate: '2026-10-25',
      totals: { amount: 15, count: 2 },
    });
    // The same shop asked about July in December.
    const july: Order[] = [{ ...order(1, '2026-07-10', '10.00'), date_created: '2026-07-10T09:00:00', date_created_gmt: '2026-07-10T07:00:00' }];
    expect(await answer(july, new Date('2026-12-14T22:30:00Z'), { fromDate: '2026-07-01', toDate: '2026-07-31' })).toMatchObject({ asOf: '2026-12-14' });
    // A Finnish shop (an hour ahead of Denmark all year) at 22.30 UTC in winter is on the next day.
    const finnish: Order[] = [{ ...order(1, '2026-07-10', '10.00'), date_created: '2026-07-10T10:00:00', date_created_gmt: '2026-07-10T07:00:00' }];
    expect(await answer(finnish, new Date('2026-12-14T22:30:00Z'), { fromDate: '2026-07-01', toDate: '2026-07-31' })).toMatchObject({ asOf: '2026-12-15' });
    // A shop in Tokyo (UTC+9, no summer time) keeps its offset: 15.30 UTC on 14.12 is already 15.12 there.
    const tokyo: Order[] = [{ ...order(1, '2026-07-10', '10.00'), date_created: '2026-07-10T16:00:00', date_created_gmt: '2026-07-10T07:00:00' }];
    expect(await answer(tokyo, new Date('2026-12-14T15:30:00Z'), { fromDate: '2026-07-01', toDate: '2026-07-31' })).toMatchObject({ asOf: '2026-12-15' });
  });

  it('refuses mixed, half or too long spans before anything is read', async () => {
    const { gw, calls } = shop([[]]);
    const bad: GatewayJsonObject[] = [
      { days: 7, fromDate: '2026-12-01', toDate: '2026-12-07' },
      { fromDate: '2026-12-01' },
      { toDate: '2026-12-01' },
      { fromDate: '2026-12-07', toDate: '2026-12-01' },
      { fromDate: '2026-11-01', toDate: '2026-12-02' },
      { days: 0 },
      { days: 32 },
      { fromDate: '2026-02-30', toDate: '2026-03-01' },
      { limit: 5 },
    ];
    for (const input of bad) expect((await gw.callTool('sales_by_day', input)).isError, JSON.stringify(input)).toBe(true);
    expect(calls).toHaveLength(0);
    expect((await gw.callTool('sales_by_day', { fromDate: '2026-11-01', toDate: '2026-12-01' })).isError).toBeUndefined();
  });

  it('is a read with a fixed form in the catalog, and passes no order data on', async () => {
    const entry = wooCommerceToolCatalog.find(tool => tool.name === 'sales_by_day')!;
    expect(entry.riskLevel).toBe('read');
    const outputSchema = entry.outputSchema as { additionalProperties?: unknown; required?: string[]; properties: Record<string, { additionalProperties?: unknown; items?: { additionalProperties?: unknown } }> };
    expect(outputSchema.additionalProperties).toBe(false);
    expect(outputSchema.properties.totals!.additionalProperties).toBe(false);
    expect(outputSchema.properties.byDay!.items!.additionalProperties).toBe(false);
    expect([...outputSchema.required!].sort()).toEqual(['asOf', 'byDay', 'complete', 'currency', 'fromDate', 'notInCurrency', 'toDate', 'totals']);

    const { gw } = shop([[{ ...order(1, '2026-12-10', '10.00'), billing: { email: 'kunde@example.test' } } as Order]]);
    const result = await gw.callTool('sales_by_day', { fromDate: '2026-12-08', toDate: '2026-12-14' });
    expect(JSON.stringify(result)).not.toMatch(/example\.test|"id"/);
  });
});

describe('sales_by_day (MCP)', () => {
  it('returns structuredContent that the MCP client accepts against the outputSchema', async () => {
    const { mcpClient } = await connect({
      [`GET ${BASE}/orders`]: { body: [order(1, todayInDenmark(), '99.95')] },
    });
    const listed = await mcpClient.listTools();
    const tool = listed.tools.find(entry => entry.name === 'woocommerce_sales_by_day');
    expect(tool?.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tool?.outputSchema).toBeDefined();
    const result = await mcpClient.callTool({ name: 'woocommerce_sales_by_day', arguments: { days: 1 } });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ currency: 'DKK', totals: { amount: 99.95, count: 1 } });
  });
});
