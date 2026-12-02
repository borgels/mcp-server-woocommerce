// Changes in batch against answers shaped as the WooCommerce REST API v3 documentation shows the batch endpoints
// (https://woocommerce.github.io/woocommerce-rest-api-docs/#batch-update-products): one entry per object, in the
// order sent, the record or `{ id, error: { code, message, data: { status } } }`. Not recorded from a live shop.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_BATCH_ITEMS } from '../src/batch.js';
import { createWooCommerceGateway, resolveWooCommerceChange, wooCommerceGatewayTools, wooCommerceToolCatalog } from '../src/gateway.js';
import { batchAnswers, WOO_BATCH_CHUNK } from '../src/woocommerce/batches.js';
import { BASE, SECRET, SHOP, texts } from './helpers.js';

const KEY = 'ck_tttt-gggg-wwww-vvvv-1';
const originalEnv = { ...process.env };
beforeEach(() => {
  for (const name of Object.keys(process.env)) if (name.startsWith('WOOCOMMERCE_')) delete process.env[name];
});
afterEach(() => {
  process.env = { ...originalEnv };
});

const BATCH_TOOLS = ['update_products', 'update_order_statuses', 'create_draft_products', 'update_customers', 'delete_products', 'delete_coupons'];

type Handler = (url: URL, body: Record<string, unknown> | undefined) => unknown;

/** A shop stand-in: routes by "METHOD /path"; an unknown route answers 404. */
function shop(routes: Record<string, unknown>) {
  const calls: Array<{ method: string; path: string; query: URLSearchParams; body: Record<string, unknown> | undefined }> = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    const path = url.pathname.slice(new URL(BASE).pathname.length);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    calls.push({ method, path, query: url.searchParams, body });
    const route = routes[`${method} ${path}`];
    if (route === undefined) return Response.json({ code: 'woocommerce_rest_invalid_id', message: 'Invalid ID.' }, { status: 404 });
    const value = typeof route === 'function' ? (route as Handler)(url, body) : route;
    return value instanceof Response ? value : Response.json(value);
  });
  const gw = createWooCommerceGateway({
    consumerKey: KEY,
    consumerSecret: SECRET,
    shopUrl: SHOP,
    maxAttempts: 1,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    policy: { enableWrites: true },
  });
  return { gw, calls };
}

function outcome(result: unknown) {
  return (result as { structuredContent: { total: number; ok: number; failed: number; unknown: number; items: Array<{ index: number; status: string; reason?: string; httpStatus?: number; result?: Record<string, unknown> }> } })
    .structuredContent;
}

const refusal = (id: number, status: number) => ({ id, error: { code: 'woocommerce_rest_product_invalid_id', message: 'Invalid ID <script>', data: { status } } });

describe('batch tools in the catalog', () => {
  it('have a batch entry whose maxItems is the limit of their items, an output form, and the risk of their single tool', () => {
    for (const name of BATCH_TOOLS) {
      const entry = wooCommerceToolCatalog.find(tool => tool.name === name);
      expect(entry, name).toBeDefined();
      expect(entry!.batch!.itemsField).toBe('items');
      expect(entry!.batch!.maxItems).toBe(MAX_BATCH_ITEMS);
      expect((entry!.inputSchema.properties as Record<string, { maxItems?: number }>).items?.maxItems).toBe(entry!.batch!.maxItems);
      expect(entry!.outputSchema).toBeDefined();
      expect(entry!.riskLevel).toBe(name.startsWith('delete_') ? 'destructive' : 'write');
      expect(entry!.enabledByDefault).toBe(false);
      expect(entry!.requiresConfirmation).toBe(false);
      expect(entry!.change?.movesMoney).toBe(false);
      expect(entry!.change?.logFields).toEqual([{ name: 'items', type: 'count' }]);
      // Never free text: no name, SKU, description, address or phone.
      for (const field of entry!.batch!.itemLogFields) {
        expect(['name', 'sku', 'description', 'short_description', 'first_name', 'last_name', 'billing', 'shipping']).not.toContain(field);
      }
    }
    expect(wooCommerceGatewayTools.filter(tool => tool.batch).map(tool => tool.name).sort()).toEqual([...BATCH_TOOLS].sort());
    // No tool sends a delete array to a batch endpoint.
    for (const entry of wooCommerceToolCatalog) {
      for (const op of entry.upstream) if (op.path.endsWith('/batch')) expect(op.method).toBe('POST');
    }
  });

  it('resolves a batch change to its number of rows only', () => {
    const resolved = resolveWooCommerceChange('update_order_statuses', { items: [{ orderId: 1, status: 'completed' }] });
    expect(resolved).toMatchObject({ ok: true, change: { action: 'set_status', record: 'order', movesMoney: false, values: { items: 1 } } });
  });
});

describe('batchAnswers', () => {
  const rows = [{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }, { id: 5 }];
  const ok = () => ({ status: 'ok' as const });
  it('maps each entry in order: the record, a refusal, a server error, an entry for another record, and a missing one', () => {
    const answers = batchAnswers(rows, { update: [{ id: 1 }, refusal(2, 400), refusal(3, 500), { id: 99 }] }, 'update', row => row.id, ok);
    expect(answers.map(answer => answer.status)).toEqual(['ok', 'failed', 'unknown', 'unknown', 'unknown']);
    expect(answers[1]).toMatchObject({ httpStatus: 400 });
    // Only the status of a refusal is kept, never WooCommerce's text or code.
    expect(JSON.stringify(answers)).not.toMatch(/script|invalid_id/);
  });

  it('leaves every row unknown when the answer has no list, and an error without a status unknown', () => {
    expect(batchAnswers(rows, { create: [] }, 'update', row => row.id, ok).every(answer => answer.status === 'unknown')).toBe(true);
    expect(batchAnswers([{ id: 1 }], { update: [{ id: 1, error: { code: 'x' } }] }, 'update', row => row.id, ok)[0]!.status).toBe('unknown');
  });
});

describe('update_products', () => {
  it('sends the rows to /products/batch in requests of 100 and gives one outcome per row', async () => {
    const { gw, calls } = shop({
      'POST /products/batch': (_url: URL, body: Record<string, unknown> | undefined) => ({
        update: (body!.update as Array<Record<string, unknown>>).map(entry =>
          entry.id === 2 ? refusal(2, 400) : entry.id === 3 ? { ...entry, regular_price: '1.00' } : { ...entry },
        ),
      }),
    });
    const items = Array.from({ length: 150 }, (_, n) => ({ productId: n + 1, regular_price: '49.50' }));
    const result = await gw.callTool('update_products', { items });
    const posts = calls.filter(call => call.method === 'POST');
    expect(posts.map(call => (call.body!.update as unknown[]).length)).toEqual([WOO_BATCH_CHUNK, 50]);
    expect(posts.every(call => call.body!.delete === undefined && call.body!.create === undefined)).toBe(true);
    expect((posts[0]!.body!.update as unknown[])[0]).toEqual({ id: 1, regular_price: '49.50' });
    const answer = outcome(result);
    expect(answer).toMatchObject({ total: 150, ok: 148, failed: 1, unknown: 1 });
    expect(answer.items[1]).toMatchObject({ status: 'failed', httpStatus: 400 });
    // The answer for row 3 does not carry the price sent.
    expect(answer.items[2]).toMatchObject({ status: 'unknown' });
    expect(texts(result)[0]).toMatch(/148 of 150 rows were carried out/);
  });

  it('refuses a row that changes nothing, or the same product twice, before anything is sent', async () => {
    const { gw, calls } = shop({});
    const nothing = await gw.callTool('update_products', { items: [{ productId: 1, stock_quantity: 3 }, { productId: 2 }] });
    expect(nothing.isError).toBe(true);
    expect(texts(nothing).join(' ')).toMatch(/Nothing was sent.*items\[1\]: give at least one field to change/);
    const twice = await gw.callTool('update_products', { items: [{ productId: 1, stock_quantity: 3 }, { productId: 1, stock_quantity: 4 }] });
    expect(texts(twice).join(' ')).toMatch(/items\[1\]: the same product as items\[0\]/);
    expect(calls).toHaveLength(0);
  });

  it('marks every row unknown after a server error, failed after a 4xx, and stops after a 401', async () => {
    const items = [{ productId: 1, stock_quantity: 3 }];
    const lost = await shop({ 'POST /products/batch': new Response('{}', { status: 502 }) }).gw.callTool('update_products', { items });
    expect(outcome(lost)).toMatchObject({ unknown: 1, failed: 0 });
    expect(lost.isError).toBeUndefined();

    const { gw, calls } = shop({ 'POST /products/batch': () => Response.json({ code: 'x' }, { status: 401 }) });
    const many = Array.from({ length: 150 }, (_, n) => ({ productId: n + 1, stock_quantity: 3 }));
    const refused = await gw.callTool('update_products', { items: many });
    expect(refused.isError).toBe(true);
    expect(outcome(refused)).toMatchObject({ failed: 150 });
    // The second request of 50 was not sent.
    expect(calls.filter(call => call.method === 'POST')).toHaveLength(1);
    expect(texts(refused)[0]).toMatch(/changed nothing/);
  });
});

describe('update_order_statuses', () => {
  const orders = (url: URL) =>
    url.searchParams
      .get('include')!
      .split(',')
      .map(Number)
      .filter(id => id !== 404)
      .map(id => ({ id, status: id === 7 ? 'refunded' : id === 8 ? 'completed' : 'processing' }));

  it('reads the orders, then sends the statuses to /orders/batch', async () => {
    const { gw, calls } = shop({
      'GET /orders': orders,
      'POST /orders/batch': (_url: URL, body: Record<string, unknown> | undefined) => ({
        update: (body!.update as Array<Record<string, unknown>>).map(entry => ({ ...entry, number: String(entry.id) })),
      }),
    });
    const result = await gw.callTool('update_order_statuses', { items: [{ orderId: 1, status: 'completed' }, { orderId: 2, status: 'on-hold' }] });
    expect(calls[0]).toMatchObject({ method: 'GET', path: '/orders' });
    expect(calls[0]!.query.get('include')).toBe('1,2');
    expect(calls[1]!.body).toEqual({ update: [{ id: 1, status: 'completed' }, { id: 2, status: 'on-hold' }] });
    const answer = outcome(result);
    expect(answer).toMatchObject({ ok: 2 });
    expect(answer.items[0]!.result).toMatchObject({ id: 1, status: 'completed', before: { status: 'processing' } });
  });

  it('refuses the whole call, before any change, for an order not found, refunded, or already with the status', async () => {
    const { gw, calls } = shop({ 'GET /orders': orders });
    const result = await gw.callTool('update_order_statuses', {
      items: [
        { orderId: 1, status: 'completed' },
        { orderId: 404, status: 'completed' },
        { orderId: 7, status: 'completed' },
        { orderId: 8, status: 'completed' },
      ],
    });
    expect(result.isError).toBe(true);
    const text = texts(result).join(' ');
    expect(text).toMatch(/items\[1\]: WooCommerce did not find the order/);
    expect(text).toMatch(/items\[2\]: a refunded, failed or deleted order/);
    expect(text).toMatch(/items\[3\]: the order already has that status/);
    expect(calls.filter(call => call.method !== 'GET')).toHaveLength(0);
  });
});

describe('create_draft_products and update_customers', () => {
  it('creates every product as a simple draft, and a product not answered as a draft is unknown', async () => {
    const { gw, calls } = shop({
      'POST /products/batch': (_url: URL, body: Record<string, unknown> | undefined) => ({
        create: (body!.create as Array<Record<string, unknown>>).map((entry, n) => ({ ...entry, id: 50 + n, status: n === 1 ? 'publish' : entry.status })),
      }),
    });
    const result = await gw.callTool('create_draft_products', { items: [{ name: 'Kop' }, { name: 'Krus', regular_price: '30' }, { name: 'Fad' }] });
    expect((calls[0]!.body!.create as Array<Record<string, unknown>>).every(entry => entry.status === 'draft' && entry.type === 'simple')).toBe(true);
    expect(outcome(result).items.map(item => item.status)).toEqual(['ok', 'unknown', 'ok']);
  });

  it('updates customers through /customers/batch, never the e-mail', async () => {
    const { gw, calls } = shop({
      'POST /customers/batch': (_url: URL, body: Record<string, unknown> | undefined) => ({ update: body!.update }),
    });
    const result = await gw.callTool('update_customers', { items: [{ customerId: 21, billing: { city: 'Aarhus' } }] });
    expect(calls[0]!.body).toEqual({ update: [{ id: 21, billing: { city: 'Aarhus' } }] });
    expect(outcome(result).ok).toBe(1);
    const email = await gw.callTool('update_customers', { items: [{ customerId: 21, email: 'x@example.test' }] });
    expect(email.isError).toBe(true);
    expect(calls).toHaveLength(1);
  });
});

describe('delete_products and delete_coupons', () => {
  it('refuses the whole call, before any delete, for a product that has sold', async () => {
    const { gw, calls } = shop({
      'GET /products': [{ id: 31, status: 'draft', total_sales: 0 }, { id: 32, status: 'publish', total_sales: 4 }],
    });
    const result = await gw.callTool('delete_products', { items: [{ productId: 31 }, { productId: 32 }] });
    expect(result.isError).toBe(true);
    expect(texts(result).join(' ')).toMatch(/items\[1\]: the product has been sold/);
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(0);
  });

  it('moves each product to the trash through the single delete; one found on an order is failed, a lost answer unknown', async () => {
    const { gw, calls } = shop({
      'GET /products': [31, 32, 33].map(id => ({ id, status: 'draft', total_sales: 0 })),
      'GET /products/31': { id: 31, status: 'draft', total_sales: 0 },
      'GET /products/32': { id: 32, status: 'draft', total_sales: 0 },
      'GET /products/33': { id: 33, status: 'draft', total_sales: 0 },
      'GET /orders': (url: URL) => (url.searchParams.get('product') === '32' ? [{ id: 9, status: 'completed' }] : []),
      'DELETE /products/31': { id: 31, status: 'trash' },
      'DELETE /products/33': new Response('{}', { status: 504 }),
    });
    const result = await gw.callTool('delete_products', { items: [{ productId: 31 }, { productId: 32 }, { productId: 33 }] });
    const answer = outcome(result);
    expect(answer.items.map(item => item.status)).toEqual(['ok', 'failed', 'unknown']);
    expect(answer.items[1]!.reason).toMatch(/on an order/);
    // Never a delete for good: every DELETE goes to the trash.
    for (const call of calls.filter(entry => entry.method === 'DELETE')) expect(call.query.get('force')).toBe('false');
    expect(calls.some(call => call.path.endsWith('/batch'))).toBe(false);
  });

  it('refuses a used coupon before anything is deleted, and trashes unused ones', async () => {
    const used = shop({ 'GET /coupons': [{ id: 5, usage_count: 0 }, { id: 6, usage_count: 2 }] });
    const refused = await used.gw.callTool('delete_coupons', { items: [{ couponId: 5 }, { couponId: 6 }] });
    expect(texts(refused).join(' ')).toMatch(/items\[1\]: the coupon has been used/);
    expect(used.calls.filter(call => call.method === 'DELETE')).toHaveLength(0);

    const { gw } = shop({
      'GET /coupons': [{ id: 5, usage_count: 0 }],
      'GET /coupons/5': { id: 5, code: 'sommer', usage_count: 0 },
      'DELETE /coupons/5': { id: 5, code: 'sommer', status: 'trash' },
    });
    expect(outcome(await gw.callTool('delete_coupons', { items: [{ couponId: 5 }] }))).toMatchObject({ ok: 1 });
  });
});
