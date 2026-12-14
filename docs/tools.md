# Tools

Every tool the server offers. The write tools run only with `WOOCOMMERCE_ENABLE_WRITES=true` (or `enableWrites` in a host's policy); see [configuration.md](configuration.md#access-control).

- One tool moves money: `woocommerce_refund_payment` asks the order's payment gateway to pay a refund back, and is marked `requiresConfirmation` so a host can have a person confirm each call.
- Two tools delete, and only what has no history in the shop: a product that was never sold or ordered and a coupon that was never used go to the trash. Each reads the record first and refuses anything else; they are annotated destructive. Order notes are never deleted: WooCommerce writes its own history notes (status changes, stock adjustments) in the staff member's name, so the answer cannot tell a free note from history.
- No tool restocks, sends a note to the customer, creates or changes coupons, or touches settings, payment methods, users' e-mail, passwords or roles. The client sends only a fixed list of writes, and its only DELETEs are the two of the delete tools. The batch endpoints of products, orders and customers are used for `create` and `update` only, never `delete` (WooCommerce deletes batch items for good).

Built against the WooCommerce REST API v3 documentation (<https://woocommerce.github.io/woocommerce-rest-api-docs/>). The tests use answers shaped as that documentation shows them; **they have not been run against a live shop.**

Reads (on by default):

| Tool | Purpose |
|---|---|
| `woocommerce_check_connection` | Check the address and key by reading one order; returns only that it works and the number of orders (`X-WP-Total`). |
| `woocommerce_get_sales_report` | Totals for a period (`week`, `month`, `last_month`, `year`) or between two dates: sales, orders, items, tax, shipping, refunds, discounts. No customers. |
| `woocommerce_sales_by_day` | Orders and sales per day for up to 31 days (`fromDate` and `toDate`, or `days`, default the last 7 days with today), with a fixed answer form (`outputSchema`). Counts orders with status processing or completed (paid; not on-hold), by the day of `date_created` in the shop's time, and today in the shop's time (read from `date_created` less `date_created_gmt`; Denmark's without orders); the amount is the order total (VAT, shipping and fees included). One currency: the one most orders are in, the others counted in `notInCurrency`. Reads `GET /orders` with only `id,status,currency,total,date_created,date_created_gmt`, 100 per page, up to 10 pages; `complete` is false when there are more. Only sums. |
| `woocommerce_list_orders` / `woocommerce_get_order` | Orders with the documented filters (status, customer, product, search, after, before), 20 per page by default with the totals; one order with its lines, addresses, the customer's note and refunds. The customer's IP address and browser, the order key, cart hash, transaction id and meta data are left out. |
| `woocommerce_list_order_notes` / `woocommerce_list_order_refunds` | The notes and the refunds of an order. Refunds are read page by page, 100 at a time, up to 1,000; `complete` is false when there are more. |
| `woocommerce_list_products` / `woocommerce_get_product` | Products with prices, stock and categories. |
| `woocommerce_list_customers` / `woocommerce_get_customer` | Registered customers with addresses. Username, role and meta data are left out. |
| `woocommerce_list_coupons` | Coupons with code, amount, type, expiry, usage limit and usage count. Who used a coupon (`used_by`) is left out. |

Writes (off unless `WOOCOMMERCE_ENABLE_WRITES=true`, or `enableWrites` in a host's policy):

| Tool | What it does |
|---|---|
| `woocommerce_update_order_status` | Move an order to `processing`, `on-hold`, `completed` or `cancelled`. Reads it first; refuses the same status, or an order that is refunded, failed or in the trash. WooCommerce may e-mail the customer as the shop's own e-mail settings say. |
| `woocommerce_add_order_note` | A private note on an order. `customer_note` is always `false`, so the customer is never notified; an answer that does not say `false` is reported as a failure. |
| `woocommerce_record_refund` | Record a refund on an order **in the shop only**: `api_refund` is always `false` (WooCommerce's documented default is `true`, which asks the payment gateway to pay the money back) and `api_restock` always `false`. A person refunds the money in the payment provider. Reads the order first; refuses an order that is not processing, on-hold or completed, another currency, an order without its refunds list, or an amount above the total less earlier refunds. Refunds of one order run one at a time per shop in this process, whichever key the call came through. Moves no money, so it is not marked `requiresConfirmation`. |
| `woocommerce_refund_payment` | Refund money on an order **through the order's payment gateway**: `api_refund` is `true`, so the gateway pays the amount back to the customer; `api_restock` is always `false`. The same checks as `woocommerce_record_refund` before anything is sent, and the answer must say the payment was refunded (`refunded_payment`). When the gateway cannot refund, WooCommerce answers with an error and keeps no refund. Marked `requiresConfirmation` and `movesMoney`: a host should have a person confirm each call outside the chat. |
| `woocommerce_create_draft_product` | A simple product, always as a draft (the documented default is `publish`). |
| `woocommerce_update_product` | Change the fields given on a product: name, SKU, prices, descriptions, stock, status. Variations are not changed. |
| `woocommerce_update_customer` | Change a customer's name, billing address and phone, or shipping address. Never the e-mail, password or role. |
| `woocommerce_delete_product` | Move a product to the trash (`force: false`), where it can be restored in WordPress until the trash is emptied. Reads the product and the shop's orders with the product first; refuses a product in the trash, with `total_sales` above 0 or not given, or on any order. Annotated destructive. |
| `woocommerce_update_products` *(write, batch)* | The fields of up to 200 products, as `update_product`, through `POST /products/batch` (100 per request). |
| `woocommerce_update_order_statuses` *(write, batch)* | Move up to 200 orders to processing, on-hold, completed or cancelled, as `update_order_status`. Reads the orders first (`include`); one not found, refunded, failed, deleted or already with the status refuses the call. Then `POST /orders/batch`. |
| `woocommerce_create_draft_products` *(write, batch)* | Up to 200 simple draft products, as `create_draft_product`, through `POST /products/batch`. |
| `woocommerce_update_customers` *(write, batch)* | The name and addresses of up to 200 customers, as `update_customer`, through `POST /customers/batch`. |
| `woocommerce_delete_products` *(destructive, batch)* | Up to 200 products to the trash. Reads them first; one not found, in the trash or sold refuses the call. Then each through `delete_product` (read again, orders searched, `force: false`). |
| `woocommerce_delete_coupons` *(destructive, batch)* | Up to 200 unused coupons to the trash. Reads them first; one not found, in the trash or used refuses the call. Then each through `delete_coupon`. |
| `woocommerce_delete_coupon` | Move a coupon to the trash (`force: false`). Reads it first; refuses a coupon in the trash, or with `usage_count` above 0 or not given. An answer with another status than `trash` is reported as a failure. Annotated destructive. |

Ids are positive integers, as the documentation describes them. Every answer is parsed with a schema per resource, after the documentation's property tables, sub-objects and lists (order lines, refunds, categories, addresses) included: a present field must have its documented type, a record must have the id that was asked for (and a changed order the new status), and one entry of a list that does not fit refuses the whole answer. Fields a schema does not name are dropped. An answer that does not fit is an error, never an empty or partial result.
