---
title: "Which load the facilitator suite survives, and the run of 50"
type: research
status: mature
tags: [facilitator, tests, ci, load]
history:
  - date: "2026-12-07"
    status: developing
    who: bstruzyk
    note: "Measured the CPU limits and the busy loop on develop; the run of 50 on the task branch is under way, judged by leaks (decision 5)."
  - date: "2026-12-07"
    status: mature
    who: bstruzyk
    note: "The run of 50 finished: 47 clean, 3 failures outside the files this task changes; no leak."
---

# Which load the facilitator suite survives, and the run of 50

Measured for 0084's run of 50 (decision 4), 2026-12-07. macOS 27.2.1, 24 cores, the compose
PostgreSQL (`compose.yaml`, `127.0.0.1:15432`) in Docker Desktop.

## Method

- **Database limit:** the container is recreated first (`docker compose up -d --force-recreate`;
  it holds only test schemas), then limited with `docker update --cpus <n>`. A limit is lifted by
  recreating the container: `docker update --cpus 0` leaves it in place on Docker Desktop.
- **Ready:** the run starts once `psql -U postgres -c "select 1"` answers inside the container.
  `pg_isready` alone passed under the busy loop while connections still got `57P03` (starting up).
- **Busy loop:** one `yes > /dev/null` per core (`sysctl -n hw.ncpu`), stopped when the runs end.
- **A run:** `npx vitest run` in `apps/facilitator`, the whole suite with files in parallel.
- A clean checkout of `develop` needs its workspace packages built first
  (`pnpm turbo run build --filter=@stellar-x402/facilitator^...`), or 30 files fail to import
  `@stellar-x402/api-keys`.

## Which load, on `develop` `82fd5c6a`

The whole suite, 1,596 tests:

| Load | Runs clean | Per run |
| --- | --- | --- |
| none | 1 of 1 | 76 s |
| PostgreSQL at 0.1 CPU | 0 of 1: 30 of 62 files fail in schema setup (`statement timeout` in `migrate`) | 15 s |
| PostgreSQL at 0.1 CPU, one file at a time | stopped after 10 min: `migrate.test.ts` 11 failed in 3 min, `lease.test.ts` did not start | — |
| PostgreSQL at 0.5 CPU | 0 of 1: setup timeouts, 944 tests skipped | 87 s |
| PostgreSQL at 1 CPU | 0 of 1: setup timeouts (`transaction timeout`), 524 tests skipped | 84 s |
| PostgreSQL at 1.5 CPUs | 1 of 2: the other failed in schema setup, 160 tests skipped | 84 s |
| PostgreSQL at 2 CPUs | 4 of 4 | 77–85 s |
| PostgreSQL at 4 CPUs | 1 of 1 | 80 s |
| a busy loop on each of 24 cores | 3 of 3 | 82 s |
| PostgreSQL at 2 CPUs and the busy loop | 3 of 3 | 83–87 s |

At 0.1 CPU the three files this task changes (`settle`, `settle-pool`, `refusals`) fail in setup
too. Every failure below 2 CPUs is the schema setup timing out, before any test runs; none is an
assertion. On 24 cores the busy loop slows a run by about 8%, a weaker load than 0074's on 10
cores.

## The run of 50, on the task branch

PostgreSQL at 2 CPUs and a busy loop on every core, `lore-0084-isolated-facilitator-tests`
`07bd4fb2`, 1,598 tests a run (3 skipped), 83–101 s a run. Judged by decision 5: it passes when no
test that writes a record under a payment's key fails.

- **A first series** ran 26 of 26 clean, then was stopped.
- **The series of 50** (12:23–13:37): **47 of 50 clean**; runs 28–50 all clean. Failed:

  | Run | File | Test | What it got |
  | --- | --- | --- | --- |
  | 13 | `rate-limit.test.ts` | "ignores X-Forwarded-For: with CLIENT_IP=socket…" | `[404, 404, 404]`, expected `[400, 400, 429]` |
  | 14 | `api-key-route.test.ts` | "answers 401 invalid_api_key for two keys without reading the registry" | timed out at 5,000 ms |
  | 27 | `api-key-route.test.ts` | "answers 401 missing_api_key with no Authorization header…" | a body `not found`, not JSON |

  None of these files writes a record under a payment's key, so none is a leak this task
  prevents. Two of the three got a 404 `not found` from a server the test started on `PORT 0`;
  the cause is not looked into here: 0174.

**Verdict (decision 5): passes.** No test that writes a record under a payment's key failed in any
of the 50 runs, or in the 26 of the stopped series; `settle`, `settle-pool`, `refusals`,
`postgres`, `channel-hold-takeover` and `drain-takeover` passed every run. Logs: the session's
scratchpad, not kept.
