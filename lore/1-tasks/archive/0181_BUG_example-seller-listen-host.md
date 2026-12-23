---
id: "0181"
title: "Bind the example seller the MCP e2e starts to 127.0.0.1"
type: BUG
status: completed
owner: akot
related_adr: []
related_tasks: ["0175"]
tags: [mcp, tests, priority-low, effort-small, dev-tools]
links: []
history:
  - date: "2026-12-11"
    status: backlog
    who: bstruzyk
    note: "Spawned from 0175 future work (decision 6)."
  - date: "2026-12-17"
    status: active
    who: akot
    note: "Started."
  - date: "2026-12-18"
    status: completed
    who: akot
    note: >
      PR #401 merged. Both criteria met. The three listeners outside the examples stay in Future
      Work, with no task yet.
---

# Bind the example seller the MCP e2e starts to 127.0.0.1

## Summary

`apps/mcp-local/e2e/src/seller.ts` spawns the example seller with `PORT=0` and connects to
`http://127.0.0.1:<port>`, while the seller (`examples/http-api/src/index.ts:29`, `listen(port)`)
listens on every interface. On macOS another process
that binds `127.0.0.1` on that port takes the e2e's connections, as 0175 found for the facilitator.

## Context

- 0175 gave the facilitator `LISTEN_HOST`, and every test and hand-run script that starts it now
  sets `127.0.0.1`. The example seller has no host setting, so 0175 left it (its decision 6).
- Measured in 0175: a bind of `127.0.0.1:P` beside `[::]:P` succeeds on macOS and gets the
  connections to `127.0.0.1:P`; on Linux it gets `EADDRINUSE`.

## Implementation

- Give the example seller a listen address (as the facilitator's and the router's `LISTEN_HOST`),
  unset is every interface; the MCP e2e passes `127.0.0.1`.
- Check the other example apps the e2e suites start for the same pattern.

## Acceptance Criteria

- [x] The MCP e2e's example seller listens on `127.0.0.1`
- [x] Run without the address, unchanged: every interface

## Implementation Notes

- `examples/http-api`: `LISTEN_HOST` in `config.ts`, an IP address as the facilitator's, empty as
  unset; `index.ts` listens on `{ port, host }` through `app.listen`, which still hands a failed
  start to its callback. The start line names the bound address, `localhost` on every interface,
  so a run without the setting prints what it printed before.
- `apps/mcp-local/e2e/src/seller.ts` sets `LISTEN_HOST=127.0.0.1` and reads the port only from a
  start line that says `127.0.0.1`: a seller on every interface never matches.
- Tests (`examples/http-api/test`): config reads, empties and refuses `LISTEN_HOST` (`localhost`
  refused); the spawned seller runs on `127.0.0.1`; on `127.0.0.1` another bind of its port gets
  `EADDRINUSE` and `[::1]` is refused; unset, the start line says `localhost`, with nothing
  connecting (0175's decision 5). 29 passed.
- Criterion 1 checked without testnet: the built `dist/index.js`, started with `seller.ts`'s env,
  printed `http://127.0.0.1:61599/…` and `lsof` showed `TCP 127.0.0.1:61599 (LISTEN)` only.

## Design Decisions

1. **The plan from two independent proposals** (GSD assumptions analysis, BMAD architect), which
   agreed on the name, IP-only parsing, `listen({ port, host })`, the README row and setting
   `127.0.0.1` in the e2e and in the seller's own spawn test.
2. **The start line names the bound address** (the GSD proposal; the architect's kept `localhost`
   always). The unset path is then tested from the output, without an IPv6 fetch that a host
   without IPv6 fails.
3. **`index.test.ts` sets `LISTEN_HOST` by default:** it spawns the seller on `PORT=0` and dials
   `127.0.0.1`, the same exposure, inside `pnpm test`.

## Future Work

The check of "other example apps the e2e suites start" found none. Three listeners outside the
examples have the same pattern, left out of this task:

- `apps/search-model/src/server.ts:42` listens on every interface, while
  `apps/facilitator/test/search-model.ts` starts it on `PORT=0` and dials `127.0.0.1`; the MCP e2e
  and the facilitator's live scripts use that helper. A deployed container, so its own task.
- `apps/portal/test/portal.ts:158` and `apps/facilitator/test/local/catalog-on-settle.test.ts:61`
  call `app.listen(0)` and fetch `127.0.0.1`: one line each.
