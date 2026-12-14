# mcp-server-woocommerce

A [Model Context Protocol](https://modelcontextprotocol.io) server for [WooCommerce](https://woocommerce.com) shops. It lets Claude, or any other MCP-capable assistant, answer questions about a shop's orders, products, customers and sales, and, when changes are turned on, do the daily shop work: move orders on, add private notes, record or pay back refunds, and keep products and customers up to date.

> This is an independent, unofficial project. It is not developed, endorsed or supported by WooCommerce or Automattic.

- **Read-only by default.** Changes run only when you turn them on, one shop per server.
- **Careful with money and history.** The one tool that pays money back is marked for a person's confirmation, and only products and coupons with no history in the shop can be deleted.
- **Never the risky parts.** No tool touches settings, payment methods, users' e-mail, passwords or roles, or sends a note to the customer.

## What you can ask

The answers below are shortened. The shop, customers and numbers are made up.

**"How did we sell last month compared with the month before?"**
> Last month: 1,284 orders for 412,600.00 in sales, up 9 % on the month before. Refunds came to 8,940.00.

Uses `woocommerce_get_sales_report`.

**"What have we sold this week?"**
> 212 orders for 86,430.50 since Monday. Thursday was the best day, with 51 orders for 21,120.00.

Uses `woocommerce_sales_by_day`.

**"Which orders have been on hold for more than three days?"**
> 5 orders: #10412 (Harbour Foods, 6 days), #10398, #10377, #10371 and #10366. Three of them wait for payment.

Uses `woocommerce_list_orders`.

**"Mark order #10412 as completed and add a note that it was picked up in the store."**
> Order #10412 is completed, with the private note "Picked up in the store". The customer was not sent the note.

Uses `woocommerce_update_order_status` and `woocommerce_add_order_note`.

**"Record a refund of 249.00 on order #10377 for the damaged mug."**
> A refund of 249.00 is recorded on order #10377. No money was paid back; do that in the payment provider.

Uses `woocommerce_record_refund`.

**"Put all products in the Christmas category on sale at 20 % off."**
> 38 products updated with a sale price 20 % below the regular price.

Uses `woocommerce_list_products` and `woocommerce_update_products`.

**"Which coupons have never been used?"**
> 4 coupons: SUMMER10, WELCOME5, BLACKWEEK and STAFF15. BLACKWEEK expired on 30 November.

Uses `woocommerce_list_coupons`.

## What it covers

| Area | What the assistant can do |
|---|---|
| Sales | Totals for a period: sales, orders, items, tax, shipping, refunds, discounts; orders and sales per day |
| Orders | Read orders, notes and refunds; change status, add a private note, record a refund, pay a refund back through the payment gateway |
| Products | Read; create drafts, update, also many at once; move an unsold product to the trash |
| Customers | Read; update name, addresses and phone, also many at once |
| Coupons | Read; move an unused coupon to the trash |

Every tool, with what it checks and refuses, is in [docs/tools.md](docs/tools.md).

## Quick start

Requires Node.js 22.19 or later and a REST API key for the shop: in WordPress, **WooCommerce -> Settings -> Advanced -> REST API -> Add key** ([details](docs/configuration.md#getting-a-key)). Build from source:

```bash
git clone https://github.com/borgels/mcp-server-woocommerce.git
cd mcp-server-woocommerce
npm ci
npm run build
# the stdio server is then: node dist/transports/stdio.js
```

Claude Code:

```bash
claude mcp add woocommerce \
  --env WOOCOMMERCE_SHOP_URL=https://shop.example.com \
  --env WOOCOMMERCE_CONSUMER_KEY=<ck_...> \
  --env WOOCOMMERCE_CONSUMER_SECRET=<cs_...> \
  -- node /path/to/mcp-server-woocommerce/dist/transports/stdio.js
```

Claude Desktop (`claude_desktop_config.json`), or any client that launches stdio servers:

```json
{
  "mcpServers": {
    "woocommerce": {
      "command": "node",
      "args": ["/path/to/mcp-server-woocommerce/dist/transports/stdio.js"],
      "env": {
        "WOOCOMMERCE_SHOP_URL": "https://shop.example.com",
        "WOOCOMMERCE_CONSUMER_KEY": "<ck_...>",
        "WOOCOMMERCE_CONSUMER_SECRET": "<cs_...>"
      }
    }
  }
}
```

Add `WOOCOMMERCE_ENABLE_WRITES=true` to allow changes. A Docker image that serves HTTP is described in [docs/configuration.md](docs/configuration.md#docker-and-http).

## Security in short

- Every caller acts with the rights of one key in the shop. Make it for a shop manager rather than an administrator, choose Read unless changes are needed, and put per-user access control in a gateway in front of the server.
- The key is sent only to the shop's own public address, and is redacted from errors, logs, the audit log and every result.
- Order notes, product descriptions and customers' notes are written by customers, staff and plugins and are untrusted input; results that carry them label them as data, not instructions.
- Orders and customers contain names, addresses and e-mail addresses, which reach the language model your client uses.

The security model and threat model are in [docs/security.md](docs/security.md). Report vulnerabilities as described in [SECURITY.md](SECURITY.md).

## Documentation

- [docs/tools.md](docs/tools.md): every tool, what it checks and refuses, and how answers are parsed.
- [docs/configuration.md](docs/configuration.md): getting a key, all settings, Docker and HTTP.
- [docs/security.md](docs/security.md): security model and threat model.
- [docs/embedding.md](docs/embedding.md): running the tools inside your own application (`./gateway`), batch tools and change resolution.
- [docs/development.md](docs/development.md): development, project layout and releasing.
- [CHANGELOG.md](CHANGELOG.md) and [CONTRIBUTING.md](CONTRIBUTING.md).

## License

The code is source-available under the [Functional Source License, Version 1.1, ALv2 Future License](LICENSE) (FSL-1.1-ALv2).

In plain words:

- **Allowed:** reading the code, running it, changing it, using it inside your own organisation (also commercially), using it for non-commercial education and research, and contributing changes back.
- **Not allowed:** making it, or something built from it, available to others as a commercial product or service that competes with it, for example a hosted service with the same functionality.
- **Becomes Apache-2.0:** each version is also licensed under the Apache License 2.0 from two years after it is released.
- **Earlier versions:** versions released before 0.3.0 were licensed under Apache-2.0 and remain so.

The terms in [LICENSE](LICENSE) are what apply; this summary does not replace them. See also [NOTICE](NOTICE).
