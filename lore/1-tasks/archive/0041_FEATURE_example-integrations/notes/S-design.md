---
title: "0041 design: Prices API and SorobanScan sell data per request through x402"
type: synthesis
status: mature
spawned_from: README.md
spawns: [G-plan.md]
tags: [examples, sdk, prices-api, sorobanscan, bazaar, x402]
history:
  - date: "2026-11-26"
    status: developing
    who: akot
    note: >
      First design: an agent buys an API key through x402 from Prices API and from this
      facilitator. Built and run locally on 2026-11-27 (two testnet purchases), then dropped.
  - date: "2026-11-27"
    status: developing
    who: akot
    note: >
      akot changed the plan: pay per request on production, in Prices API and SorobanScan. The
      decisions below were made one by one with akot; calls 7 to 10, 12 and 13 were shown to him
      as proposals and not objected to. Calls 11 and 14 to 16 came from the builder check after
      that and wait for his check. The key sale is closed: nothing of it ships.
  - date: "2026-12-01"
    status: mature
    who: akot
    note: >
      akot confirmed calls 11 and 14 to 16 as built: 11 with both sellers' 5xx alarms counting
      the paid routes (their decision 12), 15 as corrected after the review.
---

# 0041 design: Prices API and SorobanScan sell data per request through x402

## Intent

Our two data products get a second way in beside the API key: a caller with no account pays USDC
for one request and gets the answer. akot wants four things from one piece of work (2026-11-27):

1. **Working production**: real services taking payments, not toy sellers.
2. **Proof**: settled transaction hashes for the documentation, settled by our own facilitator.
3. **Another way to reach the APIs**: an agent pays and reads, with no key and no browser.
4. **A legitimate Bazaar entry**: our routes, at their public addresses, in our catalog.

These are also the RFP's "two end-to-end example integrations" (0041): Prices API is one,
SorobanScan the other.

## Goals

- Six paid routes, three per service, under `/x402/v1/`, settled through this project's
  facilitator, each one listing in its Bazaar.
- Stage 1 (now): payments on Stellar testnet. Stage 2: pubnet, by settings, once this project's
  facilitator serves pubnet.
- A buyer anyone can run from this repository against the live routes, and its evidence run.

## Non-goals

- Changing how API keys, plans or quotas work in either service.
- Serving pubnet from the facilitator (0126 and the config's pubnet unlock). Stage 2 waits for it.
- Another facilitator for pubnet in the meantime (OpenZeppelin's): akot ruled the hybrid out.
- Selling a key through x402 (the first design), paid plans (0108), XLM or a second asset in one
  402, a browser buyer (CORS), `contracts/{id}/decompiled` (later, as a premium route).
- Revenue. Our own measurement (0129, 2026-11-09): all of x402 on Stellar pubnet is about 2,900
  real payments and 185 USDC since February 2026.

## Anti-goals

- Testnet USDC, which is free, buys the full product. Then nobody needs pubnet.
- A buyer pays for an answer with nothing in it.
- A paid answer is served from a shared cache to someone who didn't pay.
- A buyer pays and gets no answer because the seller gave up before the settlement ended.
- The catalog fills with one listing per transaction hash or asset.
- A facilitator outage takes the rest of either API down.
- Holders of API keys notice any change.

## Decisions

### akot's (2026-11-27)

1. **USDC only.**
2. **Testnet now through our facilitator, pubnet later through our facilitator** ("C, then A").
   No other facilitator in between.
3. **A separate prefix, `/x402/v1/`, in both services.** The keyed routes stay as they are.
4. **Routes.** Prices API: `price`, `ohlcv`, `batch`. SorobanScan: `transactions/{hash}`,
   `contracts/{id}/events`, `contracts/{id}/interface`. `decompiled` later.
5. **Testnet is a sandbox, never the full product**, with three limits:
   - SorobanScan sells testnet data for testnet USDC, on its testnet deployment. Mainnet data is
     sold for pubnet USDC only, from stage 2.
   - Prices API has pubnet data only, so its testnet sale has a narrowed scope.
   - One request limit for all of `/x402/*` in each service.
6. **The key sale is closed.** Its code ships nowhere; of the first build only the buyer script
   is reused, rewritten to buy data.

### Claude's calls

7. **Prices: 0.001 USD a request; `ohlcv` and `batch` 0.005 USD.** In settings, not in code.
   0.001 is CDP's price for a settlement and the usual x402 price; our cost in Prices API is
   about 0.000005 to 0.000009 USD a call.
8. **Route templates in the Rust crate.** The crate gains `routeTemplate` and `pathParams` in a
   listing, as upstream's `bazaarResourceServerExtension` writes them, so a route with a path
   parameter is one listing. This is 0140's item, done now.
9. **No data, no charge.** The crate settles any answer below 400, and the keyed handlers answer
   200 with nothing in several cases. The paid routes answer 4xx there (table below).
10. **One receiving account per service on testnet.** The pubnet accounts are a stage 2 decision.
11. **A gate that asks the facilitator on the first paid request, not at start.** The crate gains
    `PaymentGate::lazy`, as upstream's middleware works: no call at cold start, so key holders'
    cold starts don't wait for the facilitator; a facilitator that doesn't answer gets the paid
    route upstream's answer (502 with its message, or 500; 0165), asked again on a later request,
    while the rest of the API serves. Each seller's 5xx alarm must not count the paid prefix as
    the API's own failures; as built, both do (decision 12 of Prices 0356 and of SorobanScan
    0682), and monitoring that tells a facilitator outage from theirs is in their Future Work.
    `PaymentGate::connect` at start would leave one Lambda environment without paid
    routes for hours after a facilitator restart (builder check, 2026-11-27).
12. **Prices API's Lambda timeout goes from 15 s to 29 s** (API Gateway's own limit), and each
    seller's facilitator timeout is 25 s a call. A settlement takes about 6 s and may take up to
    the facilitator's settle budget (30 s).
13. **The payment's network must be the data's network in SorobanScan.** The routes refuse to
    mount when the deployment's network passphrase and the sale's network disagree.
14. **"Paid, and no answer" stays a rare, written risk in stage 1.** Verify, the handler and
    settle can together pass 29 s; the buyer then gets 504 and the transfer may still land, with
    no way to claim the answer. On testnet the money is free. Before stage 2: one deadline across
    the request in the crate, or this risk accepted again in writing.
15. **The limit is two limits.** API Gateway: 10 requests a second, burst 20, on the paid
    methods, against load; it counts unpaid requests too, so the 2 a second first named to akot
    would let one loop of unpaid requests starve every buyer. Fairness per caller is Cloudflare's
    limit per address (100 requests in 10 s), which covers SorobanScan's API hosts today and is
    extended to `prices-api.sorobanscan.com` for paths under `/x402/` only: key holders there
    have plans above it. As built, Prices API's gateway has a bucket per verb (`GET`, `POST`),
    and the per-address limit gives no fairness: it is one count across both services and
    equals a bucket, so one caller within it can still fill the bucket. Fairness between callers
    is in 0041's Future Work.
16. **The build ends at open pull requests.** Each service is deployed by akot through its own
    release; the evidence run and 0041's closure come after.

## The routes

Every route: `GET` or `POST` without a payment answers 402 with the terms and the Bazaar
listing, and the handler doesn't run. With a payment: the facilitator verifies it, the handler
runs, and only an answer below 400 is settled and sent with `PAYMENT-RESPONSE`.

### Prices API (`https://prices-api.sorobanscan.com`)

| Route                                | Price (USD) | Mirrors                      | Answers instead of an empty 200                           |
| ------------------------------------ | ----------- | ---------------------------- | --------------------------------------------------------- |
| `GET /x402/v1/assets/{id}/price`     | 0.001       | `GET /v1/assets/{id}/price`  | 404 `unpriced` for `price_status: unpriced`               |
| `GET /x402/v1/assets/{id}/ohlcv`     | 0.005       | `GET /v1/assets/{id}/ohlcv`  | 404 `no_data` for `data: []`                              |
| `POST /x402/v1/prices/batch`         | 0.005       | `POST /v1/prices/batch`      | 404 `no_data` when every id is in `not_found`             |

A batch with some ids found is 200 and charged; `not_found` names the rest.

**Sandbox scope while the sale's network is testnet** (settings, lifted when it is pubnet):

- assets: an allow-list, `native` and USDC by default; any other id is 403 `sandbox_scope`;
- `ohlcv`: `timeframe` `1h` or `24h` only, no `start`/`end`; anything else is 403 `sandbox_scope`;
- `batch`: at most 5 ids, each on the allow-list.

### SorobanScan

Stage 1 on `https://api-testnet.sorobanscan.com` (testnet data). Stage 2 adds
`https://api.sorobanscan.com` (mainnet data, pubnet USDC).

| Route                                              | Price (USD) | Mirrors                                 | Answers instead of an empty 200                                   |
| -------------------------------------------------- | ----------- | --------------------------------------- | ----------------------------------------------------------------- |
| `GET /x402/v1/transactions/{hash}`                 | 0.001       | `GET /v1/transactions/{hash}`           | 503 `heavy_unavailable` when the archive part is missing          |
| `GET /x402/v1/contracts/{contract_id}/events`      | 0.001       | `GET /v1/contracts/{contract_id}/events` | 404 `no_data` for an empty page                                   |
| `GET /x402/v1/contracts/{contract_id}/interface`   | 0.001       | `GET /v1/contracts/{contract_id}/interface` | 404 `no_data` for `interface_metadata: null`                  |

Why these: decoded operations, full event history and a contract's interface are what the
explorer has and Horizon or Stellar RPC don't give. `accounts/{id}` was dropped for that reason.
SorobanScan issues no API keys today and its free tier needs a browser (Turnstile), so these
routes are its first way in for a script.

## How a seller is built

Both services are Rust, axum 0.8, on AWS Lambda behind API Gateway and Cloudflare. Both use this
repository's crate (`packages/sdk/rust`, `stellar_x402::axum::PaymentGate`), pinned by `rev` to a
commit of `develop` that has the route templates.

- **Settings** (names per repo's convention): the sale's network, the receiving account, the
  facilitator's URL (default `https://x402-facilitator.sorobanscan.com`), its API key (pubnet
  only, a secret), a price per route, the sandbox scope (Prices). No receiving account: no paid
  routes.
- **Start**: `PaymentGate::lazy` (decision 11) with `Facilitator::with_timeout(25 s)` and
  `base_url` set to the public address (`API_BASE_URL` in both services).
- **Each route**: `route_layer(gate.charge(network, pay_to, price))` with a description, a MIME
  type and `.listing(...)`: an example input, its JSON Schema and an example answer.
- **The handler**: a thin wrapper over the keyed route's handler that maps the "nothing in it"
  answers to 4xx and, in Prices, applies the sandbox scope before any query.
- **Access**: the paid prefix needs no key. Prices API: new API Gateway methods with
  `apiKeyRequired: false`. SorobanScan: the prefix is exempt from the in-app auth gate
  (`auth::is_exempt`); the edge-secret lock stays, since buyers come through Cloudflare.
- **Caching**: the API Gateway cache is off for the paid methods in Prices API (it is on for the
  stage, keyed without the payment header). SorobanScan's is off already. The crate adds
  `private` to a paid answer's `Cache-Control`.
- **Limit**: decision 15. SorobanScan's API is one `ANY /{proxy+}` today and `ANY` can't carry
  a method throttle, so the paid prefix gets explicit gateway methods. One payer also settles
  one payment at a time (about one per ledger): a second concurrent payment waits for the first
  and is refused (`settle_exact_stellar_payer_busy`) only past the facilitator's settle budget.
- **Tests**: the router in process with a facilitator mocked on loopback: 402 without a payment,
  200 with `PAYMENT-RESPONSE` with one, no settlement for each 4xx of the tables, the sandbox
  scope, no routes without settings, 502 or 500 (as upstream, see 0165) while the facilitator
  doesn't answer.

## What changes in this repository

- **The crate**: the lazy gate (decision 11) and route templates (decision 8). `PaidRoute` reads axum's `MatchedPath`
  (`/x402/v1/assets/{id}/price`), writes `routeTemplate` as `/x402/v1/assets/:id/price`, the
  request's values in `info.input.pathParams`, and `pathParams: {"type": "object"}` in the schema
  when the seller's schema has none. The catalog already keys such a listing by its template
  (`packages/bazaar`, `matchRouteTemplate`, parameter names erased).
- **The buyer**: `examples/pay-per-request`, on `@stellar-x402/sdk/buyer`: one command pays any of
  the six routes; `test/live/` pays each once, checks the transaction on Horizon and the route's
  listing in the catalog, and records the hashes.
- **Docs**: the example's README and 0041's closure. Whether the M2 evidence cites the run is
  0132's call (0041's Future Work).

## Checked on 2026-11-27

- SorobanScan has a testnet deployment (`infra/envs/testnet.json`), its API at
  `api-testnet.sorobanscan.com`; an unauthenticated server client gets 401 on `/v1`.
- A server client (`curl` with our catalog robot's name, and with `node`) gets 200 from
  `/health` on all three API hosts through Cloudflare: Browser Integrity Check doesn't stop it.
- Cloudflare's rate-limit rule (`soroban-infrastructure`, `cloudflare/explorer.tf`) names the two
  explorer API hosts only, and the zone's plan has one such rule.
- Both services are on axum 0.8 and `reqwest` 0.12 with rustls, as the crate is.
- The first build proved the path end to end on testnet: the crate's gate inside Prices API's
  router, paid by `createPayingFetch`, settled by our facilitator in about 6 s.

## Open with akot

- Settled on 2026-11-27: akot has SorobanScan's maintainers' agreement (the plan's Status), and
  soroban-block-explorer #765 merged on 2026-11-30.

## Stage 2, not planned here

When this project's facilitator serves pubnet: decision 14's risk; receiving accounts on pubnet and who holds them;
an API key of our facilitator for each seller; SorobanScan's routes on `api.sorobanscan.com`;
Prices API's sale to pubnet with the sandbox scope lifted, and whether a testnet sandbox stays;
`decompiled`; the pubnet catalog's listings.

## Left to the builder

Setting names and where each repo keeps them; the exact JSON of the new 4xx answers within each
repo's error envelope; whether the paid routes appear in each OpenAPI document; the listings'
wording and examples; test layout; the split into commits and pull requests within each task.
