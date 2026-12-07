---
id: "0084"
title: "Give every facilitator test its own payment"
type: BUG
status: active
owner: bstruzyk
milestone: 1
related_adr: ["0011"]
related_tasks: ["0074", "0167", "0025", "0019", "0009"]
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
| 2 | The nonce comes from a counter set in `beforeEach`, as in `settle-pool.test.ts`, not a random one: a failure replays with the same keys. A repeat inside one test keeps its test's nonce | review, 2026-12-07 | sharpens it | — | — |

## Not yet decided

- **One shared builder or an edit per file.** A builder in `test/payment.ts` used by both files
  removes the copy, but is a refactor PR of its own before this change. Recommended: edit each file
  now; the builder only if the edit shows the copies drifting.
- **How to load the run of 50.** The criterion below asks for PostgreSQL limited to 0.1 CPU; 0074
  measured with a busy loop on every core. At 0.1 CPU a 1 s budget may run out for reasons that
  are not a leak. Recommended: 0074's method, so the result compares with its 49 of 50.
- **Order with 0167.** Agree with karolkow who edits `settle.test.ts` first; the key change is
  mechanical, so rebasing it is cheap either way.

## Steps

1. Settle the three open questions above and record them under Decisions.
2. `settle.test.ts`: a nonce per test from a counter in `beforeEach`; `transaction()`,
   `payerNonceKey` and `key` take it. Tests that build an auth entry with `"7"` themselves are
   read one by one: a deliberate second payer or nonce stays explicit.
3. `refusals.test.ts`: the same, including the four records built with `nonce: "7"`.
4. `git grep` the facilitator tests for `"7"` and `` :7` ``: what is left is deliberate, and
   `postgres.test.ts` is checked.
5. Prove it: a test that leaves a call running into the next one fails before the change and
   passes after it (the drain-test reproduction of 2026-10-30 is the model).
6. 50 runs of the facilitator suite under the load chosen above; the result goes here and in the
   PR.
7. Run "gives the lease up at once past a stalled client" on macOS (fixed by #109).

## Acceptance Criteria

- [x] An option is chosen and recorded here (decisions 1, 2)
- [ ] No test reads a record another test wrote: each payment in the facilitator tests has its own
      key
- [ ] A test leaking into the next one fails before the change and passes after it
- [ ] The facilitator suite passes 50 runs in a row under load (the load per "Not yet decided")
- [ ] "gives the lease up at once past a stalled client" passes on macOS

## Out of scope

- The settlement clock and budgets: done in 0074.
- `settle-pool.test.ts`, `channel-hold-takeover.test.ts`, `drain-takeover.test.ts`: already own
  their nonces.
- Automatic test retries (0074 decision 3).
