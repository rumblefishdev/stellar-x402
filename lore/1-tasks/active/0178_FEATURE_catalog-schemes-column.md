---
id: "0178"
title: "Store each catalog entry's schemes, so the scheme filter works once upto is cataloged"
type: FEATURE
status: active
owner: akot
milestone: 3
related_adr: []
related_tasks: ["0015", "0032"]
tags: [facilitator, bazaar, discovery, upto, priority-low, effort-small]
links: []
history:
  - date: "2026-12-07"
    status: backlog
    who: okarcz
    note: >
      Split from 0015: the column and the filter don't depend on the upto spec upstream (#3781),
      and can land before upto is cataloged.
  - date: "2026-12-21"
    status: active
    who: akot
    note: >
      Started: with 0109 it is what keeps `/supported` from listing `upto`, and so 0187 from
      publishing the crate. Discovery's code is Karol's, so the change is agreed with him first.
---

# Store each catalog entry's schemes, so the scheme filter works once upto is cataloged

## Summary

`/discovery/resources` and the catalog search answer the `scheme` filter with a shortcut: `exact`
matches every entry, any other scheme matches none. That's only right while `exact` is the only
scheme the facilitator settles. Store the schemes each entry accepts and filter on them, so that
once 0015 lists `upto`, a `scheme=upto` query finds the entries that accept it.

## Context

- From 0032 and the PR #50 discussion, carried in 0015 until now. The shortcut is
  `CATALOGED_SCHEMES` in `apps/facilitator/src/http/discovery.ts`, also used by
  `http/search.ts`.
- An upsert merges `accepts` by `scheme + network + asset` (`adapters/rules.ts`), so one entry can
  hold both `exact` and `upto`.
- `pnpm seed` lists a seller's `upto` offers too, while #391 keeps `upto` payments out of the catalog
  until this task. Mainnet's seeding of 2026-12-17 wrote none (1,553 listings, all `exact`), but a
  later run can.
- This touches the Discovery code, so agree with whoever owns it at the time before starting.

## Implementation

- Add a `schemes text[]` column with a GIN index, kept in step with `accepts[].scheme` on every
  upsert, like `extension_keys` (`adapters/postgres-catalog.ts`, `postgres-schema.ts`). Do the
  same in the in-memory store.
- Backfill the existing rows from their `accepts`.
- Filter on `schemes @> ARRAY[$scheme]` in both the resources list and the search, and remove
  the `CATALOGED_SCHEMES` shortcut. An unknown scheme then returns an empty page from the query
  itself.

## Acceptance Criteria

- [ ] Every catalog row has `schemes` filled from its `accepts`, existing rows included
- [ ] `scheme=exact` returns only entries that accept `exact`, and a test entry that accepts
      `upto` is found by `scheme=upto` in both the resources list and the search
- [ ] `CATALOGED_SCHEMES` is gone, and the existing discovery and search tests pass
