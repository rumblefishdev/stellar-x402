---
title: "Context the guide is written from"
type: research
status: mature
spawns: []
tags: [bazaar, sdk, stellar-docs]
links: []
history:
  - date: 2026-12-16
    status: mature
    who: bstruzyk
    note: "Moved out of the task's README when the task became a directory (review of PR #392)."
---

# Context the guide is written from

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
