# x402-agent-sandbox

x402-agent-sandbox is a TypeScript Express server that plays a fake town (a restaurant, a hotel and a store) behind real x402 paywalls, so you can test an AI agent's whole 402, pay, retry and receipt-parsing path against responses that copy the x402 suite's merchant contracts. The payment flow is real: a genuine 402 challenge, a signed USDC payment, a facilitator settlement. The inventory is fixture data in `src/town.ts`: nothing is reserved, shipped or sold. Each of the three paid calls costs $0.001.

## Quickstart

```bash
git clone https://github.com/nirholas/x402-agent-sandbox
cd x402-agent-sandbox && npm install
cp .env.example .env        # sets SOLANA_NETWORK=devnet, see "What the 402 asks for"
npm run dev                 # the town on http://localhost:4038

# agent side: three paid calls, $0.003 in total on Base Sepolia
# (testnet USDC faucet: https://faucet.circle.com)
PRIVATE_KEY=0xAgentWallet npm run client
```

Requires Node `^22.20.0 || >=24.5.0`. Open <http://localhost:4038/> for a human checkout page that pays through the `@three-ws/x402-payment-modal` (loaded from a CDN) with Phantom or an EVM wallet. `GET /town` returns the live directory of merchants, routes and prices.

## The town

| Merchant | Routes | Mirrors |
|---|---|---|
| Chez Sandbox (restaurant, 8 tables, open 17:00 to 22:00) | `GET /restaurant/availability`, `POST /restaurant/book`, `POST /restaurant/cancel/:id` | [x402-tablebook](https://github.com/nirholas/x402-tablebook) |
| The Sandbox Inn (4 room types) | `GET /hotel/search`, `POST /hotel/book`, `POST /hotel/cancel/:id` | [x402-hotel-search](https://github.com/nirholas/x402-hotel-search) offers plus a tablebook-shaped lodging confirmation |
| Sandbox Supply Co. (2 digital and 2 physical items) | `GET /store/catalog`, `POST /store/buy`, `GET /store/download/:token` | [x402-storefront](https://github.com/nirholas/x402-storefront) |

## API

| Route | Price | What you get back |
|---|---|---|
| `GET /town` | free | Directory of merchants, routes, prices and what each mirrors |
| `POST /restaurant/book` | $0.001 | Signed reservation: table, refund terms, cancel token, ledger entry, base64 ICS invite. Body: `date` (YYYY-MM-DD), `time` (HH:MM), `party` (1 to 8), `name` |
| `POST /hotel/book` | $0.001 | Signed lodging confirmation: room, nightly and total price, refund terms, cancel token, ICS. Body: `checkIn`, `checkOut`, `name`, optional `guests` (1 to 4), `roomType` |
| `POST /store/buy` | $0.001 | Signed artifact: a time-limited download URL for digital items, or an order and fulfilment record for physical ones. Body: `sku`, optional `name`, `address`, `country` |
| `GET /restaurant/availability`, `GET /hotel/search`, `GET /store/catalog` | free | Slots, room offers, items (priced at the real merchants, free here) |
| `POST /restaurant/cancel/:id`, `POST /hotel/cancel/:id` | free | Signed cancellation record and refund or forfeit ledger entry |
| `GET /store/download/:token` | free | The purchased file |
| `POST /verify` | free | `{ valid, canonical }` for `{ payload, signature }` signed by this server |

Every paid call returns its artifact in the 201 body, and every response carries a `sandbox` block so a rehearsal cannot be mistaken for a real booking. Responses are deterministic: the same request body always yields the same ids, cancel token and table or room assignment, only timestamps change. Full reference: [docs/api.md](docs/api.md), [openapi.json](openapi.json), [skill.md](skill.md).

## What the 402 asks for

A paid route without a `PAYMENT-SIGNATURE` header returns `402` with an x402 v2 `PaymentRequired` object (in the base64 `PAYMENT-REQUIRED` header and as the body) whose `accepts` array has an entry for both rails. Scheme `exact`, USDC with 6 decimals, so $0.001 is `"amount": "1000"` (atomic units), `maxTimeoutSeconds` 60. Networks are CAIP-2 ids. A v1 `X-PAYMENT` header gets a 402 asking for the upgrade.

| Rail | Network (default) | How to change |
|---|---|---|
| EVM | Base Sepolia `eip155:84532` | `NETWORK=base` for Base mainnet (`eip155:8453`) |
| Solana | Solana Devnet `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1` (follows `NETWORK`) | `SOLANA_NETWORK=mainnet-beta`, or `NETWORK=base` moves both rails to mainnet |

Both rails default to testnets, with or without a `.env` file. One facilitator settles both rails (`FACILITATOR_URL`): `https://x402.org/facilitator` on testnets, `https://facilitator.payai.network` on mainnet. At startup the server reads the facilitator's `/supported` list and leaves out any rail it cannot settle; the Solana fee payer (`extra.feePayer`) also comes from that list, so a payer needs USDC only. A rail whose `payTo` address is not valid is left out of `accepts`.

The payment is verified, the route runs, and the payment is settled only if the route answered below 400. The receipt (the facilitator's `SettleResponse`: `success`, `transaction`, `network`, `payer`) comes back in `PAYMENT-RESPONSE`.

## Configuration

| Variable | Default | Effect |
|---|---|---|
| `PAY_TO_ADDRESS`, `SOLANA_PAY_TO_ADDRESS` | suite demo addresses | Where USDC goes. Set your own to receive it. |
| `NETWORK`, `SOLANA_NETWORK` | `base-sepolia`; Solana follows `NETWORK` (Devnet) | See above. Accepts v1 names or CAIP-2 ids |
| `FACILITATOR_URL` | x402.org on testnets, PayAI on mainnet | Verifies and settles both rails |
| `SOLANA_RPC_URL` | public mainnet RPC | Used by `POST /api/x402-checkout` for the browser Solana flow on mainnet (Devnet uses the public Devnet RPC) |
| `SIGNING_SECRET` | built-in dev secret | HMAC-SHA256 key for every `signature` and download token |
| `DOWNLOAD_TTL_SECONDS` | `3600` | Lifetime of a digital download token |
| `PORT` | `4038` | Listen port |

## Known limitations

- **A rejected request is not charged.** The paywall verifies the payment, the handler runs, and the payment is settled only if the handler answered below 400 (`src/payments.ts`, `settleOnSuccess`). A booking with a bad date, an hour outside opening time, a party that is too large, an unknown `sku`, a room that does not exist or an unsupported shipping country gets its 400, 404 or 409 without being charged. If settlement fails after the handler ran, the buyer gets a 402 instead of the confirmation.
- **Cancel tokens are not checked.** `POST /restaurant/cancel/:id` and `POST /hotel/cancel/:id` accept any non-empty `cancelToken` for an id that starts with `res_` or `htl_`, and the only state kept is an in-memory set of cancelled ids, cleared on restart. The sandbox does not remember bookings.
- **`SIGNING_SECRET=` set to an empty string is accepted as the key.** `src/sign.ts` falls back to the dev secret only when the variable is unset, and `.env.example` ships the line empty, so a copied `.env` signs with an empty key. Set a real value, or delete the line.
- **Refunds and holds are ledger text.** The "refundable hold" is the same $0.001 payment, and the cancellation record states a refund but nothing is sent back.
- **Fixture inventory only**, no persistence beyond the in-memory cancelled set, and no automated tests.

## FAQ

### What is x402-agent-sandbox for?
Testing agent purchasing code. You get three merchants that answer with real 402 challenges and accept real testnet payments, with deterministic responses you can assert on, before pointing the same code at the real x402 suite services.

### Does it spend real money?
No. Both rails default to testnets (Base Sepolia and Solana Devnet), where the USDC is test USDC. Only `NETWORK=base` or `SOLANA_NETWORK=mainnet-beta` moves a rail to mainnet.

### Why are the responses always the same?
Ids, cancel tokens and assignments are derived from a SHA-256 of the route and canonical request body (`src/seed.ts`), so a failing run replays identically. Only timestamps and download expiry move.

### Which payment networks does it support?
USDC on Base (Base Sepolia `eip155:84532` by default, Base `eip155:8453`) and USDC on Solana (Solana Devnet by default, Solana mainnet), both settled by one x402 facilitator (x402.org on testnets, PayAI on mainnet). The client chooses the rail with any x402 v2 client.

### Can I check a signature?
Yes. `POST /verify` with `{ payload, signature }` recomputes the HMAC-SHA256 over the canonical JSON with the server's key. Offline checks need the same `SIGNING_SECRET`.

### How does an AI agent find the routes?
`GET /town` lists merchants, routes and prices. `GET /skill.md` and `GET /.well-known/x402` describe them for agents, and [examples/mcp-tool.md](examples/mcp-tool.md) wraps the town as Claude tools.

### Is it safe to run in production?
It is a test target. The inventory is fake and the cancel route does not authenticate. If you expose it publicly, set your own `payTo` addresses, `SIGNING_SECRET` and `SOLANA_NETWORK`.

## Human checkout and docs

`public/index.html` uses the drop-in `@three-ws/x402-payment-modal` from a CDN, with SIWX re-entry and client-side spending caps; the Solana lane calls `POST /api/x402-checkout` on this server. Site: **https://nirholas.github.io/x402-agent-sandbox/** ([tutorial](docs/tutorial.md), [API](docs/api.md), [agents](docs/agents.md), [curl walkthrough](examples/curl.md)). Part of the [x402 Suite](https://github.com/nirholas/x402-suite).

Support: nichxbt@gmail.com

## License

[Apache-2.0](LICENSE)

## Star History

[![Star History Chart](https://api.star-history.com/svg?repos=nirholas/x402-agent-sandbox&type=Date)](https://www.star-history.com/#nirholas/x402-agent-sandbox&Date)

<!-- three.ws:growth -->
## Support the project

If x402-agent-sandbox saves you time, **[star it on GitHub](https://github.com/nirholas/x402-agent-sandbox)**. Stars are how other developers and AI agents find the repositories worth trusting, and they cost you one click.

Know someone who would use it? [Post on X](https://twitter.com/intent/tweet?text=x402-agent-sandbox%3A%20A%20fake%20town%20on%20testnet%3A%20mock%20restaurant%2C%20hotel%2C%20and%20store%20implementing%20the%20suite's%20exact%20contracts&url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-agent-sandbox) · [Share on Bluesky](https://bsky.app/intent/compose?text=x402-agent-sandbox%3A%20A%20fake%20town%20on%20testnet%3A%20mock%20restaurant%2C%20hotel%2C%20and%20store%20implementing%20the%20suite's%20exact%20contracts%20https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-agent-sandbox) · [Share on LinkedIn](https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-agent-sandbox) · [Submit to Hacker News](https://news.ycombinator.com/submitlink?u=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-agent-sandbox&t=x402-agent-sandbox%3A%20A%20fake%20town%20on%20testnet%3A%20mock%20restaurant%2C%20hotel%2C%20and%20store%20implementing%20the%20suite's%20exact%20contracts) · [Share on Reddit](https://www.reddit.com/submit?url=https%3A%2F%2Fgithub.com%2Fnirholas%2Fx402-agent-sandbox&title=x402-agent-sandbox%3A%20A%20fake%20town%20on%20testnet%3A%20mock%20restaurant%2C%20hotel%2C%20and%20store%20implementing%20the%20suite's%20exact%20contracts)

## Built for AI agents too

Coding agents and LLM tooling can read this repo directly: [AGENTS.md](./AGENTS.md), [llms.txt](./llms.txt), [llms-full.txt](./llms-full.txt). Point an agent at `https://github.com/nirholas/x402-agent-sandbox` and it has the context it needs.

## More from the same author

- [All repositories by nirholas](https://github.com/nirholas/nirholas#readme): the full catalog, grouped by topic
- [three.ws](https://three.ws): the platform for 3D AI agents with Solana wallets, a skill marketplace and x402 payments
- Questions or ideas: [open an issue](https://github.com/nirholas/x402-agent-sandbox/issues) or [start a discussion](https://github.com/nirholas/x402-agent-sandbox/discussions)

## Contributors

[![Contributors](https://contrib.rocks/image?repo=nirholas/x402-agent-sandbox)](https://github.com/nirholas/x402-agent-sandbox/graphs/contributors)

<!-- /three.ws:growth -->

<!-- nirholas:watermark -->

---

<p align="center">
  Built by <a href="https://github.com/nirholas"><b>nirholas</b></a> · <a href="https://x.com/nichxbt">@nichxbt</a> · <a href="https://github.com/nirholas">github.com/nirholas</a>
</p>

<!-- /nirholas:watermark -->
