---
id: "0075"
title: "Seller guide to getting a service listed in the Bazaar"
type: FEATURE
status: active
owner: bstruzyk
milestone: 3
related_adr: ["0001", "0008", "0010"]
related_tasks: ["0063", "0085", "0102", "0163", "0094", "0164", "0107", "0183"]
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
    status: active
    who: bstruzyk
    note: "Started again."
  - date: "2026-12-14"
    status: active
    who: bstruzyk
    note: >
      Where the guide lives is settled: `docs/developer-guide/` in this repo, the PR to
      `stellar/stellar-docs` after it (0183). ADR 0001 and `docs/README.md` amended.
  - date: "2026-12-14"
    status: active
    who: bstruzyk
    note: >
      Re-checked against develop: 0102's `readCatalogAnswer` exists, so the Context no longer says
      nothing reads the catalog's answer; the refusal reasons split into the header's, which the
      seller sees, and the later check's, which it doesn't, and the criterion says so.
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
  (`docs/rfp/07-x402-facilitator-bazaar.md`). This guide is the seller's part of both;
  `docs/planning/m1-epics.md` puts both out of Tranche 1.
- A `payTo` that can't receive the asset (no account, no trustline, one not authorized) makes every
  buyer's client stop before signing, so the seller sees only unpaid requests and the catalog never
  gets a payment (0094, R-what-the-seller-sees). Nothing can tell the seller after the fact; a
  check before the first sale can. CDP's and Solana's seller docs open with the same step (0094,
  R-prior-art). A contract `payTo` needs a first balance of a SAC token instead: `/verify` refuses
  one without it as `invalid_exact_stellar_pay_to_balance_missing` (`settlement/verify.ts`, on
  develop; added under 0107, still active for its other parts).
- 0164 gave the seller a reader for `/verify`'s refusals: `readVerifyRefusal` in
  `@stellar-x402/sdk/seller` (`packages/sdk/src/seller/refusal.ts`).
- Not measured yet: whether an `exact` settle whose payer is its own `payTo` passes on Stellar and
  is cataloged. If not, the guide says to pay from a second account. Known so far: `upto` refuses
  `from == to` (ADR 0010, D7), and search's ranking does not count a seller paying its own `payTo`
  among a listing's distinct wallets (`port-contracts.ts`, "never counts a seller paying its own
  payTo"), so a self-payment adds no rank even where it settles.
- A seller learns a refusal at two depths (checked 2026-12-11). At settlement, the
  `EXTENSION-RESPONSES` header (what `readCatalogAnswer` reads) says `processing` or `rejected` with
  one of the reasons in `REJECT_REASONS` (`packages/bazaar/src/limits.ts`): `invalid_extension`,
  `invalid_info`, `invalid_resource_url`, `resource_not_public`, `too_large`, `schema_too_complex`,
  `unsupported_version`, `internal_error`. After it, the check of the seller's own 402
  (`cataloger.ts`, `seller-check.ts`: `not_402`, `unreadable_402`, `no_listing`, `other_pay_to`,
  `too_large` and the seller-fetch codes) is kept in the attempt's record only: no header or route
  shows it to the seller (0102's README: "Whether the route was then cataloged isn't sent back
  today"). The seller sees only whether `GET /discovery/resources?payTo=` lists the route.

## Notes before starting

- The agent part points at the MCP server in `apps/mcp-local` (its README's codes table). The MCP
  still shows `unsafe_url` to an agent: it translates the seller-fetch codes (`src/results.ts`),
  as 0085 decided.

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
- Then the other roles of the developer guide: a client paying from code and an agent through the
  MCP server, in the form Stellar's developer docs take.

## Out of scope

- The PR to `stellar/stellar-docs` that carries the guide there: 0183.
- A helper command that pays for the seller: dropped 2026-10-28.
- A `seller check <url>` command that tells, without paying, whether the 402 would be listed:
  possible follow-up if sellers ask.

## Acceptance Criteria

- [ ] Given the guide and a seller URL with a valid 402, when a seller follows it on testnet, then
      the listing appears
- [ ] The guide names every reason `EXTENSION-RESPONSES` can carry, with the fix, and for a
      `processing` with no listing, each condition of the seller's 402 the later check refuses,
      with a way to check it
- [ ] Whether a self-payment is cataloged is measured on testnet and stated in the guide
- [ ] Given a developer new to the project, when they follow the seller part on testnet, then
      their service is listed within an hour, timed and recorded
- [ ] The guide has a part for each role (seller, client, agent)
- [ ] The seller part starts with checking that `payTo` exists and can receive each asset it
      offers, for a G-account and a contract `payTo`, and a non-TypeScript way to check it

## Design Decisions

### Emerged

1. **The guide lives in `docs/` of this repo first** (owner, 2026-12-11): written and reviewed here,
   in `docs/developer-guide/`, beside the code it describes; the PR that carries it to
   `stellar/stellar-docs` comes after, as 0183. ADR 0001 and `docs/README.md` are amended to say
   so. Rejected: writing it straight in the `stellar/stellar-docs` fork (review away from the code
   it names), the http-api example's README (too narrow for three roles).
