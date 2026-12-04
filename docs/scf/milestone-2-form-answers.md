# SCF Milestone 2 — Form Answers (stellar-x402)

> Copy the text inside each blockquote into the matching field of SCF's Build Tranche Completion
> form.
>
> The evidence is in [`milestone-2-evidence.md`](./milestone-2-evidence.md), exported to PDF and
> put in Google Drive next to the video.

Field 1's six headings quote the Tranche #2 line items of the Panel Review response's budget (§1)
word for word.

---

## Field 1 — Tranche Deliverables

> **Tranche #2: the six line items of the approved budget.** Live at
> `https://x402-facilitator.sorobanscan.com` on `stellar:testnet`. Open source, Apache-2.0.
>
> 1. **Bazaar search + ranking engine (relevance + quality score + curation).** Done.
>    `GET /discovery/search` ranks the catalog by vector similarity and full-text search. On the
>    plan's evaluation set (50 queries, 25 resources, grades merged a week before the ranking was
>    first scored on them) nDCG@10 is 0.819; the threshold is 0.75. The quality score and the
>    curation boost are built and unit-tested. Nothing on testnet shows them yet: no listing is
>    curated.
> 2. **MCP discovery server (search + paid-call tools).** Done. Four tools: list, search, inspect
>    and pay. It runs on the agent's machine. An agent in Claude Desktop found one of our live
>    services and paid it 0.001 USDC on testnet. The end-to-end run has 140 checks, none failed.
> 3. **`upto` scheme: `scheme_upto_stellar.md` finalized + submitted to TSC.** Done. Submitted as
>    x402-foundation/x402#3781 on 2026-10-12 and approved by a reviewer from Stellar on 2026-12-01.
>    No code owner has reviewed it yet. The merge is a Tranche #3 line item and is not claimed.
> 4. **SDK helpers: TypeScript.** Done. `@stellar-x402/sdk`: a paying fetch with limits, a
>    trustline check, the facilitator's config, a reader for `/verify` refusals and a Bazaar
>    client. A listing check for sellers, `upto` helpers and the npm release come in Tranche #3.
> 5. **SDK helpers: Rust seller crate (net-new), part 1 of 2.** Done. With the crate
>    `stellar-x402` an axum server returns a 402 with Stellar payment requirements and settles
>    through a facilitator. Two of our own services charge per request with it, on six routes.
> 6. **Security audit engagement & dev-side prep only — routed to SCF Audit Bank, see §2.** Not
>    complete. The engagement has not started: we were told the Audit Bank's application form
>    comes when a tranche is approved, and we have not received it. An auditor can start from the
>    threat model, the facilitator key decision and the `upto` contract's testnet report. The
>    contract's audit scope and three sections of the threat model are not written yet.
>
> The evidence document lists the differences from the approved plan under each deliverable
> (section 3). Not claimed in this tranche: mainnet, packages on npm or crates.io, `upto` in
> `/settle` and in the SDK, the specification's merge, example integrations, an audit engagement
> or report, paying for MCP tools.
>
> Evidence package: <https://drive.google.com/drive/folders/1sY7eIOrIbzmoC2ocax6DRn3c08ljh6ne?usp=drive_link>

---

## Field 2 — Deliverable Verification - Video

> <https://drive.google.com/file/d/1jywlOORpDm46R3MALbzzoHRhdusI_35V/view?usp=drive_link>

---

## Field 3 — Additional Deliverable Verification

> **Evidence package (Google Drive):**
> <https://drive.google.com/drive/folders/1sY7eIOrIbzmoC2ocax6DRn3c08ljh6ne?usp=drive_link>
> — the Milestone 1 folder, now also with `milestone-2-evidence.pdf` and the video
> `Stellar-x402-milestone-2.mp4`.
>
> **Live, no key needed:**
>
> - `https://x402-facilitator.sorobanscan.com/discovery/search?query=what+does+a+lumen+cost+right+now`
> - `https://x402-facilitator.sorobanscan.com/discovery/resources`
> - `https://x402-facilitator.sorobanscan.com/health`
> - `https://prices-api.sorobanscan.com/x402/v1/assets/native/price` (answers 402 with its payment
>   requirements)
>
> **Source code (public, Apache-2.0):**
>
> - Repository: `https://github.com/rumblefishdev/stellar-x402`
> - Search design and measurements:
>   `https://github.com/rumblefishdev/stellar-x402/blob/tranche-2-evidence/docs/adr/0014-bazaar-search.md`
> - The nDCG@10 run and its query set:
>   `https://github.com/rumblefishdev/stellar-x402/tree/tranche-2-evidence/apps/facilitator/test/live`
> - MCP server: `https://github.com/rumblefishdev/stellar-x402/tree/tranche-2-evidence/apps/mcp-local`
> - SDK, TypeScript and Rust:
>   `https://github.com/rumblefishdev/stellar-x402/tree/tranche-2-evidence/packages/sdk`
> - `upto` specification, upstream: `https://github.com/x402-foundation/x402/pull/3781`
> - Threat model:
>   `https://github.com/rumblefishdev/stellar-x402/blob/tranche-2-evidence/docs/threat-model.md`
> - License audit:
>   `https://github.com/rumblefishdev/stellar-x402/blob/tranche-2-evidence/docs/scf/milestone-2-license-audit.md`

---

## Field 4 — Support Needed

> 1. **The Audit Bank's application form.** Please send it with this tranche's approval, so the
>    audit can start.
> 2. **x402-foundation/x402#3781.** The `upto` specification is approved by a reviewer from
>    Stellar. It waits for a code owner's approval and the merge. A word to the Stellar code
>    owners would help.
