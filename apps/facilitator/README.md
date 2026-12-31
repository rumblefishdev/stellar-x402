# apps/facilitator

The x402 facilitator for Stellar: `/verify` and `/settle` for the `exact` scheme, and the
discovery routes. Design: [the M1 spine](../../docs/architecture/m1-spine.md) (AD-3, AD-6, AD-22),
[ADR 0006](../../docs/adr/0006-settlement-record.md) (the settlement record) and
[ADR 0011](../../docs/adr/0011-facilitator-hosting.md) (the settle budget and its timing).

## `openapi.json`

[`apps/router/openapi.json`](../router/openapi.json) describes the public routes as OpenAPI 3.1, as
the one address answers them, the router's own answers included
([ADR 0016](../../docs/adr/0016-a-facilitator-per-network.md)). The router's image carries it, and
the router answers it at `GET /openapi.json`, so it changes with each deploy of the router. It is for
a seller, for a generator, and for the API hub's reference page at `sorobanscan.com/api/docs/x402`,
which reads it from there.

It is written by hand, from this README, `src/http/app.ts` and the router's `src/router.ts`.
`test/openapi.test.ts` fails when a route of `src/http/app.ts` is missing from it. Nothing compares
the rest, so a change to a status, a parameter, a limit or an answer's shape has to be made in the
document too.

## Settings that shape `/settle`

- `SETTLE_BUDGET_MS` (30 s by default, 1–80 s): the longest one `/settle` call takes, the checks
  and the wait for a channel included. It stays below the seller's own 90 s timeout.
- `SETTLE_TIMEOUT_MS` (20 s, or the budget when that is shorter; at least 1 s, at most the
  budget): how long a repeat of a sent payment waits for it to turn final.
- `MAX_VALIDITY_LEDGERS` (66 by default, above `MIN_VALIDITY_LEDGERS`, at most 120): the furthest a payer's
  auth may expire after the latest ledger. `/verify` and `/settle` refuse a later one with
  `invalid_exact_stellar_signature_expiration_too_far`, whatever the resource's
  `maxTimeoutSeconds` allows. A 300 s resource signs 60 ledgers at 5 s a ledger, and upstream's
  check allows 2 more; the rest of 66 is spare. They also refuse a resource whose
  `maxTimeoutSeconds` is above the cap less a tenth at 5 s a ledger, whatever the ledger, so a
  refused payment stays refused when it comes back: **ask for a `maxTimeoutSeconds` of at most
  300** (at the default). On a day of 4 s ledgers a client signs 300 s for 75 ledgers, which the
  cap refuses. The cap bounds how long one payment can hold a channel (0073). When the validators
  announce a vote for shorter ledgers, raise the cap before it takes effect (about 81 for 4 s
  ledgers: 75 + 2 + 4 spare; 0131). A higher cap also lets a longer `maxTimeoutSeconds` through
  (368 s at 81), which a client then signs for more ledgers than the cap, so still ask for at
  most 300; and it holds a stalled channel longer, so check `CHANNELS` again.
- `CHANNELS`: one payment holds one channel. A sent transaction that never shows up holds it
  until its ledger bound's estimated time plus 30 s (about 426 s by default, 750 s at a cap of
  120), so size the set for such stalls next to the load: with two channels, two of them make
  every new `/settle` wait for a channel until its budget ends. No metric shows a held channel
  yet (0089).
- `NETWORK=stellar:pubnet` takes only https RPC URLs and requires an API key on `/verify` and
  `/settle` ("Accounts and plans" below).

## Callers and rate limits

A `/verify` or `/settle` request requires an API key on testnet and pubnet alike (0105, "API keys"
below), and so do `/links/challenge` and `/links/proof` ("Linking a payTo" below); `/supported` and
`/discovery/*` are open. `/verify` and `/settle` send no CORS
headers, so a browser page can't call them; a seller's server calls them for its buyers.

Each client has a budget per route and window. Past it the route answers 429
`{"error":"too_many_requests"}` with `Retry-After` in seconds; the other routes still answer.
Every request that reaches the facilitator counts, a malformed or oversized one too. Two refusals
count nowhere: a request without a valid API key, and a `/settle` that a stopping process, or
one without the lease, answers with a 503. `/supported` has no limit.

| Setting                | Default  | Meaning                                                                             |
| ---------------------- | -------- | ----------------------------------------------------------------------------------- |
| `RATE_LIMIT_WINDOW_MS` | 60 000   | the window, aligned to the clock: every count starts again at its end               |
| `RATE_LIMIT_VERIFY`    | 120      | `/verify` requests per window and client                                            |
| `RATE_LIMIT_SETTLE`    | 120      | `/settle` requests per window and client; at least `/verify`'s                      |
| `RATE_LIMIT_DISCOVERY` | 120      | `/discovery/*` requests per window and client                                       |
| `RATE_LIMIT_LINKS`     | 30       | `/links/*` requests per window and API key owner, both routes together              |
| `BODY_LIMIT_BYTES`     | 65 536   | a larger request body is a 413                                                      |
| `CLIENT_IP`            | required | `cloudflare`: the `CF-Connecting-IP` header; `socket`: the connection's own address |

- **A client is its IP**, an IPv6 one its /56, except on `/verify`, `/settle` and
  `/links/*`, where it is the API key's owner. The seller's server calls `/verify` and `/settle`
  for all of its buyers, so a budget is a budget per seller: a seller above 120 paid requests
  a minute needs higher values. `/settle`'s budget is never below `/verify`'s, since the seller
  settles after serving: a payment refused there was work given away. The spend budgets (AD-18),
  not these, bound the fees the facilitator pays.
- **Callers on Cloudflare Workers share one `/discovery/*` budget.** A Worker's request to another Cloudflare
  zone arrives with `CF-Connecting-IP: 2a06:98c0:3600::103` for every Worker, and callers behind
  one cloud NAT share its address the same way. One of them over the budget gets the others a 429
  until the window ends (0060). On `/verify` and `/settle` a caller is counted by its API key's
  owner, wherever its requests come from (0105).
- **`/verify` and `/settle` read the body before they count the request**, since the body names
  the network and the network decides what the request is counted under. A client over its budget
  is answered after its body was read and parsed, at most `BODY_LIMIT_BYTES` of it. A body that
  names no network (malformed, too large, not JSON) counts under the client's IP. Behind
  [the router](../router/README.md) a body over 65,536 bytes and a network no facilitator serves
  get the router's own answer, never reach a facilitator and count nowhere.
- **`CLIENT_IP` is required**, so it can't be forgotten behind the tunnel, where every client
  would share the tunnel's address and one budget. `cloudflare` reads `CF-Connecting-IP`, which
  Cloudflare sets on every request and refuses from a client; `socket` takes the connection's own
  address, for runs with no proxy in front (local runs and tests). Any other value refuses to
  start, and so does a leftover `TRUSTED_PROXY_HOPS`. `X-Forwarded-For` is never read: a client
  can put any address in it.
- **With `cloudflare`, a request without the header, or with anything but one address in it,** is a
  500 and an error log line: only `cloudflared` should reach the service.
- **Windows are aligned to the clock**, so a client can send up to twice its budget across a
  window's end, and every blocked client is released at the same moment.
- **The counters live in the store** (`rate_limits`). A store error is a 500,
  logged. A client over its budget is answered from the process until its window ends, without a
  store write. On `/verify` and `/settle` its key is looked up first, so each such request still costs one read of
  the key registry.

### API keys

A `/verify` or `/settle` request whose `paymentRequirements.network` is `stellar:testnet` or
`stellar:pubnet` must carry an API key (ADR 0007's amendments of 2026-11-03 and 2026-12-15, task
0105). One key is for both networks; until they share a registry (task 0196), each reads its own,
and the portal writes testnet's alone, so its keys work on testnet only. `/links/challenge` and
`/links/proof` follow the same rule by the `network` at the top of their body, since the key's
owner is what gets linked ("Linking a payTo" below). The rule follows the network the request
names, not `NETWORK`, so it holds in whichever network's process gets the request (ADR 0016).

- **The key travels as `Authorization: Bearer <key>`.** Upstream's `HTTPFacilitatorClient` sends
  it through `createAuthHeaders`, so a seller changes its config, not its code:

  ```ts
  const headers = { Authorization: `Bearer ${process.env.X402_FACILITATOR_API_KEY}` };
  new HTTPFacilitatorClient({
    url,
    createAuthHeaders: async () => ({ verify: headers, settle: headers, supported: headers }),
  });
  ```

- **Without an active key the answer is a 401**, before any check of the payment:

  | Request                                                           | Answer                            |
  | ----------------------------------------------------------------- | --------------------------------- |
  | no `Authorization` header                                         | 401 `{"error":"missing_api_key"}` |
  | another scheme, a malformed key, an unknown key, or a revoked one | 401 `{"error":"invalid_api_key"}` |

  Both carry `WWW-Authenticate: Bearer` (RFC 6750). The answer doesn't say whether a key was never
  issued or was revoked. Nothing is verified or settled, and the request counts in no budget: not
  the key's, which it doesn't have, and not its IP's, which sellers on one address share. Upstream's
  client throws `Facilitator verify failed (401): {"error":"missing_api_key"}`.

- **A key is `x402_` and 43 base64url characters** (32 random bytes). The registry (`api_keys`,
  migration `0013_api_keys`) stores its SHA-256, never the key, so a key the operator's script
  issues is shown once, when it is issued, and a lost one is replaced. A malformed key is refused
  without a read of the registry. A key the portal issues (0106) also has a sealed copy in
  `api_key_copies` (migration `0014_api_key_copies`), so the API hub can show it again:
  AES-256-GCM under the portal's `KEY_ENCRYPTION_KEY`, which the database never holds, bound to
  the key's owner and hash, and deleted when the portal revokes the key. The script's `revoke`
  leaves it, never shown again, until the portal next revokes a key of that owner. The
  facilitator never reads that table.
- **A key has an owner**, `<kind>:<id>`: `operator:<name>` for a key the operator issues by hand,
  `discord:<id>` for one the portal issues (0106). An owner has one active key at a time. The rate
  limiter counts such a request under its owner (`settle:key:operator:acme`), with the same
  budgets as an IP's, and `/settle` hands the owner to the spend policy, which counts the
  settlement in the owner's account ("Accounts and plans" below). Both counts are the owner's,
  not the key's: a replaced key continues them.
  The `verified`, `settled` and `rate_limited` log lines name the owner (`caller`, `owner`); no
  line carries a key or its hash.
- **A revocation holds from the next request**, on every instance: the registry is read on each
  `/verify` and `/settle`, one primary-key lookup on a pool of its own, and nothing caches it. If the
  registry can't be read the answer is a 500 and nothing is let in.
- **The operator's script** issues, revokes and lists keys by hand, over the same registry the
  portal will write, and sets an account's plan ("Accounts and plans" below). It needs only
  `DATABASE_URL` (or `DATABASE_URL_FILE`), of the network whose callers the key or the plan is
  for, on a migrated schema, and `ACCOUNT_PLANS` where the service has it set:

  ```sh
  pnpm --filter @stellar-x402/facilitator keys issue acme-weather   # prints the key, once
  pnpm --filter @stellar-x402/facilitator keys revoke acme-weather  # holds from the next request
  pnpm --filter @stellar-x402/facilitator keys revoke discord:412345678901234567
  pnpm --filter @stellar-x402/facilitator keys list
  pnpm --filter @stellar-x402/facilitator keys plan discord:412345678901234567 basic asked on Discord
  pnpm --filter @stellar-x402/facilitator keys plans
  NETWORK=stellar:testnet pnpm --filter @stellar-x402/facilitator keys link acme-weather G…
  NETWORK=stellar:testnet pnpm --filter @stellar-x402/facilitator keys unlink G…
  pnpm --filter @stellar-x402/facilitator keys links
  ```

  `pnpm keys` runs the built `dist/keys.js`, as the image does (`node dist/keys.js …`); from a
  checkout without a build, `pnpm exec tsx src/keys.ts …` in `apps/facilitator`. `issue` takes a
  name in `a-z`, `0-9`, `_` and `-` and makes the owner `operator:<name>`; an owner that has an
  active key is refused until it is revoked, so replacing a key is `revoke`, then `issue`, and the
  owner has no key in between. `revoke` takes a name or a whole owner, so it also revokes a key the
  portal issued. `list` prints each key's owner, state, times and the first 12 hex digits of its
  hash. `plan` takes a whole owner and a plan `ACCOUNT_PLANS` names, and refuses any other plan,
  since the service would read that account as on `free`; the rest of the line is the note of
  why, kept on one line. It replaces the account's row, which records when and by whom:
  `operator:$USER`, or `operator:unknown` when `$USER` is unset or isn't a name an owner can
  carry. After the row it warns, and still sets the plan, when the owner never had a key (a
  revoked key counts as one): a typo in the id would otherwise go unseen (runbook, "Account
  plans"). `plans`
  prints every row: owner, plan, when, by whom and the note. The new key is printed
  to stdout and nowhere else; errors go to stderr with exit code 1. On the
  server mainnet's `facilitator` service runs it, from task 0171 (runbook, "Account plans").
  `link <owner> <payTo>` lets the owner's key settle facilitator-delegated `upto` payments to that
  `G…` or `C…` payTo (ADR 0018, below); it needs `NETWORK`, runs on testnet only (a seller, or
  the operator with an `operator:` key, links on mainnet by a proof: "Linking a payTo" below),
  refuses an owner with no active key, and refuses a payTo another owner holds until `unlink`
  removes that link. `links` prints each payTo, its owner, its proof (`operator`, `sep53` or `c_verifier`) and
  when it was linked.

## Spend budgets and breakers

The facilitator pays every fee (AD-10), so `/settle` checks what each settlement may cost before
it sends anything (AD-18, [ADR 0007](../../docs/adr/0007-fee-abuse-containment.md), task 0024).
In order, after the claim:

1. **The balance floor.** The fee account's spendable balance (its balance minus the reserve and
   selling liabilities, which no fee can draw on) is read every `SPEND_BALANCE_INTERVAL_MS`.
   Below `SPEND_FLOOR_STROOPS`, or before the first reading, `/settle` refuses with
   `settle_exact_stellar_facilitator_underfunded`. A failed read keeps the last value, but only
   for 10 intervals, at least 5 minutes: past that the floor fails closed, so about 5 minutes of
   RPC trouble refuse every `/settle` with a funded account. The logs say
   `facilitator_underfunded` (error) and `facilitator_funded` (info) on each crossing, and
   `facilitator_balance_stale` (error) and `facilitator_balance_fresh` (info) when the reading
   goes stale and when a read refreshes it.
2. **The breakers.** The payer's, the `payTo`'s and, for a wasm token, the asset's.
3. **The budgets.** The fee ceiling (`MAX_FEE_STROOPS`) is reserved against every budget that
   applies, all or none. Once the record is final the reservation is lowered to the fee charged,
   or released when nothing was charged.

All of it lives in PostgreSQL (`spend_reservations`, `spend_scopes`), so every instance shares it.
A store that doesn't answer within the settle budget refuses the settlement
(`settle_exact_stellar_spend_store_unavailable`): it fails closed.

### Limits

Every budget sums the fees of one rolling window, `SPEND_WINDOW_MS` (24 h). A known asset is a
configured SAC: USDC on its network. Every other token, a self-issued SAC as much as a wasm token,
is an other asset: anyone can mint one, so it gets the low tier. This limits spend, not acceptance:
any SEP-41 token still settles. The payer, `payTo`, asset and tier budgets are for a settlement
without an API key, which neither network takes any more; a settlement with a key counts in its
account, `free` and `global` instead ("Accounts and plans" below).

| Setting                         | Default     | XLM | Budget                                                                                                |
| ------------------------------- | ----------- | --- | ----------------------------------------------------------------------------------------------------- |
| `SPEND_GLOBAL_STROOPS`          | 500 000 000 | 50  | every settlement                                                                                      |
| `SPEND_PER_PAYER_STROOPS`       | 20 000 000  | 2   | one payer in the known assets together, and again in each other asset                                 |
| `SPEND_PER_PAY_TO_STROOPS`      | 100 000 000 | 10  | one `payTo` in the known assets together, and again in each other asset                               |
| `SPEND_PER_ASSET_STROOPS`       | 250 000 000 | 25  | one known asset                                                                                       |
| `SPEND_PER_ASSET_OTHER_STROOPS` | 20 000 000  | 2   | one other asset                                                                                       |
| `SPEND_TIER_OTHER_STROOPS`      | 100 000 000 | 10  | every other asset together, so junk tokens can't use up `global`                                      |
| `SPEND_FREE_STROOPS`            | 250 000 000 | 25  | every account on the free plan together (0107); at most `global`                                      |
| `SPEND_FLOOR_STROOPS`           | 50 000 000  | 5   | not a budget: `/settle` refuses while the fee account can spend less (ADR 0013)                       |
| `SPEND_BALANCE_INTERVAL_MS`     | 30 000      |     | how often the fee account's balance is read; a reading 10 intervals old (at least 5 min) fails closed |
| `SPEND_WINDOW_MS`               | 86 400 000  |     | the window of every budget                                                                            |

Every stroops value is a whole number from 1 to the int64 maximum, and every budget is at least
`MAX_FEE_STROOPS`: a settlement reserves the fee ceiling, so a smaller budget would refuse every
payment, and the facilitator refuses to start with one. `global` stays below the
100 XLM float less its 25 XLM alarm, so one window can't empty the fee account. The defaults are
the same on testnet and at the pubnet start. `BREAKER_FAILURES` and `BREAKER_COOLDOWN_MS` are no
longer read; a leftover one refuses to start, like `STORE`.

### Accounts and plans

On testnet and pubnet, which require an API key, a settlement counts in its caller's account, the
key's owner, and not in the payer, `payTo`, asset or tier budgets: another caller's payments could
fill those for this one (task 0107, [ADR 0007](../../docs/adr/0007-fee-abuse-containment.md)'s
amendment of 2026-11-23). Its limits, narrowest first:

1. **The account's payments this month**, against its plan's quota. A payment is a settlement the
   network charged a fee for, a failed one too, or one still in flight. One that ends with no fee
   charged, sent but never included, stops counting then, so the count the hub shows can go
   down. A refusal before the send, a repeat of a payment already answered and `/verify` count
   nothing. The month is the calendar month in UTC, from the 1st at 00:00:00Z, which belongs to
   the new month, and a payment counts in the month its reservation was made, however late it
   ends.
2. **The account's fees in the last 24 h**, against its plan's fee budget. The seller isn't shown
   it: it bounds what one account costs us in a day, whatever its payments cost, so no account
   takes another's room in `global`. A free account whose payments all cost the ceiling stops
   after 80 in 24 h, not after 1,000.
3. **`free`**, for an account on the free plan: every such account together, so many Discord
   accounts use up only the free traffic, never the room of the accounts the operator raised.
4. **`global`**, as for every settlement.

| Plan    | Payments a month | Fee budget per 24 h | XLM |
| ------- | ---------------- | ------------------- | --- |
| `free`  | 1 000            | 20 000 000          | 2   |
| `basic` | 10 000           | 25 000 000          | 2.5 |
| `pro`   | 100 000          | 100 000 000         | 10  |

- **The plans are config**, `ACCOUNT_PLANS`: `<name>:<payments a month>:<fee stroops per 24 h>`,
  comma-separated, with a `free` plan, by default
  `free:1000:20000000,basic:10000:25000000,pro:100000:100000000`. The 24 h is the spend window,
  `SPEND_WINDOW_MS` (24 h by default), as for every budget. Each plan's fee budget is at least
  `MAX_FEE_STROOPS`, as every budget is. The portal reads the same setting to show an account its
  quota ([its README](../portal/README.md)): give both services the same text.
- **An account's plan is a row** in `account_plans` (migration `0018_account_plans`), set by the
  operator's `keys plan` after the seller writes to us. An account without one is on `free`. A row
  naming a plan the config no longer has counts as `free`, logged as `account_plan_unknown`
  (error). The plan and the count are the account's, not the key's, so both survive a revoke and
  a new key.
- **`global` holds `free` and every raised account's fee budget** (0107 decision 5): then no
  account, attacked or with a leaked key, takes more than its own budget for 24 h from the others,
  and `global` is a backstop that doesn't fill. The config checks only that `SPEND_FREE_STROOPS`
  is at most `SPEND_GLOBAL_STROOPS`; the rest is the operator's check when granting a plan
  ([runbook](../../docs/runbook.md), "Account plans"). At the defaults `global` keeps 25 XLM per
  24 h beside `free`: ten `basic` accounts, or two `pro` and two `basic`.
- **Whoever's request sends the payment pays for it.** A reopened payment (a repeat after a
  "nothing sent" answer) counts in the account of the request that reopens it, under a
  reservation of its own. That request gives up the earlier claim's reservation before it
  reserves, without waiting for that claim's `onFinal`, so a payment counts once however often it
  was reopened. A spend refusal, quota included, doesn't reopen.
- **The plan is read with each settlement**, from the registry's pool. A read that fails refuses
  as the store does, `settle_exact_stellar_spend_store_unavailable`, and is counted under `op`
  `plan`. A settlement with no caller is refused with `settle_exact_stellar_refused`,
  logged as `spend_caller_missing` (error): only `/settle` settles, and it always passes the
  caller, so only a bug can send one.
- **The count runs under `global`'s lock**, so it is every reserve's wait. Measured with 100,000
  reservations in one account's month (a `pro` account at its quota), it added about 12 ms to a
  reserve (task 0107, 2026-11-23); a `free` account counts at most 1,000.
- **The store keeps a month of reservations.** On a network that requires a key the pruner keeps
  them for twice the longest window, the 31-day month: 62 days, against 7 elsewhere.
- **No nearing log, metric or alarm per account:** an account near its quota or budget is its
  holder's alone, so `spend_budget_nearing` is for the shared budgets, `free` among them. A
  refusal is still logged, `spend_limit_reached` with the account's scope (below).

### Breakers

A breaker counts only failures the network included and charged, against whoever caused them.
A SAC's code is the host's, so a SAC asset never has one. Refusals before the submit, timeouts,
rejected and expired transactions count nowhere. Neither does a payment whose nonce was already
used: someone holding the payload, the seller say, submitted it first. A C-account payer's breaker
opens at once only when the failure is in its own contract (its `__check_auth`); its other
failures, auth errors raised elsewhere included, take 3. The `payTo` is blamed only when a known
asset's SAC refuses the transfer on the recipient's side; in another token whoever issued it could
stage that, so the payer is blamed. Like the budgets, the payer's and the `payTo`'s breakers are
keyed by tier: one for the known assets, one per other asset.

| Breaker                            | Opens at                                                  | Window | First opening | Then | At most |
| ---------------------------------- | --------------------------------------------------------- | ------ | ------------- | ---- | ------- |
| payer (per known or other asset)   | 3 failures; 1 failure in a C-account payer's own contract | 1 h    | 1 h           | ×4   | 24 h    |
| `payTo` (per known or other asset) | 3 failures                                                | 1 h    | 1 h           | ×4   | 24 h    |
| wasm asset                         | 5 failures, and at least as many failures as successes    | 10 min | 10 min        | ×2   | 6 h     |

After a breaker closes, the next failure it is blamed for opens it again at the next step. A day
without an opening clears that. `/verify` refuses too while a breaker is open, so a seller doesn't
serve a payment `/settle` would refuse. If the store can't be read there, `/verify` answers as if
no breaker were open and logs `spend_store_failed`; `/settle` checks again. Budgets are not
checked at `/verify`, since it spends nothing.

The policy is fixed in code (`src/spend/policy.ts`), not config.

### What a seller sees when a budget refuses

`/settle` answers 200 with `success: false` and one of the reasons in "`/settle` answers": the
payment is ended and nothing was sent. A spend reason names the narrowest budget that is full,
never an address or an amount, and only the monthly quota a reset time. What to do:

- `…_quota_exhausted`: your account has used its plan's payments this month.
  `errorMessage` says how many and until when, and `extra.resetsAt` is that instant, the next
  month's start (`2026-12-01T00:00:00Z`). Your account settles again from then, or once the
  operator raises its plan: write to us. A buyer then signs a new payment, as below.
- `…_spend_limit_account`: your account's fee budget for the last 24 h is used up: its
  payments cost more than usual, which a buyer's wallet can cause. It frees up as the 24 h roll.
- `…_spend_limit_free`: every account on the free plan together has used the free
  plan's budget for the last 24 h. An account on a raised plan still settles.
- `…_spend_limit_payer`: that buyer has used its budget for the window. Ask it to pay again later.
- `…_spend_limit_pay_to`: your `payTo`'s budget in this asset is full. It counts the fees of
  every payment to you, so other parties paying you, Sybil payers among them, can fill it as well
  as your own traffic. Wait for the window to roll, or ask the operator for a higher limit; a
  payment in another asset counts against a budget of its own.
- `…_spend_limit_asset`, `…_spend_limit_other`: the asset, or all other tokens together, have.
  Offer USDC, or another asset.
- `…_spend_limit_global`: the facilitator has. Wait, or use another facilitator.
- `…_breaker_open_*`: settlements for that payer, `payTo` or token failed on chain too often. The
  breaker closes on its own later; until then, use another asset or wait.

`…_spend_store_unavailable` and `…_facilitator_underfunded` are different: they are transient, so
they don't end the payment. They answer `extra.retryable`, and the same payment, repeated as it
is, settles once the store or the balance is back ("Nothing sent", under "`/settle` answers").

The window rolls: a budget frees up as the oldest fees in it pass 24 h, not all at once.

**Past its quota**, an account's `/verify` still passes, since `/verify` checks no budget and
spends nothing, so your server serves the resource and only `/settle` refuses. `@x402/express`
2.35.0 then withholds the response it held back for that payment. Your buyers' payments count in
your account, whoever pays you, so a buyer can use up your month at the price of its purchases,
which you receive; the operator raises your plan when you write to us.

### Shared budgets used up by self-payments

Per-payer and per-`payTo` budgets bound one address, but addresses are free. Someone who pays
themself 1-unit USDC payments from many addresses (about 13 payers and 3 `payTo`s at the defaults)
can fill `asset:USDC` in about 17,000 payments. Each payer has one payment in flight at a time,
so 13 payers take about two hours; about 50 payers and 50 channels take half an hour. Every payment
succeeds, so no breaker opens, and USDC is then refused for every seller until the window rolls.
The loss stops at 25 XLM for USDC and 10 XLM for other tokens per window. That bounds the rate,
not the sum: an attack kept up for under three days takes the float from 100 XLM to its 5 XLM floor,
and `facilitator_underfunded` then refuses every payment until a top-up. That was testnet
while it took no API key. A settlement with a key counts in its caller's account, `free` and `global`, never in
`asset:` or `tier:other` ("Accounts and plans"), so the same attack needs many Discord accounts
and fills only `free`: see the threat model, "Shared budget exhaustion by Sybil self-payments".

The signal is `spend_budget_nearing` (warn, counted in `spend_budget_nearing_total{budget}`) at
80 %. It fires for every budget but an account's; for this attack, watch `asset`, `other`, `free`
and `global`. Then:

1. Look at the settlements of the last hours: the `settled` log lines name each payer and the
   caller's `owner`, and the `settlements` table holds each payment's `payTo` and
   amount (`payment_requirements`). An attack looks like many new payers paying few `payTo`s in
   1-unit amounts, under many owners. Real traffic looks like many `payTo`s and the
   prices their resources ask.
2. If it is real traffic, raise the budget (`SPEND_FREE_STROOPS` or
   `SPEND_GLOBAL_STROOPS`) and restart. A higher budget is a higher
   worst-case loss per window: keep `global` below the float less its alarm, and top up the float
   to match.
3. If it is an attack, raising the budget only raises what it costs us. Leave it: the window rolls
   and the budget frees up once the payments stop. Tell sellers who ask to wait or use another
   facilitator. If it goes on for more than a day, watch the float. On testnet, at up to 35 XLM a
   day it reaches ADR 0013's alarm at 25 XLM in about two days, and the floor in under three. On
   pubnet the attack fills only `free`, at up to 25 XLM a day: the alarm in about 3 days.

### Metrics and logs

Labels come from closed sets; addresses are in log lines only.

- `spend_refused_total{reason}`: every refusal, by reason.
- `spend_budget_nearing_total{budget}`, `budget` being `global`, `payer`, `pay_to`, `asset`,
  `other` or `free`; log `spend_budget_nearing` with the scope, at most once per scope in 15
  minutes. Never for an account's limits. Only `asset`, `other`, `free` and `global` write the
  metric's series, which the `budget-nearing` alarm reads.
- log `spend_limit_reached` (info) with the settlement key, the budget's scope and `limit`:
  `stroops` for a fee budget, `count` for an account's quota, for each refusal by a budget.
- log `spend_caller_missing` (error): a pubnet settlement with no caller, refused (above).
- log `account_plan_unknown` (error) with the owner and the plan its row names, which the config
  doesn't have: the account is counted as `free` until the plan is set again or put back in
  `ACCOUNT_PLANS`. At most once per account and plan name in 15 minutes, in each process.
- `spend_breaker_opened_total{breaker}`; log `spend_breaker_opened` with the scope and its end.
- `spend_failure_attributed_total{fault}`: `payer`, `pay_to`, `asset` or `ours`. Log
  `spend_failure_ours` (warn) with the failure cause, for a failure charged to us, and
  `spend_asset_kind_unconfirmed` (warn) for a failure blamed on a token whose kind couldn't be
  read: it opens no asset breaker, since a SAC must never get one.
- log `asset_kind_read_failed` (warn) with the network, the token and the error, for a read of a
  token's kind that fails or takes longer than 5 s: the token is taken for an unconfirmed wasm, as
  before. At most once per token in 15 minutes, in each process; a contract that doesn't exist
  isn't logged, since the ledger did answer.
- `spend_store_failures_total{op}` (`breaker`, `reserve`, `release`, `plan`: the account's plan
  read); log `spend_store_failed`. The `store-outage` alarm sums every `op`, so a failed plan read
  raises it too.
- `spend_commit_unmatched_total{state}`; log `spend_commit_unmatched` (error): a fee was paid that
  counts against no budget.
- `balance_read_failures_total`; log `balance_read_failed`. Logs `facilitator_underfunded`
  (error) and `facilitator_funded` (info) when the balance crosses the floor, and
  `facilitator_balance_stale` (error) and `facilitator_balance_fresh` (info), as above.

## The signer

- The facilitator key signs only in OpenBao Transit, over a unix socket (ADR 0013). No secret seed
  reaches the service, and a leftover `FACILITATOR_SECRET` is refused at startup.
- `FACILITATOR_ADDRESS`: the key's own account, the fee account and every channel's signer.
  `OPENBAO_SOCKET`, `OPENBAO_KEY`, `OPENBAO_KEY_VERSION`: the socket, the Transit key and its pinned
  version. `OPENBAO_ROLE_ID_FILE`, `OPENBAO_SECRET_ID_FILE`: files holding the AppRole login; the plain
  variables are refused. All required.
- Tests and local runs use a fake OpenBao on a unix socket, `test/fake-openbao.ts`.
  `LOCAL_KEY_SECRET=S… pnpm dev:openbao` starts it for `pnpm dev` and prints the settings to export;
  the key must stay the same, since channels name it as their signer.

## The store

- Every store is PostgreSQL, tests included. A leftover `STORE` is refused at startup.
- `DATABASE_URL`: a `postgres://` URL, required.
- `RPC_URLS`: the Stellar RPC servers, comma-separated, tried in order, at most 3, required on every
  network. For a local run on testnet: `https://soroban-testnet.stellar.org`.
- A deploy passes `DATABASE_URL` and `RPC_URLS` as files instead: `DATABASE_URL_FILE` and
  `RPC_URLS_FILE` name Compose `file:` secrets, so the values never show in `docker inspect`
  (ADR 0011). Setting a value both ways refuses to start.
- Local runs and tests: `docker compose up -d` at the repo root starts PostgreSQL on
  `127.0.0.1:15432`. `pnpm dev` applies the migrations to `DATABASE_URL` before it starts.
- `pnpm migrate` applies the pending migrations; the service never changes the schema. Run it
  before a release that adds one. `0002_success_answered`: on a database without it, a success is
  answered once per process instead of once per payment. `0003_catalog_type_seq`: without it, a
  `/discovery/resources` `type` filter scans the whole catalog. `0005_settlement_attempts` adds
  each hash's attempt state and bounds; hashes written before it fall back to the auth entry's
  expiry. `0007_settlement_reopened` adds the reopen count: rows already there, and rows an older
  release writes during the deploy, get -1 and never reopen. This release can't claim a payment
  on a database without it. `0011_settlement_in_flight`: `/settle` can't claim a payment without it. `0013_api_keys` adds the
  API key registry, a new table the release before it never reads. `0015_settlement_refused`
  (0086) adds the checks' message and detail columns, the payer's expiration ledger and the
  index the pruner reads `refused` records through; a transactional migration, since online ones
  wait for 0080: `ADD COLUMN` holds reads and writes of `settlements` until the group commits,
  for one scan of it, and a group past its 1.5 s fails the run, unretried. The release before never writes `refused`, and
  reads such a record as not final: during the deploy, an old process answers a repeat of a
  refused payment `settlement_pending` until its budget ends, and never settles it.
  `0018_account_plans` (0107) adds each account's plan and the view `account_usage` the portal
  reads an account's payments through; the release before reads neither.
- An online migration (ADR 0012) commits step by step, so `pnpm migrate` after a stopped or
  failed run continues from the next step. It logs `migration_step` after each step and
  `migration_backfill` every 50 backfill batches. A backfill writes about 1.2 GiB of WAL per
  2 million rows and grows its table by about a third: check the disk's headroom first
  (ADR 0011).

## The channel lease

Only one process at a time settles through a network's channel set, so two never sign with the
same channel sequence numbers (AD-17, task 0025). The process that holds the lease, a row named
`<network>:channels` in the settlement store, renews it every third of `LEASE_TTL_MS` (30 s by
default).

- A process without the lease starts anyway: `/verify` and `/supported` answer, and
  `/settle` answers `503 { "error": "no_lease" }` with `Retry-After: 5`. It tries to take the
  lease every third of the TTL and never exits.
- A renewal that fails, because the store errs or another process holds the lease, stops new
  settlements at once; calls already sent run on. So does reaching the expiry the process last
  wrote. A call let in before that sends nothing: the lease is checked again before and after its
  hash is stored, and the call ends with `settle_exact_stellar_lease_lost`. Logged as `lease_lost`
  with its `reason`, and `lease_acquired` when it holds it again; both counted in
  `lease_changes_total`.
- Every acquire gives the lease a new token, a renewal keeps it, and a hash is stored only under
  the lease's current token (task 0071). So a process that froze past its TTL (a VM pause, a long
  GC) while another took over stores nothing and sends nothing once it wakes: its call ends with
  `settle_exact_stellar_lease_lost`. The process's own expiry usually stops the call first, with
  no line for that call; `settlement_lease_fenced` and `settlement_lease_fenced_total` show only
  a call the store refused. `settlement_outcomes_total` counts every `…_lease_lost`. What it had
  already sent still finishes, by itself or by the new holder's reconciliation. An envelope stored
  and checked before the freeze can still go out after a takeover, one per call in flight, and
  the send loop has no lease check: it resends that envelope until its bound, at most the
  `MAX_VALIDITY_LEDGERS` cap (about 6.5 minutes by default). Every resend has the same hash, so
  it lands at most once. At worst the new holder gets a `txBadSeq` on that channel and rebuilds,
  and reconciliation finishes the record.
- A renewal never waits on a hash being stored; a takeover or a release does, for that one write
  (the lease row is locked `FOR KEY SHARE`, and `token` is unique).
- While a deploy replaces a release from before task 0071, a takeover by the old process keeps
  the token, so it doesn't fence the new one's earlier calls, and the old process doesn't reopen
  a `…_lease_lost` record: a repeat that reaches it gets that answer again, without `extra`. Wait
  for the deploy to finish and repeat the same payment then.
- A process that dies keeps the lease until its TTL ends; another one takes it 5 s later, a
  margin for a holder whose clock lags. One that stops cleanly gives it up after its drain, so the
  next one takes it at its next attempt.

## `/health`

- `GET /health` is liveness: 200 while the server is up, whatever the lease or the store. The
  container healthcheck calls it (ADR 0011).
- Its body is `{ "ready": …, "signer": …, "listed": … }`. `ready`: the process holds the lease and
  isn't shutting down, so `/settle` serves. `listed`: a sweep has listed the open settlement records
  (0019). A deploy waits for both and rolls back without them. `signer`: `unchecked`, `ok` or
  `failed`, from the check after start and each signature since (0036); only a deploy waits for it.
- The process starts only on a schema with every migration it knows applied, and names the
  missing ones otherwise; a schema ahead of the code passes, so a rollback starts.

## Shutdown

On SIGTERM (a deploy: Docker sends it, then SIGKILL after 180 s) the process drains before it
exits:

1. `/settle` answers `503 { "error": "shutting_down" }` with `Retry-After: 5`; the server keeps
   listening, so a client gets that answer instead of a refused connection.
2. Every call that has signed nothing yet, whether waiting for a channel, prepared ahead or reading
   a sequence, ends at once with `settle_exact_stellar_shutting_down`, and its record closes
   `rejected`. Its client repeats the same payment while `extra.retryable` says so ("Nothing
   sent", below), and the repeat reaches the next process.
3. Calls already sent run on until they are final or recorded `pending`, at most their ledger
   bound (the payer's auth expiry) at the pool's estimate of 6 s a ledger, plus 30 s: about
   66 × 6 + 30 = 426 s by default, 750 s at a cap of 120. The process keeps renewing the lease
   meanwhile, and the drain ends at 150 s (below).
   Past the 150 s deadline the next process's reconciliation finishes them (0073). No new
   reconciliation sweep starts, and one under way is waited for.
4. Then nothing can send, so the lease is given up (`shutdown_drained`, `lease_released`) and the
   next process takes it at its next attempt. A sweep under way doesn't hold it up, as sweeps need
   no lease.
5. The server closes. Requests still open get 15 s, then their connections are cut, so a stalled
   client can't hold the process; then it waits for a sweep under way and exits.

A second SIGTERM or Ctrl-C joins the drain under way. A failed shutdown is logged as
`shutdown_failed` and exits with code 1.

If the drain isn't done after 150 s, open connections are cut and the lease is left to run out
(`shutdown_deadline`), and the process exits. The lease runs from its last renewal, so another
process can send on the channels about 25 s later (the TTL less up to a third of it, plus the
5 s margin), while a transaction can stay valid until its payer's auth expires (66 ledgers by default, about 5.5 minutes; at most 120, about 10 minutes,
since 0073). Until it lands or expires, the new process's sends on its channel may fail with
`txBadSeq` and rebuild; it can't be charged twice, and the new process's reconciliation finishes
its record. Fencing (0071) stops the old process from sending anything new after the takeover,
not what it had already sent. Accepted for testnet; before pubnet the new process leaves such a
channel out until its record ends (0090).

## `/verify` answers

`/verify` passes on upstream's `invalid_exact_stellar_*` reasons, plus the checks of its own.

When no RPC URL gives a verdict, `/verify` answers `503 {"error":"rpc_unavailable"}` with
`Retry-After: 5`, logged as `verify_rpc_unavailable`: upstream's call passed its 10 s or answered
its own `unexpected_verify_error` on every `RPC_URLS` entry, or the facilitator's own ledger read
failed on every URL. The payment wasn't judged, so the same request may be sent again.

A refusal of a payment whose payload names a payer and nonce is recorded (task 0086), so the same
payment never settles through us once it would pass: fees drop, the payer tops up or adds a
trustline. Its `invalidMessage` starts with what to do: `this payment will not settle here, but
its auth entry may still land in ledger N: sign a new payment once that ledger has closed`, and
`extra.expirationLedger` is N. The same payment sent again gets the recorded answer without the
checks. A payload whose auth entry expires more than 720 ledgers (about an hour) after the latest
ledger isn't recorded (task 0156): its expiration comes from the payload alone, before any
signature check, and the record is kept until that ledger. Its refusal starts with `this payment may still
settle until ledger N: sign a new payment once that ledger has closed`, logged as
`settlement_refusal_unrecorded`. When the latest ledger can't be read within 1 s, the refusal is
recorded. `/settle`'s check before the claim does the same: past the 720 ledgers nothing is
recorded, and the answer carries the usual `the auth entry may still land in ledger N: sign a new
payment once that ledger has closed`. While a settlement of the same payment is under way, a refusal starts with `a settlement
of this payment is under way: send this payment to /settle for its outcome before signing a new
one`. When the settlement store doesn't answer the lookup within 2 s, `/verify` runs the checks as
usual, logged as `verify_store_lookup_failed`. When it doesn't record a refusal within 2 s,
`/verify` answers `503 {"error":"store_unavailable"}` with `Retry-After: 5`, logged as
`verify_store_unavailable`: a refusal it couldn't record would invite a second signature, so send
the same request again. A breaker's refusal (below) isn't recorded.

While a breaker is open (task 0024, "Breakers" above), a payment every other check accepted gets
`/settle`'s reason early, so a seller doesn't serve what `/settle` would refuse. `invalidMessage`
says which breaker, with no address, amount or reset time:

| `invalidReason`                            | meaning                                            | what to do                                   |
| ------------------------------------------ | -------------------------------------------------- | -------------------------------------------- |
| `settle_exact_stellar_breaker_open_payer`  | the payer's settlements failed on chain too often  | the buyer waits, or pays in another asset    |
| `settle_exact_stellar_breaker_open_pay_to` | settlements to `payTo` failed on chain too often   | wait, and check what fails with the operator |
| `settle_exact_stellar_breaker_open_asset`  | this token's settlements failed on chain too often | offer another asset                          |

After upstream's `invalid_exact_stellar_payload_simulation_failed` it reads the payer's nonce,
then simulates once more, to name the causes upstream drops:

| `invalidReason`                                          | meaning                                                                     | what to do                                             |
| -------------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------ |
| `invalid_exact_stellar_payload_nonce_consumed_elsewhere` | another transaction already used the payment's nonce (task 0141)            | refuse; the buyer checks the chain before paying again |
| `invalid_exact_stellar_payto_trustline_missing`          | `payTo` holds no trustline to the classic asset, or the account is unfunded | the seller funds the account and adds it               |
| `invalid_exact_stellar_payer_trustline_missing`          | the payer holds no trustline to the classic asset                           | the payer makes sure the account exists and adds it    |

For the two trustline reasons, `invalidMessage` names the account, the asset and the ledger the simulation saw, and the `verified`
and `settled` logs carry it as `message`. The token must be a Stellar Asset Contract: any
contract can emit the same error, and only a SAC's means a trustline. A SAC stops at its first
failure, the payer's side first, so the payer's message adds that `payTo` wasn't checked: a seller
missing one too shows up on the next try. The refusal is recorded (task 0086; past 720 ledgers ahead
only answered, task 0156), so once the trustline is there, sign a new payment after the refused one's `extra.expirationLedger`. `/settle`'s check before the claim gives the same three reasons; a
trustline removed after it answers `settle_exact_stellar_simulation_failed` from the pool.

The nonce is used when its entry exists on chain: the host keeps it until the auth entry expires.
Another transaction then consumed it: the same signed entry submitted by whoever held the payment,
which paid the seller, or a second entry the payer signed under the same nonce, which did not. The
chain tells which, so the answer gives no advice to sign a new payment. The read has the RPC's
own timeout and fails over to the next RPC URL; one that still fails is logged as
`nonce_lookup_failed`, and the trustline lookup follows.

Every other failure keeps upstream's reason. So does a lookup that fails or takes over 3 s, logged
as `trustline_lookup_failed`, a muxed `payTo`, because the error names its G-address, and a payload
without exactly one auth entry of the payer's, which gets no lookup: it is free to send, and the
lookup costs RPC calls.

Upstream's client simulates before it signs, so its users get the same `Error(Contract, #13)` from
the client and never reach `/verify`. These answers are for a client that builds its own payload,
and for a trustline removed after signing.

After upstream's `invalid_exact_stellar_payload_fee_exceeds_maximum` for a payment whose
transaction lists no archived entries ("Restoring archived entries" below), it reads whether
`payTo` holds a balance of the token, when the token is a Stellar Asset Contract and `payTo` a
contract (`C…`) (task 0107):

| `invalidReason`                                | meaning                                                                                                        | what to do                                                                                      |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `invalid_exact_stellar_pay_to_balance_missing` | `payTo` has no balance of this token yet, and the payment that creates it costs more than the facilitator pays | the seller sends `payTo` a first amount of the token from its own account; the buyer pays again |

The new balance's rent is what puts the fee over the ceiling, and the facilitator doesn't pay it
([ADR 0007](../../docs/adr/0007-fee-abuse-containment.md)'s amendment of 2026-11-23). On pubnet a
USDC payment to a fresh C-address balance has a fee of about 443,000 stroops and is charged about
382,000, against the 250,000 ceiling; on testnet the first XLM payment to a fresh contract had a fee of 128,027
(2026-11-24; USDC wasn't measured there), under it, so only a lower `MAX_FEE_STROOPS` shows the
refusal there. `invalidMessage` names no account or amount: the
fee upstream measured is in the `verified` and `settled` lines' `upstreamMessage`, not in
`message`. An account (`G…`) holds a SAC's token in its trustline, or XLM in itself, so a
G-address `payTo` never gets this reason, and another token keeps upstream's, since its balance's
key isn't known. Only this path reads the entry, within 3 s, so no other `/verify` costs the call;
a read that fails or takes longer keeps upstream's reason, and is logged as
`pay_to_balance_read_failed` (warn) with the network, the token and `payTo`. The token's kind is
read first: a read of it that fails takes the token for one other than a SAC, which keeps
upstream's reason too, and is logged as `asset_kind_read_failed` (warn), at most once per token in
15 minutes; a later failure in that window leaves only the `verified` line, which names the token
as `asset`. One that hangs gives `pay_to_balance_read_failed` at 3 s, whose error names both reads,
and the kind's line at 5 s; within the kind's 15 minutes only the first. `/settle`'s check before the claim
gives the same reason. The refusal is recorded like the others (task 0086), so once the balance
exists the buyer signs a new payment, after the refused one's `extra.expirationLedger`. Tried on
testnet on 2026-11-24 with a local facilitator at `MAX_FEE_STROOPS=100000`: the refusal, one
transfer from the seller's own account that created the balance, then a payment that settled
(`test/live/pay-to-balance-missing.ts`, its results in `test/live/results/`).

### `upto` (task 0015, in progress)

`GET /supported` lists `upto` while `UPTO_VERIFY` is on, and only then: `areFeesSponsored: true`, and
the fee account as `receiverAuthorizer`, which a seller puts in its offer for facilitator-delegated
mode. The deployed testnet facilitator takes the switch from the server's `.env`
([Turning `upto` on](../../docs/runbook.md#turning-upto-on)).

With `UPTO_VERIFY=true` (testnet only, `false` by default), `/verify` judges an `upto` payment by the
spec's rules, answering its `invalid_upto_stellar_*` reasons: the protocol fields, the client's one
auth entry and its tree against the canonical UptoProxy, a `G…` client's signature against its
account's signers and medium threshold (one more ledger read), the time bounds
read from the latest ledger and the network's ledger close time, with 12 ledgers' margin on the
allowance's window, the facilitator's own accounts, and the nonce on chain. Last comes the
simulation of `settle_upto` at the maximum (spec §6), straight on the RPC, never signed or sent:

- **Facilitator-delegated:** enforcing, the draft sourced from the fee account, whose authorization
  is a source-account entry. The host checks the client's signature, a `C…` client's
  `__check_auth` included, and its nonce, while nothing the facilitator signs leaves it, so ADR
  0017's "sign after the claim" holds. Without the fee account's signature on the transaction the
  draft can't land (testnet, 2026-12-14).
- **Self-managed, a `G…` seller:** the same, the draft sourced from the seller's own account with
  its source-account entry. The seller signs nothing at `/verify`, and a `C…` client's
  `__check_auth` runs as in delegated mode (testnet, 2026-12-14).
- **Self-managed, a `C…` seller** (task 0146): a contract can't be a transaction's source, so
  recording with no auth entries (the RPC refuses recording with any), sourced from the fee
  account. The two recorded trees must be the client's signed one and the seller's `settle_upto`
  call. Recording never runs a `C…` client's `__check_auth`, so a `C…` client paying a `C…` seller
  is refused with `simulation_failed`.
- **Both:** only SAC tokens; any other gets `unexpected_balance_change`. The simulated writes may
  be only `from`'s and `payTo`'s balances by the maximum, the `(from, proxy)` allowance, the nonce
  entries of `from` and the receiver authorizer, and TTLs. A `C…` wallet whose `__check_auth`
  writes its own storage (a spend counter, say) is refused for now; 0146 decides more.
- **The fee:** against `UPTO_MAX_FEE_STROOPS` (500,000 by default; while `UPTO_VERIFY` is on, at
  least `MAX_FEE_STROOPS`), on every enforcing simulation. Recording overestimates the resource fee
  (624,875 stroops against 22,895 for one call), so a `C…` seller's payment's fee waits for
  `/settle`'s enforcing simulation.

`/settle` settles a **self-managed** `upto` payment (task 0015, slice 3) through the same claim,
record, budget, lease and hooks as `exact`. `requirements.amount` is now the actual charge, and the
seller adds `payload.receiverAuthorization`, its signed entry for exactly that call:

- **The checks again,** against the maximum the client signed, read from its entry: the actual
  amount must be from 0 to it (`invalid_upto_stellar_payload_settlement_exceeds_amount`), and the
  seller's entry must be one address entry of `extra.receiverAuthorizer` for exactly `settle_upto`
  with the actual amount, no sub-invocations, expiring no later than the client's allowance and at
  least 2 ledgers after the latest, the pool's floor
  (`invalid_upto_stellar_payload_receiver_authorization`). The payment's deadline must be at least
  2 ledgers' seconds away (`invalid_upto_stellar_payload_expired`): sent closer, it would land after
  it and fail on chain with the fee paid. `/verify` asks the same of the deadline, since the client
  picks it: a payment `/settle` must refuse is never served.
- **One enforcing simulation at the actual amount** with both signed entries, sourced from the fee
  account, before the claim: it checks both signatures (a `C…` client's and a `C…` seller's too),
  both nonces, writes of `from` −actual and `payTo` +actual with the allowance keeping the maximum
  less the actual amount, and `UPTO_MAX_FEE_STROOPS`. The maximum isn't simulated again, so a
  client whose balance still covers the actual charge settles. With a `G…` client, whose signature
  and nonce were checked just before, a host auth error is the seller's entry:
  `invalid_upto_stellar_payload_receiver_authorization`.
- **A refusal before the claim writes no record** under the client's nonce: the seller's corrected
  call is checked again, and can settle the same entry until its allowance expires.
- **One payment is the client's entry and the actual amount.** The record's fingerprint leaves out
  the seller's entry, so a seller that signs its entry again repeats the same payment: a success is
  answered `…_already_settled`, and a record closed with nothing sent reopens. Its validity is the
  client's entry's. Another amount under the same entry is
  `invalid_upto_stellar_payload_nonce_used`. `upto`'s records have their own key,
  `network:upto:payer:nonce`, so an `exact` payload carrying the client's nonce, signed or not,
  can't close an `upto` payment.
- **Any ending with nothing sent reopens,** not only `exact`'s "nothing sent" ones: a spend budget,
  a breaker, the quota, the fee ceiling, a record write, the pool's simulation (the client moved its
  funds out, then back) and an error of ours too. The seller has served by then, and the client's
  entry stays valid until its allowance ends, so the repeat runs the checks and the simulation again
  and settles once the cause is gone. A nonce another transaction used never reopens.
- **The pool** submits `settle_upto` with both entries unchanged, under `UPTO_MAX_FEE_STROOPS` in
  place of `MAX_FEE_STROOPS`, and checks its own simulation the same way. The transaction is bounded
  by the earlier of the two entries' expiries, capped at the latest ledger plus
  `MAX_VALIDITY_LEDGERS` as for `exact` (ADR 0017), and by the payment's deadline as its time
  bound, so one that would land late is dropped without a fee; the wait for a channel stops there
  too. `beforeSubmit` gets the actual amount and `upto`'s ceiling. The
  success answer carries `amount`. The pool's refusals about the payment take `upto`'s names: its
  simulation's `invalid_upto_stellar_payload_unexpected_balance_change`, `…_simulation_failed` and
  `…_fee_exceeds_maximum`, and `settle_upto_stellar_signature_expiration_too_soon` when the bound
  came too close while the call waited for a channel, also when the pool's simulation failed
  because the seller's entry had expired by then. Nothing new was sent then, so it reopens: the
  seller signs its entry again with a later expiry and repeats the payment. The reasons about the
  facilitator itself (timeouts, channels, signing, the lease, the spend lane, the transaction's
  result) are `exact`'s, shared by both schemes.
- **A zero amount** is recorded as settled and sends nothing, with no `beforeSubmit`: the answer is
  a success with `transaction: ""` and `amount: "0"`. The same entry can't settle again here, but
  on chain the client's nonce stays unused until its entry expires, so another facilitator could
  still settle it with a new authorization from the seller. A record whose write fails answers
  `settle_exact_stellar_record_write_failed` with "repeat the same payment": the claim has no
  hash, so it reopens, but only once the first call's budget has ended: a repeat before then waits
  for that call, and the first repeat after it answers `settle_exact_stellar_timeout` as it ends the
  claim. The next one settles.
- **`/verify` reads the record too:** a payment `/settle` has a record of, settled at 0 or any
  amount, or still settling, answers `invalid_upto_stellar_payload_nonce_used` there, so the same
  payload isn't served twice while its nonce is unused on chain. The store not answering is a 503.

A **facilitator-delegated** payment (`extra.receiverAuthorizer` is the fee account, task 0015
slice 4) settles the same way, with three differences:

- **Only the payTo's owner sets the amount** (ADR 0018). Here the facilitator signs the receiver
  authorization itself, so the chain proves nothing about who chose the amount. The owner of
  `/settle`'s API key must be linked to the offer's `payTo`: by the seller's own proof on any
  network ("Linking a payTo" below), or on testnet also by the operator's `keys link` above. Anyone else, the
  client with its own key included, is refused `settle_upto_stellar_caller_not_payto_owner` before
  the record lookup, and nothing is recorded, so the seller's own call settles after it. `/verify`
  refuses an offer whose `payTo` has no link that counts here (none, or an
  operator's link off testnet) with `invalid_upto_stellar_payto_not_linked`, so a seller can't
  serve a payment it could never settle: link first, then serve. A link store that doesn't answer
  is a 503.
- **No `receiverAuthorization` in the payload**: one that is there is refused
  (`invalid_upto_stellar_payload_receiver_authorization`). The checks' simulation is `/verify`'s,
  enforcing from the fee account with a source-account entry, at the actual amount.
- **The fee account signs its own entry after the claim and `beforeSubmit`** (ADR 0017), through
  the signer's `signAuthEntry`, which refuses any entry but the current fee account's
  `settle_upto` on the canonical UptoProxy, given to the signer at startup, with no
  sub-invocations, the client's signed terms as its arguments at an actual amount from 0 to the
  maximum, expiring no later than the client's. The entry and the transaction share one bound, `min(client's expiry, latest +
MAX_VALIDITY_LEDGERS)` from a fresh ledger read. A signer failure is
  `settle_exact_stellar_transaction_signing_failed`. An entry the signer refuses is
  `settle_upto_stellar_receiver_entry_refused`, final: only a bug of ours or an attack builds one, so
  it doesn't reopen and counts in `upto_receiver_entry_refused_total`. A bound with fewer than 2
  ledgers left
  `settle_upto_stellar_signature_expiration_too_soon`; nothing was sent for either, so the same
  payment reopens. A zero amount signs nothing.

**An envelope that missed its bound reopens** (ADR 0017 decision 5), in both modes: an `upto`
record that ended `expired` (`settle_exact_stellar_transaction_expired`), or with a reason that
reopens, reopens on the same payment once every attempt it sent is `dead`, keeping the old hashes.
A hash alone doesn't stop it, as it does for `exact`: once no envelope can land, the client's nonce
decides, read before the reopen and checked again on chain, so the payment can't settle twice. The answer says to repeat the same payment while the client's entry is valid
(`extra.retryable`); self-managed, it asks the seller to sign its entry again with a later expiry
first, since the bound may have been the seller's own expiry, and a new seller entry is the same
payment. The checks run first, and their strict read of the client's nonce refuses
the reopen if another transaction used it. Reconcile gives a reopened `claimed` record the same
grace as a new claim, so a sweep doesn't end it while the call signs.

Not yet: only the current fee account is signed for, so the fee account must not be rotated while
delegated `upto` runs (decision 6 waits for task 0212, slice 4 decision 9). `upto` settlements stay out of the
catalog (0200). A listing still holds every offer of the
seller's own 402, `upto` ones included, whether the seed or an `exact` payment's check read it,
and `scheme=upto` finds those. With the flag off, every `upto` payment is refused with
`unsupported_scheme` before anything is recorded.

## `/settle` answers

Every outcome is a 200 with an x402 `SettleResponse`. A 400 is a malformed request. A 503 comes
from a process without the channel lease (`no_lease`) or one shutting down (`shutting_down`):
nothing was read or settled, so repeat the same request after `Retry-After`. A call that a
shutdown reaches after it started settling gets the 200 `settle_exact_stellar_shutting_down`
below instead: with no `transaction`, nothing was sent, so repeat the same payment, which the
next process settles (see "Nothing sent" below). A 500 is an error of ours, such as the
store failing: repeat the same request. Never sign a new payment because of a 500, since the first
one may still be settling.

`success: true` is answered once per payment: an earlier call got it, whoever made that call.
Every later call with the same payment gets `settle_exact_stellar_already_settled`, so one payment
unlocks one response.

| `errorReason`                                        | `transaction`           | Meaning                                                                                                                                                                                          | What to do                                                                                                |
| ---------------------------------------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------- |
| `settlement_pending`                                 | the hash, or empty      | sent, not final yet; empty: not signed yet, or the store couldn't say                                                                                                                            | repeat the same request (see below), or look the hash up                                                  |
| `settle_exact_stellar_already_settled`               | the hash                | settled; an earlier call already got this payment's success                                                                                                                                      | don't serve again for this payment                                                                        |
| `settle_exact_stellar_nonce_already_used`            | the stored hash, if any | this payer's nonce is already used by another payment, in whatever state                                                                                                                         | refuse: the payment isn't for this request                                                                |
| `settle_exact_stellar_nonce_consumed_elsewhere`      | ours, if it landed      | another transaction used the payer's nonce first: ours failed on chain, or the pool's simulation did                                                                                             | refuse; the buyer checks the chain before paying again (see below)                                        |
| `settle_exact_stellar_timeout`                       | —                       | the settle budget ran out before anything was signed; nothing was or will be                                                                                                                     | repeat the same payment while `extra.retryable` (see below)                                               |
| `settle_exact_stellar_payer_busy`                    | —                       | another payment from this payer in this asset is settling; nothing was recorded for this one                                                                                                     | send the same payment again                                                                               |
| `settle_exact_stellar_interrupted`                   | —                       | the facilitator restarted before anything was signed; nothing was or will be                                                                                                                     | repeat the same payment while `extra.retryable` (see below)                                               |
| `settle_exact_stellar_shutting_down`                 | an earlier hash, if any | the facilitator was stopping; nothing was applied, and nothing more will be sent                                                                                                                 | repeat the same payment while `extra.retryable` (see below)                                               |
| `settle_exact_stellar_rpc_unavailable`               | an earlier hash, if any | no RPC endpoint answered (refused, failed or timed out); in the checks, a timeout only                                                                                                           | repeat the same payment while `extra.retryable` (see below)                                               |
| `settle_exact_stellar_no_channel_in_time`            | —                       | every channel was busy until the deadline                                                                                                                                                        | repeat the same payment while `extra.retryable` (see below)                                               |
| `settle_exact_stellar_no_channels`                   | —                       | every channel is out of the pool                                                                                                                                                                 | repeat the same payment while `extra.retryable` (see below)                                               |
| `settle_exact_stellar_lease_lost`                    | an earlier hash, if any | this process lost the channel lease before it sent; another process holds it, or none does                                                                                                       | repeat the same payment while `extra.retryable` (see below)                                               |
| `settle_exact_stellar_transaction_signing_failed`    | an earlier hash, if any | the facilitator's key couldn't sign the transaction (OpenBao down, sealed or refusing)                                                                                                           | repeat the same payment while `extra.retryable` (see below)                                               |
| `settle_exact_stellar_fee_bump_signing_failed`       | an earlier hash, if any | the facilitator's key couldn't sign the fee bump                                                                                                                                                 | repeat the same payment while `extra.retryable` (see below)                                               |
| `settle_exact_stellar_fee_exceeds_maximum`           | an earlier hash, if any | the network fee rose above the facilitator's ceiling                                                                                                                                             | after `extra.expirationLedger` (see below), sign a new payment                                            |
| `settle_exact_stellar_signature_expiration_too_soon` | an earlier hash, if any | the auth expires before the pool could land it                                                                                                                                                   | sign a new payment with a longer `maxTimeoutSeconds`, as below                                            |
| `settle_upto_stellar_signature_expiration_too_soon`  | an earlier hash, if any | `upto`: the transaction's bound came within 2 ledgers while the call waited; nothing new was sent                                                                                                | repeat while `extra.retryable`; self-managed, the seller first signs its entry again, later expiry        |
| `settle_upto_stellar_caller_not_payto_owner`         | —                       | `upto`, facilitator-delegated: the key's owner isn't linked to the offer's `payTo` (on pubnet, a link nobody proved doesn't count); nothing was recorded                                         | the payTo's owner settles with its own key                                                                |
| `settle_upto_stellar_receiver_entry_refused`         | —                       | `upto`, facilitator-delegated: the fee account's signer refused its entry's shape, a bug of ours or an attack; nothing was sent, and it never reopens                                            | sign a new payment; report it, as `upto_receiver_entry_refused_total` counts it                           |
| `settle_exact_stellar_simulation_failed`             | an earlier hash, if any | the settlement's simulation failed, e.g. the payer's balance                                                                                                                                     | check the payer, then sign a new payment as below                                                         |
| `settle_exact_stellar_unexpected_balance_changes`    | an earlier hash, if any | the transaction moves something other than the one payment                                                                                                                                       | refuse: the payment is malformed; any corrected one as below                                              |
| `settle_exact_stellar_payer_not_authorized`          | an earlier hash, if any | the payment's auth was never used by the token: its `transfer` doesn't require the payer's signature                                                                                             | sign a new payment in another asset, as below                                                             |
| `settle_exact_stellar_record_write_failed`           | an earlier hash, if any | a new envelope wasn't sent: its hash couldn't be stored, or the budget ran out; `upto`: also a zero amount whose record wasn't written                                                           | sign a new payment after `extra.expirationLedger` (see below); `upto`: repeat while `extra.retryable`     |
| `settle_exact_stellar_spend_limit_payer`             | —                       | this payer used its fee budget for the window                                                                                                                                                    | the buyer waits, then signs a new payment as below                                                        |
| `settle_exact_stellar_spend_limit_pay_to`            | —                       | fees of payments to this `payTo`, whoever paid, filled its budget                                                                                                                                | wait, or ask the operator for a higher limit; a new payment as below                                      |
| `settle_exact_stellar_spend_limit_asset`             | —                       | this asset used its fee budget for the window                                                                                                                                                    | sign a new payment in another asset, as below                                                             |
| `settle_exact_stellar_spend_limit_other`             | —                       | all tokens but the known ones used their shared fee budget                                                                                                                                       | sign a new payment in a known asset (USDC), as below                                                      |
| `settle_exact_stellar_spend_limit_global`            | —                       | the facilitator used its fee budget for the window                                                                                                                                               | wait, or use another facilitator; a new payment as below                                                  |
| `settle_exact_stellar_quota_exhausted`               | —                       | your account used its plan's payments this month; `extra.resetsAt` is when it resets                                                                                                             | from `extra.resetsAt`, or once the operator raises your plan, a new payment as below                      |
| `settle_exact_stellar_spend_limit_account`           | —                       | your account's fees used its plan's fee budget for the last 24 h                                                                                                                                 | wait for the 24 h to roll; a new payment as below                                                         |
| `settle_exact_stellar_spend_limit_free`              | —                       | the free plan's accounts together used their shared fee budget for the last 24 h                                                                                                                 | wait, or ask the operator for a higher plan; a new payment as below                                       |
| `settle_exact_stellar_breaker_open_payer`            | —                       | this payer's settlements failed on chain too often                                                                                                                                               | the buyer waits, then signs a new payment as below                                                        |
| `settle_exact_stellar_breaker_open_pay_to`           | —                       | settlements to this `payTo` failed on chain too often                                                                                                                                            | wait, and check what fails with the operator                                                              |
| `settle_exact_stellar_breaker_open_asset`            | —                       | this token's settlements failed on chain too often                                                                                                                                               | sign a new payment in another asset, as below                                                             |
| `settle_exact_stellar_spend_store_unavailable`       | —                       | the spend store didn't answer in time; nothing was sent                                                                                                                                          | repeat the same payment while `extra.retryable` (see below)                                               |
| `settle_exact_stellar_facilitator_underfunded`       | —                       | the facilitator's fee account is below its floor, or its balance couldn't be read for minutes                                                                                                    | repeat the same payment later, while `extra.retryable` (see below); the operator tops it up               |
| `settle_exact_stellar_refused`                       | —                       | the spend check failed with an error of ours                                                                                                                                                     | sign a new payment as below, and tell us                                                                  |
| `settle_exact_stellar_transaction_failed`            | the hash                | included in a ledger, but failed                                                                                                                                                                 | sign a new payment after `extra.expirationLedger` (see below)                                             |
| `settle_exact_stellar_transaction_submission_failed` | the hash                | refused by the network before inclusion                                                                                                                                                          | sign a new payment after `extra.expirationLedger` (see below)                                             |
| `settle_exact_stellar_transaction_expired`           | the hash                | not included before its ledger bound, the payer's auth expiry; before 0073, its 60 s time bound; `upto`: the earlier entry's expiry, capped at `MAX_VALIDITY_LEDGERS`, or the payment's deadline | `exact`: sign a new payment; `upto`: repeat while `extra.retryable` (self-managed: new seller entry)      |
| `invalid_exact_stellar_*`, `invalid_network`         | —                       | the `/verify` checks, rerun by `/settle`, refused the payment                                                                                                                                    | fix the problem; for `invalid_exact_stellar_payload_fee_exceeds_maximum`, see notes below                 |
| `invalid_upto_stellar_*`, before the claim           | —                       | `upto`: the checks refused the payment; nothing was recorded                                                                                                                                     | the seller's own entry or amount: fix it and repeat; `…_expired` or the client's signature: a new payment |
| `invalid_upto_stellar_payload_nonce_used`            | the stored hash, if any | `upto`: this entry already settled here, at another amount, or its nonce is used on chain                                                                                                        | don't settle it again: the payment is spent                                                               |
| `invalid_upto_stellar_*`, after the claim            | an earlier hash, if any | `upto`: the pool's own simulation refused it (`…_unexpected_balance_change`, `…_simulation_failed`, `…_fee_exceeds_maximum`); nothing was sent                                                   | repeat the same payment while `extra.retryable`: see "`upto` after serving" below                         |
| `unsupported_scheme`                                 | —                       | `upto` while `UPTO_VERIFY` is off; nothing was recorded                                                                                                                                          | settle it elsewhere                                                                                       |
| `unexpected_settle_error`                            | an earlier hash, if any | an error of ours after the claim                                                                                                                                                                 | sign a new payment as below, and tell us                                                                  |

**`upto` after serving.** An `upto` seller settles after it served, so "sign a new payment" means
asking the client for one: the request served is unpaid. So for `upto` every answer with no
`transaction` reopens on a repeat of the same payment while `extra.retryable`, the spend, breaker,
quota and fee answers above too: the seller repeats once the cause is gone, until the client's
allowance or the payment's deadline ends. Only an envelope that was sent, a nonce another
transaction used, or the deadline (then `retryable` is `false`) end it. `/verify` before serving
is the seller's protection against the rest. A success answers `amount`, and for 0
`transaction: ""`.

"An earlier hash, if any": a refusal after a `txBadSeq` rebuild carries the last stored hash.
`transaction` is the last stored hash; it may never have reached the network.

A failure with no `transaction` sent nothing. `settlement_pending` and the "nothing sent" answers
below are worth repeating as they are. Any other failure gets the same answer again, so a retry
needs a new payment (a new nonce), but only once this one can't land ("Ended", below), except for:

- a refusal from the checks (`invalid_exact_stellar_*`, `invalid_network`) comes before the
  claim. For a payload that names a payer and nonce it is recorded as `refused` (task 0086): the
  same payment never settles here, even once it would pass, and gets the same answer again, with
  `extra.expirationLedger` and "sign a new payment once that ledger has closed", as for an ended
  payment. A nothing-sent record whose repeat the checks refuse turns `refused` too. A store that
  can't record the refusal is a 500: send the same payment again.
  `invalid_exact_stellar_payload_fee_exceeds_maximum` is our own fee estimate above our ceiling,
  not a fault in the payment. The default bid adds 2,000 stroops of it
  (1,000 per operation, counted twice), so rent is what usually puts it there, and waiting seldom helps. When the
  message names archived entries
  (`the payment's transaction lists N archived entries to restore: <LedgerKey XDR>, …`), restore
  them and sign a new payment once this one can't land ([below](#restoring-archived-entries)); one
  that names none may still touch archived state its transaction doesn't list. A payment that
  would create a C-address `payTo`'s balance of a SAC token gets
  `invalid_exact_stellar_pay_to_balance_missing` instead ("`/verify` answers", above).
  `invalid_exact_stellar_signature_expiration_too_far` comes from our three checks: the resource's
  `maxTimeoutSeconds` above 300 s at the default cap ("at most 300 is allowed", which stays
  refused, so the resource must ask for less), the auth's own expiry past the cap ("at most 66 are
  allowed": the client saw ledgers faster than 5 s), or past the last ledger the pool can bound.
  Upstream's own expiry check answers with it too, for one whose message names none of these,
  when our RPC is 3 or more ledgers behind the client's;
- `…_payer_busy` recorded nothing: one payer's payments in one asset settle one at a time, and
  this one waited for another until the budget ran out. Send the same payment again;
- a spend refusal the store couldn't record leaves the payment claimed, so a repeat after the
  budget gets `…_timeout` instead of the spend reason.

**Nothing sent** (task 0073). `…_timeout`, `…_interrupted`, `…_shutting_down`,
`…_rpc_unavailable`, `…_no_channel_in_time`, `…_no_channels`, `…_lease_lost` (task 0071),
the two `…_signing_failed` (task 0036), `…_spend_store_unavailable` and
`…_facilitator_underfunded` (task 0024) with no `transaction` mean nothing was sent, but the
payer's signed auth entry can still land until its expiration ledger, by
whoever holds the payment. Signing a new payment then could charge the payer twice, so these
answers carry `extra`:

- `retryable: true` and `expirationLedger`: repeat the same payment, as it is, while the latest
  ledger is at most `expirationLedger - 2` (the pool needs 2 ledgers left). The facilitator runs
  the `/verify` checks again and reopens the record, so the payment settles once; a different
  payment on the same nonce still gets `…_nonce_already_used`. A payment that no longer passes
  the checks (a balance spent meanwhile) gets their refusal, after this same advice, and the record
  stays as it was, so a later repeat may still settle it (task 0082). A
  `…_timeout` given during the checks, before anything was claimed, is repeated the same way.
- `retryable: true` when the facilitator couldn't read the latest ledger: repeating the same
  payment is always safe, but stop once the network is past `expirationLedger`, then sign a new
  payment.
- `retryable: false` with 1 ledger left: too late for the facilitator, but the auth entry is
  valid in its expiration ledger, so whoever holds the payment may still land it. Wait until
  that ledger has closed, then sign a new payment.
- `retryable: false` once the expiration ledger has closed: sign a new payment.

For `exact`, the same answer with a `transaction` (an earlier hash) is never reopened: see "Ended"
below. An `upto` one reopens once every attempt it sent is `dead`, with the advice above ("An
envelope that missed its bound reopens"). Each
reopen is logged as `settlement_reopened` with the earlier reason and counted in
`settlement_reopened_total` by that `reason`; the record's `reopened` column counts them. While a
deploy replaces a release from before task 0073, the old process answers these reasons without
`extra`, as "sign a new payment" (and one from before task 0071 doesn't reopen `…_lease_lost`).
That answer holds: a record it claimed, before or during the deploy, has `reopened` -1 and never
reopens, and this release answers it the same way, without `extra`. A rollback to a release
before 0073 takes the "repeat it" promise back: it answers a repeat from the record, as "sign a
new payment", and doesn't reopen it.

`…_lease_lost` with a `transaction` means the record has that hash, so it doesn't reopen. Either
the lease was found lost right after the hash was stored, and that envelope was never sent, or an
envelope was sent and refused with `txBadSeq` and the lease went before its rebuild.

**Ended** (task 0082). Every other answer that ended a payment says when a new signature is safe:
the refusals after the claim, `…_transaction_failed`, `…_transaction_submission_failed` and, for
`exact`, a "nothing sent" reason with a `transaction`. The payer's auth entry can still land in a new envelope until its expiration ledger, by whoever holds the payment: a failed
or refused transaction doesn't use its nonce. So these answers carry `extra.retryable: false` and
`extra.expirationLedger`, and `errorMessage` names that ledger:

- until the expiration ledger has closed, or when the latest ledger couldn't be read: don't sign a
  new payment yet, it could charge the payer twice;
- once it has closed: sign a new payment.

Both carry the same `extra`, so a client that doesn't read `errorMessage` signs again once the
network's latest ledger is at least `expirationLedger`. A repeat gets the same answer, worked out
from the ledger of that moment.

A record claimed before task 0073 answers every reason without `extra`, as "sign a new payment".
For an `exact` record claimed since, `…_transaction_expired` comes only after the expiry, so it says
nothing more. An `upto` one can come earlier, at the transaction's bound (`MAX_VALIDITY_LEDGERS`
or the payment's deadline), and reopens: it answers `retryable: true` with the advice to repeat. While a deploy replaces a release from before task 0082, and after a rollback to one, these
reasons are answered without `extra` too: the wait still holds, and the client reads the expiry from
the auth entry it signed.

A `pending` record is finished by reconciliation (task 0019): the pool's late result, or a sweep
that asks the network about each of the record's hashes. A hash the network doesn't know turns
`…_transaction_expired` only once its ledger bound, the payer's auth expiry, has passed (for a
hash signed before 0073, its 60 s time bound), so a repeat may get
`settlement_pending` for up to that long. A record expires only if no hash was stored since the
sweep read them: a rebuild in flight makes it wait for the next sweep. A sweep runs as the server
starts and then 10 s after each one ends, beside `/settle`, in every process, with or without the channel lease; a record the
RPC or the store couldn't check is simply tried by the next sweep. A claim with no hash is closed
as `…_interrupted` once its settle budget plus 5 s has passed.

The RPC keeps only a window of history (testnet's keeps 120960 ledgers, about 7 days; providers
differ). A record claimed before the oldest ledger it keeps can't be told from one that never
landed, so it stays open, is logged once as `settlement_history_gone` (counted in
`settlement_history_gone_total`) and is checked again every 5 minutes: check its hashes on a
block explorer or Horizon before acting on it, and its `innerHash` when the line has one, since
someone else's fee bump of it lands under another hash (task 0087). It can't land again past its
bound, so the sweep frees its payer's slot in that asset (task 0024): the payer's other payments
in that asset settle as usual, and the record stays open for the operator.

`settlement_rewrapped` (a warning, counted in `settlement_rewrapped_total` by `state`) reports a
payment that landed under another envelope than ours (task 0087): someone else's fee bump of our
inner transaction, at ten times our fee, or the inner transaction sent bare. It names the hash that
landed (`transaction`), ours, and `feeSource`, the account that paid. The record ends `success` or
`failed` under their hash, with fee 0 under their fee bump. The payer paid what they signed, so no
action is needed; many of them would mean someone is outbidding our fee bumps.

`settlement_nonce_consumed_elsewhere` (a warning, counted in
`settlement_nonce_consumed_elsewhere_total` with `window: "settle"`) reports a record that ended
`settle_exact_stellar_nonce_consumed_elsewhere` (task 0141), with our hash and `feeCharged`, the fee
our failed transaction cost, absent when nothing was sent. The code comes from the payer's nonce
entry on chain, not from the host's error: ours failed and wrote no nonce, so an entry means another
transaction used it. `/settle` and reconciliation read it the same way. Someone holding the payment, or watching
the network, submitted the payer's entry first, or the payer spent the nonce on a second entry. A
`success` is never answered for a transaction we didn't submit: one entry raced through two
facilitators to the same seller would be served twice. No action is needed for one; many of them
mean someone grieves our fees. The same counter with `window: "verify"` counts a refusal in `/verify` or in `/settle`'s re-check
before the claim, which records it `refused` (0086): there the other transaction landed before ours was sent,
so it cost no fee. It counts runs of the checks, not payments: each `/verify`, `/settle` retry and
reopen re-check that runs them on the same payload adds one, so a burst of retries is not a burst of
front-runs. A repeat of a payment the checks refused is answered from its `refused` record without
them and adds none. A repeat of a payment we settled ourselves finds a `success` record, so the
checks run and it counts each time.

`settlement_landed_after_expired` (counted in `settlement_landed_after_expired_total` by `state`)
reports a transaction found on chain after its record ended `expired`, with its hash and ledger. The
record stays `expired`. With `state` `success` the payer was told to sign a new payment for one that
landed: check the hash, and whether a second payment followed. With `failed` no money moved. It
fires only while a confirmation is still running: nothing reads an `expired` hash again, so a wrong
`expired` from `confirm()` or from a sweep with no confirmation running isn't reported, and a zero
doesn't prove there were none.

A success answered while the store was down is marked answered once the store is back. After a
restart the process can't know it answered one, so a repeat may get that payment's success a
second time, at most once; no money moves twice.

### Restoring archived entries

A payment that touches archived state (the token's instance or code, a non-SAC balance, a
C-account's SAC balance) restores it and pays the restore rent, which the facilitator won't pay
above its fee ceiling (task 0066). The refusal's message names the entries as base64 `LedgerKey`
XDR, at most four (`and N more` after them); a key over 512 characters is shown as
`a key of N characters`, and the payment's own simulation gives it. The list is the one the
payment was built with, as the buyer's client put it in the transaction: the facilitator names
only persistent contract data and code from it, but doesn't check that they are archived or that
they are the token's. Check both before paying their rent, since otherwise you pay for entries
the buyer chose:

- whose: the key says it. For a data entry,
  `Address.fromScAddress(key.contractData.contract).toString()` must be the token's contract
  (`asset` in the requirements), which holds its instance and its balances; for a code entry,
  `key.contractCode.hash` must be the Wasm hash the token's instance names.
- archived: `server.getLedgerEntries(...keys)` returns each entry with its `liveUntilLedgerSeq`;
  one below the latest ledger (`server.getLatestLedger()`), or 0, is no longer live.

Any funded account can restore them, all in one transaction. The snippet is for testnet; on
pubnet use `Networks.PUBLIC` and a mainnet RPC URL:

```ts
import {
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  rpc,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";

const server = new rpc.Server("https://soroban-testnet.stellar.org");
const source = Keypair.fromSecret(process.env.SECRET!); // pays the restore
const keys = ["AAAABg…"].map((k) => xdr.LedgerKey.fromXDR(k, "base64")); // from the message

const restore = new TransactionBuilder(await server.getAccount(source.publicKey()), {
  fee: BASE_FEE,
  networkPassphrase: Networks.TESTNET,
})
  .addOperation(Operation.restoreFootprint({}))
  .setSorobanData(new SorobanDataBuilder().setReadWrite(keys).build())
  .setTimeout(60)
  .build();
const prepared = await server.prepareTransaction(restore); // adds the restore rent to the fee
prepared.sign(source);
const sent = await server.sendTransaction(prepared);
if (sent.status !== "PENDING") throw new Error(`restore not accepted: ${sent.status}`);
const result = await server.pollTransaction(sent.hash);
if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS) {
  throw new Error(`restore ${sent.hash}: ${result.status}`);
}
```

Then sign a new payment, not the same one again: its auth may have expired, and a new one is
built from a new simulation, so it lists only the entries still archived, if any. Ask for it
only once the refused payment can't land: the fee check simulates again, so after the restore
that payment can pass too, next to the new one (0086).

stellar-cli restores one entry per call, and takes the parts of a key rather than the
`LedgerKey`: an instance with `stellar contract restore --id <contract>`, code with
`--wasm-hash <hash>` (`key.contractCode.hash.toString()`), and a data entry with
`--id <contract> --key-xdr <ScVal>` (`key.contractData.key.toXDR("base64")`), where
`key = xdr.LedgerKey.fromXDR(k, "base64")` for a key `k` from the message.

## Linking a payTo

A seller links its payTo to its API key's owner by proving that it controls the payTo (ADR 0018
decision 4, task 0015 slice 5). The link is what lets the owner's key settle
facilitator-delegated `upto` payments to that payTo ("Facilitator-delegated" above). Each network
keeps its own links, so a seller links once per network. Both routes need an API key on both
networks: its owner is what gets linked. A body whose `network` is neither is refused with a 400
(`bad_request` or `invalid_network`) before any key is read, and counts under the caller's IP.

1. `POST /links/challenge` with `{"network": "stellar:pubnet", "payTo": "G…"}` answers
   `{"nonce", "challenge", "expiresAt"}`. `challenge` names the facilitator, the network, the
   payTo, the owner, the nonce and when it expires, five minutes later; when another owner holds
   the payTo, it says the link replaces that owner, without naming it. A new challenge for the
   same owner and payTo replaces the open one. `challenge` is a JSON string with line breaks:
   take it decoded (`curl … | jq -r .challenge`), not copied from the raw JSON, which holds a
   literal `\n`.
2. The payTo signs `challenge`, exactly as given, as a SEP-53 message, within its five minutes:
   - Stellar Lab's `/sign-message`, with the secret key or with Freighter through its extension
     tab; it gives the signature in base64;
   - `stellar message sign` (stellar CLI v25 or later), with a secret key or an identity;
   - the SDK: `Buffer.from(keypair.signMessage(challenge)).toString("base64")`. `signMessage`
     returns a `Uint8Array` from `@stellar/stellar-sdk` 17, whose own `toString` gives no base64.

   A Ledger signs messages only as a Ledger account in Freighter, with the Stellar app 6.0.0 or
   later; Lab's hardware tab and the CLI don't.

3. `POST /links/proof` with `{"network", "payTo", "nonce", "signature"}`, the signature in base64,
   answers `{"linked": true, "payTo", "owner", "moved"}`. The challenge is used up; `moved` says
   the link was taken from another owner, which a proof may do (ADR 0018 decision 5). A proof
   links only while the payTo still has the owner it had when the challenge was issued, so the
   text the payTo signed is right about whom it replaces; otherwise it answers 409
   `link_owner_changed` and links nothing.

The proof counts only from the payTo's master key, and only when its weight meets the account's
medium threshold. A payTo whose master key is retired, or below medium in a multisig, can't link
this way. On testnet the operator can link such a payTo with `keys link`; **on mainnet it can't
link at all**, so it can't take facilitator-delegated `upto` payments there: an operator's link
doesn't count on mainnet, and the `stellar.toml` proof (ADR 0018) is not built (slice 5 decision 4).
Neither can a contract payTo link on mainnet until a link verifier is deployed there (task 0038):
it gets `link_payto_not_supported`. Self-managed `upto` and `exact` need no link.

### A contract payTo

A contract (`C…`) payTo, such as a smart wallet, signs no message: it authorizes calls through its
own `__check_auth`. It proves through the link verifier (`contracts/link-verifier`, task 0015 slice
5 PR 2), a contract whose one function, `prove(payTo, challenge)`, requires the payTo's
authorization of the challenge. The facilitator only simulates that call and never sends it.

1. `POST /links/challenge` with a `C…` payTo answers `authEntry` too: the unsigned Soroban
   authorization entry for the verifier's `prove(challenge)`, in base64 XDR, with the payTo as its
   address, a nonce, and an expiry ledger well past the challenge's five minutes (360 ledgers,
   half an hour at today's 5 s a ledger), so the challenge always ends first. A wallet that
   decodes the entry can show the call, with the challenge's text as its one argument; see the
   warnings below for the wallets that can't.
2. The payTo's wallet signs that entry as it signs any authorization of a contract call: the
   call, the nonce and the expiry stay as issued, and only the signature is added. How the
   signature is made is the wallet's own rule (its `__check_auth`); a wallet's SDK or app usually
   does it from the entry's base64. With `@stellar/stellar-sdk`, for a wallet whose signature is
   one ed25519 signature of the payload:

   ```ts
   import { Networks, authorizeEntry, xdr } from "@stellar/stellar-sdk";

   const unsigned = xdr.SorobanAuthorizationEntry.fromXDR(authEntry, "base64"); // from step 1
   const signed = await authorizeEntry(
     unsigned,
     // `payload` is the hash the host checks. Return the signature in the shape this wallet's
     // `__check_auth` takes: here, the raw 64 bytes.
     async (_preimage, payload) => ({ signatureScVal: xdr.ScVal.scvBytes(keypair.sign(payload)) }),
     unsigned.credentials().address().signatureExpirationLedger(), // keep the expiry issued
     Networks.PUBLIC, // or Networks.TESTNET: the network of the challenge
   );
   const proofEntry = signed.toXDR("base64"); // step 3's `authEntry`
   ```

   A wallet may upgrade the entry's credentials to `AddressV2` (CAP-71) before it signs, as
   passkey-kit does; both formats are taken.

3. `POST /links/proof` with `{"network", "payTo", "nonce", "authEntry"}`, the signed entry in
   base64 XDR in place of `signature`. Its payTo and its call must be the ones issued, with no
   sub-invocations (else `link_auth_entry_invalid`); its nonce, expiry and signature are the
   host's to check. Then `prove(payTo, challenge)` with it is simulated, enforcing, from the fee
   account, so the payTo's own `__check_auth` checks the signature. A simulation that fails is
   `link_signature_invalid`. One that passes must have written the entry's nonce under the payTo,
   as the host does once `__check_auth` accepted it; a "success" without it is the RPC's fault,
   503 `rpc_unavailable`, and links nothing. The answer, the move and the 409 are as for a `G…`
   payTo, and the link records `c_verifier` as its proof.

What a contract payTo's proof does and doesn't cover:

- **Only the one entry is simulated.** A wallet whose `__check_auth` asks another address to
  authorize too (a co-signer's own entry, as an OpenZeppelin smart account with a delegated
  signer does) can't prove yet: its simulation fails, `link_signature_invalid` (task 0205). A
  wallet that needs only signatures inside its own entry (a passkey, several keys in one
  signature) proves.
- **Whatever the wallet accepts, links.** The facilitator knows no wallet's rules: a signature
  the payTo's `__check_auth` accepts for this call is the payTo's proof. A session key or a
  delegated signer that isn't limited to named contracts can therefore sign the entry, and move
  the link to another API key's owner, who then sets the amounts of the payTo's
  facilitator-delegated `upto` payments (the funds still go to the payTo). Limit such keys to
  the contracts they are for before linking, and unlink through the operator if one leaks.
- **A passkey shows no text.** A passkey signs the entry's hash, and the device shows nothing
  of the call. The challenge's text is seen only if the wallet's app decodes the entry and shows
  it, so link from a wallet app you trust, on the facilitator's own page or tool.
- **The RPC's answer is the proof.** A `G…` payTo's signature is checked in the facilitator's
  own process; a `C…` payTo's is checked by the RPC's simulation, and nothing lands on chain
  afterwards. The log names the endpoint that answered each proof (`endpoint`). The threat model
  ("A link from the RPC's word") says what that leaves open.

The verifier is immutable, one per network (`LINK_VERIFIER` in `src/links/c-proof.ts`;
`LINK_VERIFIER_CONTRACT_ID` overrides it). A network without one answers a contract payTo
`link_payto_not_supported`. Since it is only simulated, no transaction renews its TTL: the
facilitator reads it at start and daily, warns `link_verifier_ttl_low` under 30 days left, and sets
the `link_verifier_ttl_ledgers` gauge. The runbook renews it ("The link verifier's TTL"). Since
Protocol 23 a simulation restores archived entries itself, so an archived verifier, or an archived
payTo, still proves. A verifier that isn't on the ledger (after a testnet reset, or a wrong
`LINK_VERIFIER_CONTRACT_ID`), or an RPC that asks for a restore by hand, answers 503
`link_verifier_unavailable`, with no `Retry-After`: only the operator can fix it, and the seller
then asks for a new challenge, since this one expires within minutes.

### Unlinking

A seller can't unlink its payTo or list its links through these routes (0198). On testnet the
operator does both with `keys unlink` and `keys links`; on mainnet nobody can remove a link yet,
since `keys unlink` is refused off testnet too.

### Errors, logs and settings

| `error`                     | Status | Meaning                                                                         |
| --------------------------- | ------ | ------------------------------------------------------------------------------- |
| `missing_api_key`           | 401    | no `Authorization: Bearer` key                                                  |
| `invalid_api_key`           | 401    | the key isn't active                                                            |
| `bad_request`               | 400    | a field is missing (`signature` for `G…`, `authEntry` for `C…`) or malformed    |
| `invalid_network`           | 400    | `network` isn't one this facilitator serves                                     |
| `link_payto_not_supported`  | 400    | a contract payTo on a network with no link verifier                             |
| `link_challenge_unknown`    | 400    | no open challenge has this nonce: never issued, used, replaced or deleted       |
| `link_challenge_expired`    | 400    | the challenge's five minutes are over; ask for a new one (see below)            |
| `link_owner_mismatch`       | 403    | the challenge was issued to another key's owner                                 |
| `link_owner_changed`        | 409    | the payTo's owner changed since the challenge; ask for a new one                |
| `link_payto_mismatch`       | 400    | the challenge was issued for another payTo                                      |
| `link_signature_invalid`    | 400    | not the payTo's SEP-53 signature, or a contract payTo's authorization, of it    |
| `link_payto_not_found`      | 400    | the payTo has no account, or no contract, on this network                       |
| `link_master_key_too_weak`  | 400    | the payTo's master key is retired or below its medium threshold                 |
| `link_auth_entry_invalid`   | 400    | `authEntry` isn't an entry of this payTo for the call issued with the challenge |
| `rpc_unavailable`           | 503    | the ledger couldn't be read, or the RPC's simulation answer isn't a real one;   |
|                             |        | send the same request again after `Retry-After`                                 |
| `link_verifier_unavailable` | 503    | the verifier can't check proofs until the operator fixes it (see "A contract    |
|                             |        | payTo"); no `Retry-After`: ask for a new challenge later                        |

A late proof usually gets `link_challenge_unknown`, not `link_challenge_expired`: issuing any
challenge deletes the expired ones, so `expired` comes only when none was issued since.

The logs name the owner, the payTo and the nonce of each challenge issued (`link_challenge`, info)
and of each proof that got as far as its nonce (`link_proof`, info, with the `error` when refused):
a proof refused for its body (`bad_request`, `invalid_network`, `link_payto_not_supported`) is not
logged, nor is a challenge refused for its body. A linked proof names the owner a move took the
link from (`previous`). A contract payTo's proof names the RPC endpoint its simulation answered
from (`endpoint`, as its place in `RPC_URLS`), linked or refused, and a refused one carries the
first line of the host's error (`detail`, 200 characters at most), never the event log under it,
which holds the call's arguments. A request whose account or ledger couldn't be read, a
challenge's included, is `link_rpc_unavailable` (warn); a proof whose verifier couldn't check it
is `link_verifier_unavailable` (warn, with why in `detail`); and a simulation "success" that no
real simulation gives is `link_simulation_unexpected` (error, with `detail` and `endpoint`): look
at that endpoint. They never hold the challenge's text, the signature or the entry.

| Setting                     | Default                            | Meaning                                           |
| --------------------------- | ---------------------------------- | ------------------------------------------------- |
| `LINK_DOMAIN`               | `x402-facilitator.sorobanscan.com` | the hostname each challenge names                 |
| `RATE_LIMIT_LINKS`          | 30                                 | see "Callers and rate limits" above               |
| `LINK_VERIFIER_CONTRACT_ID` | the network's `LINK_VERIFIER`      | the link verifier a contract payTo proves through |

## `/discovery/resources`

`GET /discovery/resources` lists the catalog in upstream's `DiscoveryResourcesResponse`:
`{ x402Version: 2, items, pagination: { limit, offset, total } }`, in a stable order with no
ranking. `total` counts every entry the filters match.

- Filters: `type`, `payTo`, `network`, `extensions` and `scheme`, alone or combined. The catalog
  holds the listings of this facilitator's network only (ADR 0012): `network` with that network
  changes nothing, and the other Stellar network matches nothing. A well-formed network that isn't
  Stellar's, such as `eip155:8453`, and any `extensions` but `bazaar` give an empty page. Every
  entry has `bazaar`. `scheme` keeps the entries with an offer in that scheme, such as `exact` or
  `upto`, and each comes with all its offers; a scheme no offer names gives an empty page.
- `limit`: 20 by default, at most 100. A larger one is clamped, and `pagination.limit` echoes the
  limit used. `limit=0` gives `total` alone.
- `offset`: at most 1 000 000, so every entry can be paged to.
- An empty value counts as absent: `?type=` doesn't filter.
- `400 { error: "bad_request", param }` names the parameter: `limit` or `offset` not plain digits
  or `offset` above 1 000 000, a repeated parameter, a value over 256 characters or with a control
  character, a `network` that isn't CAIP-2, or a known name written otherwise (`type[]`, `payto`,
  `Type`).
- Other parameters are ignored, so a client that sends a newer filter still gets a page.

### What gets listed

A settlement whose payload carries `extensions.bazaar` adds or refreshes an entry. The catalog
lists only resource URLs a buyer can reach, on every network (task 0054, ADR 0008): `https` or
`http` with a public DNS name. An IP literal, `localhost`, a single-label name, a private or
special-use suffix (`.local`, `.internal`, `.home`, `.test`, `.example`, …) or an
`mcp://tool/<name>` URL is left out. The payment settles as usual and `/settle` answers success;
only the listing is dropped, and the response's `EXTENSION-RESPONSES` header says `rejected` with
the reason `resource_not_public`. That is not an error in the request: the service works, it just
isn't listed. A malformed URL is `invalid_resource_url`. The rule applies to writes from this
version on: a local catalog written before it keeps its old entries until `docker compose down -v`.

A listing never holds a buyer's value from the URL (task 0112): the path values a seller's 402
echoes (`info.input.pathParams`) are dropped, and a URL without a matching `routeTemplate` whose
path holds an e-mail address is not listed, with the reason `email_in_url`; the payment settles. A
seller with such a route lists it by declaring its template (`/screen/email/:email`). What the
facilitator keeps of a paid URL, and for how long, is in task 0112.

| Setting              | Default  | Meaning                                                                             |
| -------------------- | -------- | ----------------------------------------------------------------------------------- |
| `CATALOG_LIST_LOCAL` | `false`  | `true` lists those URLs too, for a local run or the e2e gate; testnet only          |
| `SEARCH_MODEL_URL`   | required | the search model container (ADR 0014); search answers by words alone while it fails |

### Seeding the catalog

`pnpm seed <hosts file>` fills the catalog once with the sellers that exist, without waiting for a
payment through us (task 0155). It reads every listing from the seller itself, never from another
catalog:

1. The hosts file has one host a line (`api.seller.example`, or a whole origin); blank lines and
   `#` comments are skipped, and a host named twice is asked once. A line that isn't a host stops
   the command before any request, naming the line. Keep the file outside the repository.
2. For each host it reads `https://<host>/.well-known/x402` (at most 512 KiB) and keeps the
   resource URLs on that host, with GET or POST. Other hosts' URLs, other methods and entries with
   no readable URL are skipped, each named in the report with its reason.
3. Each URL gets one unpaid request, by the file's method or GET. Its 402 names the listing's
   method, example and Stellar accounts; each account on `NETWORK` then gets the check a payment
   would start, on that same 402, so a seeded listing passes the same gates. Only when the 402
   declares another
   method, or an MCP tool, is the seller asked once more that way. It has no `ledger` and its
   attempt rows no `payer`; a listing a settlement wrote keeps its `ledger`.
4. Hosts run at once; within a host the seed waits, after each URL, 1 s for each request it cost (a
   second request to the same URL follows the first at once), 60 a minute, so a host
   of 581 URLs takes about 10 minutes. A URL that fails never stops the
   next, nor a host the others.

The seed follows each host's `robots.txt` (RFC 9309) under the name `stellar-bazaar`: a URL it
disallows is skipped and reported as `robots`, the URL of a second request a 402 asks for
included, and a host that disallows its `/.well-known/x402`
is not read at all; a 4xx means no rules; any other answer than 200, a redirect included (redirects are
not followed), or no answer means the host is not asked. Every request says `User-Agent: stellar-bazaar/1 (+https://github.com/rumblefishdev/stellar-x402)`,
so a seller can block it by name. The report goes to stdout: a tab-separated line per URL and
account (URL, method, network, `payTo`, outcome, reason, detail), a line per skipped entry
(outcome `skipped`), a line per host, the totals, and each `payTo` seen on more than one host. As
with `pnpm keys`, it runs the built `dist/seed.js` against the database `DATABASE_URL` names, after
`pnpm migrate`.

On the server it runs inside the running `facilitator` container, the only one that reaches both
the sellers and the database (the `migrate` services have no internet). The hosts file, kept by the
operator outside the repository, goes in on stdin and the report comes out on stdout:

```sh
sudo /usr/local/libexec/x402/x402-compose testnet exec -T facilitator \
  node dist/seed.js /dev/stdin < seed-hosts.txt > seed-report.tsv
```

The report is printed once, at the end, and a large host takes tens of minutes at the seed's pace.
Run it in `tmux` on the server, so a dropped SSH session doesn't lose the report, and not during a
deploy, which recreates the container and stops the seed. It lists only the offers on `NETWORK`,
the network whose database it writes (the container's own; the seed refuses to run without it): an
offer on the other Stellar network is a report line with outcome `skipped` and reason
`other_network`. Never pass `NETWORK` to the command above: the container's own names the database
it writes. Mainnet's catalog is seeded from mainnet's facilitator container, which has mainnet's
`NETWORK` and database: the command above with `pubnet` for `testnet` (task 0196). To seed both catalogs, run
one network with the full hosts file, then the other with only the hosts its report names in
`other_network` lines. A testnet reset empties testnet's catalog: run it again.
