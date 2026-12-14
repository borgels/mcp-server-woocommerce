import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createHmac, createHash } from 'node:crypto';
import { z } from 'zod/v4';
import {
  DELETE_TOOL_ANNOTATIONS,
  READ_TOOL_ANNOTATIONS,
  UNTRUSTED_CONTENT_NOTE,
  UNTRUSTED_RESULT_NOTE,
  WRITE_TOOL_ANNOTATIONS,
} from '../woocommerce/annotations.js';
import { assertAuditLogWritable, auditTarget, newRequestId, writeAuditEvent } from '../woocommerce/audit.js';
import { readOnlyClient, type UpstreamClient } from '../woocommerce/client.js';
import { formatUnknownError, redactDeep, type SecretRedactor } from '../errors.js';
import { withheldBatchResult, withheldResult } from '../fallbacks.js';
import { batchChangedNothing, batchItems, batchOutputShape, batchSummary, MAX_BATCH_ITEMS, type BatchOutcome } from '../batch.js';
import {
  createDraftProducts,
  deleteCoupons,
  deleteProducts,
  updateCustomers,
  updateOrderStatuses,
  updateProducts,
  WOO_BATCH_CHUNK,
} from '../woocommerce/batches.js';
import { leaksSecret } from '../key-admission.js';
import { getSalesByDay, SALES_DEFAULT_DAYS, SALES_MAX_DAYS, salesArgsRefusal, salesByDayOutputShape } from '../woocommerce/sales.js';
import {
  addOrderNote,
  checkConnection,
  createDraftProduct,
  deleteCoupon,
  deleteProduct,
  getCustomer,
  getOrder,
  getProduct,
  getSalesReport,
  listCoupons,
  listCustomers,
  listOrderNotes,
  listOrderRefunds,
  listOrders,
  listProducts,
  MAX_PER_PAGE,
  ORDER_STATUSES,
  recordRefund,
  refundPayment,
  SETTABLE_ORDER_STATUSES,
  updateCustomer,
  updateOrderStatus,
  updateProduct,
} from '../woocommerce/resources.js';
import {
  checkInputPolicy,
  checkToolPolicy,
  currentInstancePolicy,
  isToolDisabled,
  redactInScope,
  runInCallScope,
  validatePolicyConfig,
} from '../woocommerce/policy.js';
import { CURRENCY_PATTERN, isAmount, isCurrency, isIsoDate, isRecordId, MAX_AMOUNT, PRICE_PATTERN } from '../woocommerce/values.js';

type ToolAnnotations = typeof READ_TOOL_ANNOTATIONS | typeof WRITE_TOOL_ANNOTATIONS | typeof DELETE_TOOL_ANNOTATIONS;

/**
 * One upstream request a tool may make: `read` or `write`, the HTTP method
 * and the path template relative to the REST API base (`{name}` marks a
 * caller-supplied segment). Published in the gateway tool catalog so a host
 * can see what each tool touches; keep it in step with the handler.
 */
export interface UpstreamOperation {
  access: 'read' | 'write';
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  path: string;
}

/** A client that carries the redactor of its instance (WooCommerceClient does). */
export interface RedactingClient extends UpstreamClient {
  readonly redactor: SecretRedactor;
}

/** What a write tool does. */
export type WooCommerceChangeAction = 'create' | 'update' | 'set_status' | 'add_note' | 'record_refund' | 'refund_payment' | 'delete';

/** The kind of record a write tool touches. */
export type WooCommerceChangeRecord = 'order' | 'order_note' | 'refund' | 'product' | 'customer' | 'coupon';

/**
 * The type a logged value must have; anything else is left out of the values.
 *   recordId  a WooCommerce id (a positive integer), in clear
 *   amount    a positive amount of at most two decimals, in clear
 *   currency  an ISO 4217 code, in clear
 *   date      a date YYYY-MM-DD, in clear
 *   count     the number of entries in a list, never the entries
 *   flag      true or false, in clear
 *   kind      one value from a fixed list the tool's schema allows, in clear
 *   pseudonym a value the shop chose (a SKU). It can be any text, so it is
 *             never logged in clear: "sha256:" and 16 hex characters, or
 *             "hmac:" with a key from the host.
 * Names, addresses, notes, reasons and other free text are never log fields.
 */
export type WooCommerceLogFieldType = 'recordId' | 'amount' | 'currency' | 'date' | 'count' | 'flag' | 'kind' | 'pseudonym';

export interface WooCommerceLogField {
  readonly name: string;
  readonly type: WooCommerceLogFieldType;
}

/**
 * Write tools only: what the change does, for a host that logs a change
 * before it is sent. `logFields` are the input fields that identify it, each
 * with the one type its value must have.
 */
export interface WooCommerceChangeSpec {
  readonly action: WooCommerceChangeAction;
  readonly record: WooCommerceChangeRecord;
  /**
   * True only for refund_payment, which has the payment gateway pay money back (api_refund true). A recorded refund
   * (record_refund) is an entry in the shop; api_refund is false.
   */
  readonly movesMoney: boolean;
  readonly logFields: readonly WooCommerceLogField[];
}

/**
 * One definition per tool, shared by the MCP server and the gateway entry
 * point: same input schema, same handler, same policy and audit path.
 */
export interface ToolDefinition<S extends z.ZodRawShape = z.ZodRawShape> {
  /** MCP tool name (`woocommerce_*`). The gateway exposes it without the prefix. */
  name: string;
  title: string;
  description: string;
  inputShape: S;
  /** Strict object built from inputShape: unknown arguments are rejected. */
  inputSchema: z.ZodObject;
  /** The fixed form of the tool's answer (MCP outputSchema), when it has one. */
  outputShape?: z.ZodRawShape;
  /** Strict object built from outputShape. */
  outputSchema?: z.ZodObject;
  annotations: ToolAnnotations;
  /** Whether the result carries upstream content (vs. server metadata). */
  returnsUpstreamContent: boolean;
  /** Short human-readable summary used by the gateway result text. */
  summary: string;
  /** Every upstream request the handler may make. */
  upstream: readonly UpstreamOperation[];
  /** True when the tool can read more than its name says. None of these tools does. */
  broad?: boolean;
  /** Write tools: what the change does. */
  change?: WooCommerceChangeSpec;
  /** True when a person should confirm each call outside the chat before it runs: a refund that moves money. */
  requiresConfirmation?: boolean;
  /**
   * A batch tool (src/batch.ts): its input has `items` with 1 to `maxItems` rows, and its answer one outcome per row.
   * `itemLogFields` names the fields of a row that a host may log per row before the call (ids, amounts, quantities
   * and fixed values, never free text). Published as `batch` in the gateway catalog.
   */
  batch?: { maxItems: number; itemLogFields: readonly string[] };
  /** Cross-field checks the schema shape cannot express. Returns a refusal or undefined. */
  check?: (input: Record<string, unknown>) => string | undefined;
  /**
   * Read-only tools (readOnlyHint) receive a client view that refuses
   * non-GET requests, so a mis-annotated tool cannot write.
   */
  handler: (client: UpstreamClient, input: z.infer<z.ZodObject<S>>) => Promise<unknown>;
}

function defineTool<S extends z.ZodRawShape>(definition: Omit<ToolDefinition<S>, 'inputSchema' | 'outputSchema'>): ToolDefinition {
  const description = definition.returnsUpstreamContent
    ? `${definition.description} ${UNTRUSTED_CONTENT_NOTE}`
    : definition.description;
  return {
    ...definition,
    description,
    inputSchema: z.strictObject(definition.inputShape),
    ...(definition.outputShape ? { outputSchema: z.strictObject(definition.outputShape) } : {}),
  } as unknown as ToolDefinition;
}

const change = (
  action: WooCommerceChangeAction,
  record: WooCommerceChangeRecord,
  logFields: Record<string, WooCommerceLogFieldType>,
  movesMoney = false,
): WooCommerceChangeSpec => ({
  action,
  record,
  movesMoney,
  logFields: Object.entries(logFields).map(([name, type]) => ({ name, type })),
});

// ---------------------------------------------------------------------------
// Schemas

const recordId = (what: string) => z.number().int().positive().max(Number.MAX_SAFE_INTEGER).describe(what);
const dateSchema = z.string().trim().refine(isIsoDate, 'must be a date written YYYY-MM-DD');
const text = (max: number) => z.string().trim().min(1).max(max);
const priceSchema = z.string().trim().regex(PRICE_PATTERN).describe('A price as a decimal string, e.g. "199.95".');
const pageShape = {
  page: z.number().int().min(1).max(10_000).optional().describe('Page number, from 1 (default 1).'),
  perPage: z.number().int().min(1).max(MAX_PER_PAGE).optional().describe(`Rows per page (default 20, at most ${MAX_PER_PAGE}).`),
  order: z.enum(['asc', 'desc']).optional().describe('Sort direction.'),
};
const addressShape = {
  first_name: text(100).optional(),
  last_name: text(100).optional(),
  company: text(200).optional(),
  address_1: text(200).optional(),
  address_2: text(200).optional(),
  city: text(100).optional(),
  state: text(100).optional(),
  postcode: text(20).optional(),
  country: z.string().trim().regex(/^[A-Z]{2}$/).optional().describe('ISO 3166-1 alpha-2, e.g. DK.'),
};

const productFieldsShape = {
  sku: text(100).optional().describe('Stock keeping unit; must be unique in the shop.'),
  regular_price: priceSchema.optional(),
  sale_price: z.union([priceSchema, z.literal('')]).optional().describe('Sale price as a decimal string, or "" to end the sale.'),
  description: text(10_000).optional(),
  short_description: text(2_000).optional(),
  manage_stock: z.boolean().optional().describe('Keep stock for the product.'),
  stock_quantity: z.number().int().min(0).max(10_000_000).optional().describe('Stock quantity (with manage_stock).'),
  stock_status: z.enum(['instock', 'outofstock', 'onbackorder']).optional(),
};

/** The input of a refund: recorded only (record_refund) or paid back through the payment gateway (refund_payment). */
const refundShape = (amountText: string) => ({
  orderId: recordId('The order id.'),
  amount: z
    .number()
    .refine(isAmount, `must be more than 0 and at most ${MAX_AMOUNT}, with at most two decimals`)
    .describe(amountText),
  currency: z.string().trim().regex(CURRENCY_PATTERN).describe("The order's currency, e.g. DKK, as a check."),
  reason: text(500).optional().describe('Reason for the refund, kept on the order.'),
});

function atLeastOneChange(fields: readonly string[]) {
  return (input: Record<string, unknown>): string | undefined =>
    fields.some(field => input[field] !== undefined) ? undefined : 'Nothing to change: give at least one field.';
}

const WRITE_NOTE = 'Off unless writes are enabled (WOOCOMMERCE_ENABLE_WRITES, or the gateway host policy enableWrites).';

/** The text every batch tool's description ends with. */
const BATCH_NOTE = `Up to ${MAX_BATCH_ITEMS} rows per call (items). Every row is checked before anything is sent, and two rows may not change the same record; the answer has one outcome per row: ok, failed (not changed, with the reason) or unknown (may have been changed: check it before repeating it). Repeat only failed rows.`;
const BATCH_ENDPOINT_NOTE = `Sent through WooCommerce's batch endpoint, ${WOO_BATCH_CHUNK} rows per request; each row succeeds or fails on its own.`;

/** The client's redactor, when it has one: a row's reason is redacted with it. */
function redactorOf(client: UpstreamClient): SecretRedactor | undefined {
  return (client as Partial<RedactingClient>).redactor;
}

const productUpdateRow = {
  productId: recordId('The product id.'),
  name: text(200).optional(),
  status: z.enum(['draft', 'pending', 'private', 'publish']).optional(),
  ...productFieldsShape,
};
const customerUpdateRow = {
  customerId: recordId('The customer id.'),
  first_name: text(100).optional(),
  last_name: text(100).optional(),
  billing: z.strictObject({ ...addressShape, phone: text(50).optional() }).optional(),
  shipping: z.strictObject(addressShape).optional(),
};

export const WOOCOMMERCE_TOOLS: ToolDefinition[] = [
  defineTool({
    name: 'woocommerce_check_connection',
    title: 'Check WooCommerce connection',
    description: 'Check that the shop address and API key work, by reading one order. Returns only whether it works and the number of orders.',
    inputShape: {},
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Checked the connection.',
    upstream: [{ access: 'read', method: 'GET', path: '/orders' }],
    handler: async client => checkConnection(client),
  }),
  defineTool({
    name: 'woocommerce_get_sales_report',
    title: 'Sales report (WooCommerce)',
    description:
      'Totals for a period: gross and net sales, orders, items, tax, shipping, refunds and discounts, also per day or month. No customers or orders, only sums.',
    inputShape: {
      period: z.enum(['week', 'month', 'last_month', 'year']).optional().describe('A fixed period. Or give dateMin and dateMax.'),
      dateMin: dateSchema.optional().describe('First day, YYYY-MM-DD.'),
      dateMax: dateSchema.optional().describe('Last day, YYYY-MM-DD.'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched the sales report.',
    upstream: [{ access: 'read', method: 'GET', path: '/reports/sales' }],
    check: input => {
      if (input.period !== undefined) return input.dateMin !== undefined || input.dateMax !== undefined ? 'Give period or dates, not both.' : undefined;
      if (input.dateMin === undefined || input.dateMax === undefined) return 'Give period, or both dateMin and dateMax.';
      return String(input.dateMax) < String(input.dateMin) ? 'dateMax is before dateMin.' : undefined;
    },
    handler: async (client, input) => getSalesReport(client, input),
  }),
  defineTool({
    name: 'woocommerce_sales_by_day',
    title: 'Sales per day (WooCommerce)',
    description: `What the shop has sold, per day: the number of orders and their totals added up, for every day from fromDate to toDate (both included, at most ${SALES_MAX_DAYS} days) or for the last number of days given in days (default ${SALES_DEFAULT_DAYS}, today included). Counted are orders with the status processing or completed (paid); on-hold (waiting for a payment such as a bank transfer), pending, cancelled, failed, refunded, deleted and draft orders are not. The amount is the order total as WooCommerce shows it, VAT, shipping and fees included; a partial refund on a counted order is not subtracted. An order's day is the day it was created, in the shop's time, and today is the shop's today (Denmark's when no order shows the shop's time). All sums are in one currency, the one most of the orders are in; orders in another currency are only counted in notInCurrency. Only sums: no orders, customers or products.`,
    inputShape: {
      fromDate: dateSchema.optional().describe('First day, YYYY-MM-DD. Give it with toDate.'),
      toDate: dateSchema.optional().describe('Last day, YYYY-MM-DD, included.'),
      days: z.number().int().min(1).max(SALES_MAX_DAYS).optional().describe(`The last days to and with today (default ${SALES_DEFAULT_DAYS}). Instead of fromDate and toDate.`),
    },
    outputShape: salesByDayOutputShape,
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: false,
    summary: 'Summed sales per day.',
    upstream: [{ access: 'read', method: 'GET', path: '/orders' }],
    check: salesArgsRefusal,
    handler: async (client, input) => getSalesByDay(client, input),
  }),
  defineTool({
    name: 'woocommerce_list_orders',
    title: 'List orders (WooCommerce)',
    description:
      'Orders, one page at a time, newest first: number, status, total, VAT, dates, customer id and name, payment method and number of lines. Filters as WooCommerce documents them.',
    inputShape: {
      status: z.enum(ORDER_STATUSES).optional().describe('Only orders with this status.'),
      customer: recordId('Only orders of this customer id.').optional(),
      product: recordId('Only orders with this product id.').optional(),
      search: text(100).optional().describe('Text to search for.'),
      after: dateSchema.optional().describe('Only orders created after this date, YYYY-MM-DD.'),
      before: dateSchema.optional().describe('Only orders created before this date, YYYY-MM-DD.'),
      orderby: z.enum(['date', 'modified', 'id']).optional(),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed orders.',
    upstream: [{ access: 'read', method: 'GET', path: '/orders' }],
    handler: async (client, input) => listOrders(client, input),
  }),
  defineTool({
    name: 'woocommerce_get_order',
    title: 'Get order (WooCommerce)',
    description:
      "One order with its lines, shipping, fees, coupons, refunds, billing and shipping address and the customer's note. The customer's IP address, browser, order key, transaction id and meta data are left out.",
    inputShape: { orderId: recordId('The order id (not the order number), from list_orders.') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched order.',
    upstream: [{ access: 'read', method: 'GET', path: '/orders/{orderId}' }],
    handler: async (client, input) => getOrder(client, input),
  }),
  defineTool({
    name: 'woocommerce_list_order_notes',
    title: 'List order notes (WooCommerce)',
    description: 'The notes on an order: private notes and notes the customer was sent.',
    inputShape: {
      orderId: recordId('The order id.'),
      type: z.enum(['any', 'customer', 'internal']).optional().describe('any (default), customer or internal.'),
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed order notes.',
    upstream: [{ access: 'read', method: 'GET', path: '/orders/{orderId}/notes' }],
    handler: async (client, input) => listOrderNotes(client, input),
  }),
  defineTool({
    name: 'woocommerce_list_order_refunds',
    title: 'List order refunds (WooCommerce)',
    description: 'The refunds of an order: amount, reason, and whether the money was refunded through the payment gateway.',
    inputShape: { orderId: recordId('The order id.') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed refunds.',
    upstream: [{ access: 'read', method: 'GET', path: '/orders/{orderId}/refunds' }],
    handler: async (client, input) => listOrderRefunds(client, input),
  }),
  defineTool({
    name: 'woocommerce_list_products',
    title: 'List products (WooCommerce)',
    description: 'Products, one page at a time: name, SKU, type, status, prices, stock and categories. Filters as WooCommerce documents them.',
    inputShape: {
      search: text(100).optional().describe('Text to search for.'),
      sku: text(100).optional().describe('One SKU.'),
      status: z.enum(['any', 'draft', 'pending', 'private', 'publish']).optional(),
      stock_status: z.enum(['instock', 'outofstock', 'onbackorder']).optional(),
      category: z.string().trim().regex(/^\d{1,18}$/).optional().describe('A category id.'),
      type: z.enum(['simple', 'grouped', 'external', 'variable']).optional(),
      orderby: z.enum(['date', 'modified', 'id', 'title', 'price', 'popularity']).optional(),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed products.',
    upstream: [{ access: 'read', method: 'GET', path: '/products' }],
    handler: async (client, input) => listProducts(client, input),
  }),
  defineTool({
    name: 'woocommerce_get_product',
    title: 'Get product (WooCommerce)',
    description: 'One product with prices, stock, categories and descriptions. A variable product lists the ids of its variations.',
    inputShape: { productId: recordId('The product id.') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched product.',
    upstream: [{ access: 'read', method: 'GET', path: '/products/{productId}' }],
    handler: async (client, input) => getProduct(client, input),
  }),
  defineTool({
    name: 'woocommerce_list_customers',
    title: 'List customers (WooCommerce)',
    description:
      'Registered customers, one page at a time: name, e-mail, company, city and phone. Guests who ordered without an account are only on their orders.',
    inputShape: {
      search: text(100).optional().describe('Text to search for.'),
      email: z.email().max(200).optional().describe('One e-mail address.'),
      orderby: z.enum(['id', 'name', 'registered_date']).optional(),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed customers.',
    upstream: [{ access: 'read', method: 'GET', path: '/customers' }],
    handler: async (client, input) => listCustomers(client, input),
  }),
  defineTool({
    name: 'woocommerce_get_customer',
    title: 'Get customer (WooCommerce)',
    description: 'One customer with billing and shipping address. Username, role and meta data are left out.',
    inputShape: { customerId: recordId('The customer id.') },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Fetched customer.',
    upstream: [{ access: 'read', method: 'GET', path: '/customers/{customerId}' }],
    handler: async (client, input) => getCustomer(client, input),
  }),
  defineTool({
    name: 'woocommerce_list_coupons',
    title: 'List coupons (WooCommerce)',
    description:
      'Coupons, one page at a time: code, amount, discount type, expiry date, usage limit and how many times each was used. Who used a coupon is left out.',
    inputShape: {
      search: text(100).optional().describe('Text to search for.'),
      code: text(100).optional().describe('One coupon code.'),
      orderby: z.enum(['date', 'modified', 'id', 'title']).optional(),
      ...pageShape,
    },
    annotations: READ_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Listed coupons.',
    upstream: [{ access: 'read', method: 'GET', path: '/coupons' }],
    handler: async (client, input) => listCoupons(client, input),
  }),

  // -------------------------------------------------------------------------
  // Writes. No tool creates or changes coupons, users, settings or payment methods, or sends a customer note. The
  // batch tools use the batch endpoints for create and update only. The delete tools delete only what has no history.

  defineTool({
    name: 'woocommerce_update_order_status',
    title: 'Change order status (WooCommerce)',
    description: `Move an order to processing, on-hold, completed or cancelled. Reads it first and refuses an order that is refunded, failed or deleted, or already has the status. WooCommerce may e-mail the customer as the shop's e-mail settings say (for example when an order is completed). No money moves. ${WRITE_NOTE}`,
    inputShape: {
      orderId: recordId('The order id.'),
      status: z.enum(SETTABLE_ORDER_STATUSES).describe('processing, on-hold, completed or cancelled.'),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Changed order status.',
    upstream: [
      { access: 'read', method: 'GET', path: '/orders/{orderId}' },
      { access: 'write', method: 'PUT', path: '/orders/{orderId}' },
    ],
    change: change('set_status', 'order', { orderId: 'recordId', status: 'kind' }),
    handler: async (client, input) => updateOrderStatus(client, input),
  }),
  defineTool({
    name: 'woocommerce_add_order_note',
    title: 'Add private order note (WooCommerce)',
    description: `Add a private note to an order, for the shop's staff. The customer is never notified: customer_note is always false. ${WRITE_NOTE}`,
    inputShape: { orderId: recordId('The order id.'), note: text(2000).describe('The note.') },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Added order note.',
    upstream: [{ access: 'write', method: 'POST', path: '/orders/{orderId}/notes' }],
    change: change('add_note', 'order_note', { orderId: 'recordId' }),
    handler: async (client, input) => addOrderNote(client, input),
  }),
  defineTool({
    name: 'woocommerce_record_refund',
    title: 'Record refund (WooCommerce)',
    description: `Record a refund on an order in the shop, without paying any money back: api_refund is always false, so the payment gateway is not asked to refund. The money is refunded by a person in the payment provider, or with refund_payment. Stock is not restocked. Reads the order first and refuses when it is not processing, on-hold or completed, the currency differs, or the amount is more than is left to refund. Refunds of one order run one at a time in this server. ${WRITE_NOTE}`,
    inputShape: refundShape('Amount to record as refunded, in the order currency.'),
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Recorded refund.',
    upstream: [
      { access: 'read', method: 'GET', path: '/orders/{orderId}' },
      { access: 'write', method: 'POST', path: '/orders/{orderId}/refunds' },
    ],
    change: change('record_refund', 'refund', { orderId: 'recordId', amount: 'amount', currency: 'currency' }),
    handler: async (client, input) => recordRefund(client, input),
  }),
  defineTool({
    name: 'woocommerce_refund_payment',
    title: 'Refund payment through the payment gateway (WooCommerce)',
    description: `Refund money on an order to the customer through the order's payment gateway: the refund is created with api_refund true, so the payment gateway pays the amount back. This moves money and cannot be undone; a person should confirm each call outside the chat. When the gateway cannot refund, the shop answers with an error and keeps no refund. Stock is not restocked. Reads the order first and refuses when it is not processing, on-hold or completed, the currency differs, or the amount is more than is left to refund. Refunds of one order run one at a time in this server. ${WRITE_NOTE}`,
    inputShape: refundShape('Amount to pay back, in the order currency.'),
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Refunded payment.',
    upstream: [
      { access: 'read', method: 'GET', path: '/orders/{orderId}' },
      { access: 'write', method: 'POST', path: '/orders/{orderId}/refunds' },
    ],
    change: change('refund_payment', 'refund', { orderId: 'recordId', amount: 'amount', currency: 'currency' }, true),
    requiresConfirmation: true,
    handler: async (client, input) => refundPayment(client, input),
  }),
  defineTool({
    name: 'woocommerce_create_draft_product',
    title: 'Create draft product (WooCommerce)',
    description: `Create a simple product as a draft; it is not shown in the shop until someone publishes it. ${WRITE_NOTE}`,
    inputShape: { name: text(200).describe('Product name.'), ...productFieldsShape },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created draft product.',
    upstream: [{ access: 'write', method: 'POST', path: '/products' }],
    change: change('create', 'product', { sku: 'pseudonym', manage_stock: 'flag' }),
    handler: async (client, input) => createDraftProduct(client, input),
  }),
  defineTool({
    name: 'woocommerce_update_product',
    title: 'Update product (WooCommerce)',
    description: `Change the fields given on a product: name, SKU, prices, descriptions, stock or status (draft, pending, private, publish). Fields left out stay as they are. Variations of a variable product are not changed here. ${WRITE_NOTE}`,
    inputShape: {
      productId: recordId('The product id.'),
      name: text(200).optional(),
      status: z.enum(['draft', 'pending', 'private', 'publish']).optional(),
      ...productFieldsShape,
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated product.',
    upstream: [{ access: 'write', method: 'PUT', path: '/products/{productId}' }],
    change: change('update', 'product', { productId: 'recordId', status: 'kind', stock_status: 'kind', manage_stock: 'flag' }),
    check: atLeastOneChange(['name', 'status', ...Object.keys(productFieldsShape)]),
    handler: async (client, input) => updateProduct(client, input),
  }),
  defineTool({
    name: 'woocommerce_update_customer',
    title: 'Update customer (WooCommerce)',
    description: `Change a customer's name, billing address and phone, or shipping address. The login e-mail, the billing e-mail, the password and the role cannot be changed here. ${WRITE_NOTE}`,
    inputShape: {
      customerId: recordId('The customer id.'),
      first_name: text(100).optional(),
      last_name: text(100).optional(),
      billing: z.strictObject({ ...addressShape, phone: text(50).optional() }).optional(),
      shipping: z.strictObject(addressShape).optional(),
    },
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated customer.',
    upstream: [{ access: 'write', method: 'PUT', path: '/customers/{customerId}' }],
    change: change('update', 'customer', { customerId: 'recordId' }),
    check: atLeastOneChange(['first_name', 'last_name', 'billing', 'shipping']),
    handler: async (client, input) => updateCustomer(client, input),
  }),

  // -------------------------------------------------------------------------
  // Changes in batch (src/batch.ts): many rows of an everyday change in one call.

  defineTool({
    name: 'woocommerce_update_products',
    title: 'Update products (WooCommerce)',
    description: `Change the fields given on many products, as update_product does for one: name, SKU, prices, descriptions, stock or status. Fields left out stay as they are; variations are not changed here. ${BATCH_ENDPOINT_NOTE} ${BATCH_NOTE} ${WRITE_NOTE}`,
    inputShape: { items: batchItems(z.strictObject(productUpdateRow)) },
    outputShape: batchOutputShape(),
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated products.',
    upstream: [{ access: 'write', method: 'POST', path: '/products/batch' }],
    change: change('update', 'product', { items: 'count' }),
    batch: {
      maxItems: MAX_BATCH_ITEMS,
      itemLogFields: ['productId', 'status', 'regular_price', 'sale_price', 'manage_stock', 'stock_quantity', 'stock_status'],
    },
    handler: async (client, input) => updateProducts(client, input.items, redactorOf(client)),
  }),
  defineTool({
    name: 'woocommerce_update_order_statuses',
    title: 'Change status of orders (WooCommerce)',
    description: `Move many orders to processing, on-hold, completed or cancelled, as update_order_status does for one. Reads the orders first: an order that is not found, is refunded, failed or deleted, or already has the status refuses the whole call before anything is changed. WooCommerce may e-mail the customers as the shop's e-mail settings say. No money moves. ${BATCH_ENDPOINT_NOTE} ${BATCH_NOTE} ${WRITE_NOTE}`,
    inputShape: {
      items: batchItems(
        z.strictObject({
          orderId: recordId('The order id.'),
          status: z.enum(SETTABLE_ORDER_STATUSES).describe('processing, on-hold, completed or cancelled.'),
        }),
      ),
    },
    outputShape: batchOutputShape(),
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Changed status of orders.',
    upstream: [
      { access: 'read', method: 'GET', path: '/orders' },
      { access: 'write', method: 'POST', path: '/orders/batch' },
    ],
    change: change('set_status', 'order', { items: 'count' }),
    batch: { maxItems: MAX_BATCH_ITEMS, itemLogFields: ['orderId', 'status'] },
    handler: async (client, input) => updateOrderStatuses(client, input.items, redactorOf(client)),
  }),
  defineTool({
    name: 'woocommerce_create_draft_products',
    title: 'Create draft products (WooCommerce)',
    description: `Create many simple products as drafts, as create_draft_product does for one; none is shown in the shop until someone publishes it. ${BATCH_ENDPOINT_NOTE} ${BATCH_NOTE} ${WRITE_NOTE}`,
    inputShape: { items: batchItems(z.strictObject({ name: text(200).describe('Product name.'), ...productFieldsShape })) },
    outputShape: batchOutputShape(),
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Created draft products.',
    upstream: [{ access: 'write', method: 'POST', path: '/products/batch' }],
    change: change('create', 'product', { items: 'count' }),
    // A new product has no id before WooCommerce answers, and its name and SKU are the shop's text.
    batch: { maxItems: MAX_BATCH_ITEMS, itemLogFields: ['regular_price', 'sale_price', 'manage_stock', 'stock_quantity', 'stock_status'] },
    handler: async (client, input) => createDraftProducts(client, input.items, redactorOf(client)),
  }),
  defineTool({
    name: 'woocommerce_update_customers',
    title: 'Update customers (WooCommerce)',
    description: `Change the name, billing address and phone, or shipping address of many customers, as update_customer does for one. The login e-mail, the billing e-mail, the password and the role cannot be changed here. ${BATCH_ENDPOINT_NOTE} ${BATCH_NOTE} ${WRITE_NOTE}`,
    inputShape: { items: batchItems(z.strictObject(customerUpdateRow)) },
    outputShape: batchOutputShape(),
    annotations: WRITE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Updated customers.',
    upstream: [{ access: 'write', method: 'POST', path: '/customers/batch' }],
    change: change('update', 'customer', { items: 'count' }),
    batch: { maxItems: MAX_BATCH_ITEMS, itemLogFields: ['customerId'] },
    handler: async (client, input) => updateCustomers(client, input.items, redactorOf(client)),
  }),
  defineTool({
    name: 'woocommerce_delete_products',
    title: 'Delete products without sales (WooCommerce)',
    description: `Move many products that have never been sold to the shop's trash, as delete_product does for one: a person can restore them in WordPress until the trash is emptied. Reads the products first: one that is not found, is in the trash or has sold refuses the whole call before anything is deleted. Then one product at a time, each read again and searched for on the shop's orders before its delete; one found on an order is not deleted (failed). WooCommerce's batch endpoint is not used, because it deletes for good. ${BATCH_NOTE} ${WRITE_NOTE}`,
    inputShape: { items: batchItems(z.strictObject({ productId: recordId('The product id.') })) },
    outputShape: batchOutputShape(),
    annotations: DELETE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Moved products to the trash.',
    upstream: [
      { access: 'read', method: 'GET', path: '/products' },
      { access: 'read', method: 'GET', path: '/products/{productId}' },
      { access: 'read', method: 'GET', path: '/orders' },
      { access: 'write', method: 'DELETE', path: '/products/{productId}' },
    ],
    change: change('delete', 'product', { items: 'count' }),
    batch: { maxItems: MAX_BATCH_ITEMS, itemLogFields: ['productId'] },
    handler: async (client, input) => deleteProducts(client, input.items, redactorOf(client)),
  }),
  defineTool({
    name: 'woocommerce_delete_coupons',
    title: 'Delete unused coupons (WooCommerce)',
    description: `Move many coupons that have never been used to the shop's trash, as delete_coupon does for one: a person can restore them in WordPress until the trash is emptied. Reads the coupons first: one that is not found, is in the trash or has been used refuses the whole call before anything is deleted. Then one coupon at a time, each read again before its delete. WooCommerce's batch endpoint is not used, because it deletes for good. ${BATCH_NOTE} ${WRITE_NOTE}`,
    inputShape: { items: batchItems(z.strictObject({ couponId: recordId('The coupon id, from list_coupons.') })) },
    outputShape: batchOutputShape(),
    annotations: DELETE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Moved coupons to the trash.',
    upstream: [
      { access: 'read', method: 'GET', path: '/coupons' },
      { access: 'read', method: 'GET', path: '/coupons/{couponId}' },
      { access: 'write', method: 'DELETE', path: '/coupons/{couponId}' },
    ],
    change: change('delete', 'coupon', { items: 'count' }),
    batch: { maxItems: MAX_BATCH_ITEMS, itemLogFields: ['couponId'] },
    handler: async (client, input) => deleteCoupons(client, input.items, redactorOf(client)),
  }),

  // -------------------------------------------------------------------------
  // Deletes. Each reads the record first and refuses one with history; marked destructive.

  defineTool({
    name: 'woocommerce_delete_product',
    title: 'Delete product without sales (WooCommerce)',
    description: `Move a product that has never been sold to the shop's trash, where a person can restore it in WordPress until the trash is emptied (after 30 days by default). Reads the product and the shop's orders first, and refuses a product that is already in the trash, has sold, or is on any order: a product with orders has history and is not deleted here. Variations of a variable product go with it. ${WRITE_NOTE}`,
    inputShape: { productId: recordId('The product id.') },
    annotations: DELETE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Moved product to the trash.',
    upstream: [
      { access: 'read', method: 'GET', path: '/products/{productId}' },
      { access: 'read', method: 'GET', path: '/orders' },
      { access: 'write', method: 'DELETE', path: '/products/{productId}' },
    ],
    change: change('delete', 'product', { productId: 'recordId' }),
    handler: async (client, input) => deleteProduct(client, input),
  }),
  defineTool({
    name: 'woocommerce_delete_coupon',
    title: 'Delete unused coupon (WooCommerce)',
    description: `Move a coupon that has never been used to the shop's trash, where a person can restore it in WordPress until the trash is emptied (after 30 days by default). Reads the coupon first and refuses one that is already in the trash or has been used: a used coupon has history and is not deleted here. ${WRITE_NOTE}`,
    inputShape: { couponId: recordId('The coupon id, from list_coupons.') },
    annotations: DELETE_TOOL_ANNOTATIONS,
    returnsUpstreamContent: true,
    summary: 'Moved coupon to the trash.',
    upstream: [
      { access: 'read', method: 'GET', path: '/coupons/{couponId}' },
      { access: 'write', method: 'DELETE', path: '/coupons/{couponId}' },
    ],
    change: change('delete', 'coupon', { couponId: 'recordId' }),
    handler: async (client, input) => deleteCoupon(client, input),
  }),
];

/**
 * Validate a write call's input exactly as executeTool does before it sends
 * anything: the strict schema, then the tool's own cross-field check. Used
 * by the change resolution, so a call it accepts is one that would run.
 */
export function validateCall(tool: ToolDefinition, input: unknown): { ok: true; data: Record<string, unknown> } | { ok: false } {
  const parsed = tool.inputSchema.safeParse(input ?? {});
  if (!parsed.success) return { ok: false };
  const data = parsed.data as Record<string, unknown>;
  return tool.check?.(data) ? { ok: false } : { ok: true, data };
}

export function findTool(name: string): ToolDefinition | undefined {
  return WOOCOMMERCE_TOOLS.find(tool => tool.name === name);
}

/** The pseudonym of a value: HMAC-SHA-256 with the host's key, else SHA-256; 16 hex characters with a prefix. */
export function pseudonym(value: string, key?: string | Uint8Array): string {
  if (key !== undefined && key.length > 0) {
    return `hmac:${createHmac('sha256', key).update(value).digest('hex').slice(0, 16)}`;
  }
  return `sha256:${createHash('sha256').update(value).digest('hex').slice(0, 16)}`;
}

/** A fixed word of ours or the shop's (a status such as `on-hold`). */
const KIND_VALUES = /^[A-Za-z][A-Za-z_-]{0,19}$/;

/**
 * The value of one log field when it has exactly the field's type; otherwise
 * undefined. A number the company chose comes back only as a pseudonym.
 */
export function logFieldValue(
  type: WooCommerceLogFieldType,
  value: unknown,
  pseudonymKey?: string | Uint8Array,
): string | number | boolean | undefined {
  switch (type) {
    case 'recordId':
      return isRecordId(value) ? value : undefined;
    case 'amount':
      return isAmount(value) ? value : undefined;
    case 'currency':
      return isCurrency(value) ? value : undefined;
    case 'date':
      return isIsoDate(value) ? value : undefined;
    case 'count':
      return Array.isArray(value) ? value.length : undefined;
    case 'flag':
      return typeof value === 'boolean' ? value : undefined;
    case 'kind':
      return typeof value === 'string' && KIND_VALUES.test(value) ? value : undefined;
    case 'pseudonym':
      return typeof value === 'string' && value.length > 0 && value.length <= 100 ? pseudonym(value, pseudonymKey) : undefined;
    default:
      return undefined;
  }
}

/** Validate the tool policy environment. Cheap; runs for every server instance. */
export function validateToolConfig(): void {
  validatePolicyConfig(WOOCOMMERCE_TOOLS.map(tool => tool.name));
}

/**
 * Startup checks for entry points (transports, gateway): tool policy plus a
 * writable audit log. The audit check is not repeated per HTTP request, so
 * read tools keep working if the log becomes unwritable later; write tools
 * then fail closed when their start record cannot be written.
 */
export function validateStartupConfig(): void {
  validateToolConfig();
  assertAuditLogWritable();
}

/** Tools enabled on this instance (WOOCOMMERCE_DISABLED_TOOLS removes them entirely). */
export function enabledTools(): ToolDefinition[] {
  return WOOCOMMERCE_TOOLS.filter(tool => !isToolDisabled(tool.name));
}

export function registerTools(server: McpServer, client: RedactingClient): void {
  validateToolConfig();
  for (const tool of enabledTools()) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        annotations: tool.annotations,
      },
      async (input: Record<string, unknown>) => {
        let result: { content: Array<{ type: 'text'; text: string }>; isError?: true; structuredContent?: Record<string, unknown> };
        try {
          // In a scope with this server's redactor, like a gateway call: audit records and context are redacted.
          const data = await runInCallScope({ redactor: client.redactor }, () => executeTool(tool, client, input));
          // Shop data can echo the key, in values or in object keys: redacted as data before it is serialised (a
          // serialised key is escaped and no longer matches), as on the gateway.
          result = mcpToolResult(tool, redactDeep(redactDeep(data, client.redactor), client.redactor));
        } catch (error) {
          // Central redaction with this instance's secrets: no error text reaches the client unredacted.
          result = { isError: true, content: [{ type: 'text' as const, text: formatUnknownError(error, client.redactor) }] };
        }
        // The same last check as the gateway: a result that still holds the whole key or secret is withheld whole.
        // A withheld batch never reads as if nothing happened: its rows may have been carried out.
        if (!leaksSecret(result, client.redactor)) return result;
        return tool.batch ? withheldBatchResult() : withheldResult();
      },
    );
  }
}

/** Optional call context supplied by an embedding host. */
export interface CallContext {
  /** Caller identity, recorded in audit events. */
  caller?: string;
  /** Request id to reuse in audit events, for correlation with the host's own log. */
  requestId?: string;
}

function contextString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  // Redacted before it is cut short: a cut key would no longer match the redactor.
  const trimmed = redactInScope(value).trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/**
 * The audit's view of a call context. Nothing the host sends is kept in
 * clear: a request id may be any text (a name, a phone number, an address),
 * so the audit keeps its pseudonym, which still ties the lines of one call
 * together for the host that knows the key; without a request id the audit
 * makes one. The caller becomes a pseudonym the same way. Both are keyed
 * with the host's policy.pseudonymKey when given.
 */
export function normaliseCallContext(context: unknown): { requestId: string; caller?: string } {
  const value = (context && typeof context === 'object' ? context : {}) as Record<string, unknown>;
  const key = currentInstancePolicy()?.pseudonymKey;
  const given = typeof value.requestId === 'string' && value.requestId.length > 0 ? value.requestId.slice(0, 1000) : undefined;
  const requestId = given === undefined ? newRequestId() : pseudonym(given, key);
  const caller = contextString(value.caller, 320);
  return {
    requestId,
    ...(caller === undefined ? {} : { caller: pseudonym(caller, key) }),
  };
}

/**
 * Run one validated tool call through the instance policy and the audit
 * log. Used by both the MCP server and the gateway entry point.
 */
export async function executeTool(
  tool: ToolDefinition,
  client: RedactingClient,
  input: Record<string, unknown>,
  context?: CallContext,
): Promise<unknown> {
  const { requestId, caller } = normaliseCallContext(context);
  // A batch is audited as one call with its number of rows; the outcome per row goes in the finish record as counts.
  const rows = tool.batch && Array.isArray(input.items) ? input.items.length : undefined;
  const target = rows === undefined ? auditTarget(input) : { ...auditTarget(input), items: rows };
  const { redactor } = client;

  const policy = checkToolPolicy(tool.name, tool.annotations.readOnlyHint);
  const inputPolicy = policy.allowed ? checkInputPolicy(tool.name, input) : policy;
  const refusal = inputPolicy.allowed ? tool.check?.(input) : undefined;
  if (!inputPolicy.allowed || refusal) {
    const reason = inputPolicy.allowed ? (refusal as string) : inputPolicy.reason;
    await writeAuditEvent({ requestId, tool: tool.name, caller, action: 'policy_denied', target, reason }, { redactor });
    throw new Error(reason);
  }

  // Write tools fail closed: no write runs without its start record.
  await writeAuditEvent(
    { requestId, tool: tool.name, caller, action: 'start', target, reason: policy.reason },
    { required: !tool.annotations.readOnlyHint, redactor },
  );
  const startedAt = performance.now();

  try {
    const handlerClient = tool.annotations.readOnlyHint ? readOnlyClient(client, tool.name) : client;
    const result = await tool.handler(handlerClient, input as never);
    const batch = asBatchOutcome(tool, result);
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'finish',
      target: batch ? { ...target, ok: batch.ok, failed: batch.failed, unknown: batch.unknown } : target,
      status: batch && batchChangedNothing(batch) ? 'error' : 'ok',
      durationMs: Math.round(performance.now() - startedAt),
    }, { redactor });
    return result;
  } catch (error) {
    await writeAuditEvent({
      requestId,
      tool: tool.name,
      caller,
      action: 'error',
      target,
      status: 'error',
      durationMs: Math.round(performance.now() - startedAt),
      error,
    }, { redactor });
    throw error;
  }
}

/** Why a call was rejected before it ran: a fixed code, never text from the caller. */
export type RejectionCode = 'unknown_tool' | 'invalid_input';

/**
 * Audit a call rejected before execution (unknown tool or invalid input).
 * The record holds only what we wrote: a known tool name (an unknown one is
 * recorded as `unknown` with a pseudonym of what was given), the argument
 * names that the tool's schema knows, the number of other arguments, and a
 * fixed code. A caller can put a name or a text anywhere, so nothing it
 * chose is logged in clear.
 */
export async function auditRejectedCall(
  toolName: string,
  input: unknown,
  code: RejectionCode,
  context?: unknown,
): Promise<void> {
  const { requestId, caller } = normaliseCallContext(context);
  const tool = typeof toolName === 'string' ? findTool(toolName) : undefined;
  const known = new Set(tool ? Object.keys(tool.inputShape) : []);
  const keys = input && typeof input === 'object' && !Array.isArray(input) ? Object.keys(input) : [];
  const fields = keys.filter(key => known.has(key)).sort();
  await writeAuditEvent({
    requestId,
    tool: tool ? tool.name : 'unknown',
    caller,
    action: 'rejected',
    target: {
      ...(tool ? {} : { toolPseudonym: pseudonym(String(toolName).slice(0, 200)) }),
      fields,
      otherFields: keys.length - fields.length,
    },
    reason: code,
  });
}

/** Compact JSON (no pretty-printing): indentation only costs tokens. */
export function compactJson(data: unknown): string {
  return JSON.stringify(data ?? null);
}

/** The answer of a batch tool, as its handler returns it (src/batch.ts). */
export function asBatchOutcome(tool: ToolDefinition, data: unknown): BatchOutcome | undefined {
  if (!tool.batch || typeof data !== 'object' || data === null) return undefined;
  const outcome = data as Partial<BatchOutcome>;
  return Array.isArray(outcome.items) && typeof outcome.total === 'number' ? (outcome as BatchOutcome) : undefined;
}

/** In front of an answer that did not fit the tool's fixed form: the call went through, the data is below as text. */
export const OUTPUT_NOT_IN_FORM_NOTE =
  "The call succeeded, but the answer did not match the tool's declared output form, so it is given as text only below. Do not repeat the call.";

/**
 * The MCP result of a successful call. A batch says first what happened to its rows, and is an error only when every
 * row certainly failed. A tool with a fixed form also returns its data as structuredContent, after checking it against
 * the form; an answer that does not fit goes on as text only, behind a note that the call succeeded.
 */
function mcpToolResult(tool: ToolDefinition, data: unknown) {
  const content: Array<{ type: 'text'; text: string }> = [{ type: 'text', text: compactJson(data) }];
  const batch = asBatchOutcome(tool, data);
  if (batch) content.unshift({ type: 'text', text: batchSummary(batch) });
  if (tool.returnsUpstreamContent) {
    content.push({ type: 'text', text: UNTRUSTED_RESULT_NOTE });
  }
  if (batch && batchChangedNothing(batch)) return { isError: true as const, content };
  if (!tool.outputSchema) return { content };
  if (!tool.outputSchema.safeParse(data).success) {
    return { isError: true as const, content: [{ type: 'text' as const, text: OUTPUT_NOT_IN_FORM_NOTE }, ...content] };
  }
  return { content, structuredContent: data as Record<string, unknown> };
}
