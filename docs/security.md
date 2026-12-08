# Security

How the server protects the key and the shop's data, and where the responsibility of the client or host begins. Report vulnerabilities as described in [SECURITY.md](../SECURITY.md).

## Security model

- **One shared identity.** Every caller acts with the rights of the configured key, which acts as the WordPress user it was made for. Make it for a user with the least rights that work (a shop manager, not an administrator), choose **Read** unless the write tools are needed, and revoke keys that are no longer used.
- **Per-user authorization belongs in front of the server.** The server checks a single bearer token and does not know the end user. For multi-user use, run it behind an identity-aware gateway that decides which users may call which tools.
- **Tool access is not data access.** Every permitted caller sees everything the key can see, including customers' names, addresses and e-mail addresses.
- **Writes are off by default.** Only the two delete tools are annotated destructive, and they delete only what has no history; the other write tools change orders, products and customers; a client should ask before running them, and `refund_payment`, which moves money, is marked for a person's confirmation. Read-only tools get a client that refuses non-GET requests. When `WOOCOMMERCE_AUDIT_LOG` is set, a write tool does not run unless its start record is written.
- **Upstream content is untrusted input.** Order notes, product descriptions and customers' notes are written by customers, staff and plugins. Tool results label them as data.
- **The key stays on the shop.** Redirects are never followed, the address must be https with a public host name, every connection goes only to a public address of the shop, checked by the connection itself, and error messages and audit records are redacted and size-capped.
- **The HTTP transport fails closed.** It refuses to start on a non-loopback address or with any origin allowed unless a token is set, compares tokens in constant time, throttles failed authentication per client address, checks `Origin` and `Host` (DNS rebinding), and caps request bodies.

## Threat model

What this server guarantees about the key and secret, and what it does not.
It is the yardstick for every change that touches errors, results or audit.

**Scope.** Guarantees (a), (b) and (c) apply to the embeddable gateway
(`./gateway`), the surface a multi-tenant host uses. The standalone MCP
server, configured from the environment for one shop, applies the same
redaction and the same last leak check to its results and errors.

**Guaranteed:**

- **(a) The key and secret never reach anything persisted or shared:** audit
  sinks and the audit log file, logs, error texts, export hooks or files.
  Errors are our own texts; audit records and everything a gateway instance
  returns are redacted with the instance's own key, secret and their Basic
  form before they leave it.
- **(b) No shop-controlled free text in errors.** An error carries our own
  fixed text, the HTTP status, numbers we parse (Retry-After), and codes from
  a fixed list we wrote down; never a response body, a WooCommerce or plugin
  message or code, a redirect's `Location`, or the message of an error thrown
  while reading a response. A failure kept inside an otherwise returned
  result is the status or a fixed text as well. Errors never quote the key,
  the shop address or a refused configuration value.
- **(c) Results go only to the tenant whose key it is.** One gateway
  instance per tenant; every call runs in a scope of its own; nothing about a
  tenant is kept in process-wide state except the per-order refund lock,
  keyed on a hash of the shop address. The MCP server serves one key.

**Not guaranteed (residual risk):** a shop or plugin that deliberately echoes
the key back in data. Results are redacted on a best-effort basis: the exact
key and secret, their Basic form and their URL- and JSON-encoded forms, in
strings, object keys and the string form of numbers and booleans, are
replaced by `"‹redacted›"` before anything is serialised. Only the whole key
is matched in a result or an error text: the shop's data is passed on as it
came, and a text that only shares some characters with the key is ordinary
data. A key that comes back otherwise transformed (cut short, split into
pieces, reversed, re-encoded, hashed) is not recognised. Such data reaches
only the tenant whose key it is, which already holds the key. **What leaves
a gateway does not hold the key.** This is checked at the sink: every output
is checked in its final form, and one that fails the check is replaced by a
fixed fallback from a small, closed set (`src/fallbacks.ts`). A tool result
as a whole must not hold the whole key or secret in any of its forms; the
tool list, audit records, stderr lines and construction errors must not hold
a piece of 6 characters of the key or secret (or of an encoded form). Pieces
are looked for only there, never in what goes back to the caller
(`SecretRedactor.forRecords`), and the Basic form (base64 of
`consumer_key:consumer_secret`, whose beginning is the same for every
WooCommerce key) is added with `addDerived`, so it is only ever matched
whole.

**Key admission.** A gateway accepts a key and secret of printable ASCII
(0x21-0x7E) of at least 16 characters, checked before anything is built from
them, and refuses one that shares a piece of 6 characters with a string
literal in `src/` (`src/fixed-corpus.generated.ts`, kept up to date by a
test). The refusal is a fixed text that never repeats the key.

**Call context in the audit.** The `caller` a host passes is never logged in clear: it becomes a pseudonym (HMAC-SHA-256 with `policy.pseudonymKey`, else SHA-256). Nor is a `requestId`: any text can hold a name, a phone number or an address, so the audit keeps its pseudonym the same way, which still ties the lines of one call together for a host that knows the key; without one the audit makes its own id. The pseudonym key is a secret of the instance like the shop's key: it is redacted from results, audit records and errors.

**Rejected calls.** A call refused before it runs (an unknown tool or
invalid input) is audited with a fixed code (`unknown_tool`,
`invalid_input`), the argument names the tool's schema knows and the number
of other arguments. An unknown tool name is recorded only as a pseudonym.

**Refunds.** The refund lock covers calls in this process. A refund made in
the shop's admin, by another process or by a payment provider at the same
moment is not seen; the check against the order's total less earlier refunds
is then only as fresh as the order read just before the refund is sent.
Two addresses of one shop that differ by more than a leading `www.` are not
recognised as one shop.
