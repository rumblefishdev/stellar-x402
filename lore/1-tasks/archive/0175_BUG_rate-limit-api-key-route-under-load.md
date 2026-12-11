---
id: "0175"
title: "Find why rate-limit and api-key-route tests fail under load"
type: BUG
status: completed
owner: bstruzyk
milestone: 1
related_adr: []
related_tasks: ["0084", "0074", "0181"]
tags: [facilitator, tests, ci, priority-low, effort-small, dev-tools]
links: []
history:
  - date: "2026-12-07"
    status: backlog
    who: bstruzyk
    note: >
      Spawned from 0084: its run of 50 under load had failures in these two files, outside its
      scope (0084 decision 5).
  - date: "2026-12-10"
    status: active
    who: bstruzyk
    note: Work started.
  - date: "2026-12-11"
    status: completed
    who: bstruzyk
    note: >
      PR #343 merged. The tests' requests reached another process's server: on macOS a bind of
      127.0.0.1:P beside the facilitator's [::]:P takes its connections. LISTEN_HOST sets both
      listeners' address; every test and hand-run script sets 127.0.0.1. Under 0084's load with a
      process taking the ports, 9 of 12 runs failed without the fix and 50 of 50 passed with it.
      Facilitator suite 1,620 passed (+3). Decisions 1-7; the example seller's listener is 0181.
---

# Find why rate-limit and api-key-route tests fail under load

## Summary

In 0084's run of 50 (the whole facilitator suite, PostgreSQL at 2 CPUs, a busy loop on every core)
three runs failed one test each, in `rate-limit.test.ts` and `api-key-route.test.ts`. Neither file
writes a record under a payment's key, so 0084's per-test payment does not touch them. Find the
cause and fix it in the tests, or show that the code answers wrongly under load.

## Context

- **What failed** (0084, [R-load-measured](../archive/0084_BUG_isolated-facilitator-tests/notes/R-load-measured.md),
  branch `lore-0084-isolated-facilitator-tests` at `07bd4fb2`):
  - run 13, `rate-limit.test.ts` "ignores X-Forwarded-For: with CLIENT_IP=socket the client is the
    connection's address": got `[404, 404, 404]`, expected `[400, 400, 429]`;
  - run 14, `api-key-route.test.ts` "answers 401 invalid_api_key for two keys without reading the
    registry": timed out at 5,000 ms;
  - run 27, `api-key-route.test.ts` "answers 401 missing_api_key with no Authorization header…":
    the body was `not found`, not JSON.
- Two of three are a 404 `not found`, which the test's own app should not answer on `/settle` or
  `/verify`. The servers start on `PORT 0` (`api-key-route.test.ts:62`), so this is not the
  probe-and-close port race 0055 fixed. Unknown so far: whether the request reached another
  server, or the app answered before its routes were mounted.
- The rest of the suite (1,594 tests) passed in those runs. Not seen in CI so far; 0084's note has
  the load method.

## Implementation

- Reproduce: the two files alone under the same load, many runs; log the port and the server
  each failing request reached.
- Fix the cause in the tests, or in the app if it can answer 404 on a mounted route.

## Acceptance Criteria

- [x] The cause of the 404 `not found` and of the 5 s timeout is named, with the run that shows it
      (Cause, below; the 0084 runs' logs were not kept, so the timeout's listener is inferred)
- [x] `rate-limit.test.ts` and `api-key-route.test.ts` pass 50 runs in a row under 0084's load
      (2026-12-11, with a process taking the tests' ports as well: Verified, below)

## Cause

The test's request reached another process's server. `start()` listened on every interface
(`listen(port)`, dual-stack `[::]:P`) while the tests connect to `127.0.0.1:P`. On macOS a process
may bind `127.0.0.1:P` while `[::]:P` is held, and connections to `127.0.0.1:P` then go to the more
specific bind (2026-12-10, a script in the session's scratchpad):

| Ours | Then another binds | `127.0.0.1:P` reaches | `[::1]:P` reaches |
| --- | --- | --- | --- |
| `[::]:P` | `127.0.0.1:P` explicitly: binds | the other | ours |
| `127.0.0.1:P` | `127.0.0.1:P`: `EADDRINUSE` | ours | - |
| `127.0.0.1:P` | `[::]:P`: binds | ours | - |

With both sides on port 0 the kernel picks apart: 0 shared ports in 8,000 tries, either order.
So the other process binds its port explicitly, after ours; which one does, and when, is not known.

- **The 404 `not found`:** two `claude` processes on this Mac (127.0.0.1:51952 and :58174)
  answer `POST /settle` with exactly `404 not found`, plain text; our app's 404 is JSON
  `{"error":"not_found"}`, and no server in the suite answers `not found`. Runs 13 and 27.
- **The 5 s timeout:** inferred, the same path to a listener that takes the connection and never
  answers HTTP (a `java` one on 127.0.0.1:64079 does: no reply in 2 s). Run 14.
- **Under load:** a run takes longer, so the window for another bind is wider.

## Verified

2026-12-11, both files, 0084's load (PostgreSQL at 2 CPUs, one `yes` per core, 24 cores), and a
hijacker beside them: a script polling `netstat` every 5 ms that binds `127.0.0.1:P` for each
`node` listener it sees and answers `404 not found`, plain text, as the `claude` processes did.

| Code | Runs | Failed | What failed |
| --- | --- | --- | --- |
| without the fix (`b2187932`'s `start.ts`, `main.ts` reverted) | 12 | 9 | `expected 404 to be 400`; `SocketError: other side closed` |
| with the fix | 5 + 50 | 0 | - |

- Without the fix the hijacker binds the test servers' ports, and each new connection to
  `127.0.0.1:P` reaches it. It loses when the test's first request opens its kept-alive connection
  before the hijacker sees the port, so not every run fails.
- With the fix no `node` listener on every interface shows during a run; the hijacker's binds on
  the servers' ports get `EADDRINUSE` (639 in the 50 runs). What it does take (514) are ports a
  test server had already closed.
- The 50 runs took 2 min 38 s.

## Design Decisions

### Emerged

1. **`LISTEN_HOST` in the config, both listeners** (owner, 2026-12-10; renamed in review,
   2026-12-11): the address `start()` and `/metrics` listen on, an IP address; unset is every
   interface, as the container needs, so `deploy/` doesn't change. Every test and every hand-run
   script that starts a facilitator sets `127.0.0.1`, the address the suite's helpers already take
   (decision 6). Named as the router's `LISTEN_HOST`, which does the same job; first `HOST`, which
   shells and platforms set to the machine's name (zsh does), and `main()` reads all of
   `process.env`, so a stray `HOST=dev-laptop` would have stopped the start. Rejected: connecting
   to `[::1]` in the tests (breaks the `127.0.0.1` convention, and a specific `::1` bind would do
   the same), a `host` argument to `start()` (its arguments are injected parts, not settings).
2. **Only IP literals:** a name such as `localhost` may resolve to `::1` or `127.0.0.1`; refused as
   "LISTEN_HOST must be an IP address". The router's `LISTEN_HOST` takes a name
   (`router-entry` in `deploy/production/router.compose.yaml`); the facilitator's doesn't.
3. **`start()` builds its server with `http.createServer`:** Express 5's `listen` types take no
   unset host; `listen({ port, host })` with `host` undefined is every interface.
4. **The `LISTEN_HOST` test checks `::1` as well** (review, karczuRF, 2026-12-11): on Linux a bind
   of `127.0.0.1:P` beside a dual-stack `[::]:P` gets `EADDRINUSE` with or without the fix, so the
   `EADDRINUSE` check fails only on macOS. A request to `[::1]` on either port must be refused:
   a listener on every interface answers it on both systems.
5. **The unset path is tested through the logs** (review, karczuRF, 2026-12-11): the `listening`
   line gains `host`, and `/metrics` logs `metrics_listening` with its port and host; a `main()`
   with no `LISTEN_HOST` expects `::` or `0.0.0.0` in both. Every other test sets `127.0.0.1`, so a
   default slipped in later would otherwise pass CI and ship a facilitator the tunnel can't reach.
6. **The hand-run scripts take `127.0.0.1` too** (review, karczuRF, 2026-12-11): the 9 scripts in
   `test/live/` and the MCP e2e's facilitator (`apps/mcp-local/e2e/src/facilitator.ts`) connect to
   `127.0.0.1`, the same path; they set `LISTEN_HOST` (or `host`), and `payto-trustline-missing.ts`'s
   bare `listen(0)` takes `127.0.0.1`. Left as is: the example seller the MCP e2e starts
   (`e2e/src/seller.ts`) listens on every interface with `PORT=0`; it is an example app with no
   host setting, outside this task.
7. **`LISTEN_HOST` in the runbook and both `deploy/*.env.example`** (review, karczuRF): it binds
   `/metrics` as well, so it stays unset in the container.

## Implementation Notes

- `src/config.ts` (`LISTEN_HOST`, `host`), `src/start.ts` and `src/main.ts`
  (`listen({ port, host })`, `host` in `listening`, `metrics_listening`); `LISTEN_HOST: "127.0.0.1"`
  beside each `PORT: "0"` in 16 test files, `host` beside `port: 0`; the two bare `listen(0)`
  (`rate-limit.test.ts`, the probe in `main.test.ts`) take `127.0.0.1`.
- Tests: "listens on LISTEN_HOST alone… (0175)" in `main.test.ts` binds `127.0.0.1` on both ports
  and expects `EADDRINUSE` (on macOS; without the `start`/`main` change it got `listening`), and a
  request to `[::1]` refused on both. "listens on every interface… with LISTEN_HOST unset" reads
  both log lines. Config: `LISTEN_HOST` parsed, `localhost` refused. Suite 1,620 passed,
  3 skipped (+3).
- Each new check broken once on purpose (2026-12-11): no `host` on either listener, with the
  `EADDRINUSE` lines removed as on Linux → `[::1]/supported` answered 200; no `host` on `/metrics`
  alone → `[::1]/metrics` answered 200; a default of `127.0.0.1` → the unset test got `127.0.0.1`.

## Issues Encountered

- **A process outside can't always take the port:** the test's first request opens a kept-alive
  connection, and later requests reuse it, so a hijacker that binds after that connection misses.
  Under load it wins more often; it took 9 of 12 runs without the fix, not all.
- **`@stellar-x402/deploy`'s tests fail on macOS:** its scripts call `flock`, a Linux tool. Not
  from this change; CI runs Linux. The local checks ran every other package.

## Future Work

- The example seller the MCP e2e starts listens on every interface with `PORT=0` and is reached on
  `127.0.0.1`, the path this task closed for the facilitator (decision 6): 0181.
