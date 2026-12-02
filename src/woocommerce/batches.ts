import { z } from 'zod/v4';
import {
  BatchRowNotSentError,
  errorStatus,
  rowWrite,
  runBatch,
  type BatchOutcome,
  type BatchRowAnswer,
} from '../batch.js';
import { formatUnknownError, nestedFailuresAsStatus, type SecretRedactor } from '../errors.js';
import type { UpstreamClient } from './client.js';
import {
  ADDRESS_FIELDS,
  confirms,
  coupon,
  customer,
  deleteCoupon,
  deleteProduct,
  given,
  order,
  page,
  product,
  PRODUCT_WRITABLE,
  productRow,
} from './resources.js';

/**
 * Changes in batch (src/batch.ts) against the WooCommerce REST API:
 *
 * - Products, order statuses and customers through the resource's batch endpoint, `POST /<resource>/batch` with a
 *   `create` or `update` array of at most 100 objects (https://woocommerce.github.io/woocommerce-rest-api-docs/#batch-update-products).
 *   WooCommerce runs each object as its own request and answers one entry per object, in the order sent: the record,
 *   or `{ id, error: { code, message, data: { status } } }`. Only the status of such an error is kept, never its text.
 *   A `delete` array is never sent: WooCommerce deletes batch items for good (force), not to the trash.
 * - Deletes one row at a time through the single-row delete, which reads the record first and moves it to the trash.
 *
 * A row is `failed` only when WooCommerce certainly did not make it (its entry, or the whole request, answered with a
 * 4xx other than 408, or nothing of it was sent); a row whose entry is missing or does not show the change is `unknown`.
 */

type Json = Record<string, unknown>;

/** WooCommerce's limit of objects per batch request. */
export const WOO_BATCH_CHUNK = 100;

const NOT_SHOWN = "WooCommerce's answer did not show this row's change, so it may or may not have been made. Check it before repeating it.";

const errorEntry = z.object({
  id: z.number().int().optional(),
  error: z.object({ data: z.object({ status: z.number().int().min(100).max(599).optional() }).nullable().optional() }).passthrough(),
});

/**
 * The answers of one batch request, one per row in the order sent. `ok` maps an entry that is a record to the row's
 * answer; `id` is the record a row updates, to be checked against the entry (none for a create).
 */
export function batchAnswers<R>(
  rows: readonly R[],
  body: unknown,
  list: 'create' | 'update',
  id: (row: R) => number | undefined,
  ok: (row: R, entry: unknown) => BatchRowAnswer,
): BatchRowAnswer[] {
  const entries = body && typeof body === 'object' && !Array.isArray(body) ? (body as Json)[list] : undefined;
  const answers = Array.isArray(entries) ? entries : [];
  return rows.map((row, index): BatchRowAnswer => {
    const entry: unknown = answers[index];
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return { status: 'unknown', reason: NOT_SHOWN };
    const want = id(row);
    const got = (entry as Json).id;
    if ('error' in entry && (entry as Json).error !== null && (entry as Json).error !== undefined) {
      const parsed = errorEntry.safeParse(entry);
      // An entry for another record does not tell this row's outcome.
      if (!parsed.success || (want !== undefined && got !== undefined && got !== want)) return { status: 'unknown', reason: NOT_SHOWN };
      const status = parsed.data.error.data?.status;
      if (status !== undefined && status >= 400 && status < 500 && status !== 408) {
        return { status: 'failed', reason: `WooCommerce refused this row (HTTP ${status}); it was not changed.`, httpStatus: status };
      }
      return status === undefined
        ? { status: 'unknown', reason: NOT_SHOWN }
        : { status: 'unknown', reason: `WooCommerce answered this row with HTTP ${status}; it may or may not have been made.`, httpStatus: status };
    }
    if (want !== undefined && got !== want) return { status: 'unknown', reason: NOT_SHOWN };
    // The record as the single tools take it: nested failures become our own text before it is parsed.
    return ok(row, nestedFailuresAsStatus(entry));
  });
}

function describe(redactor: SecretRedactor | undefined) {
  return (error: unknown) => formatUnknownError(error, redactor);
}

/** Two rows may not change the same record: the second names the first. */
function duplicateCheck<R>(rows: readonly R[], key: (row: R) => number, what: string) {
  const first = new Map<number, number>();
  rows.forEach((row, index) => {
    if (!first.has(key(row))) first.set(key(row), index);
  });
  return (row: R, index: number): string | undefined => {
    const earlier = first.get(key(row));
    return earlier !== undefined && earlier !== index ? `${what} as items[${earlier}]` : undefined;
  };
}

function someField(row: object, keys: readonly string[]): string | undefined {
  return keys.some(key => (row as Json)[key] !== undefined) ? undefined : 'give at least one field to change';
}

/** Records by id, read with `include` in pages of 100. A record not answered is not in the map. */
async function readByIds<S extends z.ZodType>(
  client: UpstreamClient,
  path: '/orders' | '/products' | '/coupons',
  schema: S,
  ids: readonly number[],
): Promise<Map<number, z.infer<S>>> {
  const unique = [...new Set(ids)];
  const found = new Map<number, z.infer<S>>();
  for (let start = 0; start < unique.length; start += 100) {
    const chunk = unique.slice(start, start + 100);
    const { rows } = await page(client, path, schema, { include: chunk.join(','), per_page: 100 });
    for (const row of rows) {
      const id = (row as { id: number }).id;
      if (chunk.includes(id)) found.set(id, row);
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// Products

export type ProductRow = Json & { productId: number };

/** Change the fields given on many products, through POST /products/batch (update), 100 a request. */
export async function updateProducts(client: UpstreamClient, rows: readonly ProductRow[], redactor?: SecretRedactor): Promise<BatchOutcome> {
  const fields = [...PRODUCT_WRITABLE, 'status'];
  const duplicate = duplicateCheck(rows, row => row.productId, 'the same product');
  return runBatch(rows, {
    check: (row, index) => someField(row, fields) ?? duplicate(row, index),
    sendAll: async chunk => {
      const update = chunk.map(row => ({ id: row.productId, ...given(row, fields) }));
      const body = await rowWrite(client.post('/products/batch', { update }));
      return batchAnswers(chunk, body, 'update', row => row.productId, (row, entry) => {
        const parsed = product.safeParse(entry);
        return parsed.success && confirms(parsed.data, given(row, fields))
          ? { status: 'ok', result: productRow(parsed.data) }
          : { status: 'unknown', reason: NOT_SHOWN };
      });
    },
    chunkSize: WOO_BATCH_CHUNK,
    describeError: describe(redactor),
  });
}

/** Many new simple products as drafts, through POST /products/batch (create), 100 a request. */
export async function createDraftProducts(client: UpstreamClient, rows: readonly Json[], redactor?: SecretRedactor): Promise<BatchOutcome> {
  return runBatch(rows, {
    sendAll: async chunk => {
      // Always simple drafts (the documented default status is publish).
      const create = chunk.map(row => ({ ...given(row, PRODUCT_WRITABLE), type: 'simple', status: 'draft' }));
      const body = await rowWrite(client.post('/products/batch', { create }));
      return batchAnswers(chunk, body, 'create', () => undefined, (_row, entry) => {
        const parsed = product.safeParse(entry);
        return parsed.success && parsed.data.status === 'draft'
          ? { status: 'ok', result: productRow(parsed.data) }
          : { status: 'unknown', reason: NOT_SHOWN };
      });
    },
    chunkSize: WOO_BATCH_CHUNK,
    describeError: describe(redactor),
  });
}

// ---------------------------------------------------------------------------
// Order statuses

export interface OrderStatusRow {
  orderId: number;
  status: string;
}

/**
 * Move many orders to another status. The orders are read first (100 a request): an order that is not found, is
 * refunded, failed or deleted, or already has the status refuses the whole call before anything is changed, as
 * update_order_status refuses one. Then POST /orders/batch (update), 100 a request.
 */
export async function updateOrderStatuses(
  client: UpstreamClient,
  rows: readonly OrderStatusRow[],
  redactor?: SecretRedactor,
): Promise<BatchOutcome> {
  const current = await readByIds(client, '/orders', order, rows.map(row => row.orderId));
  const duplicate = duplicateCheck(rows, row => row.orderId, 'the same order');
  return runBatch(rows, {
    check: (row, index) => {
      const found = current.get(row.orderId);
      if (!found) return 'WooCommerce did not find the order, or it is in the trash';
      if (found.status === row.status) return 'the order already has that status';
      if (found.status === 'refunded' || found.status === 'failed' || found.status === 'trash') {
        return 'a refunded, failed or deleted order is not changed here';
      }
      return duplicate(row, index);
    },
    sendAll: async chunk => {
      const update = chunk.map(row => ({ id: row.orderId, status: row.status }));
      const body = await rowWrite(client.post('/orders/batch', { update }));
      return batchAnswers(chunk, body, 'update', row => row.orderId, (row, entry) => {
        const parsed = order.safeParse(entry);
        if (!parsed.success || parsed.data.status !== row.status) return { status: 'unknown', reason: NOT_SHOWN };
        const { id, number, status, date_modified } = parsed.data as Json;
        return { status: 'ok', result: { id, number, status, date_modified, before: { status: current.get(row.orderId)?.status } } };
      });
    },
    chunkSize: WOO_BATCH_CHUNK,
    describeError: describe(redactor),
  });
}

// ---------------------------------------------------------------------------
// Customers

export type CustomerRow = Json & { customerId: number };

/** The changes of one customer row, as update_customer sends them: names, billing (with phone) and shipping. */
function customerChanges(row: CustomerRow): Json {
  const changes: Json = given(row, ['first_name', 'last_name']);
  const asObject = (value: unknown) => (typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : undefined);
  const billing = asObject(row.billing);
  const shipping = asObject(row.shipping);
  if (billing) changes.billing = given(billing, [...ADDRESS_FIELDS, 'phone']);
  if (shipping) changes.shipping = given(shipping, ADDRESS_FIELDS);
  return changes;
}

/** Change the name and addresses of many customers, through POST /customers/batch (update), 100 a request. */
export async function updateCustomers(client: UpstreamClient, rows: readonly CustomerRow[], redactor?: SecretRedactor): Promise<BatchOutcome> {
  const duplicate = duplicateCheck(rows, row => row.customerId, 'the same customer');
  return runBatch(rows, {
    check: (row, index) => someField(row, ['first_name', 'last_name', 'billing', 'shipping']) ?? duplicate(row, index),
    sendAll: async chunk => {
      const update = chunk.map(row => ({ id: row.customerId, ...customerChanges(row) }));
      const body = await rowWrite(client.post('/customers/batch', { update }));
      return batchAnswers(chunk, body, 'update', row => row.customerId, (row, entry) => {
        const parsed = customer.safeParse(entry);
        return parsed.success && confirms(parsed.data, customerChanges(row))
          ? { status: 'ok', result: parsed.data }
          : { status: 'unknown', reason: NOT_SHOWN };
      });
    },
    chunkSize: WOO_BATCH_CHUNK,
    describeError: describe(redactor),
  });
}

// ---------------------------------------------------------------------------
// Deletes: one row at a time through the single-row delete (to the trash)

/** A row whose delete threw before its DELETE was sent: nothing was deleted. Keeps the status, so a 401/403/429 stops. */
export class RowNotDeletedError extends BatchRowNotSentError {
  readonly status: number | undefined;
  constructor(message: string, cause: unknown) {
    super(message);
    this.name = 'RowNotDeletedError';
    this.status = errorStatus(cause);
  }
}

/** One delete: an error before its DELETE is `failed` (nothing deleted); the DELETE itself is wrapped in rowWrite. */
async function deleteRow(remove: (write: <T>(sent: Promise<T>) => Promise<T>) => Promise<Json>, redactor?: SecretRedactor): Promise<Json> {
  let sent = false;
  try {
    return await remove(request => {
      sent = true;
      return rowWrite(request);
    });
  } catch (error) {
    if (sent) throw error;
    throw new RowNotDeletedError(formatUnknownError(error, redactor), error);
  }
}

/**
 * Move many products that were never sold to the trash. The products are read first (100 a request): one that is not
 * found, is in the trash or has sold refuses the whole call before anything is deleted. Then each row through
 * delete_product, which reads the product again and searches the orders for it before its delete.
 */
export async function deleteProducts(client: UpstreamClient, rows: readonly { productId: number }[], redactor?: SecretRedactor): Promise<BatchOutcome> {
  const current = await readByIds(client, '/products', product, rows.map(row => row.productId));
  const duplicate = duplicateCheck(rows, row => row.productId, 'the same product');
  return runBatch(rows, {
    check: (row, index) => {
      const found = current.get(row.productId);
      if (!found) return 'WooCommerce did not find the product, or it is in the trash';
      if (found.status === 'trash') return 'the product is already in the trash';
      const sold = found.total_sales === undefined ? undefined : Number(found.total_sales);
      if (sold === undefined || !Number.isSafeInteger(sold)) return 'WooCommerce did not say whether the product has sold';
      if (sold > 0) return 'the product has been sold, so it has history in the shop';
      return duplicate(row, index);
    },
    sendOne: row => deleteRow(write => deleteProduct(client, row, write), redactor),
    describeError: describe(redactor),
  });
}

/**
 * Move many coupons that were never used to the trash. The coupons are read first (100 a request): one that is not
 * found, is in the trash or has been used refuses the whole call before anything is deleted. Then each row through
 * delete_coupon, which reads the coupon again before its delete.
 */
export async function deleteCoupons(client: UpstreamClient, rows: readonly { couponId: number }[], redactor?: SecretRedactor): Promise<BatchOutcome> {
  const current = await readByIds(client, '/coupons', coupon, rows.map(row => row.couponId));
  const duplicate = duplicateCheck(rows, row => row.couponId, 'the same coupon');
  return runBatch(rows, {
    check: (row, index) => {
      const found = current.get(row.couponId);
      if (!found) return 'WooCommerce did not find the coupon, or it is in the trash';
      if (found.status === 'trash') return 'the coupon is already in the trash';
      if (found.usage_count === undefined) return 'WooCommerce did not say whether the coupon has been used';
      if (found.usage_count > 0) return 'the coupon has been used, so it has history in the shop';
      return duplicate(row, index);
    },
    sendOne: row => deleteRow(write => deleteCoupon(client, row, write), redactor),
    describeError: describe(redactor),
  });
}
