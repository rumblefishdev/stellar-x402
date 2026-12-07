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
| 2 | The nonce comes from a counter set in `beforeEach`, as in `settle-pool.test.ts`, not a random one: a failure replays with the same keys. A repeat inside one test keeps its test's nonce | review, 2026-12-07 | sharpens it | — | `settle`, `refusals`, `postgres` tests |
| 3 | Each file gets its own edit; no shared payment builder in `test/payment.ts`: the edits did not need one | implementation, 2026-12-07 | matches | — | — |
| 4 | The run of 50 loads the test PostgreSQL to 2 CPUs (`docker update --cpus 2`) with a busy loop on every core, not 0.1 CPU. Below 2 CPUs `develop` fails in schema setup before any test runs, so such a run says nothing about leaks (measured below) | owner, measured 2026-12-07 | changes the criterion | — | — |

## Not yet decided

- **Order with 0167.** Agree with karolkow who edits `settle.test.ts` first; the key change is
  mechanical, so rebasing it is cheap either way.

## Load measured, 2026-12-07

`develop` `82fd5c6a`, the whole facilitator suite (1,596 tests), macOS, 24 cores, the compose
PostgreSQL in Docker Desktop:

| Load | Runs clean | Per run |
| --- | --- | --- |
| none | 1 of 1 | 76 s |
| PostgreSQL at 0.1, 0.5 or 1 CPU | 0: schema setup times out (`statement timeout`, `transaction timeout` in `migrate`), up to 1,065 tests skipped | — |
| PostgreSQL at 1.5 CPUs | 1 of 2: the other failed in schema setup | 84 s |
| PostgreSQL at 2 CPUs | 4 of 4 | 77–85 s |
| PostgreSQL at 4 CPUs | 1 of 1 | 80 s |
| a busy loop on each of 24 cores | 3 of 3 | 82 s |
| PostgreSQL at 2 CPUs and the busy loop | 3 of 3 | 83–87 s |

At 0.1 CPU only `settle`, `settle-pool` and `refusals` fail as well, in setup. On 24 cores the
busy loop slows a run by about 8%, a weaker load than 0074's on 10 cores.

## Steps

1. ~~Settle the open questions~~: decisions 3, 4; the order with 0167 is still open.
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
- [x] No test reads a record another test wrote: each payment in the facilitator tests has its own
      key. `settle`, `refusals` and the two-settlers block of `postgres` count a nonce per test;
      the `"7"`s left are in `verify`, `build-verifier`, `nonce-used` (no database) and
      `expectTransfer` (no store)
- [x] A test leaking into the next one fails before the change and passes after it: "a call an
      earlier test left running (0084)" in `settle.test.ts`. On nonce 7 the next test's record goes
      from `claimed` to `rejected` (3 of 3 runs); on per-test nonces it stays (3 of 3)
- [ ] The facilitator suite passes 50 runs in a row with PostgreSQL at 2 CPUs and a busy loop on
      every core (decision 4)
- [ ] "gives the lease up at once past a stalled client" passes on macOS

## Out of scope

- The settlement clock and budgets: done in 0074.
- `settle-pool.test.ts`, `channel-hold-takeover.test.ts`, `drain-takeover.test.ts`: already own
  their nonces.
- Automatic test retries (0074 decision 3).
