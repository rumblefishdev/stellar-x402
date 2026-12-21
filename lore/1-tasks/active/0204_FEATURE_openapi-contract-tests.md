---
id: "0204"
title: "Check the facilitator's and the router's real answers against openapi.json"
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

# Check the facilitator's and the router's real answers against openapi.json

## Summary

`apps/facilitator/openapi.json` describes the one public address: the facilitator's routes and
the router's own answers. Since #409 the router serves it at `/openapi.json` and the API hub
reads it from there. It is written by hand, and only `apps/facilitator/test/openapi.test.ts`
compares it with the code: every route of `src/http/app.ts` must be in it. A status, a
parameter or an answer's shape that changes in the code stays old in the document, and a seller
who builds a client from it gets a wrong one. This task makes the tests check each real answer
against the document, so such a change fails CI.

## Context

- **Why not generate the document from the code.** Generating from zod (`zod/v4`
  `toJSONSchema`, `@asteasolutions/zod-to-openapi`) covers only the request bodies and queries.
  The answers have no runtime schema: upstream's `VerifyResponse`, `SettleResponse` and
  `SupportedResponse` are TypeScript types only, and `/health` and the error bodies are object
  literals. The statuses are spread over `app.ts`, `admit.ts` and body-parser. The router is
  another process, so its own answers (413 `payload_too_large`, 502 `facilitator_unavailable`,
  `invalid_network`, the merged `/supported` and `/health`) can't come from the facilitator's
  code. Even a generator that derives schemas from code, like `utoipa` in Rust, still takes the list
  of statuses per route from a hand-written annotation. Neither x402 nor its specs publish an
  OpenAPI document for a facilitator.
- **Why the document stays the source.** Checking answers against it adds no second description
  of the API, and it covers the router too.
- `ajv` 8.20.0 and `ajv-formats` 3 are already in `pnpm-lock.yaml`, as dependencies of other
  packages; OpenAPI 3.1 schemas are JSON Schema 2020-12 (`ajv/dist/2020`).

## Implementation

1. A test helper that takes a route, a method, a status and a body, finds the operation in
   `openapi.json`, and checks that the status is listed and the body matches its schema
   (`$ref`s resolved). An unlisted status fails.
2. Call it from the facilitator's route tests (`verify-route`, `settle-route`, `discovery`,
   `search`, `refusals`, `api-key-route`, the `/supported` and `/health` tests) on every answer
   they already read.
3. Call it from `apps/router/test/router.test.ts` on the router's own answers.
4. Check the request fixtures of those tests against the document's request schemas, so the
   document and upstream's zod schemas agree.
5. Add `apps/facilitator/openapi.json` to `paths-ignore` in
   `.github/workflows/deploy-production.yml`. Since #409 only the router's image uses it, so a
   change to the document alone restarts testnet's facilitator for nothing.
6. Update the README's `## openapi.json` section: what is now checked, and what is not.

## Acceptance Criteria

- [ ] A status or an answer's field that the code changes and the document doesn't fails a test,
      for the facilitator and for the router's own answers
- [ ] Every status a test reads is listed in the document, or the test fails
- [ ] The request fixtures pass the document's request schemas
- [ ] A change to `openapi.json` alone starts no deploy of testnet's facilitator
- [ ] `apps/facilitator/README.md` says what the tests check and what they leave out: an answer
      no test reads, and the prose

## Notes

- Left out: a branch no test reaches can still drift, and so can the prose. A route table that
  builds Express, the router and the document from one source would remove drift fully (~40 h,
  both processes rewritten); not planned.
- Left out: validating live requests with the document (`express-openapi-validator`). It would
  change the 400 answers on the payment path and duplicate `parsePaymentRequest`.
