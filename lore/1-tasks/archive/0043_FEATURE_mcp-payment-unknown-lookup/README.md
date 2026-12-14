---
id: "0043"
title: "Find the settlement on chain when a paid MCP call ends as payment_unknown"
type: FEATURE
status: completed
owner: bstruzyk
milestone: 2
related_adr: []
related_tasks: ["0037", "0044", "0102", "0141"]
tags: [mcp, dev-tools, priority-low, effort-medium]
links: []
history:
  - date: "2026-10-13"
    status: backlog
    who: karolkow
    note: "Spawned from 0037 (W315): payment_unknown leaves the agent without a transaction hash."
  - date: "2026-10-14"
    status: active
    who: karolkow
    note: >
      Work started after 0037 closed. Effort raised to medium: three PRs on the payment path.
  - date: "2026-10-15"
    status: backlog
    who: karolkow
    note: >
      Parked (W475 A). The short-authorization PR #42 was closed unmerged; the design depends on
      settlement delays we cannot know until our own facilitator runs (0009, 0026). Findings kept
      below for when it comes back.
  - date: "2026-10-28"
    status: backlog
    who: okarcz
    note: >
      0009 is done; still parked on 0026, since the delays come from our facilitator running in
      public.
  - date: "2026-11-06"
    status: backlog
    who: karolkow
    note: >
      Shape chosen: the buyer reads its own nonce on chain (the `check_payment` row below).
      Unblocked from 0026: the chain decides, whatever the delays. Waits for its grilling round.
  - date: "2026-11-30"
    status: active
    who: bstruzyk
    note: >
      Work started: first the nonce test on testnet, then the grilling round and the acceptance
      criteria.
  - date: "2026-12-02"
    status: backlog
    who: bstruzyk
    note: >
      Back to backlog: no time to work on it now. Nothing built; the plan above still stands.
  - date: "2026-12-07"
    status: active
    who: bstruzyk
    note: >
      Work restarts. Payment now goes through the SDK (0102) and 0141 added a nonce read on the
      facilitator side; first refresh the description, then the nonce test on testnet.
  - date: "2026-12-09"
    status: completed
    who: bstruzyk
    note: >
      PR #339 merged. The SDK carries the sent payment on payment_unknown and payment_rejected,
      refuses one valid past 66 ledgers and exports checkPayment; MCP has check_payment. Testnet:
      nonce test (two runs) and mcp:e2e E-27, E-28, 145 of 145 rows. Tests: SDK 114, MCP 212.
      Decisions 1-34, the last four from karczuRF's review. Known gap: a vote that raises the
      minimum temporary TTL (decision 31). Mainnet in MCP stays with 0044.
---

# Find the settlement on chain when a paid MCP call ends as payment_unknown

## Summary

When `call_paid_http` ends with `payment_unknown` (the signed payment left, and what happened to it
could not be read), the agent can ask the chain whether that payment settled and get the
transaction hash when it did, instead of being told "do not pay again without checking" with no way
to check.

## Context

- 0037: after the signed payment leaves the process, any failure is `payment_unknown`; the amount
  stays counted; there is no retry (a retry signs a second payment). The purchased response is lost
  either way: x402 has no refunds and sellers do not replay answers.
- The signed authorization names payer, payTo, asset, amount, a nonce and an expiry ledger. A used
  nonce is final; after the expiry an unsettled payment can no longer settle.
- What the first round measured (settlement delays, ledger time, the MCP client's 60 s, the shapes
  weighed): [R-parked-findings](notes/R-parked-findings.md).

## Where it stands on `develop` (2026-12-07, `355d1de1`)

> The starting point, as found before the work. Steps 3-6 changed most of it: the error carries
> the payment, the SDK checks the signed ledgers and exports `checkPayment`, and MCP has
> `check_payment` (see Implementation Notes).

- **Payment moved into the SDK (0102).** `call_paid_http` calls `createPayingFetch`
  (`@stellar-x402/sdk/buyer`). `payment_unknown` is `outcomeUnknown()` in
  `packages/sdk/src/buyer/fetch.ts:43`; the payload is built at `fetch.ts:106`. `PaymentError`
  carries `code`, `paid` and `cause` only: no nonce, payer or expiry ledger, so nothing after it can
  look the payment up. The 300 s cap is `MAX_AUTHORIZATION_SECONDS` (`call.ts:115`, checked at
  `:266`) on the seller's `maxTimeoutSeconds`; no code reads the ledger actually signed.
- **The agent still has no way to check.** The tool description says not to pay again without
  checking (`apps/mcp-local/src/server.ts:165`); the README sends the user to Horizon or
  stellar.expert by hand (`apps/mcp-local/README.md:244`).
- **The facilitator already reads a nonce (0141).** `createNonceLookup`
  (`apps/facilitator/src/settlement/nonce-used.ts:28`) builds the payer's temporary nonce key and
  calls `getLedgerEntries`: the read this task needs on the buyer's side.
- **A hash can be found (0141, out of its scope).** The nonce entry's `lastModifiedLedgerSeq`, then
  `getTransactions` for that ledger; it worked on testnet, where the RPC keeps 7 days
  ([R-nonce-after-expiry](notes/R-nonce-after-expiry.md)).
- **A payment can land in someone else's transaction (0141).** The money still reaches `payTo`, so
  the nonce says whether it was paid; the hash found is whichever transaction used it.
- **`payment_unknown` can be made on demand.** The Prices API on testnet answers `403` after the
  payment for a request outside its sandbox, and nothing settles (`apps/mcp-local/README.md:99`).
  0111 saw one through `x402.org` with the money moved.
- **The 0026 wait is gone.** Our facilitator runs on public testnet; since 2026-11-06 the chain
  decides, whatever the delays.
- **Our facilitator takes 4 to 66 ledgers of validity** (`MIN_VALIDITY_LEDGERS`,
  `MAX_VALIDITY_LEDGERS`, `apps/facilitator/src/config.ts:241,252`).

## Decisions

| # | What is done | From | Vs the task |
| --- | --- | --- | --- |
| 1 | The buyer finds a sent payment's outcome on chain, by its own nonce, with a 300 s window; waits on other servers stay in seconds (a server that doesn't answer gives no ledger number). Rejected: a short authorization (PR #42), counting every limit in ledgers, changing nothing, a seller that replays the answer by nonce | karolkow, 2026-11-06 | sets the shape |
| 2 | The buyer checks the ledgers it signed before it sends, in this task; nothing goes upstream for now (x402-foundation/x402#3168 is the open issue on the same skew) | karolkow, 2026-11-09 | adds to it |
| 3 | Earlier rounds, still valid: the chain decides, not the seller's word (W444 A, W446 A); a seller-reported hash is checked against our nonce (W435 A); no payment journal (W447 A); no budget guard against a refusing seller (W448 A); upstream ideas are out (W450) | 0037, 2026-10 | matches |
| 4 | The SDK exports `checkPayment`, for any buyer; MCP gets a `check_payment` tool over it. The SDK reads the nonce itself (a few lines, as `createNonceLookup` does): it does not depend on `apps/facilitator` | owner, 2026-12-08 | sets the place |
| 5 | The payment travels with the error: `payment_unknown` carries network, payer, payTo, asset, amount, nonce, the ledger read before signing and the expiry ledger; the agent passes them to `check_payment`. Nothing is stored (decision 3, W447). Rejected: an id the server keeps (a payment journal); checking inside `call_paid_http` (up to 300 s against the client's 60 s) | owner, 2026-12-08 | sets the interface |
| 6 | The code takes the network from the payment and works for testnet and mainnet; tests run on testnet. Turning mainnet on in MCP stays with 0044 | owner, 2026-12-08 | widens it |
| 7 | `payment_rejected` gets the same payment and the same check: it counts as spent while the authorization is valid, and the chain decides, not the seller (W444) | owner, 2026-12-08 | widens it |
| 8 | No nonce while the authorization is valid: `check_payment` answers at once, pending until the expiry ledger (with an estimate in seconds), and the agent calls again; no wait inside the tool | owner, 2026-12-08 | sharpens it |
| 9 | The minimum temporary TTL is read from the chain (the network's state-archival setting), not kept per network: a vote that lowers it can't turn the answer into a wrong "not settled". A vote that raises it can: an entry keeps the TTL it was written with, so one written under 720 is gone by L+720 while `signed + minTtl` already counts the new value. Kept as a known gap (decision 31) | owner, 2026-12-08 | sharpens it |
| 10 | A used nonce whose transaction can't be found (the RPC no longer has the ledger, or nothing in it carries this payer's entry with this nonce) is settled with `transaction: null` and the ledger it landed in | owner, 2026-12-08 | sharpens it |
| 11 | The buyer does not send a payment whose expiry is more than 66 ledgers past the latest ledger read before signing: `unsupported_payment`, the amount goes back. 66 is our facilitator's `MAX_VALIDITY_LEDGERS` (~330 s), above the 300 s cap | owner, 2026-12-08 | sets decision 2's limit |
| 12 | The SDK gets an `rpc` option (a network to an object with `getLatestLedger`), by default upstream's `getRpcClient`; it has no mainnet URL, so mainnet needs one. MCP's `PaymentConfig` passes its own through. The ledger is read in the hook before signing, before the budget is counted: a failed read is `payment_failed` with nothing signed or counted | implementation, 2026-12-08 | emerged |
| 13 | A signed payment whose nonce and expiry can't be read (not one `invokeHostFunction` with exactly one address-signed auth entry) is not sent: `unsupported_payment`, the amount back. Decision 11 can't be held without them | implementation, 2026-12-08 | emerged |
| 14 | `SentPayment.payer` is the auth entry's address, not the config's `payer`: the chain knows the nonce by the address that signed | implementation, 2026-12-08 | emerged |
| 15 | The test fakes (SDK `buyer.test.ts`, MCP `fake-seller.ts`) sign transactions in the real shape, unsigned, and every test config reads a fake latest ledger: without it the tests would reach the public RPC. `BUYER` in both is now a valid key from a fixed seed | implementation, 2026-12-08 | emerged |
| 16 | `checkPayment` throws on a failed read instead of answering a status: a status is what the chain said, and nothing was read. A failed `getTransactions` is not a failed read: the payment is `settled` with `transaction: null` (decision 10) | implementation, 2026-12-08 | emerged |
| 17 | The transaction is looked for among the ledger's successful ones only, up to 10 pages of 200; a fee-bumped one counts. `ledger` is null when the RPC leaves out the entry's `lastModifiedLedgerSeq` | implementation, 2026-12-08 | emerged |
| 18 | `pending` estimates its `seconds` at 6 s a ledger, as 0073's `LEDGER_SECONDS_ESTIMATE`, to the close of the expiry ledger. `not_settled` holds while `latest < signedLedger + minTtl`, one ledger short of the last one an entry could still be live in | implementation, 2026-12-08 | emerged |
| 19 | `check_payment` is offered only with a key, beside `call_paid_http`, and answers for the networks this server's schemes pay on (`invalid_input` otherwise). Its input is the error's `payment` as it is, every field required, strict; the nonce must fit 64 bits and the payer be a `G…` account | implementation, 2026-12-08 | emerged |
| 20 | A failed or slow read (the server's `STELLAR_X402_TIMEOUT_MS`) is `upstream_error`, "ask again": no code of its own, since the agent does the same as for any read that failed | implementation, 2026-12-08 | emerged |
| 21 | `payment_unknown` and `payment_rejected` add to their message "do not pay again before check_payment, with this error's payment, says not_settled"; the `payment` rides in the error JSON beside `code` and `message`. `unknown` tells the agent to ask the user | implementation, 2026-12-08 | emerged |
| 22 | MCP's `rpc` option serves both the ledger read before signing and `check_payment`; the tests' `fakeChain` (in `fake-seller.ts`) holds the latest ledger and the used nonces, per test in `pay.test.ts`. E-03 in the e2e expects five tools | implementation, 2026-12-08 | emerged |
| 23 | The testnet check runs in the MCP e2e with its fake sellers, not against the Prices API: a fake that never forwards the payment gives the unsettled case (E-27, a 15 s offer so it expires within a minute), and a fake that settles it through the run's facilitator and then answers 500 gives the settled one (E-28). The Prices API is someone else's service, and a successful call carries no `payment` to check: only a `payment_unknown` that settled does | implementation, 2026-12-08 | changes the criterion |
| 24 | `createPayingFetch` throws when it is made for a network with no `rpc` and no default one (mainnet without `rpc`); wildcard networks are skipped. Before, every mainnet payment would have failed as `payment_failed` at the ledger read | review, 2026-12-08 | emerged |
| 25 | A failed `getTransactions` gives `transaction: null` only for a ledger below the RPC's `oldestLedger` (`getHealth`); any other failure throws, to be asked again. Narrows decision 16: a passing RPC fault no longer hides a hash that can still be found | review, 2026-12-08 | emerged |
| 26 | The answer is final once the expiry ledger has closed: `pending` while `latest < expiry`, `not_settled` from `latest == expiry`. The entries are read as of `latestLedger`, so that ledger has closed without the payment | review, 2026-12-08 | sharpens the table |
| 27 | `check_payment` takes a contract payer (`C…`) as well as an account: the SDK's `payer` is the auth entry's address (decision 14), which a contract account signs as. Narrows decision 19 | review, 2026-12-08 | emerged |
| 28 | Only Stellar `exact` payments are sent (decision 13 refuses any other shape); the SDK README says so beside `schemes` | review, 2026-12-08 | emerged |
| 29 | `not_settled` and `unknown` keep both meanings, `PaymentError.paid` (the seller's word; counts as spent) and `checkPayment`'s `status` (the chain's; `not_settled` is safe to pay again): renaming either breaks the SDK's callers. The SDK README and both types' comments say only the check's `status` decides paying again | review, 2026-12-09 | emerged |
| 30 | The second testnet run in [R-nonce-after-expiry](notes/R-nonce-after-expiry.md) stays as it ran, `pending` at B's expiry ledger, with a note that decision 26 now answers `not_settled` there | review, 2026-12-09 | emerged |
| 31 | A vote that raises the minimum temporary TTL after a payment landed can make `checkPayment` answer `not_settled` for an entry already gone: the code stays, since such votes are rare, and the gap is written in decision 9, "Not covered", `check.ts` and the SDK README's `not_settled` row | review (karczuRF), 2026-12-09 | narrows decision 9 |
| 32 | The amount of a `payment_unknown` or `payment_rejected` stays counted in the day's budget after `not_settled`: paying again counts the purchase twice. Kept, as erring on spending less; both READMEs say so | review (karczuRF), 2026-12-09 | emerged |
| 33 | `check_payment` refuses as `invalid_input` what the SDK could not have produced: a payer whose checksum fails (`StrKey`), and an `expirationLedger` not above `signedLedger` or more than `MAX_AUTHORIZATION_LEDGERS` past it. Before, a bad checksum failed in the read as `upstream_error`, "ask again", forever, and a mistyped `signedLedger` stretched the `not_settled` window | review (karczuRF), 2026-12-09 | narrows decision 19 |
| 34 | The e2e fake seller answers 500 with the cause when an async paid route throws, instead of leaving the request open until the client's time limit | review (karczuRF), 2026-12-09 | emerged |

## The answer, from the facts

With `signed` the ledger read before signing, `expiry` the signed expiry and `minTtl` the network's
minimum temporary TTL, read in one RPC answer with its `latestLedger`:

| Nonce entry | Ledger | Answer |
| --- | --- | --- |
| present | any | `settled`: the transaction from the entry's `lastModifiedLedgerSeq` (decision 10) |
| absent | `latest < expiry` | `pending` until `expiry` closes: it may still land in that ledger (`rs-soroban-env` refuses only above it) |
| absent | `expiry <= latest < signed + minTtl` | `not_settled`, final: the expiry ledger has closed (decision 26), and any entry written after `signed` would still be live |
| absent | `latest >= signed + minTtl` | `unknown`: an entry might have lived and gone |

Measured on testnet (2026-12-07, [R-nonce-after-expiry](notes/R-nonce-after-expiry.md)): a paid
nonce lives 720 ledgers from the ledger that wrote it; an unsent one never appears and is refused
after its expiry ledger closed (`Error(Auth, InvalidInput)`); the entry's ledger and
`getTransactions` found the transaction; the RPC keeps 7 days. Not covered: landing in the expiry
ledger itself, a read past the TTL, mainnet, and a vote that raises the minimum temporary TTL
after the payment landed: its entry keeps the old TTL and may be gone while the check still
answers `not_settled` (decision 31).

## Not yet decided

- **Order with 0044**, which brings MCP to mainnet: decision 6 leaves the switch to it. Closed
  without it: 0044 (backlog) turns mainnet on, and `check_payment` already works there with an
  `rpc`.

## Plan

1. ~~The nonce test on testnet~~ (2026-12-07).
2. ~~The grilling round~~ (2026-12-08, decisions 4-11).
3. ~~SDK: the payment on `PaymentError` and the 66-ledger check before sending~~ (2026-12-08).
4. ~~SDK: `checkPayment`~~ (2026-12-08).
5. ~~MCP: the payment in both errors, the `check_payment` tool, its description and the README~~
   (2026-12-08).
6. ~~Testnet: a `payment_unknown` that never settles and one that does~~ (2026-12-08, E-27,
   E-28).

## Acceptance Criteria

- [x] `PaymentError` for `payment_unknown` and `payment_rejected` carries the payment (decision 5);
      the other codes carry none
- [x] A payment whose expiry is more than 66 ledgers past the ledger read before signing is not
      sent: `unsupported_payment`, the amount back in the budget
- [x] `checkPayment` gives each answer in the table above, with the minimum TTL read from the chain,
      for `stellar:testnet` and `stellar:pubnet`; unit tests over a fake RPC cover every row and
      decision 10's two cases
- [x] With several transactions in the entry's ledger, `checkPayment` names the one that carries
      this payer's auth entry with this nonce, also when a third party sent it
- [x] MCP: both errors carry the payment; `check_payment` takes it and returns the answer; the tool
      descriptions and the README say to check with it instead of Horizon by hand
- [x] Testnet run: a `payment_unknown` that never settles reads `pending`, then `not_settled`
      after its expiry; one that settled reads `settled` with the hash the facilitator answered.
      `pnpm mcp:e2e` E-27 and E-28, 2026-12-08: 145 of 145 rows (decision 23). Until 2026-12-08
      this read "from the Prices API's `403`" and "a paid call's payment … the hash the seller
      reported"

## Implementation Notes

- `6bb978f8`: `packages/sdk/src/buyer/sent.ts` (new: `SentPayment`, `MAX_AUTHORIZATION_LEDGERS`,
  `readAuthorization`, `defaultRpc`); `call.ts` reads the latest ledger in the before-signing hook;
  `fetch.ts` reads the signed entry, refuses past 66 ledgers and puts the payment on both errors;
  the SDK README's errors and options. MCP: `rpc` through `PaymentConfig`; test fakes.
- Tests: SDK 97 (+6, "the payment a PaymentError carries (0043)"), MCP 196, `pay-per-request` 13;
  typecheck of the SDK, MCP, its e2e and both examples; ESLint and Prettier clean.
- `88b77727`: `packages/sdk/src/buyer/check.ts` (new: `checkPayment`, `PaymentCheck`, `CheckRpc`),
  exported from `/buyer`; the SDK README's "Check a sent payment". `ea17ef4a`: the live script
  asks `checkPayment` at each read; second testnet run in
  [R-nonce-after-expiry](notes/R-nonce-after-expiry.md), every answer as the table says.
- Tests: SDK 111 (+14 in `check.test.ts`, every row of the table, both networks).
- `0f37d539`: `apps/mcp-local/src/check.ts` (new: the tool's schemas, `checkSentPayment` with the
  network check and the time limit); `server.ts` registers `check_payment`; `results.ts` and
  `pay.ts` carry the payment and the advice; the MCP README (tools, error codes, the check's
  table); E-03 expects five tools. Tests: MCP 206 (+10 in "check_payment (0043)").
- `dd8363a6`: `apps/mcp-local/e2e/test/check-payment.ts` (E-27, E-28); a fake route gets the
  payment header (`fakes.ts`); the e2e README (group, what it spends: four payments). Testnet run
  2026-12-08: 31 tests, 145 of 145 rows; E-28 settled `e582ba…45ad` and `check_payment` named it.
- `523591ea`: the review fixes (decisions 24-28): `checkConfig` refuses a network with no RPC,
  `findTransaction` asks `getHealth` before a null hash, the answer is final at the expiry ledger,
  `check_payment` takes a `C…` payer, the SDK README on `schemes`. Tests: SDK 113 (+2), MCP 207
  (+1).
- Second review, after merging `develop` (2026-12-09): decisions 29-30, in the SDK README, the
  comments on `PaymentCheck` and `Paid`, and the note. The e2e results name the run's commit as
  `43798f9b`, the same tree as `4c0f334c` before the last three commits were redated. Tests: SDK
  113, MCP 207, unchanged.
- PR #339 review (karczuRF, 11 comments, 2026-12-09): decisions 31-34; the MCP README's error
  table (`payment_failed` and `unsupported_payment` reasons, `check_payment`'s own `upstream_error`
  row, `unknown` in Retry) and the `transaction: null` wording in the tool, its schema and the
  README. Tests: SDK 114 (+1 nonce, the wildcard skip in an existing test), MCP 212 (+5: `refused`
  carries the payment, the time limit, three refused inputs). Each fixed line was removed once to
  see a test fail.
