# Pay per request: Prices API and SorobanScan

Two end-to-end integrations on Stellar. Two data products we run sell three routes each
for USDC, one request at a time, to a caller with no API key and no account with us. This example
is the buyer: it pays a route and prints the answer. **The Prices API routes take mainnet USDC, real
money**; the SorobanScan routes take testnet USDC.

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

You need Node 22 with pnpm. For a Prices API route, a mainnet account that holds USDC and the `https`
URL of a [mainnet Soroban RPC](https://developers.stellar.org/docs/data/apis/rpc/providers). For a
SorobanScan route, a testnet account that holds testnet USDC. Use a key of its own for each network,
and keep on the mainnet one only what you are willing to spend. To make a testnet account:

1. Create a keypair ([Stellar Lab](https://lab.stellar.org) or any wallet set to testnet) and have
   Friendbot create the account: `curl -sf "https://friendbot.stellar.org?addr=G..."`.
2. Add a trustline to `USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`, a
   `changeTrust` operation, which Stellar Lab builds, signs and submits. It comes before the
   faucet: an account without the trustline cannot receive USDC.
3. Ask [Circle's faucet](https://faucet.circle.com) (Stellar Testnet) for USDC to that address.

```bash
pnpm install
pnpm --filter @stellar-x402/example-pay-per-request... build
cd examples/pay-per-request

curl -i https://prices-api.sorobanscan.com/x402/v1/assets/native/price   # 402 with the terms

# SorobanScan, with testnet USDC
export BUYER_SECRET=S...
pnpm buy sorobanscan.transaction <transaction hash>
pnpm buy sorobanscan.events CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA
pnpm buy sorobanscan.interface CDPHI4JYNSWNAQFXUAZAWTBUBYLZZRWFU6F6EJIHLSTAL6MJWXOVEA2X

# Prices API, with mainnet USDC: real money
export BUYER_SECRET=S...
export MAINNET_RPC_URL=https://...
pnpm buy prices.price native
pnpm buy prices.ohlcv native 24h
pnpm buy prices.batch native USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN
```

Each prints the answer, the amount and the settlement's transaction. The buyer never pays more
than the route's price ([`src/routes.ts`](src/routes.ts)): a seller that asks for more gets no
payment. The SorobanScan routes need their argument: an empty one still answers `402`, and the
payment would be refused after it was sent. `PRICES_API_URL` and `SOROBANSCAN_API_URL` point the
buyer at another deployment of a service. It must take USDC on the same network: mainnet for the
Prices API, testnet for SorobanScan. `MAINNET_RPC_URL` must be an RPC of mainnet: with a testnet one
the payment fails before it is sent, with `Error(Storage, MissingValue)`.

## What you can buy

Each network's data is sold on that network:

- **SorobanScan** sells testnet data for testnet USDC: the testnet explorer's own index.
- **Prices API** has mainnet data only, so it sells for mainnet USDC: every asset and period it has.

## A request that is refused costs nothing

A seller settles a payment only when its route answers below `400`. An answer with
nothing to sell (`404`: `no_data`, `unpriced`, an unknown transaction) and a failure of the service (`5xx`) are answered without a settlement.

The buyer's SDK cannot tell such an answer from a gateway's `504` while the settlement still goes
on (see Limits), so it reports any answer of `400` or above to a sent payment as
`payment_unknown`: it counts the price against its budget and does not return the seller's
answer. `pnpm buy` prints `outcome unknown, the payment may have settled` with the status. The
seller's reason (`no_data`, for example) cannot be read through the SDK today; whether money
moved is on the ledger, where a refused request leaves no payment from the account.

## Limits

- **One payment at a time for each payer.** The facilitator settles one payment of a payer and
  asset at a time, about one per ledger (some 6 seconds). A second one sent meanwhile waits for
  the first and is refused (`settle_exact_stellar_payer_busy`) only past the facilitator's settle
  budget of 30 seconds. A paid request takes about 10 seconds. Buy several assets with
  `prices.batch`, not with several `prices.price` calls.
- **Request rate.** The gateways take 10 requests a second, all callers together and unpaid
  requests included: Prices API on its paid `GET` routes and, apart, on `prices.batch`;
  SorobanScan on its paid routes. Cloudflare adds 100 requests in 10 seconds from one address,
  one count for both services and the rest of SorobanScan's API. Neither limit is fair between
  callers: one caller can use up a gateway's bucket for everyone.
- **A payment can settle after the seller gave up.** The seller answers after the settlement,
  and its gateway waits 29 seconds. If a settlement takes longer, the caller gets `504` and the
  payment may still go through: the buyer then paid for an answer it did not get.

## The evidence run

[`test/live/pay-per-request.ts`](test/live/pay-per-request.ts) pays each SorobanScan route once and checks,
for each: the answer is `200` with data, the amount is the route's price, the transaction
succeeded on Horizon, and within 60 seconds the catalog lists the route once, by its template
(`…/x402/v1/transactions/:`, whatever transaction was asked for), at its price and to the `payTo` of the
seller's 402. It then sends a request that must be refused and checks that the buyer's balance
fell by exactly the settled prices. Results are in [`test/live/results/`](test/live/results), one
file a route, with the transaction and no secret: the run of 2026-12-01 against the public
addresses, every check passed. That run covers the Prices API too, which then sold on testnet.

```bash
BUYER_SECRET=S... npx tsx test/live/pay-per-request.ts
```

A seller on `localhost` settles but is not listed: the public catalog refuses an address nobody
else can reach (`resource_not_public`). To see listings from local sellers, run a local
facilitator with `CATALOG_LIST_LOCAL=true`, point each seller's `X402_FACILITATOR_URL` at it (a
seller settles through the public one by default), and name it in `FACILITATOR_URL` for the
evidence run.
