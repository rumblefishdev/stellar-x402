---
id: "0041"
title: "Two end-to-end example integrations"
type: FEATURE
status: active
owner: akot
related_adr: []
related_tasks: ["0037", "0136", "0140", "0102", "0126", "0132", "0165", "0042"]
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

**Current state (2026-12-01):** built, deployed and proven; closes after this branch's merge.
The crate part is 0165. Prices API sells on production (stellar-prices-api #437, with the path
guard #440, released in #441), SorobanScan on its testnet deployment (soroban-block-explorer
#765), both at testnet terms, 0.001 or 0.005 USDC. The buyer, its evidence run and its README
are in [`examples/pay-per-request`](../../../../examples/pay-per-request); the evidence run on
the public addresses passed on 2026-11-30 and again, on the reviewed code, on 2026-12-01
(criteria below). The plan's "Status" has the record.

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

- akot: the buyer's SDK reports a request the seller refused without a settlement (403, 404, 5xx)
  as `payment_unknown`, counts its price against the budget and drops the seller's answer. So a
  buyer never reads `sandbox_scope` or `no_data`. Decide before pubnet: leave it, or let the
  seller say in the answer that it did not settle.

## Acceptance Criteria

- [x] Two examples, each run end to end on testnet with the settled transaction hashes recorded.
      2026-12-01, ledgers 6021053 to 6021063, files in `examples/pay-per-request/test/live/results/`:
      Prices API `price` `fb6b2f68…322c`, `ohlcv` `874ee98d…ed26`, `batch` `f04aa2f7…78b6`;
      SorobanScan `events` `ede45c7f…dbcd`, `interface` `01cd30a2…10e2`, `transaction`
      `a85642bf…f606`. Two refusals settled nothing; the buyer's USDC fell by exactly 0.014. It
      is the rerun on the reviewed code; the first run, 2026-11-30, ledgers 6003788 to 6003798,
      is in the plan's Status.
- [x] Each has a README a developer can follow from a clean checkout: one README for both,
      [`examples/pay-per-request/README.md`](../../../../examples/pay-per-request/README.md)
- [x] Each example's routes are listed in the testnet Bazaar, one listing per route: the
      evidence run of 2026-12-01 found, within 60 s of each settlement, exactly one listing of
      the route, by its template, at its price and to the `payTo` of the seller's 402

## Design Decisions

### From Plan

1. Decisions 1 to 6 of [notes/S-design.md](notes/S-design.md), akot's: pay per request on our
   two products, USDC, `/x402/v1/`, testnet through this facilitator first, pubnet later, no
   OpenZeppelin hybrid.

### Emerged

2. Decisions 7 to 16 of the design, Claude's calls (akot confirmed 11 and 14 to 16 on
   2026-12-01, 11 with the sellers' 5xx alarms as built), and the cuts each repository's task
   records: 0165's four (no `Listing::path_schema`, no public `with_route_listing`, a lazy gate's
   failed read answers as upstream, it is not remembered), Prices 0356's and SorobanScan 0682's
   "Emerged".
3. **One README for both examples:** the buyer is one program and the two sellers differ only in
   their routes, so a second README would repeat the first.
4. **The path guard shipped first, as its own task (Prices 0357):** found in the review of #437;
   the paid routes added a second keyless resource with the same hole.
5. **SorobanScan's testnet deployment was deployed by hand** (`make -C infra deploy-testnet`):
   that is its testnet process; production has no x402 settings.

## Future Work

Kept here, not as tasks, at akot's word (30.11): stage 2, pubnet, is in Prices 0356's and
SorobanScan 0682's Future Work, as are the crate's points. Also open:

- `decompiled` as a paid route, the hub's documentation page for paid access, a second asset;
- the buyer's SDK reading a refusal after a sent payment ("Open" above);
- `pathParams` in a 402 keep the raw, percent-encoded path segment, as upstream's do
  (`USDC%3AGA5Z…`), and a settlement with such a path puts it in the listing's example: decide
  before pubnet whether the crate decodes it;
- fairness between callers of the paid routes: neither the gateways' buckets nor Cloudflare's
  per-address limit give it, so one caller can use up a bucket for everyone;
- the buyer has no deadline of its own (the platform's fetch waits 300 s), and an answer whose
  body fails after a settled payment loses the transaction hash;
- the evidence run checks that each transaction succeeded, not its amount, payer and `payTo`, and
  reads the balance before the refusals' signed payments expire (300 s);
- M2: 0132 will cite this run under D4 and D5, as "used by two live sellers" (karczuRF in #282,
  2026-12-01), not as the example-integrations line item, which stays in Tranche #3 as
  `docs/scf/milestone-1-evidence.md` quotes the RFP's plan. The citation is 0132's to write.
