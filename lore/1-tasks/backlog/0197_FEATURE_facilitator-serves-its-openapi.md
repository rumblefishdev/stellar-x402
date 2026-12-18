---
id: "0197"
title: "Serve the facilitator's OpenAPI document, and drop the API hub's hand copy"
type: FEATURE
status: backlog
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
---

# Serve the facilitator's OpenAPI document, and drop the API hub's hand copy

## Summary

The API hub's reference page for x402 renders a hand copy of `apps/facilitator/openapi.json`. Every
change to the API needs a second pull request in another repository, and until it is deployed the
page is wrong. The facilitator serves the document itself and the hub reads it from there, as it
already does for the Prices API.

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

1. The document describes `/discovery/search`, and a test fails when the document and the app's
   routes differ.
2. The facilitator answers `GET /openapi.json` with the document and the header that lets a page on
   another origin read it. The file is in the image.
3. The router forwards `/openapi.json` to the default network's facilitator.
4. Once both are deployed, the hub's page reads the document from the facilitator. The copy's
   address, `/api/docs/x402/openapi.json`, is public: decide whether it redirects or goes.
5. `apps/facilitator/README.md` no longer tells the reader to replace the copy.

## Acceptance Criteria

- [ ] `GET https://x402-facilitator.sorobanscan.com/openapi.json` answers the document, and a page on
      `sorobanscan.com` can read it
- [ ] A route added to the facilitator and left out of the document fails a test
- [ ] The hub's reference page for x402 renders the served document, and its repository holds no copy

## Out of scope

- The quick start's examples in the hub: they are written by hand.
- Removing `apps/portal-web` (0158).
