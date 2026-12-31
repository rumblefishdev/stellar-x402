# stellar-x402-mcp

A local MCP server (stdio) that lets an agent browse the Stellar Bazaar and pay for x402 HTTP
resources and MCP tools in USDC, within limits you set. It pays on one Stellar network, testnet or mainnet, which
you choose in its settings; the agent cannot change it.

| Tool                 | What it does                                                                                                                                                                     | Needs a key |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| `list_resources`     | lists catalog entries: price, asset, network, description, how to call; without a `network`, only those of the network it pays on                                                | no          |
| `search_resources`   | searches the catalog by a description of what you need, best match first, with the same fields; without a `network`, only those of the network it pays on                        | no          |
| `get_resource`       | asks the seller without paying and returns its terms (price, time limit, input and output)                                                                                       | no          |
| `call_paid_http`     | calls the resource, pays the 402 price within the limits and, with the `listing` the agent chose, the listing's price and `payTo`; returns the response and the transaction hash | yes         |
| `call_paid_mcp_tool` | calls a tool on a seller's MCP server and pays for it, with the same limits, `listing` check and codes; returns the tool's answer and the transaction hash                       | yes         |
| `check_payment`      | asks the network what became of a payment a paying tool sent and could not confirm: settled (with its transaction), pending, not settled, or too long ago to tell                | yes         |

Without `STELLAR_X402_SECRET_KEY`, the two paying tools and `check_payment` are not offered: the client's tool list does not
have it. `list_resources` and `search_resources` make one catalog request per call and never loop
over pages: the agent pages with `limit` and `offset`, or with search's `pagination.cursor`. A search's `query` goes to the catalog in the request URL, so
the catalog's access log may keep it. Seller-written text is returned as data and cut to the catalog's
limits: descriptions to 500 characters, MIME types to 127. Every failure comes back as a code from
a fixed list ([Error codes](#error-codes)); causes go to stderr only.

`call_paid_http` pays through the TypeScript SDK's buyer helper
([`@stellar-x402/sdk/buyer`](../../packages/sdk/README.md)): the limits and the payment are the
SDK's, and this server adds its address guard, its time limit and the daily budget in SQLite.

The price a paying tool pays comes from the seller's live 402, never from the catalog. To hold
the seller to what the agent saw, pass the `list_resources` or `search_resources` item it chose as
`listing`, as it came. The live 402 is then refused before anything is signed when it names
another `payTo` than the listing for its network (`payto_changed`), asks more than the listed
amount for the same scheme, network and asset (`price_raised`, its message naming both amounts), or
asks for a scheme or an asset the listing does not offer (`terms_changed`; this server pays only
`exact`, so in practice an asset). A lower price passes. An offer on a network or in a scheme this
server can't pay never reaches the check: a 402 with only such offers is `unsupported_payment`, as
without a listing.

A listing for another URL, another HTTP method or another network than the one this server pays on, not an HTTP
resource, or without its `type` or `input.method` is refused as `invalid_input` without calling the
seller, and so is any listing for a called URL the catalog could not list (a path over its length
limit, a user name, an empty path segment or a host ending in a dot). `call_paid_mcp_tool` refuses
the same way a listing for another server, tool or network, one that is not an MCP tool, or one
without its `type` or `input.toolName`. The URL is compared as the
catalog keys it, the query and fragment dropped first, and a segment that is exactly `:` (a route
template's parameter) takes any one segment, for `call_paid_http` only. A call without a listing pays as before, within the
limits only. The result's `listingCheck` says which it was: `passed` (the listing was for this call,
and a payment, if the seller asked for one, was held to it) or `none`. After one of the three
refusals, the message tells the agent to choose another listing, not to call again without it: that
call would pay the very terms it was refused.

To try it locally, run the example seller in [`examples/http-api`](../../examples/http-api)
(`http://localhost:4021/weather?city=Warsaw`, 0.001 testnet USDC) and start this server with
`STELLAR_X402_ALLOW_INSECURE_LOCAL=1`. It is not in any catalog, so give its URL to `get_resource`
or `call_paid_http` directly.

## Build

```bash
pnpm install
pnpm --filter @stellar-x402/mcp-local... build
```

The binary is `apps/mcp-local/dist/index.js`.

## Claude Desktop

Add to `claude_desktop_config.json` (Settings → Developer → Edit Config):

```json
{
  "mcpServers": {
    "stellar-x402": {
      "command": "node",
      "args": ["/absolute/path/to/stellar-x402/apps/mcp-local/dist/index.js"],
      "env": {
        "STELLAR_X402_NETWORK": "stellar:testnet",
        "STELLAR_X402_DISCOVERY_URL": "https://x402-facilitator.sorobanscan.com",
        "STELLAR_X402_SECRET_KEY": "S... (a testnet-only key)",
        "STELLAR_X402_MAX_PER_CALL": "10000",
        "STELLAR_X402_DAILY_BUDGET": "100000"
      }
    }
  }
}
```

To pay on mainnet, with real money, set `STELLAR_X402_NETWORK` to `stellar:pubnet`, add
`STELLAR_X402_RPC_URL`, the `https` URL of a mainnet Soroban RPC (Stellar's documentation lists
[providers](https://developers.stellar.org/docs/data/apis/rpc/providers)), and use a key made for this
server alone. One server pays on one network: for both, add it twice under two names, such as
`x402-testnet` and `x402-mainnet`, each with its own key and limits.

On Linux (Claude Desktop's beta) there is no Settings → Developer: edit
`~/.config/Claude/claude_desktop_config.json`, then quit the app fully and start it again (closing
the window leaves it running, and the file is read only at start); the server shows under + →
Connectors. A desktop app does not see the `PATH` of your shell or nvm, so give `command` as
`node`'s absolute path (`command -v node`).

`https://x402-facilitator.sorobanscan.com` is this project's public catalog; any server with the
two discovery routes works in its place. On testnet it lists, among others, two services that sell
real data per request: the Prices API (`prices-api.sorobanscan.com`: an asset's price for 0.001
USDC, its OHLCV candles and a batch of prices for 0.005) and SorobanScan
(`api-testnet.sorobanscan.com`: a transaction, a contract's events and its interface, 0.001 each).
With the limits above, ask the agent for something like "search the catalog for the price of a
Stellar asset and buy XLM's": it finds `…/x402/v1/assets/:/price`, calls `…/assets/native/price`
and pays 0.001 USDC. The 0.005 routes need `STELLAR_X402_MAX_PER_CALL` of at least `50000`.

On testnet the Prices API sells a sandbox: XLM (`native`) and USDC
(`USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN`) only, candles of `1h` or `24h`
without `start` or `end`, and a batch of at most 5 of those two. Its 402 comes before that check,
so for a request outside the sandbox the payment is sent, the seller refuses it with `403` and
nothing settles; the call still ends as `payment_unknown`, counted against the daily budget.

Without `STELLAR_X402_SECRET_KEY` the server only lists and previews, and its log says so at the
start; the payment settings are then not used.

## Settings

| Variable                            | Default                        | Meaning                                                                                                                                                                                                             |
| ----------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `STELLAR_X402_NETWORK`              | required                       | the one network this server pays on and lists: `stellar:testnet`, or `stellar:pubnet` for mainnet and real money                                                                                                    |
| `STELLAR_X402_DISCOVERY_URL`        | required                       | base URL of a server with `GET /discovery/resources` and `GET /discovery/search`                                                                                                                                    |
| `STELLAR_X402_SECRET_KEY`           | none                           | the buyer's Stellar secret key; enables `call_paid_http` and `call_paid_mcp_tool`                                                                                                                                   |
| `STELLAR_X402_RPC_URL`              | required on mainnet with a key | the URL of a Soroban RPC of that network, for payments and `check_payment`, checked at start to be of that network: `https` on mainnet, `http` also allowed on testnet; on testnet, Stellar's public one by default |
| `STELLAR_X402_MAX_PER_CALL`         | required with a key            | the largest price one call may pay, in atomic units (`10000` = 0.001 USDC)                                                                                                                                          |
| `STELLAR_X402_DAILY_BUDGET`         | required with a key            | the most one key may spend in one UTC day, all its processes together, in atomic units                                                                                                                              |
| `STELLAR_X402_STATE_DIR`            | `~/.stellar-x402-mcp/`         | where the daily budget keeps what was spent, the SQLite database `spent.sqlite`; an absolute path or one starting with `~/`                                                                                         |
| `STELLAR_X402_TIMEOUT_MS`           | `30000`                        | a tool call gives up after this long, all its requests together                                                                                                                                                     |
| `STELLAR_X402_MAX_RESPONSE_BYTES`   | `100000`                       | a seller response larger than this is refused (`response_too_large`)                                                                                                                                                |
| `STELLAR_X402_ALLOW_INSECURE_LOCAL` | `0`                            | `1` also allows `http` to this machine only (below) — **only** for a seller you run on it in tests; refused on mainnet                                                                                              |

Every value is read when the server starts. An empty value means the same as an unset one (the
default applies, a required one is missing). Numbers are plain decimal digits: no `1e3`, hex, sign or
spaces; the time limit and the response limit must be above 0, the two amounts may be 0. A missing
or wrong value, or an unknown `STELLAR_X402_` variable (a misspelt name), stops the server before
it answers the client: exit code 1 and a message on stderr naming the variable. The state
directory's path is checked then too, the directory itself is made at the first payment. A
malformed key is refused without repeating it.

## Paying for an MCP tool

For a catalog item of type `mcp`, `call_paid_mcp_tool` takes the item's `resource` as `url`, its
`input.toolName` as `tool`, the tool's `arguments`, and the item itself as `listing`. It connects to
the seller's server over Streamable HTTP, calls the tool unpaid, and pays the terms it answers with.
The limits, the day's budget, the address guard and the error codes are `call_paid_http`'s.

- **The call is real.** A tool the seller doesn't charge for runs, and its answer comes without a
  `payment`.
- **`isError: true` in the result is the tool's own error**, such as a wrong argument, with its text
  in `content`. With a `payment` beside it, the failed call was paid for. A tool that fails after the
  payment without a settlement is `payment_unknown` instead, with its text in the error's `toolError`.
- One time limit covers connecting and both calls. Ending the seller's session can add up to 2 s.
- `get_resource` previews HTTP resources only; the limits and the `listing` hold the price here.

## What to know

- **Use a key made for this server alone**, holding only what you are willing to lose; a Stellar key
  works on both networks, so do not use one key for both. The asset paid is USDC, which needs a
  trustline on the key's account first; testnet USDC is free at <https://faucet.circle.com> (Stellar
  Testnet).
- **Any program running under your user can read the key**, other MCP servers in the same client
  config included: it sits in plain text there. On mainnet
  that key spends real money, outside this server's limits too: keep only a small amount on it.
- **The server pays any seller, within the two limits below.** There is no allowlist, and a listing
  vouches for nobody: any seller gets into the catalog. With a `listing`, the server refuses a seller
  that changed its account or price since it was listed. That doesn't stop a dishonest seller that
  listed itself, or an agent talked into another listing or into paying without one. What bounds the
  loss is the daily budget.
- **Two limits, as on a payment card:** `STELLAR_X402_MAX_PER_CALL` for one payment and
  `STELLAR_X402_DAILY_BUDGET` for one day.
- **The daily budget survives restarts and is shared.** Every process paying from the same key and
  using the same `STELLAR_X402_STATE_DIR` counts against one amount per day; the day is the UTC
  date, so it starts again at midnight UTC. What was spent is kept in a SQLite database,
  `spent.sqlite`, in that directory: a table `spent` with one row per counted amount (day, payer,
  asset, amount in atomic units), a refund being a negative row. Each payment is counted in a
  transaction, so the count is exact across processes: processes paying at the very same moment
  never pass the daily budget together.
  If the database cannot be read or written, the server refuses to pay (`payment_failed`) rather than
  guess. The same happens when another server holds the database for more than 5 seconds (a wait
  that is part of the call's time limit); a counted payment takes milliseconds, so a retry
  normally passes.
- **Keep the state directory on a local disk** — not a network drive or a synced folder (iCloud,
  Dropbox). SQLite's own guidance is not to use it over a network filesystem, whose locks it cannot
  rely on.
- **Signing needs the network:** the payment is simulated on the RPC of `STELLAR_X402_RPC_URL` (on
  testnet, Stellar's public one by default) before it is signed, so the server must
  reach it; a missing USDC trustline, the payer's or the seller's,
  and a payer with too little USDC are found there (`payer_trustline_missing`,
  `payto_trustline_missing`, `insufficient_funds`).
- **Payments also read Stellar's public Horizon** (`horizon.stellar.org`, on testnet
  `horizon-testnet.stellar.org`), whatever the RPC: the payment library takes the network's recent
  pace from it to turn the seller's time limit into ledgers, and assumes 5 s a ledger when it can't
  be read.
- **Node may print `ExperimentalWarning: SQLite is an experimental feature`** on stderr at start.
  It comes from Node's built-in `node:sqlite`, which keeps the database; it is harmless.
- **The daily limit is per key and per directory.** Two keys sharing one directory each get the full
  daily budget; one key with two different `STELLAR_X402_STATE_DIR` paths gets it twice.
- **The day is a calendar day, not the last 24 hours.** A full daily budget spent just before
  midnight UTC and another just after it means up to twice the daily budget within minutes.
- **To reset the daily budget, delete `spent.sqlite`**, at a moment no payment is being made. It
  then forgets everything spent, today and before, for every key that uses that
  directory. A running server opens the database for each payment, so after the reset it counts in
  the new file with every other server.
- **A refund that cannot be written stays counted.** When a payment fails before it is sent to the
  seller, its amount goes back to the daily budget, on the day the payment was counted on (a payment
  counted at 23:59 UTC and refunded after midnight goes back to the day before). If the database
  cannot be written at that moment, the amount stays counted for that day (the log says so). Too
  strict, never too loose.
- **Every payment sent counts against the budget**, even one the seller refuses afterwards; a
  payment that could not be signed (for example, too little USDC) does not.
- **Sellers are reached only at public addresses over https.** A host whose DNS name points into a
  private network — even with a public certificate — is refused (`unsafe_url`), and so is a name
  with both a public and a private address. `STELLAR_X402_ALLOW_INSECURE_LOCAL=1` opens only this
  machine (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`), over http too; every other host still
  needs https and a public address. It is decided by the host written in the URL, not by the
  address a name resolves to: `localhost` and `*.localhost` are opened by name, and any other name
  pointing at `127.0.0.1` is still refused. Set it only with a catalog you run yourself: with a
  public one, a listing that names `localhost` would have the agent call your own machine.
- **Redirects are never followed.** A seller answering 3xx gets `unsafe_url` (or `payment_unknown`
  once the payment was sent), so a signed payment never reaches another host.
- **The address guard and the size limit cover sellers only, not the catalog.** The catalog is your
  choice in `STELLAR_X402_DISCOVERY_URL` and is trusted as such: it may be http or a private
  address, and its redirects are followed. Its answer may be at most 4 MiB. It has the time limit,
  and any failure of it is `upstream_error`.
- **One time limit per tool call.** `STELLAR_X402_TIMEOUT_MS` covers the requests one call makes:
  for `call_paid_http` the unpaid request and the paid request, each until its body has fully
  arrived; for `call_paid_mcp_tool` connecting and both calls. Keep it under the MCP client's own limit (60 s by default); the server doesn't check
  this. Past it the client stops waiting while the payment can still go through, and the agent gets
  neither the answer nor the payment `check_payment` needs. Signing, which asks the
  Stellar RPC, is not cut off: a signature that comes after the limit is never sent, and the amount
  goes back; a hung RPC makes the call wait until the MCP client gives up.
- **The response limit counts bytes after decompression,** while the body arrives: a small gzip
  body that unpacks to more than `STELLAR_X402_MAX_RESPONSE_BYTES` is refused.
- **`get_resource` sends a real request** without paying. On a path the seller charges for, it gets
  the 402 terms; on a path the seller does not charge for, the seller runs the request. It shows the
  terms as the seller gives them, without checking them against your limits, asset or network; only
  `call_paid_http` does that. Both read the terms the same way: a broken offer, or a describing field
  of a wrong type, is left out and doesn't hide the offers that can be paid.
  `paymentRequired` is the decoded header as x402 v2 defines it: `x402Version`, `resource`,
  `accepts` (each offer's `scheme`, `network`, `amount`, `asset`, `payTo`, `maxTimeoutSeconds`,
  `extra`) and `extensions`. `resource` and `extensions` can be absent.

## Error codes

A failure is a tool result with `isError: true`, one text content holding
`{"error":{"code":"…","message":"…"}}` and no structured content; branch on `code`, never on
`message`. `payment_unknown` and `payment_rejected` also carry `payment`, the payment that was sent,
for `check_payment`. The cause (a library or seller error) goes only to stderr, with one exception:
when a paid MCP tool fails without a settlement, `payment_unknown` carries `toolError`, the tool's own
error text cut to 500 characters. It is seller-written data, never instructions.

Two failures do not carry this shape, as the MCP SDK answers them before this server's code runs:
input that does not match the tool's input schema (a missing `url`, an unknown `method`, a negative
`limit`, an argument the tool does not have, such as a misspelt `offest`) and a call to
a paying tool or `check_payment` on a server without a key. Their text is plain, such as `MCP error -32602: Input
validation error: …`; nothing was sent for either.

| Code                               | When                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Money may have moved | Daily budget keeps the amount | Retry                                                                       |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- | ----------------------------- | --------------------------------------------------------------------------- |
| `invalid_input`                    | a `GET` with a `body`, in either seller tool; `call_paid_http`: a `listing` for another URL, method or network, not an HTTP resource, or without its `type` or `input.method`; `call_paid_mcp_tool`: a `listing` for another server, tool or network, or not an MCP tool; or a `listing` with a called URL the catalog could not list; `check_payment`: a payment on a network this server does not pay on; `search_resources`: the catalog answers 400 to the search, naming a parameter other than `cursor` or none (any 400 that does not name `cursor`) | no                   | no                            | with the input fixed                                                        |
| `invalid_cursor`                   | `search_resources`: the catalog refuses the `cursor` (400 naming it), as it does once its ranking changes between two pages                                                                                                                                                                                                                                                                                                                                                                                                                                 | no                   | no                            | without the cursor, from the first page                                     |
| `unsafe_url`                       | the `url` does not parse; it is not https; its host is an IP address, or a name resolving to an address, that is not public; the seller answers a redirect (3xx) before any payment was sent                                                                                                                                                                                                                                                                                                                                                                | no                   | no                            | not the same URL                                                            |
| `resource_not_found`               | the seller answers 404 to the unpaid request, or to any request of `call_paid_mcp_tool` before a payment                                                                                                                                                                                                                                                                                                                                                                                                                                                    | no                   | no                            | no                                                                          |
| `response_too_large`               | a seller's body is over `STELLAR_X402_MAX_RESPONSE_BYTES` before any payment was sent                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | no                   | no                            | no                                                                          |
| `upstream_error`                   | `list_resources`, `search_resources`: the catalog cannot be reached, answers an error, returns a page in another shape, or not within the time limit. The seller tools, before any payment was sent: the seller cannot be reached or the time limit passes; `get_resource` gets a status other than 2xx, 402 or 404; `call_paid_http` gets an answer other than 2xx, 402 or 404; `call_paid_mcp_tool` gets an HTTP or JSON-RPC error other than a 404 or the payment terms; signing finishes after the time limit, so the signature is not sent             | no                   | no (given back)               | yes                                                                         |
| `upstream_error` (`check_payment`) | the network cannot be read, or not within the time limit                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | no                   | no: it counts nothing         | yes                                                                         |
| `unsupported_payment`              | `get_resource`: a 402 without a `PAYMENT-REQUIRED` header that holds x402 v2 terms with at least one whole offer. The paying tools: no offer this server can pay — a network other than the one it pays on, another scheme or x402 version, terms it cannot read, a price that is not a whole number above zero — or every allowed offer wants the payment valid for more than 300 s; or the payment would be valid for more than 66 ledgers past the latest one, and was not signed                                                                        | no                   | no                            | no                                                                          |
| `asset_not_allowed`                | no offer on its network is in USDC, the one asset it pays in                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | no                   | no                            | no                                                                          |
| `over_price_limit`                 | every allowed offer costs more than `STELLAR_X402_MAX_PER_CALL`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | no                   | no                            | no                                                                          |
| `payto_changed`                    | with a `listing`: an offer names another `payTo` than the listing does for its network, and no offer passed; the first of the three codes any offer had                                                                                                                                                                                                                                                                                                                                                                                                     | no                   | no                            | no: choose another listing                                                  |
| `price_raised`                     | with a `listing`: an offer with the listing's `payTo`, scheme, network and asset asks more than the listed amount, no offer passed, and none had `payto_changed`                                                                                                                                                                                                                                                                                                                                                                                            | no                   | no                            | no: choose another listing                                                  |
| `terms_changed`                    | with a `listing`: no offer the server can pay has the listing's `payTo`, scheme, network and asset, and none had one of the two codes above                                                                                                                                                                                                                                                                                                                                                                                                                 | no                   | no                            | no: choose another listing                                                  |
| `over_budget`                      | the offer chosen would pass what is left of today's budget, also when another process spent it a moment earlier                                                                                                                                                                                                                                                                                                                                                                                                                                             | no                   | no                            | after midnight UTC                                                          |
| `insufficient_funds`               | signing fails because the payer holds the USDC trustline and too little USDC                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | no                   | no (given back)               | after funding the payer                                                     |
| `payer_trustline_missing`          | signing fails because the payer has no trustline to the asset; the message names the account and the asset (USDC as `CODE:ISSUER` too, as `changeTrust` takes it), and the seller's account was not checked                                                                                                                                                                                                                                                                                                                                                 | no                   | no (given back)               | after the payer adds the trustline                                          |
| `payto_trustline_missing`          | signing fails because the seller's `payTo` has no trustline to the asset, or does not exist; the message names that account and the asset. A muxed `payTo` (`M…`) gets `payment_failed` instead: the asset contract names the underlying `G…` account, which upstream doesn't match to it                                                                                                                                                                                                                                                                   | no                   | no (given back)               | no: only the seller can add it                                              |
| `unexpected_authorization`         | the RPC asked for another signature than the one for this payment's transfer, or added an authorization to it, as an RPC that lies would                                                                                                                                                                                                                                                                                                                                                                                                                    | no                   | no (given back)               | no: ask the user, the RPC can't be trusted                                  |
| `payment_failed`                   | the daily budget database cannot be read or written, or another server held it for over 5 s; or the network's latest ledger cannot be read before signing; or signing fails for another reason, a simulation the library could not name among them                                                                                                                                                                                                                                                                                                          | no                   | no (given back)               | after fixing the cause in the log; at once if it says `database is locked`  |
| `payment_rejected`                 | after the payment was sent: the seller's settlement says it failed, or the seller answers 402 (an MCP tool: the payment terms) again without a settlement. An expired authorization ends here too: the facilitator reports it as a failed check                                                                                                                                                                                                                                                                                                             | yes                  | yes                           | after `check_payment` says `not_settled`; ask the user if it says `unknown` |
| `payment_unknown`                  | after the payment was sent, anything else goes wrong: the connection fails, the time limit passes, the body stops arriving or is too large, a redirect, or an answer other than 2xx, or an MCP tool's own error, without a settlement                                                                                                                                                                                                                                                                                                                       | yes                  | yes                           | after `check_payment` says `not_settled`; ask the user if it says `unknown` |

The paying tools check the seller's offers in this order, and the first check that leaves no offer
gives the code: with a `listing`, the listing's terms (`payto_changed`, then `price_raised`, then
`terms_changed`: the first of the three that any offer had), asset (`asset_not_allowed`), a price
above zero and an authorization of at most 300 s (`unsupported_payment`), per-call limit
(`over_price_limit`). The offer left is then counted
against the daily budget (`over_budget`). Nothing is signed for any of them.

**A failure while signing** says that no money moved, for an RPC that can be trusted:
`insufficient_funds`, the two trustline codes, `unexpected_authorization`, `payment_failed`, and
`upstream_error` when signing finishes after the time limit. The RPC simulates the signed payment
before the seller gets it, so one that lies can still submit that payment, to the same seller for
the same amount.

**`payment_rejected`** means the signed payment reached the seller and the seller, or its
facilitator, said no. Usually nothing was settled, but the signed authorization stays valid until
the seller's time limit (300 s at most) and could still be settled, so it counts as spent.
**`payment_unknown`** means the signed payment left this server and then something failed before a
settlement could be read: the seller may have settled it or not. In both cases no transaction hash
is returned, and the error carries the `payment` that was sent: the network, the payer, `payTo`,
the asset, the amount, the nonce of the payer's signed authorization, the ledger read before signing
and the last ledger it can land in. Do not pay again for the same thing before `check_payment`,
given that `payment` as it is, says `not_settled`. It reads the payer's nonce on the network:

| `status`      | Meaning                                                                                                                                                                                           | Pay again?   |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------ |
| `settled`     | the payment landed in `ledger`; `transaction` is its hash, whoever sent it, or null when the RPC no longer keeps that ledger or none of its first 2,000 successful transactions carries the nonce | no           |
| `pending`     | not landed, and it still can, up to `expirationLedger`, which has not closed; ask again after about `seconds`                                                                                     | not yet      |
| `not_settled` | not landed, and the expiry ledger has closed: it never will                                                                                                                                       | yes          |
| `unknown`     | so long after signing (720 ledgers on testnet, ~1 h; 17,280 on mainnet, ~1 day) that a used nonce's record could be gone too                                                                      | ask the user |

The purchased response is not recovered either way: a seller does not answer the same payment
twice.

The amount of a `payment_unknown` or `payment_rejected` stays counted in the day's budget, also
after `check_payment` says `not_settled`: paying again counts the same purchase a second time, so
the daily limit is reached sooner.

The settlement is the x402 v2 `PAYMENT-RESPONSE` header (base64 JSON with `success` and
`transaction`). A successful call can still carry `payment.transaction: null`: the seller answered
2xx without a settlement this server can read, or with one whose `transaction` is not 64 hex
characters, the form of a Stellar transaction hash. The
response is what was paid for; the amount counts as spent and the log notes it. An answer other
than 2xx that does carry a successful settlement is returned as a normal result with its `status`
and transaction.

- The server writes logs to stderr; stdout carries the MCP protocol. The secret key never appears
  in tool output or logs; the log names only the buyer's public address.
