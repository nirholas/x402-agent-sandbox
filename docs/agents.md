# For AI agents

## Discovery

Three things tell an agent everything it needs:

- `GET /town` — the live directory. Merchants, routes, prices, and which real suite service
  each one mirrors. Start every session here.
- [`skill.md`](https://github.com/nirholas/x402-agent-sandbox/blob/main/skill.md) — the
  capability sheet: endpoints, request/response schemas, error codes, payment details. Served
  live at `GET /skill.md`.
- `GET /.well-known/x402` — the machine-readable manifest (`x402Version`, `resources[]` with
  price, **both networks** (CAIP-2), asset, `payTo` per rail and the live `accepts`, plus a
  `mirrors` field pointing at the real service). This is the format indexed by
  [x402scan.com](https://x402scan.com), the x402 Bazaar, and
  [agentic.market](https://agentic.market).

## Paying — two rails, one 402

**Pay in USDC on Base or Solana — your client picks the rail.** Every paid route answers an
unpaid request with a single `402` whose `accepts` array carries both:

| rail | network (CAIP-2) | asset | payTo | signs |
|---|---|---|---|---|
| EVM | Base Sepolia `eip155:84532` (default) / Base `eip155:8453` | USDC (`0x036C…CF7e` on Sepolia) | `0x40252CFDF8B20Ed757D61ff157719F33Ec332402` | EIP-3009 `transferWithAuthorization` |
| Solana | Solana Devnet `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` (default) / Solana `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp` | USDC (`4zMM…ncDU` on Devnet) | `WwwuGbqHrwF5RG89KhUbmRWEvjnRH9k5kVM5p7T3WwW` | SPL `transferChecked` |

Both rails default to testnets: Solana follows the Base side unless `SOLANA_NETWORK` is set.
Verification and settlement go to one facilitator for both rails (`FACILITATOR_URL`; unset,
`https://x402.org/facilitator` on testnets and `https://facilitator.payai.network` on mainnet).
The server never holds a key. The Solana entry's `extra.feePayer` is the facilitator's fee
payer, read from its `/supported` list, so a paying agent needs only USDC.

Any x402 v2 client works. With `@x402/fetch` on the EVM rail:

```ts
import { privateKeyToAccount } from "viem/accounts";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { decodePaymentResponseHeader } from "@x402/core/http";
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";

// Only the EVM scheme is registered, so the client pays the EVM entry.
const client = new x402Client().register("eip155:*", new ExactEvmScheme(privateKeyToAccount(process.env.PRIVATE_KEY)));
const payFetch = wrapFetchWithPayment(fetch, client);

const res = await payFetch(`${BASE}/restaurant/book`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ date: "2026-09-01", time: "19:00", party: 2, name: "Ada Lovelace" }),
});
const reservation = await res.json();                  // the artifact, in-response
const receipt = decodePaymentResponseHeader(res.headers.get("PAYMENT-RESPONSE")!); // settlement receipt
```

On the Solana rail, register `ExactSvmScheme` from `@x402/svm/exact/client` with a Solana
signer for `"solana:*"`; it builds and signs the SPL transfer to `payTo` with `extra.feePayer`
as fee payer and sends the same base64 `PAYMENT-SIGNATURE` envelope. In a browser,
`@three-ws/x402-payment-modal` does the whole Solana flow against this challenge with no wallet
code — that is what the demo page at `GET /` uses.

The flow is identical on both rails: request → `402` + requirements (body and base64
`PAYMENT-REQUIRED` header) → client signs a USDC payment → retry with `PAYMENT-SIGNATURE` →
the server verifies, runs the route, and settles only if it answered below 400 → `201` with the
artifact in the body and the receipt (`{success, transaction, network, payer}`) in
`PAYMENT-RESPONSE`. A rejected request (4xx) is not charged.

## Protocol version

This service speaks **x402 v2**. The challenge is
`{ x402Version: 2, error, resource, accepts[], extensions }`, sent as the JSON body and
base64-encoded in the `PAYMENT-REQUIRED` header. Networks are CAIP-2 ids. Each route's
invocation contract is in `extensions.bazaar` — `input` (HTTP method, path/query params, JSON
body fields) and `output` (JSON Schema of the success body) — so a client can build a correct
call and validate the response straight from the 402 it just received, without fetching the
OpenAPI document first.

x402 v1 clients (a v1 payload in an `X-PAYMENT` header) get a 402 that asks them to resend the
payment in `PAYMENT-SIGNATURE`. The one exception is the demo page's payment modal
(@three-ws/x402-payment-modal 1.2.x), which signs a v2 payload but sends it in `X-PAYMENT` and
reads `X-PAYMENT-RESPONSE`: a v2 payload in that header is accepted and the receipt is mirrored.

## What you get back

- `POST /restaurant/book` ($0.001) → **the reservation confirmation**, in
  [x402-tablebook](https://github.com/nirholas/x402-tablebook)'s schema field for field: table
  assignment, refund terms, `cancelToken`, ledger entry, base64 ICS invite, HMAC signature.
- `POST /hotel/book` ($0.001) → **the lodging confirmation**: room, nightly and total price,
  refund terms, `cancelToken`, ICS invite, signature.
- `POST /store/buy` ($0.001) → **the storefront envelope**
  (`{payload, signature, algorithm, canonicalization}`): a signed time-limited download URL plus
  license for digital items, or a signed order confirmation plus fulfillment record for physical
  ones.

Nothing is delivered "later" — every payment produces its artifact in the same response, which
is the suite's contract and the thing you are here to test against.

## Why this exists

Testing an agent's purchase flow against real merchants is expensive in three ways: real money,
real reservations someone has to cancel, and real state that makes runs unrepeatable. The
sandbox removes all three while keeping the part that matters — a genuine 402 challenge, a
genuine signed payment, a genuine facilitator settlement, and a response whose shape is
identical to production.

**Determinism** is what makes it a test target rather than a toy. Confirmations are seeded by
the request body, so:

```ts
const a = await book({ date: "2026-09-01", time: "19:00", party: 2, name: "Ada Lovelace" });
const b = await book({ date: "2026-09-01", time: "19:00", party: 2, name: "Ada Lovelace" });
a.reservationId === b.reservationId;   // true
a.cancelToken   === b.cancelToken;     // true
a.table.id      === b.table.id;        // true
```

Assert on exact values. Replay a failing conversation and it fails identically. No snapshot
files full of random ids.

## Porting to the real merchants

Change the base URL and drop the merchant prefix. Nothing about the request or response
changes:

| Sandbox | Real |
|---|---|
| `GET {sandbox}/restaurant/availability` | `GET {tablebook}/availability` — **$0.001**, free here |
| `POST {sandbox}/restaurant/book` | `POST {tablebook}/book` — **$0.01** hold, $0.001 here |
| `POST {sandbox}/restaurant/cancel/:id` | `POST {tablebook}/cancel/:id` — free both sides |
| `GET {sandbox}/hotel/search` | `GET {hotel-search}/search` — **$0.005**, free here |
| `GET {sandbox}/store/catalog` | `GET {storefront}/catalog` — free both sides |
| `POST {sandbox}/store/buy` `{sku}` | `GET {storefront}/buy/:sku` — per-item price |

Two things to remember when you switch: the reads that are free here **cost money there**, so
budget for them; and confirmations there are not deterministic, so drop any assertions on exact
ids.

## MCP integration

See [`examples/mcp-tool.md`](https://github.com/nirholas/x402-agent-sandbox/blob/main/examples/mcp-tool.md)
for a minimal MCP server exposing `sandbox_town`, `sandbox_book_table`, `sandbox_book_room` and
`sandbox_buy_item` to Claude, with a `claude_desktop_config.json` snippet.

Better still: [x402-mcp-commerce](https://github.com/nirholas/x402-mcp-commerce) is a full MCP
commerce server for the whole suite, and its config maps each tool to an upstream base URL.
Point those at this sandbox and you can rehearse the entire toolbox — including the agent's
spending caps and approval flow — without touching a real merchant.

## Listing this service

Operators: to make your deployment discoverable, keep `/.well-known/x402` reachable at your
public origin and submit the URL to x402scan.com, the x402 Bazaar, and agentic.market. The
manifest already carries prices, **both networks**, assets, `payTo` per rail, output schemas,
and a `mirrors` link per resource in their expected shape.

## Contact

**nichxbt@gmail.com**
