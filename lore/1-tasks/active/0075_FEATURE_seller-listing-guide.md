---
id: "0075"
title: "Seller guide to getting a service listed in the Bazaar"
type: FEATURE
status: active
owner: bstruzyk
milestone: 3
related_adr: ["0001", "0008", "0010"]
related_tasks: ["0063", "0085", "0102", "0163", "0094", "0164", "0107", "0190"]
tags: [docs, bazaar, dev-tools, priority-medium, effort-small]
links: []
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
---

# Seller guide to getting a service listed in the Bazaar

## Summary

As a seller, I want a short guide that tells me how my service gets into the Bazaar and how to
check it did, so that a new service can be found without waiting for a buyer who already knows it.

## Context

- After 0063 a listing's content comes from the seller's own unpaid 402, and a settled payment only
  triggers that check (RFP 07 asks for cataloging on `PaymentPayload`; the architecture document
  rules out a separate registration process).
- The largest public x402 catalog documents the same path: the seller pays once for its own
  endpoint. The amount goes back to the seller's wallet; the facilitator pays the network fee.
- RFP 07's "seller-side helpers for discovery metadata" are covered by upstream's
  `declareDiscoveryExtension`, already used in `examples/http-api`.
- The TypeScript SDK adds two helpers a seller's guide can name. 0102 (M2): the catalog's answer
  after a settlement, `readCatalogAnswer` in `@stellar-x402/sdk/seller`
  (`packages/sdk/src/seller/catalog.ts`, used in `examples/http-api/src/app.ts`): `processing` or
  refused with the reason.
  0163 (M3): `validateListing`, the no-payment check this task left as a possible follow-up.
- The RFP also asks for a "Role-based developer guide for Stellar Developer Docs" and a "UX
  enabling developers to deploy discoverable endpoints in under an hour"
  (`docs/rfp/07-x402-facilitator-bazaar.md`, lines 123 and 97–98). This guide is the seller's
  part of both; `docs/planning/m1-epics.md` puts both out of Tranche 1.
- `stellar/stellar-docs` already covers the other roles (checked 2026-12-15):
  `docs/build/agentic-payments/x402/quickstart-guide.mdx` (a client paying from code) and
  `seller-and-agent-guide.mdx` (PR #3117, merged 2026-11-13: a discoverable endpoint and an agent
  that discovers and pays), both on the stock `@x402` packages. Its `CONTRIBUTING.md` refuses
  marketing copy for a contributor's own product and sends third-party tools to the list pages
  built for them; for a facilitator that is `### Community Facilitators` in `x402/index.mdx`
  (0190).
- A `payTo` that can't receive the asset (no account, no trustline, one not authorized) makes every
  buyer's client stop before signing, so the seller sees only unpaid requests and the catalog never
  gets a payment (0094, R-what-the-seller-sees). Nothing can tell the seller after the fact; a
  check before the first sale can. CDP's and Solana's seller docs open with the same step (0094,
  R-prior-art). A contract `payTo` needs a first balance of a SAC token instead: `/verify` refuses
  one without it as `invalid_exact_stellar_pay_to_balance_missing` (`settlement/verify.ts`, on
  develop; added under 0107, still active for its other parts).
- 0164 gave the seller a reader for `/verify`'s refusals: `readVerifyRefusal` in
  `@stellar-x402/sdk/seller` (`packages/sdk/src/seller/refusal.ts`).
- Measured 2026-12-16 (Testnet runs): an `exact` settle whose payer is its own `payTo` passes on
  Stellar and is cataloged. `upto` refuses `from == to` (ADR 0010, D7), and search's ranking does
  not count a seller paying its own `payTo` among a listing's distinct wallets
  (`port-contracts.ts`, "never counts a seller paying its own payTo"), so a self-payment lists a
  route and adds no rank.
- A seller learns a refusal at two depths (checked 2026-12-11). At settlement, the
  `EXTENSION-RESPONSES` header (what `readCatalogAnswer` reads) says `processing` or `rejected` with
  one of the reasons in `REJECT_REASONS` (`packages/bazaar/src/limits.ts`): `invalid_extension`,
  `invalid_info`, `invalid_resource_url`, `resource_not_public`, `too_large`, `schema_too_complex`,
  `unsupported_version`, `internal_error`. After it, the check of the seller's own 402
  (`cataloger.ts`, `seller-check.ts`: `not_402`, `unreadable_402`, `no_listing`, `other_pay_to`,
  `too_large` and the seller-fetch codes) is kept in the attempt's record only: no header or route
  shows it to the seller (0102's README: "Whether the route was then cataloged isn't sent back
  today"). The seller sees only whether `GET /discovery/resources?payTo=` lists the route.
- A Rust page exists (0140, 2026-12-14): `docs/guides/rust-seller.md`, a seller's first paid
  request on testnet with the Rust crate, which leaves the listing to this guide. The guide links it
  for a seller in Rust, and the Rust page stays where it is (merged from develop, 2026-12-16).

## Implementation

- A seller guide in `docs/developer-guide/` (Design Decisions, 1). First: make sure `payTo` exists
  and holds a trustline to each classic asset it is paid in, checked with `checkTrustline` from
  `@stellar-x402/sdk/seller`, or with the `stellar` CLI or Horizon for a seller outside TypeScript;
  for a contract `payTo`, send it a first amount (`invalid_exact_stellar_pay_to_balance_missing`
  otherwise). Name the refusal reader from 0164 (`readVerifyRefusal`) for the seller's log. Then:
  declare the route with `declareDiscoveryExtension`; pay once for it with any x402 client; read
  the catalog's answer with `readCatalogAnswer`; check `GET /discovery/resources?payTo=<account>`.
  Then what to fix, at both depths (Context): each `REJECT_REASONS` reason with its fix; and, for
  `processing` with no listing, the conditions the seller's unpaid 402 must meet, each a check the
  seller can run with `curl` (a `402`, no redirect, public `https`, an answer within the 10 s
  deadline, a readable `PAYMENT-REQUIRED`, the same `payTo` and network, a `bazaar` extension within
  the size limit), drawn from the codes in `seller-check.ts`, `cataloger.ts` and the seller-fetch
  guard (`not_https`, `not_public`, `redirect`, …) without naming them, since the seller never
  sees them.
- Measure on testnet whether a self-payment settles and is cataloged; write the result into the
  guide.
- Time a developer new to the project following the seller part on testnet, and record it.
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
      the listing appears (trial run, 2026-12-16)
- [x] The guide names every reason `EXTENSION-RESPONSES` can carry, with the fix, and for a
      `processing` with no listing, each condition of the seller's 402 the later check refuses,
      with a way to check it
- [x] Whether a self-payment is cataloged is measured on testnet and stated in the guide
- [x] Given a developer new to the project, when they follow the seller part on testnet, then
      their service is listed within an hour, timed and recorded
      (20:03, by someone who knows the project: Design Decisions, 3)
- [x] The guide's README sends a client and an agent to the pages that cover them
- [x] The seller part starts with checking that `payTo` exists and can receive each asset it
      offers, for a G-account and a contract `payTo`, and a non-TypeScript way to check it (the
      G-account path run in the trial; the contract `payTo` commands not run)

## Testnet runs

### Self-payment (criterion 3)

`examples/http-api/test/live/self-payment.ts`: pays a route not yet listed once from its own
`payTo`, reads the catalog for 90 s, and, when it wasn't listed, pays once more from a second
account after the route's minute. Writes `results/self-payment.json` beside it.

Run 2026-12-16 08:54 UTC, on `https://played-dam-its-distributor.trycloudflare.com/weather`, `payTo`
`GBRV7T3JQKRPYXW43VXZE636YNSBWKADJ2UBX7VMBZDPCMT5QEPXRMN5`, 0.001 USDC: settled in
`f4e49b3fdd910379a8cdc8ba99a66572330d986b1953366d604551f5f153bd98` (ledger 6277526, sent and paid
for by the facilitator's channel account `GBIR3BDR…`); Horizon's effects debit and credit `payTo`
the same 0.001 USDC, so its balance didn't move; listed at 08:54:45, a second after the
transaction. The second account wasn't needed. The guide now has the seller pay itself.

### Timed run (criteria 1 and 4)

The seller part followed from the start, on testnet, with the clock running. Who runs it and how
well they know the project is written down with the result, since the criterion asks for a
developer new to the project.

Rules: start from a clean folder and no testnet account; read only `seller.md` and what it
links; note each step's time and every place it stopped or misled. The clock stops when
`GET /discovery/resources?payTo=` lists the route.

Run 2026-12-16 by bstruzyk, who knows the project, so the criterion's "new to the project" is
not met to the letter; the owner took this run for it (Design Decisions, 3). Wall time from
"start" to the runner reporting the route listed, the guide's fixes and the runner's questions
included (the clock was marked paused 25 s in, but the work went on). Each step ends when the
runner reported it in the session; the catalog listed the route at 09:54:45 CET, 18:13 in.

| Step                                                     | Minutes | Stopped or misled by                                                                                                |
| -------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------- |
| What you need and 1. `payTo` can be paid (09:36:32–)     | 9:14    | no key generation before Friendbot; `curl -sf` hid its 400; no `stellar` CLI and no key named `seller` (both fixed) |
| 2. Route with the `bazaar` extension (clone, build, run) | 3:21    | code shown with no word on running the example (fixed)                                                              |
| 3. Unpaid `402` checked through the tunnel               | 2:35    |                                                                                                                     |
| 4. One payment from `payTo` to itself (faucet, script)   | 3:19    |                                                                                                                     |
| 5. Route found in the Bazaar (–09:56:35)                 | 1:34    |                                                                                                                     |
| **Total**                                                | 20:03   | under the hour                                                                                                      |

The runner had a fresh clone of the branch, the example behind `cloudflared`, and the self-payment
script in step 4 (`results/self-payment.json`).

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

3. **The trial run stands for the timed one** (owner, 2026-12-16): the hour criterion is met by
   bstruzyk's run, 20:03 from start to the route listed, though the runner knows the project. Its time
   includes stopping to fix three gaps in the guide, which a new developer now won't meet.
   Rejected: a second run by a teammate new to the Bazaar (left possible, not required).
