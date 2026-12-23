# Sell a resource and get it listed in the Bazaar

You run an HTTP API and want to charge for a route with x402 on Stellar, and you want buyers and
agents to find it in the Bazaar, this facilitator's catalog. This part takes you from an empty
testnet account to a listed route. It covers an HTTP route; a paid MCP tool is listed the same way,
but its server is asked with an MCP client, not the `curl` checks below.

There is no form to list a route. It gets into the Bazaar when a payment for it settles: the
facilitator then asks your server for the route's terms, unpaid, and lists what it answers. So the
last step is one paid call of your own.

The facilitator on testnet is `https://x402-facilitator.sorobanscan.com`. To verify and settle
a payment it needs an API key, on testnet too, which your server sends (step 2).

## What you need

- An API key of the facilitator, from [sorobanscan.com/api](https://sorobanscan.com/api/).
  Keep it on your server, like any secret.
- Node 22 and pnpm, for the TypeScript examples. Other languages work too: the steps that need code
  name what the code must do. In Rust, [the Rust seller's page](../guides/rust-seller.md) takes
  you to a first paid request with this project's crate; come back here from step 3 to get the
  route listed.
- A server reachable at a public `https` address. The Bazaar lists public names only, so
  `localhost`, a private address or a bare IP is paid but not listed. For a server on your machine,
  a tunnel gives you one, such as `cloudflared tunnel --url http://localhost:4021`.
- A `402` that names your public URL. Upstream's Express middleware builds `resource.url` from
  `req.protocol` and the request's raw `Host` header. Behind a tunnel or any proxy that ends TLS:
  - the server must trust the proxy's `X-Forwarded-Proto`, or the URL starts with `http://`, which
    is paid but never listed. In Express: `app.set("trust proxy", 1)`, as `examples/http-api` sets
    it (step 2);
  - the proxy must pass the original `Host`, or the URL names the proxy's internal one, such as
    `https://localhost:4021/…`, refused as `resource_not_public`. cloudflared keeps it; nginx needs
    `proxy_set_header Host $host;` and `proxy_set_header X-Forwarded-Proto $scheme;`.

  To pin the URL whatever the proxy does, set the route's `resource` in upstream's route config to
  your public URL; in the Rust crate, `PaymentGate::base_url`.

- The account you are paid at (`payTo`), holding a little testnet USDC (step 1). With a `G…`
  account, step 4 pays for your route from it once and the amount comes back to it. A contract
  (`C…`) `payTo` pays for its route from a second, funded `G…` account instead.
- For the commands in step 1, the [`stellar` CLI](https://developers.stellar.org/docs/tools/cli)
  (`brew install stellar-cli` on macOS), or [Stellar Lab](https://lab.stellar.org) in a browser
  instead.

`@rumblefishdev/stellar-x402` is not on npm yet: 0.1.0 will be its
first release (task 0163). Until then its helpers are used from this repository's workspace, as `examples/http-api` does (step 2 shows how to run it); a seller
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
   (`S…`, kept to yourself). With the CLI:

   ```bash
   stellar keys generate seller
   stellar keys address seller
   ```

   The second command prints the `G…` address; `stellar keys secret seller` prints the secret when
   a step needs it. [Stellar Lab](https://lab.stellar.org/account/create?$=network$id=testnet)
   generates keys too, as does `Keypair.random()` in `@stellar/stellar-sdk`. The CLI commands below
   name the account `seller`: for keys made elsewhere, give the CLI the secret under that name
   first, with `stellar keys add seller --secret-key` (it asks for the secret).

2. Fund the account with Friendbot, which puts it on testnet with 10,000 test XLM:

   ```bash
   stellar keys fund seller --network testnet
   ```

   Without the CLI: `curl -s "https://friendbot.stellar.org?addr=G..."`. Its answer is JSON:
   `"successful": true` with the transaction's hash, or an error, such as an account that already
   exists.

3. Add the trustline, a `changeTrust` operation. In [Stellar Lab](https://lab.stellar.org), on
   Testnet: build a transaction with your `G…` as its source, add a Change Trust operation for
   `USDC` issued by `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`, sign it with your
   secret and submit it. Or with the CLI:

   ```bash
   stellar tx new change-trust --source-account seller --network testnet \
     --line USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5
   ```

4. Get some testnet USDC: [Circle's faucet](https://faucet.circle.com), Stellar Testnet, sent to
   your `G…`. Step 4 pays for your route with it, and a contract `payTo` gets its first amount from
   it.

Then check it. In TypeScript, `checkTrustline` from `@rumblefishdev/stellar-x402/seller` reads the ledger
and signs nothing. Run it when your server starts, as `examples/http-api/src/index.ts` does:

```ts
import { checkTrustline } from "@rumblefishdev/stellar-x402/seller";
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
curl -s https://horizon-testnet.stellar.org/accounts/G... | jq '
  if .status == 404 then "no such account"
  elif .status then "not a valid address: \(.status) \(.title)" else .balances[]
  | select(.asset_code == "USDC"
      and .asset_issuer == "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5") end'
```

`"no such account"` means the account doesn't exist; `"not a valid address"`, a typo in the
`G…` (Horizon checks its checksum). No output means there is no trustline. An entry with
`"is_authorized": false` means the issuer hasn't authorized it.

### A contract (`C…`)

A contract holds a token without a trustline, but its first balance of a Stellar Asset Contract
token, such as USDC, costs more than the facilitator pays for a settlement. Until it has one, the
facilitator refuses every payment to it with `invalid_exact_stellar_pay_to_balance_missing`. That
reason needs a read of the contract's balance within 3 seconds; when the read fails, the refusal
is upstream's `invalid_exact_stellar_payload_fee_exceeds_maximum`, for the same cause.

Send the contract a first amount yourself, once. The account that sends it must be the one that
signs (`--source`) and must hold USDC, as `seller` does after step 1:

```bash
stellar contract invoke --id CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA \
  --source seller --network testnet -- \
  transfer --from "$(stellar keys address seller)" --to C... --amount 1
```

`CBIELTK6…DAMA` is testnet USDC's asset contract; `--amount` is in the token's smallest units.
`checkTrustline` answers `unknown` for a contract, so check the balance with the same contract:

```bash
stellar contract invoke --id CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA \
  --source seller --network testnet -- balance --id C...
```

## 2. Charge for the route and describe it

A route is listed from its own `402` answer, so the description goes on the route: the
`bazaar` extension, written with upstream's `declareDiscoveryExtension`.

To try the steps without writing a server, run `examples/http-api`: a paid `GET /weather` that does
everything this step describes, and checks `payTo`'s trustline when it starts (step 1). It takes a
`G…` `payTo` only. Clone the repository, or skip `git clone` and start from your clone's root if
you have one: run inside a clone, it makes a second one within it.

```bash
git clone https://github.com/rumblefishdev/stellar-x402 && cd stellar-x402
pnpm install
pnpm turbo run build --filter=@stellar-x402/example-http-api...
cd examples/http-api && SELLER_ADDRESS=G... X402_API_KEY=x402_... pnpm dev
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
gets a new address, which the Bazaar sees as a new route. If the address doesn't resolve a minute
later (`curl` says `Could not resolve host`), Cloudflare didn't publish it: start the tunnel again,
or try later, since these account-less tunnels come with no uptime guarantee.

In your own Express server, the example's `src/app.ts` does it this way:

```ts
import {
  createFacilitatorConfig,
  readCatalogAnswer,
  readVerifyRefusal,
} from "@rumblefishdev/stellar-x402/seller";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { paymentMiddleware, x402ResourceServer } from "@x402/express";
import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { ExactStellarScheme } from "@x402/stellar/exact/server";
import express from "express";

const facilitator = new HTTPFacilitatorClient(
  createFacilitatorConfig({ apiKey: process.env.X402_API_KEY }),
);
const server = new x402ResourceServer(facilitator)
  .register("stellar:testnet", new ExactStellarScheme())
  .registerExtension(bazaarResourceServerExtension);

const app = express();
// Behind a tunnel or a TLS proxy: take the scheme from its X-Forwarded-Proto ("What you need").
app.set("trust proxy", 1);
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

`createFacilitatorConfig` points the client at this facilitator and sends your key; without the SDK,
give `HTTPFacilitatorClient` the URL `https://x402-facilitator.sorobanscan.com` and a
`createAuthHeaders` that returns `Authorization: Bearer <key>` for `verify` and `settle`. A payment
sent without a key isn't settled: the facilitator answers 401 `missing_api_key`.
`registerExtension(bazaarResourceServerExtension)` is what adds the route's method to the `bazaar`
block; without it the listing is refused as `invalid_info`.

The `input` you declare matters: it is the example request the facilitator sends to your route
after a payment (step 3 shows how to try it). With the payment middleware ahead of the route, as
here, any unpaid request gets `402`. A route that checks its parameters before the payment
middleware must accept the example's, or it answers `400` instead of `402` and is not listed.

### Log what the facilitator tells you

Upstream's `@x402/core` prints the listing's answer as one line, `[x402] extension responses: {…}`,
and nothing about a refused payment beyond the bare reason the buyer gets. Two hooks give you both
in your own log:

```ts
// Each refused payment. `sellerMustAct` is true for a refusal only you can fix (step 1).
server.onAfterVerify(async ({ result }) => {
  const refusal = readVerifyRefusal(result);
  if (refusal.status === "refused")
    console.warn(`payment refused: ${refusal.reason} ${refusal.message ?? ""}`);
});
// Each settlement's answer about the listing.
server.onAfterSettle(async ({ result }) => {
  const answer = readCatalogAnswer(result);
  if (answer.status === "processing") console.log("Bazaar: the listing was taken for cataloging");
  if (answer.status === "rejected")
    console.warn(`Bazaar: the listing was refused (${answer.reason})`);
  if (answer.status === "none") console.warn("Bazaar: no answer about the listing");
});
```

Without the SDK: a refusal is `isValid: false` with `invalidReason` and `invalidMessage` in the
`/verify` result. The listing's answer is not in the `/settle` body: it is the
`EXTENSION-RESPONSES` header of a successful `/settle` response, base64 of the JSON
`{ "bazaar": { "status": "processing" } }` or
`{ "bazaar": { "status": "rejected", "rejectedReason": "…" } }`. Upstream's TypeScript
`HTTPFacilitatorClient` copies it onto the result as `extensionResponses`; in another language,
read the header.

## 3. Check your unpaid `402`

Before paying, look at your route as the facilitator will: one unpaid request with your declared
example, from outside your network, to your public address.

```bash
curl -sSi "https://your-host.example/weather?city=Warsaw" | head -20
```

`-sS` keeps `curl` quiet but shows an error, such as a name that doesn't resolve; with `-s` alone
an error prints nothing.

Only for a `POST`, `PUT` or `PATCH` route (the example's `GET /weather` skips this), send the
declared `body` as JSON, as the facilitator does:

```bash
curl -sSi -X POST -H 'content-type: application/json' -d '{"city":"Warsaw"}' \
  "https://your-host.example/forecast" | head -20
```

It must answer, within 10 seconds and without a redirect:

- status `402`;
- a `PAYMENT-REQUIRED` header, base64 JSON of x402 version 2 terms;
- in those terms, `resource.url` at your public `https` address, an offer on `stellar:testnet` to
  the `payTo` you will be paid at, and an `extensions.bazaar` block.

To read the terms:

```bash
curl -sS -D - -o /dev/null "https://your-host.example/weather?city=Warsaw" \
  | grep -i '^payment-required:' | cut -d' ' -f2 | tr -d '\r' | base64 -d | jq .
```

Look at `resource.url` first: it must start with `https://` and name your public address. An
`http://` URL or an internal host there is the proxy trap from "What you need": the payment would
settle and the route would never be listed.

Then check the terms with the catalog's own rules, before you pay. Save this as `check.ts` in
`examples/http-api`, with your public address in it:

```ts
import { validateListing } from "@rumblefishdev/stellar-x402/seller";
import { decodePaymentRequiredHeader } from "@x402/core/http";

const response = await fetch("https://your-host.example/weather?city=Warsaw");
// For a `POST`, `PUT` or `PATCH` route, send your declared `body` instead:
// const response = await fetch("https://your-host.example/forecast", {
//   method: "POST",
//   headers: { "content-type": "application/json" },
//   body: JSON.stringify({ city: "Warsaw" }),
// });
const header = response.headers.get("PAYMENT-REQUIRED");
if (response.status !== 402 || !header) throw new Error(`no 402 terms: ${response.status}`);
const check = validateListing(decodePaymentRequiredHeader(header), {
  network: "stellar:testnet",
  payTo: process.env.SELLER_ADDRESS!,
});
console.log(JSON.stringify(check, null, 2));
```

```bash
SELLER_ADDRESS=G... pnpm exec tsx check.ts
```

`"ok": true` comes with the `listing` as the catalog would keep it. An `upto` offer passes too, but a
payment with `upto` doesn't list a route yet. `"ok": false` comes with a `reason`: those in the table
under "The settlement said `rejected`" except `unsupported_version`, or

- `unreadable_402`: the terms don't have the shape of x402 version 2, and `detail` names the field.
  One malformed offer, on any network, makes the whole `402` unreadable;
- `not_https`: `resource.url` is an `http://` URL on a public host, the proxy trap above;
- `no_listing`: the terms have no `extensions.bazaar`;
- `other_pay_to`: no offer is on that network and to that `payTo`.

`too_large` here also means more than 8 such offers, or a whole listing over 36 KiB: see `detail`.

The script runs on your machine, so it doesn't show that the facilitator can reach your route.

## 4. Pay once for your own route

Pay the route once with an x402 version 2 client that sends back the `402`'s `resource` and
`extensions` with the payment, as `@rumblefishdev/stellar-x402` and upstream's `@x402/*` clients do: the
listing comes from what the payment carries. Pay the price in testnet USDC (step 1).

With a `G…` `payTo` and an `exact` route, pay from `payTo` itself: the amount goes from `payTo`
back to `payTo`, and the facilitator pays the network fee, so the listing costs you nothing. An
`upto` route refuses a payment from its own `payTo`, and a contract `payTo` can't sign one: pay
those from a second `G…` account, set up as in step 1, with its secret in place of `payTo`'s below.

With `createPayingFetch` from `@rumblefishdev/stellar-x402/buyer`: save this as `pay.ts` in
`examples/http-api`, with your public address in it.

```ts
import { createPayingFetch, memoryBudget } from "@rumblefishdev/stellar-x402/buyer";
import { createEd25519Signer, USDC_TESTNET_ADDRESS } from "@x402/stellar";

// payTo's secret: the seller pays itself.
const signer = createEd25519Signer(process.env.SELLER_SECRET!, "stellar:testnet");
const pay = createPayingFetch({
  signer,
  network: "stellar:testnet",
  // In USDC's smallest units (7 decimals): 10_000n is 0.001 USDC, the example's price.
  // `maxPerCall` must be at least your route's price.
  assets: { [USDC_TESTNET_ADDRESS]: { maxPerCall: 10_000n, daily: 100_000n } },
  budget: memoryBudget(),
});
const response = await pay("https://your-host.example/weather?city=Warsaw");
console.log(response.status, response.payment?.transaction);
```

Run it with `payTo`'s secret in your terminal, never in a file you commit:

```bash
SELLER_SECRET=$(stellar keys secret seller) npx tsx pay.ts
```

It prints `200` and the transaction's hash, which a testnet explorer such as
[stellar.expert](https://stellar.expert/explorer/testnet) shows. A refused payment throws a
`PaymentError` whose `code` says why: `over_price_limit` when the price is over `maxPerCall`, or
`insufficient_funds` when the payer holds less USDC than the price.

An agent can do the same with `call_paid_http` from the MCP server in `apps/mcp-local`, or with
`call_paid_mcp_tool` for a tool on your own MCP server.

A payment of an `exact` route from `payTo` to itself settles and gets the route listed: measured
on testnet on 2026-12-16 (`examples/http-api/test/live/self-payment.ts`, its result in `results/`
beside it). It lists the route only: the Bazaar's search doesn't count a seller paying itself
among a listing's buyers, so it adds nothing to the route's rank. A payment from any other account
lists it as well.

Your server's log now shows the catalog's answer (step 2). `processing` means the listing passed
the facilitator's first check and your route is being asked for its terms.

## 5. Find your route in the Bazaar

```bash
curl -s "https://x402-facilitator.sorobanscan.com/discovery/resources?network=stellar:testnet&payTo=G...&limit=100" \
  | jq -r '.items[].resource' | grep your-host.example
```

Name the network: without it the query reads the facilitator's default network's catalog, which
is not always testnet. Your route's URL in the output, without its query, means it is listed:

```text
https://<words>.trycloudflare.com/weather
```

A route with path parameters is listed as its template, such as `https://your-host.example/forecast/:`, not the URL
you paid.

It appears seconds after the payment. No line a minute after it means the facilitator didn't list
the route: the next section says why that happens. Buyers and agents find a listed route through
this list and through the Bazaar's search.

Listings don't expire: each tunnel you ran stays listed under your `payTo` with its old address.
The list is oldest first, at most 100 entries a page; past that, add `&offset=100` and so on.

## When the route is not listed

The facilitator decides in two steps, and you see each one differently. Your log (step 2) says
which one it is.

### No answer about the listing

The settlement carried no answer (`none`): the payment had no `bazaar` block, so the facilitator
had nothing to list. Either the route's `402` has no `extensions.bazaar` (step 3), or the client
that paid didn't send the `402`'s `extensions` back. Pay with a client that does (step 4).

### The settlement said `rejected`

The facilitator refused the `bazaar` block the buyer sent with the payment. The payment settled
anyway. The reason is in your log (step 2):

| Reason                 | What it means                                                                                                                                                                                                                                                                                                                                                                            | Fix                                                                                                                                                                                                           |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_extension`    | `extensions.bazaar` is not an object                                                                                                                                                                                                                                                                                                                                                     | Put `declareDiscoveryExtension(...)`'s result in the route's `extensions` as it is                                                                                                                            |
| `unsupported_version`  | the payment is not x402 version 2                                                                                                                                                                                                                                                                                                                                                        | Use the `@x402/*` 2.x packages, on your server and in the client                                                                                                                                              |
| `too_large`            | the `bazaar` block is over 32 KiB                                                                                                                                                                                                                                                                                                                                                        | Shorten the examples and schemas                                                                                                                                                                              |
| `invalid_info`         | the block doesn't have the shape the spec gives it: for HTTP, no `method`, or one other than `GET`, `HEAD`, `DELETE`, `POST`, `PUT`, `PATCH`; for MCP, a tool name over 128 characters or with control characters; a description or media type that isn't valid                                                                                                                          | No `method`: register `bazaarResourceServerExtension` on the resource server (`.registerExtension(...)`, step 2). Give `description` as plain text and `mimeType` as a media type, such as `application/json` |
| `invalid_resource_url` | the payment has no `resource.url`, or one that doesn't parse, isn't `http(s)` (an `mcp:` URL on an HTTP listing), carries a user or password, has `//` in its path, ends its host with `.`, or is over 2,048 characters                                                                                                                                                                  | Make `resource.url` a plain absolute `https` URL: no user or password, no `//` in the path, no trailing dot                                                                                                   |
| `resource_not_public`  | the URL's host is `localhost`, a single-label name such as `myserver`, a name under a reserved suffix (`local`, `localdomain`, `internal`, `home.arpa`, `test`, `example`, `invalid`, `alt`, `onion`, `home`, `corp`, `mail`), a private or special-use address, or a bare IP. The check is on the name, not the address it resolves to. For MCP: upstream's default `mcp://tool/<name>` | Serve the route under a public DNS name (a tunnel works on testnet); behind a proxy, pass the original `Host` ("What you need"). For MCP, set the resource URL to the server's public `https` URL             |
| `email_in_url`         | the URL's path holds an e-mail address, a buyer's own value, and the route has no `routeTemplate` that matches it                                                                                                                                                                                                                                                                        | Declare the route with its parameter, such as `/screen/email/:email`, so the listing names the parameter                                                                                                      |
| `schema_too_complex`   | a schema nests deeper than 32 levels, has more than 1,000 nodes, uses a `$ref` or `$id` outside the schema (not starting with `#`), or is recursive (a `$ref` to one of its own ancestors, such as `"$ref": "#"`)                                                                                                                                                                        | Flatten the schema; remove recursion and external `$ref`/`$id`                                                                                                                                                |
| `internal_error`       | the facilitator failed, not your listing                                                                                                                                                                                                                                                                                                                                                 | Pay again later; if it stays, open an issue                                                                                                                                                                   |

A description over 500 characters is cut, not refused, and a schema `pattern` over 256 characters
is dropped.

### The settlement said `processing`, but the route isn't listed

The facilitator then asked your route for its terms, unpaid, and didn't list what it got. It doesn't
tell you why, so check each condition below with `curl` (step 3). The request it sends is your
declared method on the paid URL without its query, with the declared `queryParams` as the query, or
the declared `body` as JSON (`content-type: application/json`) for `POST`, `PUT` and `PATCH`. Its
`User-Agent` starts with `stellar-bazaar/1`, and it comes from a datacenter, not from your network.

| The route must                                                   | Check                                                                                                                                                                                                                                  |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| be `https` on a public address                                   | the decoded terms' `resource.url` starts with `https://` (see "What you need" for a proxy)                                                                                                                                             |
| have a name the facilitator can resolve, and a valid certificate | `curl -si` succeeds without `-k`; every `A` and `AAAA` record of the host is a public address (`dig +short A <host>`, `dig +short AAAA <host>`): one private or stale record fails the whole name                                      |
| answer without a redirect                                        | `curl -si` shows no `3xx`                                                                                                                                                                                                              |
| answer within 10 seconds, with a body under 64 KiB               | `curl -s -o /dev/null -w '%{time_total} %{size_download}\n' <url>`                                                                                                                                                                     |
| keep all its response headers under 52 KiB together              | `curl -s -D - -o /dev/null <url> \| wc -c`: the terms travel base64 in one header, with every offer on every network                                                                                                                   |
| answer `402` to the declared example request, not `400` or `401` | `curl -si` with the example's parameters shows `402`. A firewall or bot protection that answers `403` to datacenter requests fails here too, though a `curl` from your laptop passes                                                   |
| send readable terms in `PAYMENT-REQUIRED`                        | the header decodes to JSON with `"x402Version": 2`, a `resource.url` and at least one `accepts` entry                                                                                                                                  |
| give every offer in full, on any network                         | every `accepts` entry has a non-empty `scheme`, `amount`, `asset` and `payTo`, a `network` such as `stellar:testnet`, and a positive `maxTimeoutSeconds`: one malformed offer, even on another chain, makes the whole `402` unreadable |
| offer the same network and `payTo` the payment went to           | an `accepts` entry has `"network": "stellar:testnet"` and your `payTo`                                                                                                                                                                 |
| offer at most 8 options on that network and `payTo`              | count the `accepts` entries that match                                                                                                                                                                                                 |
| carry the `bazaar` block in its own terms                        | the decoded terms have `extensions.bazaar`; it meets the rules in the table above                                                                                                                                                      |
| describe the same route that was paid                            | the terms don't name another method or path                                                                                                                                                                                            |
| keep the whole listing under 36 KiB                              | the decoded terms, offers and `bazaar` block together                                                                                                                                                                                  |

Fix the route, then pay once more (step 4). The facilitator checks one route at most once a minute,
so wait a minute after the last payment. It also checks one host at most 30 times a minute and
skips the checks over that, not queues them: after paying for many routes on one host at once, pay
again a minute later for those not listed. A payment whose terms match the listing already stored
doesn't trigger a new check.

## Optional: mark the listing as yours

A listing shows `"curated": true` when your host proves it owns `payTo` both ways, as
[SEP-1](https://github.com/stellar/stellar-protocol/blob/master/ecosystem/sep-0001.md) has it:
`https://<your host>/.well-known/stellar.toml` lists `payTo` in `ACCOUNTS`, and `payTo`'s home domain
is your host. Only a `G…` `payTo` can be curated: a contract has no home domain.

Set both up before the first payment (step 4). The facilitator checks after a paid call, and a
finished check stands for six hours, even one that found no `stellar.toml`: set up afterwards, the
listing stays uncurated for up to six hours with no sign why. To set the home domain:

```bash
stellar tx new set-options --source-account seller --network testnet --home-domain your-host.example
```
