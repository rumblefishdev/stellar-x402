# @rumblefishdev/stellar-x402

TypeScript helpers for paying and charging with [x402](https://www.x402.org) on Stellar, over the
published `@x402/*` packages and this repository's facilitator. The Rust crate is in
[`rust/`](rust/README.md).

It has three entry points:

| Entry point | For      | What it holds                                                                                                                                                                          |
| ----------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/buyer`    | a buyer  | `createPayingFetch`: pays a seller's 402 within limits you set; `createPayingToolCall`: the same for a seller's MCP tool; `checkPayment`: asks the chain what became of a payment sent |
| `/seller`   | a seller | the facilitator's config, a listing check, the catalog's answer, a refusal reader, a trustline check                                                                                   |
| `/bazaar`   | an agent | a client to list and search the Bazaar                                                                                                                                                 |

## Install

```bash
npm install @rumblefishdev/stellar-x402 @x402/core@~2.35.0 @x402/stellar@~2.35.0
```

Its first release is 0.1.0; [`CHANGELOG.md`](CHANGELOG.md) has what each version changed. It needs
Node 22.13 or newer and is ESM only. In TypeScript, add `@types/node`: the types of `@x402/core` name
`Buffer`.

`@x402/core` and `@x402/stellar` are peer dependencies, so that your code and the SDK share one copy.
They bring `@stellar/stellar-sdk` 17, and an `rpc` you pass to `checkPayment` must come from that
version too: its objects differ from 16's.

The buyer signs the credentials the RPC records for the payment, the older address ones or
`AddressV2` (CAP-71), which stellar-sdk 17 asks for by default.

## Pay for a resource

```ts
import { createPayingFetch, memoryBudget, PaymentError } from "@rumblefishdev/stellar-x402/buyer";
import { createEd25519Signer, USDC_TESTNET_ADDRESS } from "@x402/stellar";

const signer = createEd25519Signer(process.env.SECRET_KEY!, "stellar:testnet");

const pay = createPayingFetch({
  signer,
  // The one network this buyer pays on: an offer on another is never paid.
  network: "stellar:testnet",
  // In the asset's atomic units: 10000 is 0.001 USDC. An offer in any other asset is refused.
  assets: { [USDC_TESTNET_ADDRESS]: { maxPerCall: 10_000n, daily: 100_000n } },
  // A daily budget needs a store; this one is forgotten when the process exits.
  budget: memoryBudget(),
});

try {
  const response = await pay("https://api.example.com/weather?city=Warsaw");
  console.log(await response.json(), response.payment?.transaction);
} catch (error) {
  if (error instanceof PaymentError) console.log(error.code, error.paid, error.message);
  else throw error;
}
```

`pay` takes what `fetch` takes and answers the seller's `Response`. When a payment was sent for it,
the response carries `payment`: the settlement's `transaction` (null when the seller showed none),
`network`, `asset` and `amount`. An answer that needs no payment, a 404 or a 500 among them, comes
back as it is, without `payment`.

To show what a seller asks before paying, call the route with plain `fetch` and give its `402` to
`readPaymentTerms(response)`: the same reading `pay` makes, so the offers it returns are the ones a
payment chooses from. A broken offer, or a describing field of a wrong type, is left out; without one
whole x402 version 2 offer it throws `unsupported_payment`. The seller's text comes as sent.

## Limits

Checked before anything is signed, in this order; the first that leaves no offer gives the code:

1. With `quoted`, the terms the caller saw before calling (a catalog listing's `accepts`): the
   offer names a quoted `payTo` for its network (`payto_changed`), and asks at most the quoted
   amount for the same scheme, network and asset (`price_raised`); an offer whose scheme, network
   or asset was not quoted is `terms_changed`. A lower price passes. Of offers refused for
   different reasons, the code is the first of these three that any had. Only `exact` offers on
   the buyer's `network`, in a payment flow upstream knows, are checked: upstream drops the others
   first, so a seller that now offers only another network or scheme, or only an unknown
   `extra.paymentFlow`, is `unsupported_payment`, not `terms_changed`. A `price_raised` message
   names the asked and the quoted amount. Only the scheme, network, asset, `payTo` and amount are
   compared: the SDK caps `maxTimeoutSeconds` at 300 s, and the exact Stellar client refuses
   `extra.areFeesSponsored: false` on its own. An empty `quoted` refuses every offer.
2. The asset is one of `assets` (`asset_not_allowed`).
3. The price is a whole number of atomic units above zero, and the seller wants the payment valid
   for at most 300 s (`unsupported_payment`).
4. The price is within `maxPerCall` (`over_price_limit`).
5. With a `daily` budget, the price fits what is left of the UTC day (`over_budget`). It is counted
   when the offer is chosen, and given back only when nothing was sent to the seller.

`maxPerCall` is required for each asset. `daily` is optional; with one, `budget` is required, or
`createPayingFetch` throws when it is made. `memoryBudget()` keeps one process's spending; a store
of your own (`BudgetStore`: `count` and `giveBack`) can keep it across processes, as the MCP server
does in SQLite.

Upstream's own spend controls (`spendControls`) are off: these limits are in atomic units per
asset, and name why they refused.

## What is signed

The RPC simulates the payment and answers with the authorization to sign, so an RPC that lies can
ask for any transfer of the payer's, such as its whole balance. Before the signer is asked, the SDK
compares that authorization with the offer chosen: one `transfer` of the offer's amount, from the
payer to the offer's `payTo`, on the offer's asset and the buyer's `network`, with no other call
under it. Anything else is `unexpected_authorization`, and nothing is sent to the seller. With two
authorizations, the first may be signed before the second is refused. An answer that asks the payer
for no signature, or another account for one, is refused before that, as `payment_failed`. No option
turns the check off. An asset whose `transfer` asks the payer to authorize another contract's call
too can't be paid.

## Errors

A payment that is refused or fails is a `PaymentError`. Branch on `code`; `message` is this
library's own text, and what a seller or another library wrote is in `cause`, and for an MCP tool in
`toolError`, only.

| `code`                     | When                                                                                                                                                                                                      | `paid`        |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| `payto_changed`            | with `quoted`: an offer names a `payTo` not quoted for its network, and no offer passed (the first of the three codes any offer had)                                                                      | `none`        |
| `price_raised`             | with `quoted`: an offer asks more than its quote, no offer passed, and none had `payto_changed`                                                                                                           | `none`        |
| `terms_changed`            | with `quoted`: no offer has a quoted scheme, network, asset and `payTo`, and none had one of the two codes above                                                                                          | `none`        |
| `asset_not_allowed`        | no offer is in one of `assets`                                                                                                                                                                            | `none`        |
| `unsupported_payment`      | no offer with a price above zero and valid for at most 300 s, or none is `exact` on the buyer's `network`; or the payment would be valid for more than 66 ledgers past the latest one, and was not signed | `none`        |
| `over_price_limit`         | every offer left costs more than `maxPerCall`                                                                                                                                                             | `none`        |
| `over_budget`              | the offer would pass what is left of the day                                                                                                                                                              | `none`        |
| `insufficient_funds`       | signing fails: the payer holds the trustline and too little of the asset                                                                                                                                  | `none`        |
| `payer_trustline_missing`  | signing fails: the payer has no trustline to the asset; the seller's account was not checked                                                                                                              | `none`        |
| `payto_trustline_missing`  | signing fails: the seller's `payTo` has no trustline to the asset, or does not exist; only the seller can add it                                                                                          | `none`        |
| `unexpected_authorization` | the RPC asked for another signature than the one for this payment's transfer ([What is signed](#what-is-signed)); use another RPC                                                                         | `none`        |
| `payment_failed`           | signing fails for another reason, the budget store cannot be read or written, or the network's latest ledger cannot be read                                                                               | `none`        |
| `payment_rejected`         | after the payment was sent: the seller or its facilitator says it did not settle                                                                                                                          | `not_settled` |
| `payment_unknown`          | after the payment was sent, anything else goes wrong                                                                                                                                                      | `unknown`     |

`paid` says whether money may have moved. `none`: nothing was sent to the seller, and an amount
already counted went back to the budget (the refusals up to `over_budget` counted nothing). The RPC
simulates the signed payment before the seller gets it, so one that lies can still submit it.
`not_settled` and `unknown`: the signed payment left this process and counts as spent, since it
stays valid until it expires; do not pay again for the same thing without checking. The
two trustline codes also carry the `account` without the trustline and the `asset`.

`payment_rejected` and `payment_unknown` carry the `payment` that was sent (`SentPayment`):
`network`, `payer`, `payTo`, `asset`, `amount`, the auth entry's `nonce`, `signedLedger` (the latest
ledger read before signing: the payment cannot land in it or before it) and `expirationLedger` (the
last ledger it can land in). The chain knows the payment by the payer's nonce. The SDK signs no
payment valid for more than 66 ledgers past `signedLedger` (`MAX_AUTHORIZATION_LEDGERS`, our
facilitator's limit): upstream counts the seller's seconds in ledgers from its own estimate of a
ledger's time. Before sending, the SDK reads these from the signed payment. One these can't be read
from (not one `invokeHostFunction` with exactly one address-signed auth entry, as the exact Stellar
scheme signs) is not sent either: `unexpected_authorization`, the amount back.

A missing trustline is found before anything is signed: `@x402/stellar` simulates the payment
first. The SDK reports it and does not add the trustline: that takes XLM for the reserve and the
fee, and a seller's only the seller can add. The message names USDC as `CODE:ISSUER` too, as
`changeTrust` takes it; other assets by their contract. A muxed `payTo` (`M…`) is
`payment_failed`: the asset contract names the underlying `G…` account, which `@x402/stellar`
doesn't match to it.

A failure of the underlying `fetch` before any payment was sent is thrown as it is, not as a
`PaymentError`.

## Options

| Option    | Meaning                                                                                                                                                                                                                                                                                         |
| --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `signer`  | holds the buyer's key, such as `createEd25519Signer(secret, network)`; its `address` pays and keys the budget                                                                                                                                                                                   |
| `network` | the one network this buyer pays on, `stellar:testnet` or `stellar:pubnet`; a seller's offer on another is never paid                                                                                                                                                                            |
| `assets`  | per asset contract: `maxPerCall` and an optional `daily`, in atomic units                                                                                                                                                                                                                       |
| `budget`  | where the day's spending is kept; required with a `daily`                                                                                                                                                                                                                                       |
| `fetch`   | the fetch every request goes through, the unpaid one and the paid retry; pass a guarded one for URLs you did not choose                                                                                                                                                                         |
| `now`     | the clock that decides the day                                                                                                                                                                                                                                                                  |
| `rpcUrl`  | the network's Soroban RPC, an https URL; by default the public one on testnet. Mainnet has no default: without `rpcUrl`, `createPayingFetch` throws when it is made. Stellar lists [public RPC providers](https://developers.stellar.org/docs/data/apis/rpc/providers#publicly-accessible-apis) |

A request's `signal` is honored before the payment leaves: a payment signed after it aborted is not
sent, its amount goes back, and the signal's reason is thrown.

## Pay for an MCP tool

`createPayingToolCall` pays a tool on a seller's MCP server with the options, limits and errors
above. Instead of `fetch` it takes `callTool`, a request of your connected MCP client; the SDK
depends on no MCP library.

```ts
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { createPayingToolCall } from "@rumblefishdev/stellar-x402/buyer";

const callTool = createPayingToolCall({
  signer,
  network: "stellar:testnet",
  assets: { [USDC_TESTNET_ADDRESS]: { maxPerCall: 10_000n } },
  callTool: (call) => client.request({ method: "tools/call", params: call }, CallToolResultSchema),
});
const result = await callTool({ name: "get_weather", arguments: { city: "Warsaw" } });
console.log(result.content, result.payment?.transaction);
```

Don't pass `client.callTool()`: after `listTools()` it checks the payment terms against the tool's
output schema and throws, so a tool that has one can't be paid.

The tool is called unpaid first, and once more with the payment when it asks for one; it never pays
twice in one call. The result comes as the seller sent it, a tool's own `isError` too, with `payment`
when one was sent. An `isError` after the payment without a settlement, as upstream's wrapper answers
when the tool fails, is `payment_unknown`: the seller still holds a valid payment. The tool's text, up
to 500 characters and seller-written, is in the error's `toolError`.

Give `callTool` a time limit of its own, and pass the same `signal` as the second argument: a payment
signed after it aborted is not sent.

## Check a sent payment

When a payment left and its outcome is unknown (`payment_unknown`), or the seller refused it
(`payment_rejected`), the error's `payment` is what to ask the chain about:

```ts
import { checkPayment, PaymentError } from "@rumblefishdev/stellar-x402/buyer";

if (error instanceof PaymentError && error.payment) {
  const check = await checkPayment(error.payment);
  if (check.status === "settled") console.log("paid", check.transaction);
}
```

It reads the payer's nonce entry and the network's minimum life of a temporary entry in one RPC
answer, as of `latestLedger`:

| `status`      | When                                                                                                                             | Then                                                                                                                                                |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `settled`     | the nonce is used: the payment landed in `ledger`                                                                                | `transaction` is its hash, or null when the RPC no longer keeps that ledger (past its `oldestLedger`) or none of its transactions carries the nonce |
| `pending`     | the nonce is unused and `latestLedger` is below `expirationLedger`: it can still land, in a ledger up to that one                | ask again in about `seconds`                                                                                                                        |
| `not_settled` | the nonce is unused and the expiry ledger has closed (`latestLedger` is at least `expirationLedger`)                             | final: it never will. Known gap: after a network vote that raises the minimum temporary TTL, an entry written under the old one may already be gone |
| `unknown`     | the nonce is unused, but a used nonce's entry could have expired since (720 ledgers on testnet, 17,280 on mainnet, from signing) | the chain can no longer tell                                                                                                                        |

The transaction is the one in `ledger` that carries the payer's auth entry with this nonce,
whoever sent it. A failed read of the RPC throws, also of that ledger's transactions while the RPC
still keeps them: ask again. Pass `rpc` (a network to an `rpc.Server`) for
mainnet, which upstream's client has no default URL for.

`not_settled` and `unknown` are also values of `PaymentError.paid`, where they mean the opposite
for paying again. `error.paid === "not_settled"` is the seller's word that the payment did not
settle: it counts as spent and may still land, so check it before paying again. `check.status ===
"not_settled"` is the chain's final answer: it never landed, and paying again is safe. Only the
check's `status` decides whether to pay again.

The amount of a `payment_unknown` or `payment_rejected` stays counted in the day's budget, also
after `checkPayment` answers `not_settled`. Paying again for the same thing counts it a second
time, so the daily limit is reached sooner: it errs on the side of spending less.

## Sell a resource

`/seller` holds five small things around upstream's own server (`@x402/express`,
`x402ResourceServer`); [`examples/http-api`](../../examples/http-api) uses all but `validateListing`,
which you run against your route.

Before your first sale, check that `payTo` can receive each asset you sell. Without the trustline,
or without the account, every buyer's client stops before signing and sends nothing, so you would
see only unpaid requests and no error anywhere. `checkTrustline` below does it; outside TypeScript,
`GET /accounts/{payTo}` on Horizon lists the account's trustlines.

```ts
import {
  checkTrustline,
  createFacilitatorConfig,
  readCatalogAnswer,
  readVerifyRefusal,
} from "@rumblefishdev/stellar-x402/seller";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { x402ResourceServer } from "@x402/express";
import { USDC_TESTNET_ADDRESS } from "@x402/stellar";

const payTo = process.env.SELLER_ADDRESS!;
const trustline = await checkTrustline({
  account: payTo,
  asset: USDC_TESTNET_ADDRESS,
  network: "stellar:testnet",
});
if (trustline.status === "missing")
  throw new Error(`payTo can't receive USDC: ${trustline.reason}`);

const facilitator = new HTTPFacilitatorClient(
  createFacilitatorConfig({ apiKey: process.env.X402_API_KEY }),
);
const resourceServer = new x402ResourceServer(facilitator);
resourceServer.onAfterSettle(async ({ result }) => {
  const answer = readCatalogAnswer(result);
  if (answer.status === "rejected") console.warn(`not listed in the Bazaar: ${answer.reason}`);
});
resourceServer.onAfterVerify(async ({ result }) => {
  const refusal = readVerifyRefusal(result);
  if (refusal.status === "refused" && refusal.sellerMustAct)
    console.warn(`payments to you are refused: ${refusal.message ?? refusal.reason}`);
});
```

- **`createFacilitatorConfig({ apiKey?, url?, timeoutMs? })`** returns upstream's
  `FacilitatorConfig` for this project's facilitator (`FACILITATOR_URL`,
  `https://x402-facilitator.sorobanscan.com`, both networks). The key, from the portal, goes as
  `Authorization: Bearer` on `/verify` and `/settle` only; testnet and pubnet both require one. A key
  from the portal is for both networks, and for now works on testnet only. The library reads no environment variable, so a missing key shows at the
  first payment, as a 401.
- **`validateListing(terms, { network, payTo, listLocal? })`** checks your route's decoded 402 terms
  with the catalog's own rules, before anyone pays: `ok` with the `listing` the catalog would keep,
  or the `reason` it would refuse it for, with a `detail`. It sends nothing. The URL is the terms'
  own `resource.url`, as in the catalog, so what a proxy left there shows up: an internal
  address as `resource_not_public`, a public `http://` URL as `not_https`. `listLocal: true` lets a
  local or private address pass, to check a server on your machine. It
  doesn't show that the facilitator can reach your route, and it passes an `upto` offer, though a
  payment with `upto` doesn't list a route yet. Step 3 of the
  [seller's guide](../../docs/developer-guide/seller.md) has a script to run.
- **`readCatalogAnswer(result)`** reads the facilitator's answer about the route's Bazaar listing
  from a settlement: `processing` (taken for cataloging), `rejected` with its `reason`, or `none`.
  Whether the route was then cataloged isn't sent back: cataloging runs after the settlement's
  answer.
- **`readVerifyRefusal(result)`** reads why the facilitator refused a payment at `/verify`: `none`
  for a valid one, or `refused` with its `reason`, the facilitator's `message`, and `sellerMustAct`,
  true when only the seller can fix it (`payTo` without the trustline or the account, or a contract
  `payTo` without a first balance), so every buyer is refused until then. Use it in
  `onAfterVerify`: upstream's server answers the buyer with the reason alone and logs nothing, and
  `onVerifyFailure` doesn't run for a refusal. The message is the facilitator's text, returned on
  one line without control characters, at most 500 characters (`REFUSAL_MESSAGE_CHARS`). A reason
  not in a facilitator's shape is `unknown`.
- **`checkTrustline({ account, asset, network, rpcUrl?, timeoutMs? })`** says, without signing,
  whether an account can receive an asset: `ok`, `missing` (no trustline, one not authorized, or
  no account) or `unknown` (a contract account, a token that is not a Stellar Asset Contract or
  not on the RPC's network, or no answer from the RPC within `timeoutMs`, 10 s per request by
  default), with `reason` and the asset as `changeTrust` takes it (`classicAsset`). Nothing the RPC
  does makes it throw, so you decide whether to stop; a `timeoutMs` that is not a whole number
  above zero is a `TypeError`. Testnet has a default RPC; pubnet needs `rpcUrl`.
  `/buyer` exports it too, for a buyer's setup.

## Read the Bazaar

`/bazaar` reads a facilitator's catalog of paid resources, over upstream's `withBazaar`. The MCP
server's `list_resources` and `search_resources` tools use it.

```ts
import { CatalogError, createBazaarClient } from "@rumblefishdev/stellar-x402/bazaar";

const bazaar = createBazaarClient(); // this project's facilitator; { url, timeoutMs } to change
const { items, pagination } = await bazaar.search({ query: "weather in Warsaw", limit: 5 });
for (const item of items) console.log(item.resource, item.accepts[0]?.amount, item.description);
```

It adds two things to upstream's client:

- **The sellers' text is cut short.** The catalog is written by sellers, so `description` and
  `serviceName` are cut to 500 characters (`DESCRIPTION_CHARS`) and only the payment terms one
  chooses by stay in `accepts`. All of it is still the seller's text: data, never instructions, for
  a model that reads it.
- **A time limit** (`timeoutMs`, 10 s by default), which upstream's client has no way to take.

`list(query?)` answers a page with `pagination.total`; `search(query)` answers the best match
first, `partialResults`, and a `pagination.cursor` to pass back for the next page. A failure is a
`CatalogError`: `unavailable` (no answer, an error status, an answer in another shape, or none in
time), `invalid_request` (the catalog refused the query, naming the parameter in `param` when it is
one of the query's), or `invalid_cursor` (search again without the cursor).

## Versions

- Before 1.0 a minor version (0.1 to 0.2) may change the API, and a patch version (0.1.0 to 0.1.1)
  does not: it fixes and adds. From 1.0 on, semantic versioning.
- `PaymentErrorCode` and the other lists of codes may gain a value in a patch version, so keep a
  default branch.
- A new minor version of `@x402/*` or a newer oldest Node comes in a minor version, and the changelog
  says so.

## Develop

`pnpm check:package`, after a build, packs the package, lints it with `publint` and `attw`, installs
it from the tarball in an empty project and imports and type-checks each entry point there. CI runs it
on Node 22 and 24. `@stellar-x402/bazaar` stays private: the build puts its code in `/seller`.
