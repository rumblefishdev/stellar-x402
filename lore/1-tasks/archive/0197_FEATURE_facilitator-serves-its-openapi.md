---
id: "0197"
title: "Let the API hub read the facilitator's OpenAPI document, and drop its hand copy"
type: FEATURE
status: completed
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
  - date: "2026-12-28"
    status: completed
    who: karolkow
    note: >
      The router serves the document (#409, #423, #424, live since the fourteenth deploy, #426), and
      the hub's page reads it there (sorobanscan-api-portal#19, uploaded). Checked on production: the
      page draws the document's six routes, and its download is byte for byte what the router answers.
---

# Let the API hub read the facilitator's OpenAPI document, and drop its hand copy

## Summary

The API hub's reference page for x402 renders a hand copy of `apps/router/openapi.json`. Every
change to the API needs a second pull request in another repository, and until it is deployed the
page is wrong. The router answers the document at the public address, from its own image, and the
hub reads it there.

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

- [x] The document describes every public route, and a route added to the facilitator and left out of
      the document fails a test
- [x] The router answers `GET /openapi.json` from its image, readable from any origin there only
- [x] The hub's reference page for x402 renders the document the public address serves, and nobody
      copies it by hand

## Design Decisions

### Emerged

1. **The hub's old address isn't redirected.** `/api/docs/x402/openapi.json` held the copy. The
   redirect (soroban-block-explorer#851) was reverted before any release (#863): the address was a
   month old and no program fetched it regularly. The file was deleted from the hub's bucket, so the
   address opens the site's HTML page.
2. **The hub's tests use a short fixture, not a copy of the document.** The test that held the quick
   start's paths against the copy went with it: it compared them with an old document.

## Out of scope

- The quick start's examples in the hub: they are written by hand.
- Removing `apps/portal-web` (0158).
