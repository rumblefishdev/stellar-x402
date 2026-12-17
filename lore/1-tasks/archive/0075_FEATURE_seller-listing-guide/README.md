---
id: "0075"
title: "Seller guide to getting a service listed in the Bazaar"
type: FEATURE
status: completed
owner: bstruzyk
milestone: 3
related_adr: ["0001", "0008", "0010"]
related_tasks: ["0063", "0085", "0102", "0163", "0094", "0164", "0107", "0190"]
tags: [docs, bazaar, dev-tools, priority-medium, effort-small]
links:
  - "https://github.com/rumblefishdev/stellar-x402/pull/392"
history:
  - date: "2026-10-27"
    status: backlog
    who: karolkow
    note: >
      Spawned from 0063: a listing enters only through a settled payment, so a new seller needs one
      paid call of its own to appear in the catalog.
  - date: "2026-10-28"
    status: backlog
    who: karolkow
    note: >
      Scope cut to a written guide, as the largest public catalog does; the helper command that
      pays for the seller is dropped. A no-payment check command stays a possible follow-up.
  - date: "2026-11-06"
    status: backlog
    who: karolkow
    note: >
      Takes in two RFP items no task held: the role-based developer guide and the "deploy in
      under an hour" goal, which the M1 plan leaves out of Tranche 1.
  - date: "2026-11-25"
    status: backlog
    who: akot
    note: >
      Noted under "Context" the two SDK helpers the guide can name: the catalog's answer (0102)
      and the no-payment check (0163).
  - date: "2026-11-26"
    status: backlog
    who: akot
    note: >
      Takes in 0094's recommendation: the guide's first step is checking that payTo can receive
      the asset, the only signal a seller can get before its first payment.
  - date: "2026-12-11"
    status: backlog
    who: bstruzyk
    note: >
      Refreshed against develop: 0085 is done, so its open point goes and the seller-fetch codes
      are named as they are; the balance refusal by its full code, already on develop; the
      refusal reader by name (0164); what is known so far about a self-payment.
  - date: "2026-12-14"
    status: backlog
    who: akot
    note: >
      0140 wrote the Rust seller's page, `docs/guides/rust-seller.md`: a first paid request on
      testnet, with getting listed named only as a next step. Noted under "Open before starting".
  - date: "2026-12-14"
    status: active
    who: bstruzyk
    note: "Started again."
  - date: "2026-12-14"
    status: active
    who: bstruzyk
    note: >
      Where the guide lives is settled: `docs/developer-guide/` in this repo, the PR to
      `stellar/stellar-docs` after it (0190). ADR 0001 and `docs/README.md` amended.
  - date: "2026-12-14"
    status: active
    who: bstruzyk
    note: >
      Re-checked against develop: 0102's `readCatalogAnswer` exists, so the Context no longer says
      nothing reads the catalog's answer; the refusal reasons split into the header's, which the
      seller sees, and the later check's, which it doesn't, and the criterion says so.
  - date: "2026-12-15"
    status: active
    who: bstruzyk
    note: >
      Scope cut to the seller part. `stellar/stellar-docs` already has a neutral client quickstart
      and a seller and agent guide (PR #3117) and refuses pages centred on a contributor's own
      product, so the client and agent parts are dropped and the guide stays in this repo; upstream
      gets a Community Facilitators entry that links to it (0190, rescoped the same day).
  - date: "2026-12-16"
    status: active
    who: bstruzyk
    note: >
      Trial run of the seller part on testnet, untimed: the route was listed, and a payment from
      payTo to itself settles and lists it, so the guide needs one account, not two. Three gaps
      it found are fixed: no key generation before Friendbot, the CLI's install and key name, and
      how to run the example in step 2.
  - date: "2026-12-16"
    status: active
    who: bstruzyk
    note: >
      The trial run is taken as the timed one: 20:03 from start to the route listed. Every
      acceptance criterion is now ticked.
  - date: "2026-12-16"
    status: active
    who: bstruzyk
    note: >
      Review of PR #392 (akot): the guide fixed where it sent a seller wrong (step 5's network,
      the snippet's trust proxy, Host, contract payTo, the listing header, logging, the reason
      tables, curation). Criteria 1, 4 and 6 reopened: the run paid with the script, not the
      guide's pay.ts, the guide changed after it, and the contract commands were not run. The task
      became a directory, its testnet runs in notes/.
  - date: "2026-12-16"
    status: active
    who: bstruzyk
    note: >
      Criterion 4 asks for a developer, as the RFP does, not one new to the project: approved by
      karolkow, who wrote it (Design Decisions, 4). It stays open until a timed run of the guide
      as it stands.
  - date: "2026-12-16"
    status: active
    who: bstruzyk
    note: >
      The RFP's guide for Stellar Developer Docs is read as this seller guide, linked from
      `stellar-docs` by 0190's entry, with the pages already there for the other roles (Design
      Decisions, 2). No sign-off beyond the owner is asked for.
  - date: "2026-12-17"
    status: active
    who: bstruzyk
    note: >
      Criteria 1, 4 and 6 met by a timed testnet run of the guide as it stands, with its pay.ts
      and a contract payTo: the route listed 7:07 after the account was created
      (notes/R-testnet-runs.md).
  - date: "2026-12-17"
    status: completed
    who: bstruzyk
    note: >
      PR #392 merged (21 commits), approved by akot once the review's points were fixed. The
      seller guide in docs/developer-guide/, all six criteria met on testnet. Upstream's link to
      it is 0190.
---

# Seller guide to getting a service listed in the Bazaar

## Summary

As a seller, I want a short guide that tells me how my service gets into the Bazaar and how to
check it did, so that a new service can be found without waiting for a buyer who already knows it.

## Context

A listing enters the Bazaar only through a settled payment, after which the facilitator checks the
seller's own unpaid 402 (0063). The guide takes a seller through that: `payTo` able to receive the
asset (0094), the route's `bazaar` extension, one payment, and what to fix at each depth a listing
can be refused. The details it is written from, with their sources, are in `notes/R-context.md`.

## Implementation

- A seller guide in `docs/developer-guide/` (Design Decisions, 1). First: make sure `payTo` exists
  and holds a trustline to each classic asset it is paid in, checked with `checkTrustline` from
  `@stellar-x402/sdk/seller`, or with the `stellar` CLI or Horizon for a seller outside TypeScript;
  for a contract `payTo`, send it a first amount (`invalid_exact_stellar_pay_to_balance_missing`
  otherwise). Name the refusal reader from 0164 (`readVerifyRefusal`) for the seller's log. Then:
  declare the route with `declareDiscoveryExtension`; pay once for it with an x402 v2 client that
  sends back the 402's `resource` and `extensions` (from `payTo` itself for an `exact` route and a
  `G…` `payTo`, from a second account otherwise); read the catalog's answer with
  `readCatalogAnswer`; check `GET /discovery/resources?network=stellar:testnet&payTo=<account>`.
  Then what to fix, at both depths (Context): no answer at all (`none`, the payment carried no
  `bazaar` block); each `REJECT_REASONS` reason with its fix; and, for
  `processing` with no listing, the conditions the seller's unpaid 402 must meet, each a check the
  seller can run with `curl` (a `402`, no redirect, public `https`, an answer within the 10 s
  deadline, a readable `PAYMENT-REQUIRED`, the same `payTo` and network, a `bazaar` extension within
  the size limit), drawn from the codes in `seller-check.ts`, `cataloger.ts` and the seller-fetch
  guard (`not_https`, `not_public`, `redirect`, …) without naming them, since the seller never
  sees them.
- Measure on testnet whether a self-payment settles and is cataloged; write the result into the
  guide.
- Time a developer following the seller part on testnet, and record it (Design Decisions, 4).
- `docs/developer-guide/README.md` sends a client and an agent to what already covers them: the
  two `stellar-docs` pages above, and `apps/mcp-local`'s README for our MCP server.

## Out of scope

- Client and agent parts of the guide: dropped 2026-12-15 (Design Decisions, 2).
- Anything in `stellar/stellar-docs`: the Community Facilitators entry is 0190.
- A helper command that pays for the seller: dropped 2026-10-28.
- A `seller check <url>` command that tells, without paying, whether the 402 would be listed:
  possible follow-up if sellers ask.

## Acceptance Criteria

- [x] Given the guide and a seller URL with a valid 402, when a seller follows it on testnet, then
      the listing appears (2026-12-17, the guide as it stands, paid with its `pay.ts`; the
      2026-12-16 run paid with the script: `notes/R-testnet-runs.md`)
- [x] The guide names every reason `EXTENSION-RESPONSES` can carry, with the fix, and for a
      `processing` with no listing, each condition of the seller's 402 the later check refuses,
      with a way to check it
- [x] Whether a self-payment is cataloged is measured on testnet and stated in the guide
- [x] Given a developer, when they follow the seller part on testnet, then their service is
      listed within an hour, timed and recorded (until 2026-12-16 "a developer new to the
      project": Design Decisions, 4. 2026-12-17, the guide as it stands: listed 7:07 in, seen by
      the runner 8:17 in)
- [x] The guide's README sends a client and an agent to the pages that cover them
- [x] The seller part starts with checking that `payTo` exists and can receive each asset it
      offers, for a G-account and a contract `payTo`, and a non-TypeScript way to check it (both
      run on 2026-12-17: the contract's `balance` went from "0" to "1" after the guide's
      `transfer`)

## Testnet runs

In `notes/R-testnet-runs.md`: the self-payment (criterion 3) and the timed run (criteria 1 and 4).

## Design Decisions

### Emerged

1. **The guide lives in `docs/` of this repo** (owner, 2026-12-11; amended 2026-12-15): written
   and reviewed here, in `docs/developer-guide/`, beside the code it describes. It was first meant
   to be carried to `stellar/stellar-docs` after; since 2026-12-15 it stays here, and upstream
   gets a list entry that links to it (0190; Design Decisions, 2). ADR 0001 and `docs/README.md`
   say so. Rejected: writing it straight in the `stellar/stellar-docs` fork (review away from the
   code it names), the http-api example's README (too narrow for the seller's steps).

2. **Seller part only** (owner, 2026-12-15): the client and agent parts are dropped. A client
   paying from code and an agent that discovers and pays are already in `stellar-docs`, neutral
   and on the stock packages (Context), and a second, facilitator-centred version would not be
   accepted there. What only this project can tell is the seller's: how a route gets into our
   Bazaar and why it may not. The RFP's "role-based developer guide" is answered by this seller
   part, the existing `stellar-docs` pages for the other roles, and the list entry (0190).
   Rejected: writing all three roles here anyway (duplicates upstream, and nowhere to carry it).
   The RFP's "role-based developer guide for Stellar Developer Docs" is read as met by the three
   together (owner, 2026-12-16): Stellar Developer Docs takes in a page it links to, so this
   guide is part of it once 0190's entry links to it from `stellar-docs`, and the client and agent
   roles are the pages already there. On this reading no deliverable is dropped, and the sign-off
   asked for in the review of PR #392 is not needed. It holds once 0190's entry is merged
   upstream.

3. **The trial run stands for the timed one** (owner, 2026-12-16): the hour criterion was taken
   as met by bstruzyk's run, 20:03 from start to the route listed, though the runner knows the
   project. Its time includes stopping to fix three gaps in the guide, which a new developer now
   won't meet.
   Rejected: a second run by a teammate new to the Bazaar (left possible, not required).
   Reopened in the review of PR #392: a waiver of "new to the project" needs approval beyond the
   task's owner. Superseded by Design Decision 4, which drops that condition.

4. **The hour criterion asks for a developer, as the RFP does** (approved by karolkow, who wrote
   the criterion, as reported by bstruzyk, 2026-12-16): criterion 4 no longer says "new to the
   project". The RFP has the goal once, as a non-functional requirement: "UX enabling developers
   to deploy discoverable endpoints in under an hour" (`docs/rfp/07-x402-facilitator-bazaar.md`,
   lines 97–98). It names no one to run a test, and no test at all; "new to the project" was
   karolkow's own way of making the goal checkable (48bfa78f, 2026-11-06). A run by the guide's
   author meets the criterion; the run's record says who ran it and how well they know the
   project. Rejected: keeping the condition and finding a teammate new to the Bazaar (not asked by
   the RFP, and left possible).
