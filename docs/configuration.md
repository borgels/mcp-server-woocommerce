# Configuration

How to get a key, every setting the server reads, and the Docker image.

## Getting a key

In WordPress, go to **WooCommerce -> Settings -> Advanced -> REST API**, click **Add key**, choose the user and the permissions (**Read**, or **Read/Write** for the write tools) and click **Generate API key**. Copy the consumer key (`ck_...`) and secret (`cs_...`); the secret is shown once. Revoke the key in the same place. The REST API needs pretty permalinks and HTTPS.

## Environment variables

Configuration is read from the environment (see `.env.example`). Invalid numbers, booleans, URLs and unknown tool names stop the server at startup. Booleans accept `true`/`false`, `1`/`0`, `yes`/`no` and `on`/`off`.

### Shop

| Variable | Default | Description |
|---|---|---|
| `WOOCOMMERCE_SHOP_URL` | – | **Required.** The shop's address, e.g. `https://shop.example.com` (a shop in a subfolder keeps its path). The API is at `<address>/wp-json/wc/v3`. Must be `https` with a public host name: no IP address, `localhost`, single label or local suffix (`.local`, `.internal`, ...), no credentials, query or fragment. |
| `WOOCOMMERCE_CONSUMER_KEY` | – | **Required.** The consumer key (`ck_...`). |
| `WOOCOMMERCE_CONSUMER_SECRET` | – | **Required.** The consumer secret (`cs_...`). Key and secret are sent as HTTP Basic auth over HTTPS, as the documentation describes. |
| `WOOCOMMERCE_ALLOW_PRIVATE_HOST` | `false` | Allow a shop on a loopback or private address (and `http` on loopback), for local development. Never honoured by an embedded gateway. |
| `WOOCOMMERCE_TIMEOUT_MS` | `30000` | Timeout per request attempt. |
| `WOOCOMMERCE_MAX_CONCURRENCY` | `4` | Maximum concurrent upstream requests. |
| `WOOCOMMERCE_MAX_RESPONSE_BYTES` | `10485760` | Largest response body read (at most 100 MB). |

### Access control

| Variable | Default | Description |
|---|---|---|
| `WOOCOMMERCE_ENABLE_WRITES` | `false` | Enable the write tools. |
| `WOOCOMMERCE_DISABLED_TOOLS` | – | Comma-separated tool names to disable, with or without the `woocommerce_` prefix. |
| `WOOCOMMERCE_AUDIT_LOG` | – | Path of a JSONL audit log: one record per tool call start, finish and error, with ids, statuses, dates, amounts and currency in clear, searches, SKUs and product names hashed, and names, e-mail addresses, addresses, phone numbers, notes and refund reasons not logged at all; duration, status and the caller passed by an embedding host. Write tools refuse to run if the log cannot be written. |

### HTTP transport

| Variable | Default | Description |
|---|---|---|
| `MCP_HTTP_TOKEN` | – | Bearer token, at least 32 printable ASCII characters (also on loopback). Required unless bound to loopback. |
| `MCP_HTTP_HOST` or `HOST` | `127.0.0.1` (`0.0.0.0` in the image) | Bind address; `MCP_HTTP_HOST` takes precedence. |
| `PORT` | `3000` | Listen port. |
| `MCP_ALLOWED_ORIGINS` | localhost origins | Comma-separated browser origins allowed to call the server. |
| `MCP_ALLOW_ANY_ORIGIN` | `false` | Allow any origin; requires a token. |
| `MCP_ALLOWED_HOSTS` | loopback names on a loopback bind | Comma-separated accepted `Host` header names. |
| `MCP_MAX_BODY_BYTES` | `10485760` | Maximum request body. |
| `MCP_AUTH_FAILURE_LIMIT`, `MCP_AUTH_FAILURE_WINDOW_MS` | `20`, `60000` | Failed-authentication limit per client address; `0` disables it. |
| `MCP_HTTP_ALLOW_UNAUTHENTICATED` | `false` | Permit a non-loopback bind without a token. Only for isolated networks. |

## Docker and HTTP

Images are published to `ghcr.io/borgels/mcp-server-woocommerce`: `latest` and the commit SHA from `main`, and `vX.Y.Z` for release tags. The container serves streamable HTTP at `/mcp` on port 3000, plus an unauthenticated `GET /healthz`.

```bash
TOKEN=$(openssl rand -hex 32); echo "$TOKEN"
docker run -d --name woocommerce-mcp -p 127.0.0.1:3000:3000 \
  -e WOOCOMMERCE_SHOP_URL=https://shop.example.com \
  -e WOOCOMMERCE_CONSUMER_KEY=<ck_...> \
  -e WOOCOMMERCE_CONSUMER_SECRET=<cs_...> \
  -e MCP_HTTP_TOKEN="$TOKEN" \
  ghcr.io/borgels/mcp-server-woocommerce:latest

claude mcp add --transport http woocommerce http://127.0.0.1:3000/mcp \
  --header "Authorization: Bearer $TOKEN"
```

To keep an audit log in the container, mount a writable directory and point `WOOCOMMERCE_AUDIT_LOG` into it (e.g. `-v woocommerce-audit:/audit -e WOOCOMMERCE_AUDIT_LOG=/audit/audit.jsonl`); the image runs as the `node` user and `/app` is not writable.

Clients send `Authorization: Bearer <MCP_HTTP_TOKEN>`. The server will not start on a non-loopback address without a token of at least 32 characters. It does not terminate TLS; run it behind a reverse proxy or gateway that does.
