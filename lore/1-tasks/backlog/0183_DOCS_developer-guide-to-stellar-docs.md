---
id: "0183"
title: "Carry the role-based developer guide to stellar/stellar-docs"
type: DOCS
status: backlog
milestone: 3
related_adr: ["0001"]
related_tasks: ["0075"]
tags: [docs, dev-tools, priority-medium, effort-small]
links: []
history:
  - date: "2026-12-14"
    status: backlog
    who: bstruzyk
    note: >
      Spawned from 0075: the guide is written in this repo's `docs/developer-guide/` first, and
      the PR to `stellar/stellar-docs` that ADR 0001 names comes after it.
---

# Carry the role-based developer guide to stellar/stellar-docs

## Summary

As a developer reading Stellar's docs, I want the x402 guide (seller, client, agent) there, so
that I find it where I look for Stellar guides and not only in this repo.

## Context

- RFP 07 asks for a "Role-based developer guide for Stellar Developer Docs"
  (`docs/rfp/07-x402-facilitator-bazaar.md`); ADR 0001 puts it in a fork of `stellar/stellar-docs`.
- 0075 writes the guide in `docs/developer-guide/` first, where it is reviewed beside the code it
  names (0075, Design Decisions, 1).

## Implementation

- Fork `stellar/stellar-docs`, place the guide where its contributing guide says x402 or payment
  docs go, in its format (MDX, sidebars), and open the PR.
- Keep one source: `docs/developer-guide/` says which version went upstream, or links to it once
  merged.

## Acceptance Criteria

- [ ] A PR to `stellar/stellar-docs` carries all three roles of the guide from 0075
- [ ] `docs/developer-guide/` names the upstream PR and what differs from it, if anything
