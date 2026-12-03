---
id: "0015"
title: "Wire upto settlement into the facilitator's /settle (post-T1)"
type: FEATURE
status: backlog
milestone: 3
related_adr: ["0003", "0005", "0006"]
related_tasks: ["0009", "0004", "0005", "0012", "0035", "0019", "0024", "0025", "0034", "0105", "0058"]
tags: [facilitator, signer-pool, upto, settlement, priority-medium, effort-medium, payments]
links:
  - ../../../docs/architecture/m1-spine.md
history:
  - date: "2026-10-07"
    status: backlog
    who: claude
    note: "Split from 0009 by the 0012 M1 architecture spine: upto settlement in /settle comes after T1."
  - date: "2026-10-07"
    status: backlog
    who: claude
    note: "Tagged Payments lane by 0012 (outside T1)."
  - date: "2026-10-09"
    status: backlog
    who: claude
    note: >
      Added the upto /verify rules from the 0035 security review: the allowance window bound
      (fee inflation by rent), the signature-expiry match, from != facilitator, the token from
      the requirements. related_tasks += 0035.
  - date: "2026-10-09"
    status: backlog
    who: claude
    note: >
      Added the stacked-rent measures from 0035 (330,032 stroops measured on testnet): a separate,
      higher upto fee ceiling and a keeper for the accepted tokens' instances.
  - date: "2026-10-28"
    status: backlog
    who: okarcz
    note: >
      Moved to milestone 2 and waits on 0034: work starts only once the x402 Foundation
      accepts the Stellar upto spec. Context fixed: the record, budgets and lease come from 0019,
      0024 and 0025, not 0009.
  - date: "2026-11-16"
    status: backlog
    who: okarcz
    note: >
      Added the seller check for facilitator-delegated mode: the facilitator signs the amount
      itself, so `/settle` must check that the caller owns the offer's payTo (an API key alone
      is not enough). related_tasks += 0105.
  - date: "2026-11-16"
    status: backlog
    who: okarcz
    note: >
      Moved to milestone 3. The Panel Review budget gives Tranche #2 only the spec, submitted to
      the TSC (0034). Tranche #3 holds the upstream merge, the conformance suite with a settled
      transaction per scheme, and the buffer for TSC turnaround, and all of them need this task.
      It can still start early if upstream accepts the spec during M2.
  - date: "2026-12-03"
    status: backlog
    who: okarcz
    note: >
      Took in 0058 (the upto e2e harness's account reads) in the Payments-lane cleanup before M3.
      related_tasks += 0058.
---

# Wire upto settlement into the facilitator's /settle (post-T1)

## Summary

Add `upto` to the facilitator's settlement path built in 0009 for `exact`, and advertise it in
`/supported`. In T1, `upto` is only the contract and its design (0004, 0005). This task comes
after T1.

**The pool refuses `upto` as the harness builds it.** `settle_upto` calls
`facilitator.require_auth()`. The `upto` e2e suite and `testnet-smoke.ts` give that consent with a
source-account entry, which the pool has refused since `d85b041`, so they can't settle (neither
runs in CI). Since 0093 the pool also sets no operation source; it still accepts an address entry
signed by the facilitator. Choose how the facilitator gives consent here. Both ways need the
consenting account's medium threshold (`soroban-env-host` 30.0.0 `account_contract.rs:245`), so if
0048 raises the fee account's, consent must come from another account, and clients sign that
address.

## Context

- **Waits on 0034** (okarcz, 2026-10-28): start only once the x402 Foundation accepts the
  Stellar `upto` spec (#3781). Until then the design can still change, so nothing is built here.
  After that, this task is the source of 0034's upstream facilitator class.
- 0009 built `/settle` for `exact` on the pool. The rest of the path that `upto` reuses (AD-2,
  AD-6, AD-16, AD-18) comes from three other tasks:
  - **0019** (done): the settlement record, its attempt states and the startup and periodic
    reconciliation of records that aren't final. An `upto` attempt goes through the same
    records.
  - **0024** (backlog): the spend budgets and breakers. `upto`'s higher fee ceiling (below)
    counts against them, and pubnet stays refused until 0024 lands.
  - **0025** (PR #70): the channel lease and the shutdown drain. `upto` settles only while the
    process holds the lease, and an unsent `upto` call is refused on shutdown like an `exact`
    one.
- The `upto` client classes and `scheme_upto_stellar.md` go upstream later (ADR 0001); until
  then we depend on a local build.

## Implementation

- **`/verify` for `upto`**, the rules in the contract README's "Facilitator guide › Verify".
  The 0035 security review found that today only the e2e suite's `checkClientAuth` enforces
  them, and the threat model relies on them. Refuse:
  - `allowance_expiration_ledger` past `latestLedger + ceil(maxTimeoutSeconds / closeTime)` plus a
    small margin. The payer picks it and the facilitator pays temporary rent on the nonce and the
    allowance until then, about 1.3 stroops per ledger on testnet; the furthest the network
    allows is 3.9 million stroops, refused by the fee ceiling after the seller has served. The
    contract caps it at 17,280 ledgers (ADR 0010, D11) only as a backstop.
  - **MUST:** a `signatureExpirationLedger` that differs from `allowance_expiration_ledger`. The
    host keeps a nonce entry for the client's signature until then and the contract never sees
    it, so this check is its only bound (PR #14 review);
  - **MUST:** `allowance_expiration_ledger` before the deadline's ledger, less a margin. It would
    pass verify and then fail the settlement with `Expired` after the seller has served (PR #14
    review);
  - `from` equal to the facilitator's address (the host refuses it on chain anyway);
  - a `token` other than the requirements' asset; take it from the requirements, never the
    payload, and check balance changes in the simulation, not only events (a no-op token
    "settles" with an event and no transfer).
  - Estimate ledgers from a fresh `getLatestLedger()`, never a stale anchor (PR #14 review).
  - Port `checkClientAuth` and its e2e scenarios ("facilitator refuses an allowance that outlives
    the window", "... a signature expiry that differs") as unit tests.
- **Stacked rent: don't refuse valid payments over rent** (measured in 0035, testnet report
  "The stacked worst case, measured"). A settlement where the proxy extends itself (+720) and the
  SAC extends its own instance (+54,689 ledgers), with an expiry at the cap, cost 330,032 stroops,
  over the default 250,000 ceiling; up to about 480,000 is possible for a SAC instance close to
  expiry. Two measures, both needed:
  1. **A separate, higher `maxFeeStroops` for `upto`,** about 500,000 by default, or sized per
     token from its instance TTL. The facilitator pays it only on the rare settlement that
     extends; ADR 0007's spend budgets still bound the total.
  2. **A keeper for the accepted tokens' instances.** For every asset in `/supported`, extend the
     token's contract instance (and the proxy's, while it's at it) in a separate transaction
     whenever its TTL drops under its own threshold, so settlements never carry that rent. It
     helps `exact` too. Fits the operator jobs of 0025 and an alert in 0027.
- Build the `settle_upto` call from the payload and submit it through the pool (AD-2, AD-4).
- **Facilitator-delegated mode: only the seller may set the amount.** Here the facilitator signs
  the receiver authorization itself, so the chain proves nothing about who asked for the amount.
  The spec leaves it to the facilitator to authenticate the resource server's `/settle` "out of
  band" (`scheme_upto_stellar.md`, "Receiver Authorizer Modes"). Without that check:
  1. The client, who holds its own payload, calls `/settle` with amount 0 before the seller does.
     The facilitator records `(from, authorization nonce)` as settled, and the seller's own
     `/settle` is refused: served, never paid.
  2. Anyone who sees the payload (logs, a proxy) calls `/settle` with amount = the ceiling, and the
     client pays the maximum for what it didn't use.

  An API key alone (0105) is not enough, since a client can have one too. `/settle` for a
  facilitator-delegated `upto` payment must check that the caller owns the offer's `payTo` (the
  key bound to that seller's account), and refuse others before recording anything. Decide how
  that binding is kept and what testnet does, where 0105 asks for no key. Self-managed mode needs
  none of this: the seller's own signature over `actual_amount` is the proof, checked by the
  enforcing simulation and on chain.
- **Zero-amount `upto`:** submit nothing and return `transaction: ""`, as the spec allows.
  Document that the client's nonce stays unused until its deadline. This was 0007 step 5
  (0007 Emerged 2).
- The `deadline` comes from the client's signature expiry, with the minimum-validity check
  (AD-22).
- Advertise `upto` in `/supported` (AD-13) once it works end to end.
- From 0032: `/discovery/resources` answers upstream's `scheme` filter from the schemes T1 settles
  (`CATALOGED_SCHEMES` in `http/discovery.ts`: `exact` matches every entry, anything else none).
  Once `upto` settlements are cataloged, that shortcut is wrong: filter on the entry's
  `accepts[].scheme` instead. An upsert merges `accepts` by `scheme + network + asset`
  (`adapters/rules.ts`), so one entry can hold both `exact` and `upto`: keep the schemes in a
  `text[]` column with a GIN index, like `extension_keys`, and backfill the existing rows
  (agreed in PR #50).

- **The `upto` e2e harness reads accounts without masking failures** (from 0058):
  `contracts/upto-proxy/e2e/src/chain.ts` `accountExists` catches every error and returns `false`,
  so during an RPC outage `fundIfMissing` calls friendbot for an account that exists; `chain.ts`,
  `upto.ts` and `world.ts` call `server.getAccount`, which turns any RPC failure into "Account not
  found". Read accounts with signer-pool's `readAccountEntry`: only no entry means missing.

## Acceptance Criteria

- [ ] `/settle` settles `upto` through the pool with the same record and budget rules as `exact`
- [ ] A zero-amount `upto` settlement submits nothing
- [ ] `/verify` refuses an `upto` allowance that outlives the payment window or ends before the
      deadline, a signature expiry that differs from it, `from` equal to the facilitator, and a
      token other than the asset
- [ ] `upto` settlements use their own fee ceiling (about 500,000 by default), and a keeper
      extends the accepted tokens' instances outside settlements, so the measured 330,032-stroop
      stacked case settles
- [ ] `/supported` lists `upto` on testnet
- [ ] The `upto` e2e harness reads accounts through `readAccountEntry`: an RPC failure is an
      error, never "missing" (from 0058)
- [ ] In facilitator-delegated mode, `/settle` refuses a caller that doesn't own the offer's
      `payTo`, before it records anything; tests cover the client's own zero `/settle` and a
      stranger's `/settle` at the ceiling
