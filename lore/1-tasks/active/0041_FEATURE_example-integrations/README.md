---
id: "0041"
title: "Two end-to-end example integrations"
type: FEATURE
status: active
owner: akot
related_adr: []
related_tasks: ["0037", "0136", "0140", "0102", "0126", "0132"]
tags: [examples, docs, priority-medium, effort-large]
links:
  - ../../../../docs/rfp/07-x402-facilitator-bazaar.md
history:
  - date: "2026-10-13"
    status: backlog
    who: karolkow
    note: >
      Spawned from 0037: its paid test endpoint became examples/http-api, a test seller and only
      the seed of Example 1, so the RFP deliverable gets its own task.
  - date: "2026-11-26"
    status: active
    who: akot
    note: >
      Started. Example 1: stellar-prices-api sells its data through x402 (the Rust crate's axum
      layer), bought with the TypeScript SDK. Example 2: an agent buys the facilitator's API key
      through x402, with no Discord sign-in, on a paid plan for a period, its account the paying
      address.
  - date: "2026-11-27"
    status: active
    who: akot
    note: >
      Scope changed by akot. The two examples are now pay-per-request routes on production in
      Prices API and SorobanScan: testnet payments first, pubnet when this facilitator serves it.
      The key sale of the entry above was built and run locally (two testnet purchases) and is
      closed: none of it ships. Design and plan are in notes/; the build runs in a new session.
---

# Two end-to-end example integrations

## Summary

The RFP lists "Two end-to-end example integrations" among the expected deliverables
(`docs/rfp/07-x402-facilitator-bazaar.md`). They are our own two data products: Prices API and
SorobanScan each sell three routes per request for USDC through x402, with no API key, settled by
this project's facilitator and listed in its Bazaar. A buyer in this repository pays each route
and records the evidence.

## Status: Active

**Current state (2026-11-27):** the crate (0165), both sellers and the Cloudflare rule are built;
the sellers' pull requests are open and not deployed. The buyer, its evidence run and its README
are in `examples/pay-per-request`. The whole path ran on this machine with real testnet
settlements: six routes paid, six listings in a local catalog, two refusals that cost nothing
(the record is in the plan's "Status"). Next: akot merges and deploys the sellers; then one
evidence run against the public addresses, which is what the criteria below ask for.

- Design, with every decision and who made it: [notes/S-design.md](notes/S-design.md)
- Plan, task by task across four repositories: [notes/G-plan.md](notes/G-plan.md)

## Context

- Both products are Rust/axum on AWS Lambda, so both use this repository's Rust crate (0136).
  The crate first gains route templates in a listing (0140's item) and a gate that connects on
  the first request; that is a task of its own, spawned from this one.
- This facilitator refuses pubnet until 0126 and the config's unlock, so stage 1 pays on testnet
  and testnet is a sandbox: SorobanScan sells testnet data on its testnet deployment, Prices API
  a narrowed scope. Stage 2 is pubnet, by settings.
- `examples/http-api` (0037) stays the test seller it is.
- A seller run on `localhost` is refused by the catalog (0054); these sellers have public
  addresses.

## Open

- akot: Claude's calls 11 and 14 to 16 in the design, made after the builder check.
- akot: the buyer's SDK reports a request the seller refused without a settlement (403, 404, 5xx)
  as `payment_unknown`, counts its price against the budget and drops the seller's answer. So a
  buyer never reads `sandbox_scope` or `no_data`. Decide before pubnet: leave it, or let the
  seller say in the answer that it did not settle.
- The RFP's tranche plan, as `docs/scf/milestone-1-evidence.md` quotes it, puts the example
  integrations in Tranche #3, and 0132 (the M2 package) does not list them. In M2 this work is
  evidence of D4 and D5 in use.

## Acceptance Criteria

- [ ] Two examples, each run end to end on testnet with the settled transaction hashes recorded
- [ ] Each has a README a developer can follow from a clean checkout
- [ ] Each example's routes are listed in the testnet Bazaar, one listing per route
