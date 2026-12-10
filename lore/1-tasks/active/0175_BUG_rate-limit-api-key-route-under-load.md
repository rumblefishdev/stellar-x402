---
id: "0175"
title: "Find why rate-limit and api-key-route tests fail under load"
type: BUG
status: active
owner: bstruzyk
milestone: 1
related_adr: []
related_tasks: ["0084", "0074"]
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
---

# Find why rate-limit and api-key-route tests fail under load

## Summary

In 0084's run of 50 (the whole facilitator suite, PostgreSQL at 2 CPUs, a busy loop on every core)
three runs failed one test each, in `rate-limit.test.ts` and `api-key-route.test.ts`. Neither file
writes a record under a payment's key, so 0084's per-test payment does not touch them. Find the
cause and fix it in the tests, or show that the code answers wrongly under load.

## Context

- **What failed** (0084, [R-load-measured](../active/0084_BUG_isolated-facilitator-tests/notes/R-load-measured.md),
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

- [ ] The cause of the 404 `not found` and of the 5 s timeout is named, with the run that shows it
- [ ] `rate-limit.test.ts` and `api-key-route.test.ts` pass 50 runs in a row under 0084's load
