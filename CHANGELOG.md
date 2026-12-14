# Changelog

## 0.7.0

- New read tool `woocommerce_sales_by_day` ("What have we sold this week?"),
  with a fixed answer form (`outputSchema` and `structuredContent`):
  `currency, asOf, fromDate, toDate, complete, notInCurrency,
  totals {amount, count}, byDay [{date, amount, count}]`, every day of the span
  included, also days without sales. Input `fromDate` and `toDate` (both
  included, at most 31 days) or `days` (1-31, default 7, today included).
- Counted: orders with status processing or completed (paid); not on-hold
  (waiting for a payment that may not come), pending, cancelled, failed,
  refunded, trash or checkout-draft. The amount is the order total as
  WooCommerce shows it, VAT, shipping and fees included; partial refunds are
  not subtracted. An order's day is the date of `date_created`, in the shop's
  time, and `asOf` and the default span follow the shop's today: the shop's
  offset from UTC is read from the newest order (`date_created` less
  `date_created_gmt`), as the REST keys do not give the time zone. A shop at
  UTC+0 to +3 is taken to follow Europe's summer time, as Denmark does; others
  keep the order's offset. Denmark's time when no order shows it. With `days`, one more day is read on each side.
  Sums in whole hundredths, in the currency most orders are in; orders in
  another currency are counted in `notInCurrency` only.
- Reads `GET /orders` with the statuses and the span as filters and only the
  fields `id,status,currency,total,date_created,date_created_gmt`, 100 per page, up to 10 pages
  (the pages after the first together). `complete` is false past that, or when
  an order's total or date cannot be read. Not built on `GET /reports/sales`,
  which gives no currency, mixes currencies and subtracts refunds by the day
  they were made.

## 0.6.1

- Redaction of answers: only whole secrets and their encoded forms (as they
  are, URL-encoded, JSON-escaped) are removed from what goes back to the
  caller: results, their data, error texts and the values of
  `resolveChange`. The shop's data is otherwise passed on as it came, and a
  result is withheld only when it still holds a whole secret. Pieces of a
  secret are redacted only in audit records, log lines and construction
  errors (`SecretRedactor.forRecords`).
- `SecretRedactor.addDerived`: the Basic form (base64 of
  `consumer_key:consumer_secret`) is matched whole only, in both the gateway
  and the client.
- When one secret contains another, the longer one is replaced first.
- New `test/gateway-whole-secret.test.ts`.

## 0.6.0

- Changes in batch (`src/batch.ts` from the server template): six tools take
  `items`, 1 to 200 rows per call, check every row before anything is sent,
  and answer one outcome per row (`ok`, `failed` or `unknown`):
  - `woocommerce_update_products`, `woocommerce_create_draft_products` and
    `woocommerce_update_customers` through `POST /products/batch` and
    `POST /customers/batch`, 100 objects per request; only the status of a
    refused entry is kept.
  - `woocommerce_update_order_statuses` reads the orders first and refuses
    the call for one that `update_order_status` would refuse, then
    `POST /orders/batch`.
  - `woocommerce_delete_products` and `woocommerce_delete_coupons` (destructive)
    read the records first, then trash each through the single delete; the
    batch endpoint's `delete` is never sent.
- The client's fixed writes gain `POST /products/batch`, `/orders/batch` and
  `/customers/batch`.
- Gateway: catalog entries have `batch` and `outputSchema`; a batch result's
  text starts with what happened to its rows, and is an error only when every
  row certainly failed. `MAX_BATCH_ITEMS` and the batch outcome types are
  exported.
- Workflows and shared tests synchronised from the server
  template; `cross-spawn` updated in the lockfile.

## 0.5.0

- Two delete tools, annotated destructive (`riskLevel: 'destructive'`), each
  deleting only what has no history in the shop after reading it first:
  - `woocommerce_delete_product` moves a product to the trash
    (`force: false`). It refuses a product that is in the trash, has
    `total_sales` above 0 or not given, or is on any order (one order found
    with the `product` filter is enough).
  - `woocommerce_delete_coupon` moves a coupon to the trash (`force: false`).
    It refuses a coupon that is in the trash or has `usage_count` above 0 or
    not given, and an answer with another status than `trash` is a failure.
- Order notes are not deleted: WooCommerce writes its own history notes
  (status changes, stock adjustments) in the staff member's name, and the
  answer cannot tell them from a free note.
- New read tool `woocommerce_list_coupons` (code, amount, type, expiry, usage
  limit and count; `used_by` is left out), so a coupon can be found.
- The client's fixed list of writes has exactly two DELETE paths, one per
  delete tool; `UpstreamClient` has a `delete` method, and the read-only view
  refuses it.
- Change action `delete` and record kind `coupon`.

## 0.4.0

- New write tool `woocommerce_refund_payment`: refunds money on an order
  through the order's payment gateway (`api_refund: true`, `api_restock:
  false`), with the same checks as `woocommerce_record_refund` before anything
  is sent; the answer must say the payment was refunded. It is the only tool
  that moves money: marked `requiresConfirmation` and `change.movesMoney`, so a
  host can have a person confirm each call outside the chat. The client's
  fixed list of writes is unchanged.
- `woocommerce_record_refund` is no longer marked `requiresConfirmation`: it
  moves no money (`api_refund` is always false), #16.
- `WooCommerceChangeSpec.movesMoney` and `WooCommerceChange.movesMoney` are
  `boolean` (were `false`).

## 0.3.1

- Licensor and copyright holder corrected to Borgels Services ApS in `LICENSE`,
  `NOTICE` and `CONTRIBUTING.md`. The license is unchanged (FSL-1.1-ALv2).

## 0.3.0

- License changed from Apache-2.0 to the Functional Source License, Version 1.1,
  ALv2 Future License (FSL-1.1-ALv2). You may read, run, modify and use the code
  internally and contribute changes; offering it as a competing commercial
  product or service is not allowed. Each version becomes Apache-2.0 two years
  after its release. Versions released before 0.3.0 remain under Apache-2.0
  (see `NOTICE`).

## 0.2.0

- Gateway error results carry failure metadata: when the upstream API
  answered with an HTTP error, the result has `failure: { httpStatus,
  requestId? }`, so a host can count failures by status without reading
  their text. `requestId` is the vendor's own id from a response header
  (`REQUEST_ID_HEADERS`: the common request-id headers), kept only
  when it is a hex id of 8 to 64 characters (one run of hex digits,
  or groups of four or more joined by single hyphens, as in a UUID) and does not hold the
  shape of a personal number. It is checked again after redaction, so an id
  that shared a piece with the key is dropped. Never the body, the vendor's
  error code or message. The shared helpers are in `src/errors.ts`
  (`vendorRequestId`, `requestIdFrom`, `failureMetadata`).

## 0.1.0

First version, built from `mcp-server-template` after the WooCommerce REST
API v3 documentation (https://woocommerce.github.io/woocommerce-rest-api-docs/).

- Access to one shop with a REST API consumer key and secret, sent as HTTP
  Basic auth over HTTPS to `<shop>/wp-json/wc/v3`. The shop address must be
  https with a public host name; a name that resolves to a private address
  is refused before each request. One gateway instance per shop; credentials
  are never read from the environment by a gateway, and a gateway never
  allows a private address.
- Read tools: connection check, sales report, orders (without the customer's
  IP address and browser, order key, cart hash, transaction id and meta
  data), order notes and refunds, products, customers (without username,
  role and meta data).
- Write tools, off by default: change an order's status, add a private order
  note (`customer_note` always false), record a refund in the shop without
  paying money back (`api_refund` and `api_restock` always false; refused
  above the total less earlier refunds, for another currency or an order
  that is not processing, on-hold or completed; serialised per shop and
  order), create a draft product, update a product, update a customer's name
  and addresses (never e-mail, password or role).
- No DELETE, no batch endpoints, no coupons, settings, payment gateways or
  new customers: the client sends only a fixed list of writes.
- Answers not shaped as documented (a record without an integer id, a list
  with an invalid entry, a write answer without the changed record) are
  errors, not partial results.
- Gateway catalog with `requiresConfirmation` (record_refund) and `change`
  per write tool, and `resolveWooCommerceChange` / `gateway.resolveChange`
  for a host that logs a change before it is sent. Audit records keep ids,
  statuses, amounts and currency, hash searches, SKUs and product names, and
  leave out names, addresses, notes and refund reasons.
- Built with the lessons of an earlier server's review: results redacted on
  the standalone MCP path as on the gateway, rejected calls audited with
  fixed codes, the change resolution runs the tool's own checks.
- After review: the built-in fetch checks the shop's addresses in the
  connection's own lookup, for every new connection, and connects to the
  address checked (DNS rebinding); addresses are classified by value
  (ipaddr.js), embedded IPv4 included. Answers are parsed with a schema per
  resource, sub-objects and lists included; a record must have the id asked
  for. The audit keeps the caller and the request id only as pseudonyms
  (`policy.pseudonymKey`, which is redacted like the shop's key). A write is
  reported as done only when the answer confirms it: a private note, the
  refund amount asked for with no money moved by the payment gateway, a
  draft product, a product or customer update with every value sent. The
  pseudonym key is at least 32 characters or bytes, admitted like the
  shop's key, and known to the error guard before anything is validated;
  registering it cannot throw (text that is not valid UTF-16 included).
  Prices are confirmed as exact decimals at the precision sent. The refunds
  of an order are read page by page (100 a page, up to 1,000, with
  `complete`).
- Not yet run against a live WooCommerce shop: the tests use answers shaped
  as the documentation shows them.
