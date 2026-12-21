---
id: "0197"
title: "Let the API hub read the facilitator's OpenAPI document, and drop its hand copy"
type: FEATURE
status: active
owner: karolkow
milestone: 3
related_adr: ["0016"]
related_tasks: ["0106", "0158", "0179"]
tags: [facilitator, router, portal, docs, priority-low, effort-small, platform]
links:
  - https://github.com/rumblefishdev/sorobanscan-api-portal/pull/17
history:
  - date: "2026-12-17"
    status: backlog
    who: karolkow
    note: >
      From 0179: its last open point is a second pull request that only copies `openapi.json` into
      the API hub's repository.
  - date: "2026-12-18"
    status: active
    who: karolkow
    note: >
      Started. The hub reads the document from this repository's `deploy/production` branch, so the
      facilitator and the router don't serve it.
---

# Let the API hub read the facilitator's OpenAPI document, and drop its hand copy

## Summary

The API hub's reference page for x402 renders a hand copy of `apps/facilitator/openapi.json`. Every
change to the API needs a second pull request in another repository, and until it is deployed the
page is wrong. The hub reads the document from this repository's `deploy/production` branch instead,
the branch our deploys are built from.

## Context

- The copy is `public/docs/x402/openapi.json` in `rumblefishdev/sorobanscan-api-portal`. That
  repository's README already says that once the facilitator serves the document, the page should
  read it from there.
- The Prices API serves its document at `/api-docs-json` with `Access-Control-Allow-Origin: *`,
  since the hub fetches it from another origin.
- `GET /openapi.json` on the facilitator's address is a 404 today. The router forwards only the
  paths it knows (`apps/router/src/router.ts`).
- The document is written by hand and no test compares it with the routes. It already lacks
  `/discovery/search` (`apps/facilitator/src/http/app.ts`).

## Implementation

1. The document describes the one public address, with the router's own answers, and
   `/discovery/search`. A test fails when the document and the app's routes differ.
2. The router answers `GET /openapi.json` with the document from its own image, readable from any
   origin on that path only (the owner, 2026-12-21; replaces reading it from GitHub and the hub's
   copy). ADR 0016 and the threat model say so.
3. The hub's reference page reads it live from the public address, and its download saves the
   document the page fetched: the hub keeps no copy (sorobanscan-api-portal).
4. `apps/facilitator/README.md` no longer tells the reader to replace the copy.

## Acceptance Criteria

- [ ] The document describes every public route, and a route added to the facilitator and left out of
      the document fails a test
- [ ] The router answers `GET /openapi.json` from its image, readable from any origin there only
- [ ] The hub's reference page for x402 renders the document the public address serves, and nobody
      copies it by hand

## Out of scope

- The quick start's examples in the hub: they are written by hand.
- Removing `apps/portal-web` (0158).
