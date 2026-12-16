# Sell a resource and get it listed in the Bazaar

You run an HTTP API and want to charge for a route with x402 on Stellar, and you want buyers and
agents to find it in the Bazaar, this facilitator's catalog. This part takes you from an empty
testnet account to a listed route. It covers an HTTP route; a paid MCP tool is listed the same way,
but its server is asked with an MCP client, not the `curl` checks below.

There is no sign-up. A route gets into the Bazaar when a payment for it settles: the facilitator
then asks your server for the route's terms, unpaid, and lists what it answers. So the last step is
one paid call of your own.

The facilitator on testnet is `https://x402-facilitator.sorobanscan.com`. It needs no API key on
testnet.

## What you need

- Node 22 and pnpm, for the TypeScript examples. Other languages work too: the steps that need code
  name what the code must do. In Rust, [the Rust seller's page](../guides/rust-seller.md) takes
  you to a first paid request with this project's crate; come back here from step 3 to get the
  route listed.
- A server reachable at a public `https` address. The Bazaar lists public names only, so
  `localhost`, a private address or a bare IP is paid but not listed. For a server on your machine,
  a tunnel gives you one, such as `cloudflared tunnel --url http://localhost:4021`.
- Behind a tunnel or any proxy that ends TLS, a server that tells your route's URL from the request
  must trust the proxy's `X-Forwarded-Proto`, or its `402` names an `http://` URL, which is paid but
  never listed. In Express: `app.set("trust proxy", 1)`, as `examples/http-api` sets it; upstream's
  middleware builds the URL from `req.protocol`. In the Rust crate: `PaymentGate::base_url` with
  your public address.
- One testnet account, the one you are paid at (`payTo`), holding a little testnet USDC: in step 4
  it pays for its own route once, and the amount comes back to it.
- For the commands in step 1, the [`stellar` CLI](https://developers.stellar.org/docs/tools/cli)
  (`brew install stellar-cli` on macOS), or [Stellar Lab](https://lab.stellar.org) in a browser
  instead.

`@stellar-x402/sdk` is not on npm yet (task 0163 publishes it). Until then its helpers are used from
this repository's workspace, as `examples/http-api` does (step 2 shows how to run it); a seller
outside the repository uses the upstream `@x402/*` packages alone and does what each helper does by
hand, as each step says.

## 1. Make sure `payTo` can be paid

Do this first. If `payTo` can't receive the asset, every buyer's client finds that out before it
signs and sends nothing, so your server sees only unpaid requests, the facilitator never sees a
payment, and nothing tells you why.

### An account (`G…`)

The account must exist and hold a trustline to each classic asset you are paid in. For testnet
USDC that is `USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`.

1. Create the account's keys: a public key (`G…`, the address you are paid at) and a secret
   (`S…`, kept to yourself). [Stellar Lab](https://lab.stellar.org/account/create?$=network$id=testnet)
   generates them, as does `stellar keys generate seller --network testnet` with the
   [`stellar` CLI](https://developers.stellar.org/docs/tools/cli), or `Keypair.random()` in
   `@stellar/stellar-sdk`. The CLI commands below name the account `seller`: for keys made
   elsewhere, give the CLI the secret under that name first, with
   `stellar keys add seller --secret-key` (it asks for the secret).
2. Fund the account with Friendbot, which puts it on testnet with 10,000 test XLM:

   ```bash
   curl -s "https://friendbot.stellar.org?addr=G..."
   ```

   The answer is JSON: `"successful": true` with the transaction's hash, or an error, such as an
   account that already exists.

3. Add the trustline, a `changeTrust` operation. In [Stellar Lab](https://lab.stellar.org), on
   Testnet: build a transaction with your `G…` as its source, add a Change Trust operation for
   `USDC` issued by `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`, sign it with your
   secret and submit it. Or with the CLI:

   ```bash
   stellar tx new change-trust --source-account seller --network testnet \
     --line USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5
   ```

Then check it. In TypeScript, `checkTrustline` from `@stellar-x402/sdk/seller` reads the ledger
and signs nothing. Run it when your server starts, as `examples/http-api/src/index.ts` does:

```ts
import { checkTrustline } from "@stellar-x402/sdk/seller";
import { USDC_TESTNET_ADDRESS } from "@x402/stellar";

const check = await checkTrustline({
  account: payTo,
  asset: USDC_TESTNET_ADDRESS,
  network: "stellar:testnet",
});
if (check.status === "missing") {
  // `reason`: no account, no trustline, or one the issuer hasn't authorized.
  throw new Error(`${payTo} can't receive ${check.classicAsset}: ${check.reason}`);
}
// `unknown`: the RPC didn't answer, or payTo is a contract. Your call whether to start.
```

Without TypeScript, ask Horizon:

```bash
curl -s https://horizon-testnet.stellar.org/accounts/G... | jq '.balances[]
  | select(.asset_code == "USDC"
      and .asset_issuer == "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5")'
```

A `404` means the account doesn't exist. No output means there is no trustline. An entry with
`"is_authorized": false` means the issuer hasn't authorized it.

### A contract (`C…`)

A contract holds a token without a trustline, but its first balance of the token costs more than
the facilitator pays for a settlement. Until it has one, the facilitator refuses every payment to it
with `invalid_exact_stellar_pay_to_balance_missing`. Send it a first amount of the token yourself,
once, from an account that holds some:

```bash
stellar contract invoke --id CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA \
  --source seller --network testnet -- \
  transfer --from G... --to C... --amount 1
```

`CBIELTK6…DAMA` is testnet USDC's asset contract; `--amount` is in the token's smallest units.
`checkTrustline` answers `unknown` for a contract, so check the balance with the same contract's
`balance --id C...`.

## 2. Charge for the route and describe it

A route is listed from its own `402` answer, so the description goes on the route: the
`bazaar` extension, written with upstream's `declareDiscoveryExtension`.

To try the steps without writing a server, run `examples/http-api`: a paid `GET /weather` that does
everything this step describes, and checks `payTo`'s trustline when it starts (step 1). From a clone
of this repository:

```bash
git clone https://github.com/rumblefishdev/stellar-x402 && cd stellar-x402
pnpm install
pnpm turbo run build --filter=@stellar-x402/example-http-api...
cd examples/http-api && SELLER_ADDRESS=G... pnpm dev
```

When `payTo` has no USDC trustline, the server stops at start and says what to add (step 1). Once
it listens, try it locally:

```bash
curl -i "http://localhost:4021/weather?city=Warsaw"
```

It answers `HTTP/1.1 402 Payment Required` with a `PAYMENT-REQUIRED` header. Its terms name
`http://localhost:4021/…` for now, which the Bazaar doesn't list. Put a tunnel in front of the
server, in a second terminal, leaving the server running:

```bash
cloudflared tunnel --url http://localhost:4021
```

After a few seconds it prints an address such as `https://<words>.trycloudflare.com`: that is your
public address in steps 3 to 5. Keep the server and the tunnel running until step 5. A new tunnel
gets a new address, which the Bazaar sees as a new route.

In your own Express server, the example's `src/app.ts` does it this way:

```ts
import {
  createFacilitatorConfig,
  readCatalogAnswer,
  readVerifyRefusal,
} from "@stellar-x402/sdk/seller";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { ExactStellarScheme } from "@x402/stellar/exact/server";

const facilitator = new HTTPFacilitatorClient(createFacilitatorConfig({}));
const server = new x402ResourceServer(facilitator)
  .register("stellar:testnet", new ExactStellarScheme())
  .registerExtension(bazaarResourceServerExtension);

app.use(
  paymentMiddleware(
    {
      "GET /weather": {
        accepts: { scheme: "exact", price: "$0.001", network: "stellar:testnet", payTo },
        description: "Current temperature for a city",
        mimeType: "application/json",
        extensions: declareDiscoveryExtension({
          input: { city: "Warsaw" },
          inputSchema: { properties: { city: { type: "string" } }, required: ["city"] },
          output: { example: { city: "Warsaw", tempC: 14 } },
        }),
      },
    },
    server,
  ),
);
```

`createFacilitatorConfig` points the client at this facilitator; without the SDK, give
`HTTPFacilitatorClient` the URL `https://x402-facilitator.sorobanscan.com` yourself.

The `input` you declare matters: it is the example request the facilitator sends to your route
after a payment (step 3 shows how to try it). A route that needs a parameter must get it from the
example, or it answers `400` instead of `402` and is not listed.

### Log what the facilitator tells you

Upstream's middleware logs nothing when the facilitator refuses a payment or a listing; the buyer
gets a bare reason and you get nothing. Two hooks give it to you:

```ts
// Each refused payment. `sellerMustAct` is true for a refusal only you can fix (step 1).
server.onAfterVerify(async ({ result }) => {
  const refusal = readVerifyRefusal(result);
  if (refusal.status === "refused")
    console.warn(`payment refused: ${refusal.reason} ${refusal.message ?? ""}`);
});
// Each settlement's answer about the listing: `processing` or `rejected` with a reason.
server.onAfterSettle(async ({ result }) => {
  const answer = readCatalogAnswer(result);
  if (answer.status === "rejected") console.warn(`not listed: ${answer.reason}`);
});
```

Without the SDK: a refusal is `isValid: false` with `invalidReason` and `invalidMessage` in the
`/verify` result, and the listing's answer is `extensionResponses.bazaar` in the `/settle` result,
`{ "status": "processing" }` or `{ "status": "rejected", "rejectedReason": "…" }`.

## 3. Check your unpaid `402`

Before paying, look at your route as the facilitator will: one unpaid request with your declared
example, from outside your network, to your public address.

```bash
curl -si "https://your-host.example/weather?city=Warsaw" | head -20
```

It must answer, within 10 seconds and without a redirect:

- status `402`;
- a `PAYMENT-REQUIRED` header, base64 JSON of x402 version 2 terms;
- in those terms, `resource.url` at your public `https` address, an offer on `stellar:testnet` to
  the `payTo` you will be paid at, and an `extensions.bazaar` block.

To read the terms:

```bash
curl -s -D - -o /dev/null "https://your-host.example/weather?city=Warsaw" \
  | grep -i '^payment-required:' | cut -d' ' -f2 | tr -d '\r' | base64 -d | jq .
```

Look at `resource.url` first: it must start with `https://` and name your public address. An
`http://` URL there is the proxy trap from "What you need": the payment would settle and the route
would never be listed.

## 4. Pay once for your own route

Pay the route once with any x402 client, from `payTo` itself. It needs the price in testnet USDC:
ask [Circle's faucet](https://faucet.circle.com) (Stellar Testnet) for some, sent to `payTo`. The
amount goes from `payTo` back to `payTo`, and the facilitator pays the network fee, so the
listing costs you nothing.

With `createPayingFetch` from `@stellar-x402/sdk/buyer`: save this as `pay.ts` in
`examples/http-api`, with your public address in it.

```ts
import { createPayingFetch, memoryBudget } from "@stellar-x402/sdk/buyer";
import { createEd25519Signer, USDC_TESTNET_ADDRESS } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";

// payTo's secret: the seller pays itself.
const signer = createEd25519Signer(process.env.SELLER_SECRET!, "stellar:testnet");
const pay = createPayingFetch({
  schemes: [{ network: "stellar:testnet", client: new ExactStellarScheme(signer) }],
  payer: signer.address,
  assets: { [USDC_TESTNET_ADDRESS]: { maxPerCall: 10_000n, daily: 100_000n } },
  budget: memoryBudget(),
});
const response = await pay("https://your-host.example/weather?city=Warsaw");
console.log(response.status, response.payment?.transaction);
```

Run it with `payTo`'s secret in your terminal, never in a file you commit:

```bash
SELLER_SECRET=S... npx tsx pay.ts
```

It prints `200` and the transaction's hash, which a testnet explorer such as
[stellar.expert](https://stellar.expert/explorer/testnet) shows. A refused payment throws a
`PaymentError` whose `code` says why: most often `insufficient_funds`, `payTo` holding less USDC
than the price.

An agent can do the same with `call_paid_http` from the MCP server in `apps/mcp-local`.

A payment from `payTo` to itself settles and gets the route listed: measured on testnet on
2026-12-16 (`examples/http-api/test/live/self-payment.ts`, its result in `results/` beside it). It
lists the route only: the Bazaar's search doesn't count a seller paying itself among a listing's
buyers, so it adds nothing to the route's rank. A payment from any other account lists it as well.

Your server's log now shows the catalog's answer (step 2). `processing` means the listing passed
the facilitator's first check and your route is being asked for its terms.

## 5. Find your route in the Bazaar

```bash
curl -s "https://x402-facilitator.sorobanscan.com/discovery/resources?payTo=G..." | jq '.items[].resource'
```

Your route's URL in the list, without its query, means it is listed:

```json
"https://<words>.trycloudflare.com/weather"
```

It appears seconds after the payment. An empty list a minute after it means the facilitator didn't
list the route: the next section says why that happens. Buyers and agents find a listed route
through this list and through the Bazaar's search.

## When the route is not listed

The facilitator decides in two steps, and you see each one differently.

### The settlement said `rejected`

The facilitator refused the `bazaar` block the buyer sent with the payment. The payment settled
anyway. The reason is in your log (step 2):

| Reason                 | What it means                                                                                                                                                                                | Fix                                                                                                                                             |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_extension`    | `extensions.bazaar` is not an object                                                                                                                                                         | Put `declareDiscoveryExtension(...)`'s result in the route's `extensions` as it is                                                              |
| `unsupported_version`  | the payment is not x402 version 2                                                                                                                                                            | Use the `@x402/*` 2.x packages, on your server and in the client                                                                                |
| `too_large`            | the `bazaar` block is over 32 KiB                                                                                                                                                            | Shorten the examples and schemas                                                                                                                |
| `invalid_info`         | the block doesn't have the shape the spec gives it: for HTTP, no `method`; for MCP, a tool name over 128 characters or with control characters; a description or media type that isn't valid | Declare the route with `declareDiscoveryExtension`; give `description` as plain text and `mimeType` as a media type, such as `application/json` |
| `invalid_resource_url` | the paid URL is not an `http(s)` URL, carries a user or password, has `//` in its path, ends its host with `.`, or is over 2,048 characters                                                  | Serve the route at an `https` URL                                                                                                               |
| `resource_not_public`  | the URL's host is `localhost`, a private or special-use address, a bare IP, or an `mcp:` tool name                                                                                           | Serve the route under a public DNS name (a tunnel works on testnet)                                                                             |
| `schema_too_complex`   | a schema nests deeper than 32 levels or has more than 1,000 nodes                                                                                                                            | Flatten the schema                                                                                                                              |
| `internal_error`       | the facilitator failed, not your listing                                                                                                                                                     | Pay again later; if it stays, open an issue                                                                                                     |

A description over 500 characters is cut, not refused, and a schema `pattern` over 256 characters
is dropped.

### The settlement said `processing`, but the route isn't listed

The facilitator then asked your route for its terms, unpaid, and didn't list what it got. It doesn't
tell you why, so check each condition below with `curl` (step 3). The request it sends is your
declared method on the paid URL without its query, with the declared `queryParams` as the query, or
the declared `body` as JSON for `POST`, `PUT` and `PATCH`. Its `User-Agent` starts with
`stellar-bazaar/1`.

| The route must                                                   | Check                                                                                                                                |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| be `https` on a public address                                   | the decoded terms' `resource.url` starts with `https://` (see "What you need" for a proxy) and its host resolves to a public address |
| answer without a redirect                                        | `curl -si` shows no `3xx`                                                                                                            |
| answer within 10 seconds, with a body under 64 KiB               | `curl -s -o /dev/null -w '%{time_total} %{size_download}\n' <url>`                                                                   |
| answer `402` to the declared example request, not `400` or `401` | `curl -si` with the example's parameters shows `402`                                                                                 |
| send readable terms in `PAYMENT-REQUIRED`                        | the header decodes to JSON with `"x402Version": 2` and an `accepts` list                                                             |
| offer the same network and `payTo` the payment went to           | an `accepts` entry has `"network": "stellar:testnet"` and your `payTo`                                                               |
| offer at most 8 options on that network and `payTo`              | count the `accepts` entries that match                                                                                               |
| give each of those options in full                               | each has `scheme`, `network`, `amount`, `asset`, `payTo` and `maxTimeoutSeconds`, as `@x402/*` 2.x writes them                       |
| carry the `bazaar` block in its own terms                        | the decoded terms have `extensions.bazaar`; it meets the rules in the table above                                                    |
| describe the same route that was paid                            | the terms don't name another method or path                                                                                          |
| keep the whole listing under 36 KiB                              | the decoded terms, offers and `bazaar` block together                                                                                |

Fix the route, then pay once more (step 4). The facilitator checks one route at most once a minute,
so wait a minute after the last payment. It also checks one host at most 30 times a minute and
skips the checks over that, not queues them: after paying for many routes on one host at once, pay
again a minute later for those not listed. A payment whose terms
match the listing already stored doesn't trigger a new check.

## Optional: mark the listing as yours

A listing shows `"curated": true` when your host proves it owns `payTo` both ways, as
[SEP-1](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0001.md) has it:
`https://<your host>/.well-known/stellar.toml` lists `payTo` in `ACCOUNTS`, and `payTo`'s home domain
is your host. The facilitator checks it after a paid call, at most every six hours.
