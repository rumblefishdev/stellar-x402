# A paid HTTP API in Express, on Stellar testnet or mainnet

An Express server that charges for one route with x402, and a small buyer that pays it. It is built
on upstream's `@x402/express` and this project's SDK, for you to copy into a service of your own.
It answers a fixed temperature: it shows the payment, not a weather service.

`GET /weather?city=Warsaw` costs 0.001 USDC, on testnet unless you set mainnet. Payments are
verified and settled by this project's facilitator, configured with `createFacilitatorConfig` from
`@stellar-x402/sdk/seller`.

| File                               | What it does                                                    |
| ---------------------------------- | --------------------------------------------------------------- |
| [`src/app.ts`](src/app.ts)         | the paid route: its price, its description, what is logged      |
| [`src/index.ts`](src/index.ts)     | the start: checks that the seller can be paid, then listens     |
| [`src/config.ts`](src/config.ts)   | the settings of both, from the environment                      |
| [`src/network.ts`](src/network.ts) | what differs between the networks: the USDC contract and a name |
| [`src/buy.ts`](src/buy.ts)         | the buyer: one payment, never above the route's price           |

## Run it on testnet

You need Node 22 with pnpm, and:

- **A seller account** (`G...`) with a trustline to testnet USDC,
  `USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`. Its secret stays with you: the
  server takes the address alone.
- **A buyer account** that holds testnet USDC.
  [Pay a route](../pay-per-request/README.md#pay-a-route) shows how to create and fund one; its
  first two steps make the seller's too.
- **An API key** of the facilitator, from [sorobanscan.com/api](https://sorobanscan.com/api/).

```bash
git clone https://github.com/rumblefishdev/stellar-x402 && cd stellar-x402
pnpm install
pnpm turbo run build --filter=@stellar-x402/example-http-api...
cd examples/http-api

SELLER_ADDRESS=G... X402_API_KEY=x402_... pnpm dev
```

In a second terminal, in `examples/http-api`:

```bash
curl -i "http://localhost:4021/weather?city=Warsaw"   # 402 with the PAYMENT-REQUIRED header
BUYER_SECRET=S... pnpm buy                            # pays, and prints the answer and transaction
```

## Run it on mainnet

**This moves real money**: 0.001 USDC a request, from the buyer's account to the seller's. Use
accounts of their own, and keep on the buyer's only what you are willing to spend.

What changes from testnet:

- The seller account needs a trustline to mainnet USDC,
  `USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN`, and the buyer holds that USDC.
- Mainnet has no default RPC. Both sides need the `https` URL of a
  [mainnet Soroban RPC](https://developers.stellar.org/docs/data/apis/rpc/providers).
- The API key must be one that mainnet knows. The keys from sorobanscan.com/api work on testnet
  only for now; task
  [0196](../../lore/1-tasks/active/0196_FEATURE_sellers-on-mainnet.md) makes one key work on both.

```bash
# the seller
export STELLAR_NETWORK=stellar:pubnet STELLAR_RPC_URL=https://...
SELLER_ADDRESS=G... X402_API_KEY=x402_... pnpm dev

# the buyer, in a second terminal
export STELLAR_NETWORK=stellar:pubnet STELLAR_RPC_URL=https://...
BUYER_SECRET=S... pnpm buy
```

The network is a setting of each side. A buyer left on testnet pays nothing to a seller on mainnet.

## Settings

A wrong or missing setting stops the start with a message naming the variable. The seller's:

| Variable          | Default                                    | Meaning                                                                       |
| ----------------- | ------------------------------------------ | ----------------------------------------------------------------------------- |
| `STELLAR_NETWORK` | `stellar:testnet`                          | `stellar:testnet`, or `stellar:pubnet` for mainnet and real money             |
| `SELLER_ADDRESS`  | required                                   | Stellar account that receives USDC; it needs a USDC trustline on that network |
| `X402_API_KEY`    | none; required on mainnet                  | the facilitator's API key; our facilitator requires one on both networks      |
| `STELLAR_RPC_URL` | testnet's public one; required on mainnet  | Stellar RPC the trustline check at start reads; `https` on mainnet            |
| `FACILITATOR_URL` | `https://x402-facilitator.sorobanscan.com` | facilitator that verifies and settles                                         |
| `PORT`            | `4021`                                     | port to listen on; `0` lets the system pick one, named in the start line      |
| `LISTEN_HOST`     | every interface                            | IP address to listen on, such as `127.0.0.1` to keep it to this machine       |

The buyer reads `STELLAR_NETWORK` and `STELLAR_RPC_URL` too, and:

| Variable       | Default                                     | Meaning                                                |
| -------------- | ------------------------------------------- | ------------------------------------------------------ |
| `BUYER_SECRET` | required                                    | secret key of the account that pays; it must hold USDC |
| `SELLER_URL`   | `http://localhost:4021/weather?city=Warsaw` | the route to pay, with its query                       |

## What the seller does

- **Before it listens**, it checks that `SELLER_ADDRESS` can receive the network's USDC
  (`checkTrustline`, which signs nothing). Without the trustline nobody can pay it, and nothing
  would say so: a buyer's client finds the missing trustline before it signs and sends nothing, so
  the seller would see only unpaid requests. The start stops and says what to add. When the check
  can't tell (no RPC answer), it says so and starts.
- **A payment is verified before the route answers and settled only after it.** A request without
  `city` gets `400` and is not charged.
- **For each payment the facilitator refuses**, it logs the reason and the facilitator's message
  (`readVerifyRefusal`), and says when the fix is on the seller's side; the buyer gets the reason
  alone.
- **The route is described for the Bazaar** (`declareDiscoveryExtension`), the facilitator's
  catalog, which lists a route at a public `https` address after its first payment. On `localhost`
  it is paid and never listed. After each settlement the seller logs the catalog's answer
  (`readCatalogAnswer`): whether it took the listing, or refused it and why. To get a route of your
  own listed, follow [the seller guide](../../docs/developer-guide/seller.md).

On testnet, an agent can pay it too, with `call_paid_http` from `stellar-x402-mcp`
([`apps/mcp-local`](../../apps/mcp-local)). On mainnet that server refuses an `http` address on this
machine.
