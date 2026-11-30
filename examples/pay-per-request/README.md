# Pay per request: Prices API and SorobanScan

Two end-to-end integrations on Stellar testnet. Two data products we run sell three routes each
for USDC, one request at a time, to a caller with no API key and no account with us. This example
is the buyer: it pays a route and prints the answer.

| Part        | What                                                                                          |
| ----------- | --------------------------------------------------------------------------------------------- |
| Sellers     | Prices API and SorobanScan, Rust services behind this repository's crate, `stellar-x402`      |
| Buyer       | this example, with `createPayingFetch` from `@stellar-x402/sdk/buyer`                         |
| Facilitator | `https://x402-facilitator.sorobanscan.com` verifies each payment and settles it on the ledger |
| Catalog     | the facilitator's Bazaar lists each route after its first settled payment                     |

## The routes

Each route has a twin under `/v1/` that asks for an API key and answers the same data.

| Name                      | Route                                                                        | USDC  |
| ------------------------- | ---------------------------------------------------------------------------- | ----- |
| `prices.price`            | `GET  prices-api.sorobanscan.com/x402/v1/assets/{asset}/price`               | 0.001 |
| `prices.ohlcv`            | `GET  prices-api.sorobanscan.com/x402/v1/assets/{asset}/ohlcv`               | 0.005 |
| `prices.batch`            | `POST prices-api.sorobanscan.com/x402/v1/prices/batch`                       | 0.005 |
| `sorobanscan.transaction` | `GET  api-testnet.sorobanscan.com/x402/v1/transactions/{hash}`               | 0.001 |
| `sorobanscan.events`      | `GET  api-testnet.sorobanscan.com/x402/v1/contracts/{contract_id}/events`    | 0.001 |
| `sorobanscan.interface`   | `GET  api-testnet.sorobanscan.com/x402/v1/contracts/{contract_id}/interface` | 0.001 |

The sellers' code: Prices API's
[`x402.rs`](https://github.com/rumblefishdev/stellar-prices-api/blob/develop/packages/prices-api/src/x402.rs)
and SorobanScan's
[`x402.rs`](https://github.com/rumblefishdev/soroban-block-explorer/blob/develop/crates/api/src/x402.rs).
Each is the keyed route's own handler behind the crate's payment layer
([`packages/sdk/rust`](../../packages/sdk/rust)).

## Pay a route

You need a testnet account with a USDC trustline and some testnet USDC
([Circle's faucet](https://faucet.circle.com), Stellar testnet), and Node 22 with pnpm.

```bash
pnpm install
pnpm --filter @stellar-x402/example-pay-per-request... build
cd examples/pay-per-request

curl -i https://prices-api.sorobanscan.com/x402/v1/assets/native/price   # 402 with the terms

export BUYER_SECRET=S...
pnpm buy prices.price native
pnpm buy prices.ohlcv native 24h
pnpm buy prices.batch native USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN
pnpm buy sorobanscan.transaction <transaction hash>
pnpm buy sorobanscan.events CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA
pnpm buy sorobanscan.interface CDPHI4JYNSWNAQFXUAZAWTBUBYLZZRWFU6F6EJIHLSTAL6MJWXOVEA2X
```

Each prints the answer, the amount and the settlement's transaction. The buyer never pays more
than the route's price ([`src/routes.ts`](src/routes.ts)): a seller that asks for more gets no
payment. `PRICES_API_URL` and `SOROBANSCAN_API_URL` point it at another deployment of a service.

## What you can buy on testnet

Testnet USDC is free, so on testnet each service sells a sandbox, not the product:

- **SorobanScan** sells testnet data: the testnet explorer's own index.
- **Prices API** has mainnet data only, so it sells a narrow part of it: the assets `native` and
  `USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN`, `ohlcv` for the timeframes
  `1h` and `24h`, a batch of at most 5 assets. Anything else answers `403 sandbox_scope`.

## A request that is refused costs nothing

A seller settles a payment only when its route answers below `400`. A request outside the
sandbox (`403`), one with no data to sell (`404 no_data`, `404 unpriced`) and a failure of the
service (`5xx`) are answered without a settlement.

The buyer's SDK cannot check that, so it reports each of them as `payment_unknown`, counts the
price against its budget and does not return the seller's answer. `pnpm buy` prints
`no settlement` with the status. To see the seller's reason, send the same request without a
payment header to the keyed twin, or read the ledger: no payment left the account.

## Limits

- **One payment per ledger for each payer.** The facilitator settles one payment of a payer and
  asset at a time, about every 6 seconds, and refuses a second one meanwhile (`payer_busy`). A
  paid request therefore takes about 10 seconds. Buy several assets with `prices.batch`, not
  with several `prices.price` calls.
- **Request rate.** Each service takes 10 requests a second on its paid routes, all callers
  together, and 100 requests in 10 seconds from one address.
- **A payment can settle after the seller gave up.** The seller answers after the settlement,
  and its gateway waits 29 seconds. If a settlement takes longer, the caller gets `504` and the
  payment may still go through. On testnet the money is free; this is to be closed before the
  routes take mainnet USDC.

## The evidence run

[`test/live/pay-per-request.ts`](test/live/pay-per-request.ts) pays each route once and checks,
for each: the answer is `200` with data, the amount is the route's price, the transaction
succeeded on Horizon, and within 60 seconds the catalog lists the route once, by its template
(`…/x402/v1/assets/:/price`, whatever asset was asked for). It then sends two requests that must
be refused and checks that the buyer's balance fell by exactly the settled prices. Results are in
[`test/live/results/`](test/live/results), one file a route, with the transaction and no secret:
the run of 2026-11-30 against the public addresses, every check passed.

```bash
BUYER_SECRET=S... npx tsx test/live/pay-per-request.ts
```

A seller on `localhost` settles but is not listed: the public catalog refuses an address nobody
else can reach (`resource_not_public`). To see listings from local sellers, run a local
facilitator with `CATALOG_LIST_LOCAL=true` and name it in `FACILITATOR_URL`.
