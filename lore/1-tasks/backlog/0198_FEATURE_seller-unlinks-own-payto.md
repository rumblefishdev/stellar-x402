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
  - date: 2026-12-21
    status: backlog
    who: okarcz
    note: >
      Adam's review of #407: `keys unlink` runs on pubnet too, as the operator's incident tool
      (okarcz agreed); Summary corrected, since `keys unlink` is refused on pubnet as well.
---

# Let a seller unlink and list its own payTo links

## Summary

A seller links its payTo to its API key's owner through `/links/challenge` and `/links/proof`
(0015 slice 5), but it can't remove a link or see its links. Only the operator can, with `keys
unlink` and `keys links`, and both `keys link` and `keys unlink` are refused on pubnet. On mainnet
a seller that sold or retired a payTo, or linked one by mistake, keeps the link until another
owner proves the payTo, and the operator can't remove it either, even in an incident.

## Context

Found in the code review of 0015 slice 5 PR 1 (2026-12-18, D3), and kept out of that PR's scope.
While a link stands, the owner's key can set the amount of facilitator-delegated `upto` payments
to that payTo (ADR 0018).

## Decisions

1. **`keys unlink` runs on pubnet** (decided by okarcz on 2026-12-21, on Adam's review of #407).
   Unlinking only takes authority away: a tricked operator costs a seller an outage until it
   proves again, not money. `keys link` stays testnet only (0015 slice 4 decision 2), since a
   link nobody proved would set amounts on mainnet.

## Implementation

- `keys unlink` allowed on pubnet (`main.ts`'s testnet check covers `link` only), with its test
  in `keys.test.ts`, and the README's and ADR 0018's "only testnet allows" lines changed.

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
- [ ] The operator removes a link on pubnet with `keys unlink`; `keys link` stays refused there
