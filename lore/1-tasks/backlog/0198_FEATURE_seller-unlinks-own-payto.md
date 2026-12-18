---
id: "0198"
title: "Let a seller unlink and list its own payTo links"
type: FEATURE
status: backlog
related_adr: ["0018"]
related_tasks: ["0015"]
tags: ["payments", "upto", "effort-small", "priority-low"]
links: []
history:
  - date: 2026-12-18
    status: backlog
    who: okarcz
    note: "Spawned from 0015 slice 5 PR 1 code review (D3)."
---

# Let a seller unlink and list its own payTo links

## Summary

A seller links its payTo to its API key's owner through `/links/challenge` and `/links/proof`
(0015 slice 5), but it can't remove a link or see its links. Only the operator can, with `keys
unlink` and `keys links`, and `keys link` is refused on pubnet. On mainnet a seller that sold or
retired a payTo, or linked one by mistake, keeps the link until another owner proves the payTo.

## Context

Found in the code review of 0015 slice 5 PR 1 (2026-12-18, D3), and kept out of that PR's scope.
While a link stands, the owner's key can set the amount of facilitator-delegated `upto` payments
to that payTo (ADR 0018).

## Implementation

- A route, behind the same API key and `RATE_LIMIT_LINKS` budget, that lists the key owner's
  links on the request's network.
- A route that removes the key owner's link to a payTo. Decide whether it needs a fresh proof
  from the payTo or only the owner's key (the key alone can't take a link it doesn't hold).
- The router forwards both by network, as for `/links/*`.
- README "Linking a payTo", `openapi.json` and ADR 0018's Consequences.

## Acceptance Criteria

- [ ] A seller lists its own links, and only its own
- [ ] A seller removes its own link; another owner's key can't
- [ ] Docs name both routes
