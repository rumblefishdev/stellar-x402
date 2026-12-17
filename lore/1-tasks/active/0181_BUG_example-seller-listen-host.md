---
id: "0181"
title: "Bind the example seller the MCP e2e starts to 127.0.0.1"
type: BUG
status: active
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

- [ ] The MCP e2e's example seller listens on `127.0.0.1`
- [ ] Run without the address, unchanged: every interface
