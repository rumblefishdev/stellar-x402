---
id: "0200"
title: "Catalog upto settlements, once a zero-amount upto has a way to list"
type: FEATURE
status: backlog
related_adr: ["0008", "0018"]
related_tasks: ["0015", "0178"]
tags: [facilitator, bazaar, upto, priority-low, effort-small]
links:
  - ../../../apps/facilitator/src/catalog/cataloger.ts
history:
  - date: "2026-12-21"
    status: backlog
    who: akot
    note: >
      Spawned from 0178. 0178 added the catalog's schemes column that `notCataloged` waited for,
      but left the guard: removing it makes every zero-amount `upto` a catalog internal error.
---

# Catalog upto settlements, once a zero-amount upto has a way to list

## Summary

`upto` settlements stay out of the catalog, its listing and its header: `notCataloged` in
`apps/facilitator/src/catalog/cataloger.ts` (0015, slice 3 decision 9). It waited for 0178's schemes
column, which is now in, so `scheme=upto` can find a listing. Before the guard goes, decide what a
zero-amount `upto` does to the catalog.

## Context

- A zero-amount `upto` settles with nothing sent (0015, decision 8), so its success record has no
  ledger. `catalog()` answers a success without a ledger with `internalError("no_ledger")`, logged
  and counted, so with the guard removed every zero-amount `upto` would raise a catalog error.
- An `exact` payment of 0 is refused at `/verify`, so the catalog has never listed a resource
  nothing was paid for, apart from the operator's seed (ADR 0008). Whether a payment that moved
  nothing may add or refresh a listing is ADR 0008's question.
- Until then a seller's `upto` offers reach the catalog only from the seller's own 402, which
  both the seed (0155) and an `exact` payment's check read whole, and `scheme=upto` finds those.

## Implementation

- Decide whether a zero-amount `upto` lists. If it does, write the listing without a ledger, as the
  seed does (`ledger: null`). If it doesn't, pass it over without an error.
- Remove `notCataloged` and its three callers (the listing, the header and `onSuccess`), and invert
  `test/cataloger.test.ts`'s "upto stays out" case.
- Docs: README's upto section and the `notCataloged` note in 0015's decision 9.

## Acceptance Criteria

- [ ] A settled `upto` payment with an amount over zero is cataloged as an `exact` one is, and
      `scheme=upto` finds it
- [ ] A zero-amount `upto` raises no catalog internal error, and its listing follows the decision
- [ ] `notCataloged` is gone
