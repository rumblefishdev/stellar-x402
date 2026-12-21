---
id: "0204"
title: "Generate openapi.json from registrations beside the routes"
type: FEATURE
status: active
owner: karolkow
related_adr: ["0016"]
related_tasks: ["0197"]
tags: ["facilitator", "router", "docs", "effort-medium", "priority-medium"]
links: []
history:
  - date: 2026-12-21
    status: backlog
    who: karolkow
    note: >
      Spawned after #409 merged: the router now serves openapi.json to the API hub, and only the
      list of routes is compared with the code.
  - date: 2026-12-21
    status: active
    who: karolkow
    note: Started.
---

# Generate openapi.json from registrations beside the routes

## Summary

The facilitator's one public address serves an OpenAPI document that the API hub shows to
sellers. Since #409 the router serves it at `/openapi.json`. It was written by hand, and only
`apps/facilitator/test/openapi.test.ts` compared it with the code: every route of `src/http/app.ts`
had to be in it. A status, a parameter or an answer's shape that changed in the code stayed old in
the document. This task generates the document from descriptions beside each route, as the
explorer does, so the description changes in the same diff as the code.

## Context

- The explorer (`soroban-block-explorer`) annotates each handler with utoipa: its statuses, prose
  and body types. A binary writes `openapi.json`, and CI checks that the committed file equals the
  generated one. Nothing checks that a handler answers only what its annotation lists.
- `@asteasolutions/zod-to-openapi` is that library for zod: a route is registered with its
  request, its responses per status and its prose, and a generator writes the document.
- Upstream's `@x402/core` parses the facilitator's answers with zod schemas it doesn't export
  (`verifyResponseSchema`, `settleResponseSchema`, `supportedResponseSchema`), so the answers are
  described here.
- The router is another process with answers of its own (413 `payload_too_large`, 502
  `facilitator_unavailable`, the merged `/supported` and `/health`); it describes them beside its
  own code.

## Implementation

Changed on 2026-12-21, before any code: the document is generated from the code, as the explorer
generates its document from utoipa annotations above each handler, instead of written by hand and
checked against the answers the tests read. The research behind it: no generator sees the statuses
that middleware or the router answers, so the answer checks would have been needed beside any
generator; the explorer's way is the simplest that keeps the description beside the code.

1. Move the facilitator to zod 4: the generator (`@asteasolutions/zod-to-openapi` 9) needs it, and
   upstream's request schemas already are zod 4.
2. Describe each route beside its handler: `apps/facilitator/src/http/<file>.openapi.ts` for the
   facilitator's routes, `apps/router/src/router.openapi.ts` for `/supported`, `/health` and the
   router's own statuses on the routes it forwards. `pnpm -C apps/router openapi` writes
   `apps/router/openapi.json`, which the router serves; a router test fails when the committed file
   differs from what the registrations generate.
3. The registrations stay out of both builds, and a change to them alone deploys no facilitator.
4. Describe what the routes answer and the document left out: `amount` on an `upto` success,
   `extra.reason`, the router's 500 on `/supported` and `/health`.
5. Update the READMEs and ADR 0016.

## Acceptance Criteria

- [ ] `apps/router/openapi.json` is generated from registrations beside the routes, and a test fails
      when the committed file is stale
- [ ] The generated document says what the hand-written one said, apart from the library's own
      spelling, and the known gaps (`amount`, `extra.reason`, the router's 500) are described
- [ ] A change to the registrations or to `openapi.json` alone starts no deploy of testnet's
      facilitator
- [ ] `apps/facilitator/README.md` and `apps/router/README.md` say how the document is made and that
      nothing compares it with what the routes answer

## Notes

- Left out, as in the explorer: nothing checks that a route answers only what its registration
  lists. A check of real answers against the document could come later if drift shows up.
- Left out: naming every refusal code in the document (74 in the code, 8 named today).
