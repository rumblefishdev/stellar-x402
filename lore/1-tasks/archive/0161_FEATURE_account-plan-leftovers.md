---
id: "0161"
title: "Warn when keys plan names an owner without a key, and the other small leftovers of 0107"
type: FEATURE
status: completed
owner: akot
milestone: 2
related_adr: ["0007"]
related_tasks: ["0107", "0126", "0189"]
tags: [facilitator, api-keys, operations, before-pubnet, priority-low, effort-small]
links:
  - "https://github.com/rumblefishdev/stellar-x402/pull/236"
  - "https://github.com/rumblefishdev/stellar-x402/pull/382"
history:
  - date: "2026-11-24"
    status: backlog
    who: akot
    note: "Spawned from 0107: what its build left out, and Oskar's review of #236 asked for the first."
  - date: "2026-12-15"
    status: active
    who: akot
    note: "Started: all four items can be done now, before pubnet opens with 0171."
  - date: "2026-12-15"
    status: completed
    who: akot
    note: >
      PR #382 merged (9 commits), approved by Bartek and Stan: the keys plan warning, the
      account_plan_unknown cooldown, pay_to_balance_read_failed, the portal on the shared time
      helpers. Facilitator 1703 tests passed (+4 new), portal 106. The failed balance read checked
      on testnet behind an RPC proxy. Spawned 0189.
---

# Warn when keys plan names an owner without a key, and the other small leftovers of 0107

## Summary

0107's build left four small things out as beyond its plan, and the review of #236 asked for the
first. None changes what a settlement counts in. The first matters from the first plan the
operator grants on pubnet, so this is done before pubnet opens.

## Implementation

- **`keys plan` warns for an owner that never had a key** (Oskar's review of #236). The command
  checks only that the owner is well formed, and `setPlan` upserts, so
  `keys plan discord:<id with a typo> pro` sets the plan on an account nobody holds and the
  seller stays on `free`; only the printed row shows it. Warn, don't refuse: a plan before the
  first key may be wanted. `keysMain`'s `ApiKeyStore` has `list()`, which includes revoked keys,
  and `SealedKeyStore.keysOf(owner)` answers an empty object for an owner that never had one. The
  runbook's "Account plans" then says what the warning means.
- **A cooldown on `account_plan_unknown`**: every settlement of an account whose row names a plan
  the config lacks logs the error.
- **A log line when the balance read fails** on the balance-missing path (`verify.ts`): a failed
  or timed-out read is silent today, and the answer keeps upstream's fee reason. The trustline
  lookup beside it logs `trustline_lookup_failed`; this needs a logger in `VerifierDeps`.
- **`apps/portal/src/cap.ts` on the shared helpers** of `@stellar-x402/api-keys` (`utcInstant`,
  `monthStart`, `monthEnd`): it keeps its own `rfc3339` and month bounds from before 0107.

## Acceptance Criteria

- [x] Given an owner that never had a key, when the operator runs `keys plan` for it, then the
      plan is set and a warning says no key was ever issued to that owner
- [x] Given an account on a plan the config lacks, when it settles many times, then
      `account_plan_unknown` is logged at most once per cooldown
- [x] Given a balance read that fails, when `/verify` refuses for the fee, then a log line names
      the failed read
- [x] Given the portal's monthly cap, when it computes the month, then it uses the shared helpers

## Implementation Notes

PR #382, rebase-merged on 2026-12-15, in nine commits: the portal on `utcInstant`,
`monthStart` and `monthEnd`; a private `cooldown(ms, max)` in `spend/policy.ts` that
`spend_budget_nearing` and `account_plan_unknown` share; `VerifierDeps.logger`, set in
`buildChecks`; `pay_to_balance_read_failed` (warn) in `payToBalanceMissing`'s catch; the
`keys plan` warning; then the review's docs fixes, a test that a failed key read sets nothing, and
0189. The plan was settled first by two independent plans (GSD and BMAD) and a consensus of them.

Checked beyond the unit tests: the built `keys` CLI on a fresh local PostgreSQL;
`test/live/pay-to-balance-missing.ts` unchanged on testnet (settled
`1a055fc3e2725497248efb2120bc42df9d2e4076063e8ef6f2faa9b2c72c2bec`); and a one-off run, not
committed, of a facilitator from `main()` behind a local proxy that broke only the read of
`payTo`'s balance: a hung read and an HTTP 503 each logged once at `/verify` and once at a fresh
`/settle`, both kept upstream's `fee_exceeds_maximum`, a read let through answered
`pay_to_balance_missing` with nothing logged.

## Issues Encountered

- `rfc3339` was used in `app.ts` (5 calls) and `eligibility.ts` too, not only in `cap.ts`.
- Three docs said every settlement logs `account_plan_unknown`: the runbook and the facilitator
  README (two places) now give the cooldown.
- `/settle` of a payment `/verify` refused answers from its record (0086) and reads no balance, so
  one failed attempt logs one line. Only a payment sent straight to `/settle` reaches its re-check.
- `keys issue` takes only an operator name, so the test of a Discord owner with a key inserts it
  through the store. An existing test that set a plan on an owner without a key now issues one
  first.

## Design Decisions

### From Plan

1. **The key source is `apiKeys.list()`** filtered by owner, which includes revoked keys and those
   the portal issued. `SealedKeyStore.keysOf` is the portal's; the facilitator never builds one.
2. **Warn, don't refuse**, on stdout after the row, exit code 0: stderr is for failures.
3. **No metric or alarm** for `pay_to_balance_read_failed`; the answer stays upstream's.

### Emerged

4. **Cooldown of 15 minutes per (owner, plan name)**, at most 10,000 pairs, by the settlement's
   `ctx.now`: the same values as nearing's, as nothing reads the log but people. GSD's plan had
   1 hour; confirmed by Stan in review.
5. **The keys are read before `setPlan`**, so a failed read sets nothing; a test holds it (added
   from Stan's review).
6. **A revoked key counts as having had one**, and the warning shows for every plan, `free`
   included: a typo while lowering a seller to `free` leaves the seller on its plan, and the
   warning is the only sign. Stan suggested skipping `free`; kept, with the runbook saying the
   undo of a typo warns too.
7. **`VerifierDeps.logger` is required**, not optional: the compiler found every hand-built deps
   in the tests (seven).

## Future Work

- 0189: a failed read of a token's kind still answers `wasm` in silence, so a SAC other than USDC
  never reaches `pay_to_balance_read_failed` during an RPC outage (Stan's review).
- Not planned: `keys plan` reads every key row for one owner's yes or no; a `SELECT 1` store
  method if the table grows (Stan's nit, left as is).
