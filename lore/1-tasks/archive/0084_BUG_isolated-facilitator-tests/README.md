---
id: "0084"
title: "Give every facilitator test its own payment"
type: BUG
status: completed
owner: bstruzyk
milestone: 1
related_adr: ["0011"]
related_tasks: ["0074", "0167", "0175", "0025", "0019", "0009"]
tags: [facilitator, tests, ci, priority-medium, effort-small, dev-tools]
links: []
history:
  - date: "2026-10-29"
    status: backlog
    who: karolkow
    note: >
      Spawned from the CI failures seen on the 0063 PRs. The choice between the options below waits
      until 0063 is finished.
  - date: "2026-11-03"
    status: backlog
    who: karolkow
    note: >
      Narrowed by a measurement: per-test payment stays; one injected clock and one timer helper are dropped.
  - date: "2026-12-04"
    status: active
    who: bstruzyk
    note: >
      Started.
  - date: "2026-12-07"
    status: active
    who: bstruzyk
    note: >
      Rewritten against develop after 0074: the clock half is done (real 1 s budgets and gates,
      #287), so options A-C are gone. What is left is a payment of its own per test in
      settle.test.ts and refusals.test.ts.
  - date: "2026-12-08"
    status: completed
    who: bstruzyk
    note: >
      PR #324 merged. settle, refusals and postgres's two-settlers block count a nonce per test;
      the leak proof ("a call an earlier test left running") stays in the suite, +2 tests,
      facilitator 1,595 passed. Run of 50 under load: no leak; 3 failures outside these files
      went to 0175. Landed before 0167, which rebases onto it.
---

# Give every facilitator test its own payment

## Summary

The settlement tests in `settle.test.ts` and `refusals.test.ts` still sign every payment with
nonce `"7"` from one payer, so every test's record has the same key. A call one test leaves
running can write into the record the next test creates after `db.empty`, and that test then sees
an answer it did not cause. Each test gets a nonce of its own, as `settle-pool.test.ts` already
has, so no test can read a record another test wrote.

## Context

- **The cause, measured 2026-10-30 (0074):** "ends a call at SETTLE_BUDGET_MS" answered while its
  account read went on; its late write landed in the drain test's record under the same key, which
  then answered `record_write_failed` instead of `shutting_down`. A busy loop on each of 16 cores
  failed the whole `settle-pool.test.ts` 6 of 6; with the drain test on its own nonce, 6 of 6
  passed. In CI this class failed 13 of 27 failed runs before #101. A second leak of the same kind
  ("shares one store read per poll…", a 10 s budget) caused 26 of 68 CI failures from 2026-11-12
  to 11-30, fixed in its test by #286. Not reachable in production: nothing deletes a record under
  a running call, and each payment has its own key.
- **The clock half is done by 0074** (completed 2026-12-01): the settlement tests run on real time
  with budgets of at least 1 s and hold a step with a gate where a budget must end at it (#287,
  #290); `onFakeClock`, `storeIdle` and `elapse` are gone. 0074's decisions bind this task: real
  PostgreSQL, real time, no automatic retries, test files only.
- **Where each file stands on `develop`:**

  | File | Nonce | To do |
  | --- | --- | --- |
  | `settle-pool.test.ts` | its own per call (`let nonces = 1_000`, `:149`) | nothing |
  | `channel-hold-takeover.test.ts`, `drain-takeover.test.ts` | passed per test | nothing |
  | `settle.test.ts` | `"7"`: `transaction()` (`:131`), `payerNonceKey` in `sim()` (`:221`), `const key` (`:307`) read by 81 `store.get(key)` | this task |
  | `refusals.test.ts` | `"7"`: `payload()` (`:39`), `const key` (`:85`) read 11 times, 4 records built with `nonce: "7"` | this task |
  | `settle-route.test.ts` | a mocked settler and a stub record, nothing written | nothing |
  | `postgres.test.ts` | `"7"` in tests that build their own records and empty the schema | check only |

- **CI on `develop` since 0074 closed** (2026-12-02 to 12-04): 29 of 31 runs green. One failed on
  a budget ("ends a repeat's wait by its own budget, after a slow lookup", expected 1 to be 0), not
  a leak; the other showed no failing test in its log. So this task prevents a class, not a
  current failure.
- **0167 (karolkow, active)** changes the `settlement_pending` answers in `settle.test.ts`, the
  file this task edits in 81 places. No PR for it yet.
- The block that builds a payment (`authEntry`, `transaction`, `payload`) is copied in
  `settle.test.ts` (`:108-164`) and `refusals.test.ts` (`:39-83`); `test/payment.ts` has
  `transferPayload` with a `nonce` parameter.
- Practice: M. Fowler, "Eradicating Non-Determinism in Tests": isolate tests.

## Decisions

| # | What is done | From | Vs the task | Code | Test |
| --- | --- | --- | --- | --- | --- |
| 1 | Only a payment of its own per test; no clock work (0074 did it on real time). Options A, B and C of 2026-11-03 are dropped: each changes a fake clock that #287 removed | review against `develop`, 2026-12-07 | narrows it | — | — |
| 2 | The nonce comes from a counter set in `beforeEach`, as in `settle-pool.test.ts`, not a random one: a failure replays with the same keys. A repeat inside one test keeps its test's nonce | review, 2026-12-07 | sharpens it | — | `settle`, `refusals`, `postgres` tests |
| 3 | Each file gets its own edit; no shared payment builder in `test/payment.ts`: the edits did not need one | implementation, 2026-12-07 | matches | — | — |
| 4 | The run of 50 loads the test PostgreSQL to 2 CPUs (`docker update --cpus 2`) with a busy loop on every core, not 0.1 CPU. Below 2 CPUs `develop` fails in schema setup before any test runs, so such a run says nothing about leaks ([R-load-measured](notes/R-load-measured.md)) | owner, measured 2026-12-07 | changes the criterion | — | — |
| 5 | The run of 50 is judged by leaks, not by a clean suite: it passes when no test that writes a record under a payment's key fails in it. A failure elsewhere is recorded and goes to 0175; `rate-limit` and `api-key-route` failed under this load (runs 13, 14, 27) | owner, 2026-12-07 | changes the criterion | — | — |

## Not yet decided

Nothing. The order with 0167 settled itself: 0084 merged first (#324, 2026-12-08), and 0167, with
no PR yet, rebases its `settle.test.ts` changes onto the per-test `key`.

## Notes

- [R-load-measured](notes/R-load-measured.md): which load the suite survives (below 2 CPUs
  `develop` fails in schema setup), the method, and the run of 50.

## Acceptance Criteria

- [x] An option is chosen and recorded here (decisions 1, 2)
- [x] No test reads a record another test wrote: each payment in the facilitator tests has its own
      key. `settle`, `refusals` and the two-settlers block of `postgres` count a nonce per test;
      the `"7"`s left are in `verify`, `build-verifier`, `nonce-used` (no database) and
      `expectTransfer` (no store)
- [x] A test leaking into the next one fails before the change and passes after it: "a call an
      earlier test left running (0084)" in `settle.test.ts`. On nonce 7 the next test's record goes
      from `claimed` to `rejected` (3 of 3 runs); on per-test nonces it stays (3 of 3)
- [x] In 50 runs of the facilitator suite with PostgreSQL at 2 CPUs and a busy loop on every core
      (decision 4), no test that writes a record under a payment's key fails (decision 5).
      Until 2026-12-07 this read "passes 50 runs in a row with PostgreSQL limited to 0.1 CPU".
      Failures in other files are listed in the note and go to 0175. 50 of 50 runs: no such
      failure; 47 clean, and runs 13, 14 and 27 failed one test each in `rate-limit` and
      `api-key-route`. Result: [R-load-measured](notes/R-load-measured.md)
- [x] "gives the lease up at once past a stalled client" passes on macOS: 5 of 5 runs on macOS
      27.2.1, 2026-12-07, beside the run of 50 (PostgreSQL at 2 CPUs, a busy loop on every core)

## Implementation Notes

Test files only, five commits on `lore-0084-isolated-facilitator-tests`, merged as #324:

- `9a2ed9ee`, `refusals.test.ts` (+22/−9): a counter from 1000 sets `nonce` and `key` in
  `beforeEach`; `payload()` takes the test's nonce by default; the four hand-built records and the
  pubnet key use it; the payer's other payment takes the next nonce instead of `"8"`.
- `816f1a13`, `settle.test.ts` (+99/−31): the same counter, with `nextNonce()` for a second
  payment. `transaction()`, `payerNonceKey` and `sim()` take the test's nonce; the four
  hand-built records and the four `nonceUsed(payer, …)` checks use it. The 0024 block sets
  `nonce2`/`key2` in its own `beforeEach`; two more tests take `nextNonce()` for their second
  payment. The 0107 `keyed()` setups take their ranges of 100 from the same counter. New describe
  "a call an earlier test left running (0084)", two tests in order: the first lets its budget end
  with the submission held; the second claims its own payment, releases the held call, waits for
  it with `drain()` and checks its record is unchanged.
- `07bd4fb2`, `postgres.test.ts`: the two "two settlers on one store" tests get a payment each
  (a nonce per test in `beforeEach`; the `check` answers with it).
- `c5e2c983` (review): run on its own (`-t`, `it.only`), the second leak test skips instead of
  failing on an unset `release()`; `postgres.test.ts` counts from 1000 like the other two files.
- `fe8b4fb5` (review, stkrolikiewicz): the second leak test asserts its claim answered
  `claimed: true` and the record is `claimed` before comparing; a `busy` claim writes nothing, and
  two empty reads would have passed unchecked.
- `settle-route.test.ts` needed nothing: its settler is a mock and nothing is written under a key.
- Checks: typecheck, ESLint and Prettier clean; `settle` + `refusals` + `settle-pool` (263 tests)
  5 of 5 runs clean with no load; the whole suite under load: the run of 50.

## Issues Encountered

- **0.1 CPU can't run the suite:** each file migrates a schema of its own, and at 0.1–1 CPU that
  times out before any test runs, also one file at a time (`migrate.test.ts` lost 11 tests in
  3 min). Not a regression: `develop` fails the same. Decision 4, [R-load-measured](notes/R-load-measured.md).
- **The first leak test waited on the wrong signal:** `onFinal` already runs for the budget
  answer, not only when the held submission ends. Fixed by waiting on the settler's `drain()`.
- **`transferPayload` still defaults to nonce `"7"`** (`test/payment.ts`): changing the default
  is not needed today. Of its 10 calls in 5 files, every one that writes to the database passes a nonce of
  its own (`settle-pool`, `channel-hold-takeover`, `drain-takeover`, `postgres`'s two-settlers
  block) or has a random payer, so a key of its own (`postgres.test.ts`'s test of a hash stored
  without bounds); `open-channels` has no database. A new caller on the database without a nonce
  would bring the shared key back.
- **The measuring setup's own pitfalls** (a limit Docker Desktop keeps, PostgreSQL slow to
  start under load, an unbuilt workspace): [R-load-measured](notes/R-load-measured.md), Method.

## Design Decisions

### From Plan

1. **A payment of its own per test, no clock work** (decision 1).
2. **A counter, not a random nonce** (decision 2): a failure replays with the same keys.

### Emerged

3. **One counter per file, shared with the existing ranges:** `settle.test.ts`'s `keyedNonces`
   (from 0, steps of 100) would have reached the new counter's 1001+ after ten setups; the
   `keyed()` setups now take their ranges from the same counter.
4. **`expectTransfer` keeps nonce 7:** it checks a simulation and never touches the store, so it
   gets a `sim` of its own on a fixed nonce (`simOf`).
5. **`postgres.test.ts`'s two-settlers block changed too:** the plan only had it checked; its two
   tests shared one key, against the criterion.
6. **The leak proof stays in the suite:** two ordered tests rather than a one-off script, so a
   return to a shared nonce fails CI.
7. **The run of 50 at 2 CPUs and a busy loop** (decision 4), instead of the criterion's 0.1 CPU.
8. **The run of 50 judged by leaks, not by a clean suite** (decision 5): under this load
   `rate-limit` and `api-key-route` fail now and then, files this task does not touch and that
   write no record under a payment's key. "50 in a row" would hold 0084 on them; they go to 0175.
9. **The leak proof guards its own preconditions** (review): it skips when its first test did not
   run, and fails unless its claim wrote a `claimed` record, so it can neither throw for the wrong
   reason nor pass by comparing nothing.

## Future Work

- 0175: why `rate-limit` and `api-key-route` tests fail under load (decision 5).
- `transferPayload`'s default nonce `"7"` stays (Issues Encountered); no task while every caller
  on the database passes its own.

## Out of scope

- The settlement clock and budgets: done in 0074.
- `settle-pool.test.ts`, `channel-hold-takeover.test.ts`, `drain-takeover.test.ts`: already own
  their nonces.
- Automatic test retries (0074 decision 3).
