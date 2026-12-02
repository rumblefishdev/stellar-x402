---
id: "0170"
title: "Small fixes found in reviews: search model URL slash, smoke channels file, cataloger guard test, search card term"
type: BUG
status: active
owner: karolkow
related_adr: []
related_tasks: ["0120", "0063"]
tags: [facilitator, search, signer-pool, docs, priority-low, effort-small]
links: []
history:
  - date: 2026-12-02
    status: active
    who: karolkow
    note: "Task created"
---

# Small fixes found in reviews

## Summary

Four small gaps that reviews found and nobody owned: a search model URL ending in a slash
breaks every call, the testnet smoke script writes its channels file before it knows the
setup landed, the cataloger's `not_success` guard has no test, and the glossary has no entry
for the search card.

## Context

- `apps/facilitator/src/adapters/search-model.ts` builds `${url}/embed` and `${url}/health`.
  With `SEARCH_MODEL_URL=http://search-model:8080/` that asks for `//embed`, the server
  matches exact paths, so every call answers 404 and search falls back to words only
  (review comment on PR #249). No deploy config ends in a slash today; the fix guards a
  hand-typed value.
- `packages/signer-pool/test/live/testnet-smoke.ts` writes `CHANNELS_FILE` right after the
  setup transaction is polled, whatever its status; a failed setup leaves a file naming
  channels that do not exist on chain.
- `apps/facilitator/src/catalog/cataloger.ts` answers `internalError("not_success")` when
  `onSuccess` gets a record in another state; no test runs that line.
- `GLOSSARY.md` has no entry for the search card, which the code also calls
  `catalog_search` and search fields.

## Acceptance Criteria

- [ ] A search model URL with a trailing slash reaches `/embed` and `/health`; a test shows it.
- [ ] The smoke script writes the channels file only after the setup transaction succeeded.
- [ ] A cataloger test runs the `not_success` guard.
- [ ] `GLOSSARY.md` defines the search card and names its other spellings.
