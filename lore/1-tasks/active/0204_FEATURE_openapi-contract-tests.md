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

- The explorer (`soroban-block-explorer`) annotates each handler with utoipa. The struct a handler
  answers with is the one the document describes, so a new field shows up by itself; statuses and
  texts are written by hand. CI checks that the committed file equals the generated one.
- `@asteasolutions/zod-to-openapi` is that library for zod: a route is registered with its request,
  its answer per status and its texts, and a generator writes the document.
- x402 exports the zod schemas of a request, which `/verify` and `/settle` read it with. Of an answer
  it exports only the TypeScript type, so the answers are described here and the compiler compares.
- The router answers `/supported` and `/health` for every network, and a 502 of its own. The document
  describes the one address, so they are described beside the facilitator's routes, by hand.

## Implementation

1. Move the facilitator to zod 4, which the generator and x402's schemas need (#417).
2. Describe each route in `apps/facilitator/src/http/*.openapi.ts`; `pnpm -C apps/facilitator openapi`
   writes `openapi.json` where it was, and a test fails when the committed file is stale.
3. Tie the descriptions to the code: requests from the x402 schemas, answers and query parameters
   held to the handlers' types, limits from the routes' constants.
4. Describe what the routes answer and the document left out: `amount` on an `upto` success,
   `extra.reason`, the router's 500 on `/supported` and `/health`.

## Acceptance Criteria

- [x] `apps/facilitator/openapi.json` is generated from descriptions beside the routes, and a test
      fails when the committed file is stale
- [x] A new answer field of `/discovery/*`, a field x402 adds to the answers of `/verify` and
      `/settle`, a new or removed query parameter, and a changed default or largest `limit`, `offset`
      or length of `/discovery/*` fail the typecheck or a test until the document follows
- [x] The texts of the hand-written document are kept, and the known gaps (`amount`, `extra.reason`,
      the router's 500) are described
- [x] A change to `openapi.json` or its descriptions alone starts no deploy of testnet's facilitator
- [x] The README says how the document is made, and what in it is still written by hand

## Notes

- Left out, as in the explorer: nothing checks the statuses, the rate limits in the texts, what is
  inside `extra`, nor the router's merged `/supported` and `/health`.
- Left out: naming every refusal code in the document.
- Not noticed: a filter taken out of `/discovery/search` alone, as both routes share the filters.
