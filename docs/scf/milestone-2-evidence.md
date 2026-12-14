---
margin:
  x: 1.5cm
  y: 1.5cm
---

# Stellar x402 Facilitator with Bazaar — Milestone 2 Deliverable Evidence

> - **Project:** x402 Facilitator with Bazaar discovery support for Stellar (SCF RFP track,
>   RFP 7)
> - **Team:** Rumble Fish
> - **Milestone:** 2 (Tranche #2)
> - **Video:** <https://drive.google.com/file/d/1jywlOORpDm46R3MALbzzoHRhdusI_35V/view?usp=drive_link>
> - **Evidence package (Google Drive, the video and this document as a PDF):**
>   <https://drive.google.com/drive/folders/1sY7eIOrIbzmoC2ocax6DRn3c08ljh6ne?usp=drive_link>

## Table of contents

1. [Summary](#1-summary)
2. [Architecture](#2-architecture)
3. [Deliverable evidence](#3-deliverable-evidence)
4. [Commitments at the tranche boundary](#4-commitments-at-the-tranche-boundary)
5. [What is not claimed](#5-what-is-not-claimed)
6. [Live endpoints and repository](#6-live-endpoints-and-repository)

## 1. Summary

The service runs on `stellar:testnet` at `https://x402-facilitator.sorobanscan.com`, commit
`56c3b77a`, deployed 2026-12-02.

```bash
export FAC=https://x402-facilitator.sorobanscan.com
curl -s $FAC/health | jq -r .commit   # starts with 56c3b77a
```

The approved plan is our response to the Panel Review (feedback of 2026-09-16), which SCF holds.
The line items below are quoted from its budget (§1) word for word. In this document "§" is a
section of that response and "TA §" a section of the proposal's
[technical architecture](../rfp/x402-facilitator-bazaar-technical-architecture.md).

| #   | Tranche #2 line item                                                              | Status                                                                                                            | Differs from the plan   |
| --- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------- |
| D1  | Bazaar search + ranking engine (relevance + quality score + curation)             | Done. nDCG@10 is 0.819, the threshold 0.75. Quality score and curation are built and tested, not yet seen live    | 9 points, [3.1](#31-d1) |
| D2  | MCP discovery server (search + paid-call tools)                                   | Done                                                                                                              | 2 points, [3.2](#32-d2) |
| D3  | `upto` scheme: `scheme_upto_stellar.md` finalized + submitted to TSC              | Done. Submitted 2026-10-12, approved by a reviewer from Stellar 2026-12-01, not yet by a code owner. No merge yet | 2 points, [3.3](#33-d3) |
| D4  | SDK helpers: TypeScript                                                           | Done. Seven functions in five groups; three more items come in Tranche #3                                         | 2 points, [3.4](#34-d4) |
| D5  | SDK helpers: Rust seller crate (net-new), part 1 of 2                             | Done                                                                                                              | 3 points, [3.5](#35-d5) |
| D6  | Security audit engagement & dev-side prep only — routed to SCF Audit Bank, see §2 | Not complete. The engagement has not started; the preparation is written in part                                  | [3.6](#36-d6)           |

## 2. Architecture

![Architecture](./architecture.png){height=18cm}

New since Tranche #1: search inside the facilitator's PostgreSQL, with an embedding model in its
own container; the MCP server, which the agent's user runs; the SDK in TypeScript and Rust; and
two of our own services selling routes through the facilitator. Backups and alerting are described
in [`docs/runbook.md`](../runbook.md) and [`docs/monitoring.md`](../monitoring.md).

## 3. Deliverable evidence

"ADR" is an architecture decision record in [`docs/adr/`](../adr/).

### 3.1 D1

> Bazaar search + ranking engine (relevance + quality score + curation)

**Claimed:** `GET /discovery/search` ranks the catalog by vector similarity and PostgreSQL
full-text search, with a quality factor and a boost for curated listings. On the evaluation set of
§4 it scores nDCG@10 = 0.819.

**Check the live search:**

```bash
curl -s -G "$FAC/discovery/search" --data-urlencode "query=what does a lumen cost right now" \
  | jq -r '.resources[] | .resource, .description'
```

```text
https://prices-api.sorobanscan.com/x402/v1/assets/:/price
Current USD and XLM price of a Stellar asset, with its 24-hour volume and change
```

Read on 2026-12-03. The query has none of the description's words "price", "XLM" or "asset"; the
match comes from vector similarity. `:` in a path stands for a parameter. A second query,
`candle chart data`, returns only the `ohlcv` route.

**Check the evaluation.** The set is §4's: 50 queries over 25 seeded resources (15 HTTP endpoints,
10 MCP tools), each query–resource pair graded 0–3.

- **Order of events.** The ranking's weights were chosen on 2026-11-19, on another set (below).
  The grades were merged on 2026-11-23
  ([#221](https://github.com/rumblefishdev/stellar-x402/pull/221), commit `e3a0ee66`) and have not
  changed since. The ranking was first scored against them on 2026-11-30
  ([#280](https://github.com/rumblefishdev/stellar-x402/pull/280)). No ranking code changed between
  that run and the deployed commit.

| Queries              | Count | nDCG@10, gain = grade | nDCG@10, gain = 2^grade − 1 |
| -------------------- | ----- | --------------------- | --------------------------- |
| **All**              | 50    | **0.819**             | 0.890                       |
| Keyword              | 10    | 0.823                 | 0.905                       |
| Paraphrase           | 10    | 0.768                 | 0.874                       |
| Typo                 | 8     | 0.756                 | 0.816                       |
| Long                 | 10    | 0.839                 | 0.912                       |
| Asking for MCP tools | 6     | 0.894                 | 0.947                       |
| Broad                | 6     | 0.873                 | 0.897                       |

- We report the lower column as the result.
- The run of 2026-11-30 loads the 25 resources into an empty catalog and sends each query through
  `/discovery/search`, with the same model as production. The resources were written as catalog
  listings that day; a test checks them against the graded records.
- To repeat it, from the repository's root: `pnpm install`, `docker compose up -d`,
  `pnpm --filter @stellar-x402/search-model build`, then
  `cd apps/facilitator && npx tsx test/live/search-eval.ts`. The first run downloads the model,
  121 MB.
- Result: [`search-eval.json`](../../apps/facilitator/test/live/results/search-eval.json). Set and
  grades: [`search-eval/`](../../apps/facilitator/test/live/search-eval/).
- The best-graded resource came first in 49 of 50 queries. One typo query, "tokn rugpul scaner",
  returned nothing.
- **A second set scores lower.** On 40 queries over 3,000 real listings from Coinbase's catalog,
  graded by LLM judges, the same ranking scores 0.724
  ([ADR 0014](../adr/0014-bazaar-search.md)). We chose the weights on that set and never on §4's.

**Quality score and curation** are built and unit-tested. Nothing on the live service shows them
yet.

- **Quality factor:** 1 + 0.2 × p / (p + 2), where p is the number of distinct wallets that paid
  the listing in the last 30 days. Test: "the one with paying wallets ranks first" in
  [`search.test.ts`](../../apps/facilitator/test/search.test.ts).
- **Curation:** the facilitator reads the seller's `stellar.toml`
  ([`curation.test.ts`](../../apps/facilitator/test/curation.test.ts)) and counts a proof as 3
  paying wallets, × 1.12 for a listing nobody paid yet (block "curated" in
  [`port-contracts.ts`](../../apps/facilitator/test/port-contracts.ts)).
- **Tunnel hosts** are lowered × 0.9
  ([`postgres.test.ts`](../../apps/facilitator/test/postgres.test.ts)).
- No listing is `curated`: neither our two services nor any other seller has published the proof.
  The evaluation run exercises neither factor, because its listings have no payments and no proof.

**Differs from the plan.** All nine points are decided in
[ADR 0014](../adr/0014-bazaar-search.md).

1. **Datastore.** Plan (§4): ClickHouse, a TF-IDF score with n-gram filtering. Delivered:
   PostgreSQL full-text search and pgvector. All facilitator state is already in PostgreSQL
   ([ADR 0012](../adr/0012-facilitator-state-store.md)). There is no n-gram index: the model's
   part handles typos, so when search falls back to full text alone it has no typo tolerance.
2. **Model.** Plan (§4): a small self-hosted model, "e.g. `all-MiniLM-L6-v2`". Delivered:
   `granite-embedding-30m-english`, also small and self-hosted. On the ToolRet benchmark's 7,961
   queries it scores nDCG@10 32.75 against 26.23. It runs in a container of its own, with a peak
   memory of 371 MB against the example model's 252 MB.
3. **Fusion.** Plan (§4): Reciprocal Rank Fusion of the two rankings. Delivered: a listing matches
   only when its vector similarity to the query is 0.60 or more. Full-text search orders the
   matches and never adds one. The two orders are fused 4 : 1 for vector similarity, k = 20; with
   equal weights the result was worse than vector similarity alone. So a query with no listing
   close in meaning returns nothing, even when a listing holds its word: `query=batch` returns no
   result, though one route is `/prices/batch`.
4. **Quality score.** Plan (§4, TA §4.3): volume, recency and buyer reach, recomputed every
   6 hours. Delivered: the number of distinct wallets that paid in the last 30 days, computed at
   each search. A seller can raise volume by paying itself. It can also pay from fresh wallets, so
   the factor stays below 1.2.
5. **Hosting and metadata penalty.** Plan (§4, TA §4.3): shared or tunnelling hosts, placeholder
   descriptions. Delivered: tunnel hosts and empty descriptions only. 580 of the 1,292 Stellar
   listings in Coinbase's public x402 catalog (44.9%, 2026-11-23) are on `workers.dev`.
6. **Curation.** Plan (§4, TA §4.3): a boost for manually vetted, health-checked listings, and
   curated order until nDCG@10 ≥ 0.75. Delivered: a listing is curated when its seller's
   `stellar.toml` lists its `payTo` address and that account's home domain is the listing's host;
   the facilitator checks it. There is no health check: a listing whose seller stops answering
   stays listed. No curated-only order was built: with no curated listing it equals the ranked
   order.
7. **`partialResults`.** Plan (§3): `true` while the 6-hour ranking pass has not finished.
   Delivered: there is no such pass. It is `true` when matches may be missing: the model was down
   and search ran on full text alone, or a listing still waits for its vector.
8. **Order of release.** Plan (§4): ranking reaches 0.75 "before it ships beyond curation-only
   mode". Delivered: search by full text alone was on the testnet service from 2026-11-25. The
   evaluated ranking replaced it on 2026-12-02, after the run. Mainnet gets search only after a
   run that passes.
9. **Searched fields.** Plan (§4): `serviceName`, `tags` and the `info` description. Delivered:
   also the words of the URL path, an MCP listing's tool name, and the names and descriptions of
   every listing's parameters (an HTTP listing's query and body fields, an MCP tool's arguments).

### 3.2 D2

> MCP discovery server (search + paid-call tools)

**Claimed:** an MCP server with which an agent lists, searches, inspects and pays for Bazaar
resources.

- Code and setup: [`apps/mcp-local`](../../apps/mcp-local/). It runs on the user's machine over
  stdio. Tools: `list_resources`, `search_resources`, `get_resource`, and `call_paid_http` when a
  buyer key is configured.
- When the agent passes the listing it chose, the server compares the seller's 402 with that
  listing before signing. It refuses a higher price (scenario E-26a) and another `payTo` (E-26b).
  A limit per call (E-13a) and a daily budget (E-20) apply to every call.
- **Check the run:** 140 checks, none failed, on 2026-11-27 at commit `d5825563`
  ([`testnet-results.json`](../../apps/mcp-local/e2e/results/testnet-results.json)). Three
  payments settled on testnet, through a facilitator and a seller started locally (E-21, E-22a,
  E-25). The other paid paths use a local fake seller, and no money moves. In E-25 the agent
  searches, then pays for the result:
  [`13a16533b9cf9f76…`](https://stellar.expert/explorer/testnet/tx/13a16533b9cf9f76e1f3edaa1d4cf5bd7afbf4606ab987d88ca1266f36f25b5a).
- **Against the live service:** on 2026-11-30 an agent in Claude Desktop searched the catalog, chose
  the Prices API's price route and paid 0.001 USDC:
  [`4375e25ee051e616…`](https://stellar.expert/explorer/testnet/tx/4375e25ee051e616c6080638da450f0e3d0311d8511b8dae5ae6cc8315ddb71d)
  (ledger 6006450). The fee was paid by the facilitator's account, the address under `signers` in
  `$FAC/supported`. On that day the live search still ranked by full text alone (3.1,
  difference 8). The video repeats the run on the current search in Scene 4, on 2026-12-03:
  [`d0507e1052142b23…`](https://stellar.expert/explorer/testnet/tx/d0507e1052142b23cc336b6e685a8782ff4c5d6f2fddb2f07493416df168f53f).

**Differs from the plan.**

1. **Where it runs.** Plan (TA §2): the MCP server is one of four components "deployed as
   extensions of a single facilitator service". Delivered: a program the agent's user runs
   locally. The buyer's key stays on the user's machine.
2. **MCP tools.** Plan (TA §4.2, §5): search covers HTTP endpoints and MCP tools, and the agent
   pays for what it finds. Delivered: the server finds both kinds and pays HTTP endpoints only.
   Paying for a listed MCP tool is a backlog task, in no tranche yet.

### 3.3 D3

> `upto` scheme: `scheme_upto_stellar.md` finalized + submitted to TSC

**Claimed:** the specification is written in full and submitted as a pull request to the x402
Foundation's repository. The Foundation's Technical Steering Committee (TSC) oversees that
repository.

- **Check:** [x402-foundation/x402#3781](https://github.com/x402-foundation/x402/pull/3781), opened
  2026-10-12. The Tranche #1 evidence already linked it as early work.
- A reviewer from Stellar reviewed it twice. We answered the first round in the specification and
  in the contract, the second in the specification. The reviewer
  [approved it on 2026-12-01](https://github.com/x402-foundation/x402/pull/3781#pullrequestreview-6126839017).
- We applied the approval's one suggestion the same day, in two commits after it.
- GitHub shows the pull request as "Review required". No code owner has reviewed it. It waits for
  a code owner's approval, a maintainer's approval of its CI runs, and the merge.
- Two other open pull requests concern `upto` on Stellar:
  [#3134](https://github.com/x402-foundation/x402/pull/3134) (2026-08-12, the same file) and
  [#3428](https://github.com/x402-foundation/x402/pull/3428) (2026-09-08). Which one merges is the
  maintainers' decision.
- The merge is not claimed here. It is a Tranche #3 line item, "upstream merge follow-through".
- Our prototype contract for the specification is on testnet:
  [`CDPHI4JY…OVEA2X`](https://stellar.expert/explorer/testnet/contract/CDPHI4JYNSWNAQFXUAZAWTBUBYLZZRWFU6F6EJIHLSTAL6MJWXOVEA2X).
  Its run passed 61 of 61 scenarios
  ([`docs/upto-proxy-testnet-report.md`](../upto-proxy-testnet-report.md)).

**Differs from the plan.**

1. **Nonce.** Plan (§5): the contract keeps its own nonce against replay. Delivered: the contract
   stores no nonce. Soroban's own nonce makes each signed authorization entry single-use, and the
   testnet run shows a replay refused. The change came from the first review round
   ([ADR 0010](../adr/0010-upto-proxy-design.md)). What changed for a payer: a payment ID signed
   again under a new signature now settles as a new payment, which the 2026-11-12 run shows. The
   x402 `nonce` stays in the signed arguments and the `upto_settled` event as a payment ID.
2. **TSC.** Plan: "submitted to TSC". Delivered: a pull request to the repository the TSC
   oversees. We had no other contact with the TSC, and no TSC member has reviewed it.

### 3.4 D4

> SDK helpers: TypeScript

**Claimed:** `@stellar-x402/sdk` with seven functions in five groups, for buyers, sellers and agents. Three more
items come in Tranche #3 (below).

| Entry point                | Functions                                      | What they do                                                          |
| -------------------------- | ---------------------------------------------- | --------------------------------------------------------------------- |
| `@stellar-x402/sdk/buyer`  | `createPayingFetch`, `memoryBudget`            | Pay a seller's 402 within a limit per call and a budget               |
| `/buyer`, `/seller`        | `checkTrustline`                               | Report a missing trustline before anything is signed                  |
| `@stellar-x402/sdk/seller` | `createFacilitatorConfig`, `readCatalogAnswer` | Point a resource server at the facilitator; read the catalog's answer |
| `/seller`                  | `readVerifyRefusal`                            | Tell the seller why `/verify` refused a payment                       |
| `@stellar-x402/sdk/bazaar` | `createBazaarClient`                           | List and search the Bazaar; an agent uses it together with `/buyer`   |

- Code and quickstart: [`packages/sdk`](../../packages/sdk/). 91 unit tests.
- **Check its use:** the MCP server (3.2) is built on it. So is the buyer in
  [`examples/pay-per-request`](../../examples/pay-per-request/), which paid six live routes on
  2026-12-01, for example
  [`fb6b2f681434cbcd…`](https://stellar.expert/explorer/testnet/tx/fb6b2f681434cbcd77b69a7b08bcdbc4ee614efddc4fcb949de6c6685a5c322c)
  (ledger 6021053). Results:
  [`test/live/results/`](../../examples/pay-per-request/test/live/results/).

**Differs from the plan.**

1. **More in Tranche #3.** Plan (§1): one TypeScript line item, in this tranche. Delivered: the
   five groups above. Three items come in Tranche #3: a check of a seller's listing before its
   first sale, `upto` helpers (they need `upto` in `/settle`), and the npm release.
2. **Seller middleware.** Plan (TA §7): "seller middleware, buyer/agent helpers". Delivered: no
   middleware of our own. A seller uses upstream's `@x402/express` with our config and readers.

### 3.5 D5

> SDK helpers: Rust seller crate (net-new), part 1 of 2

**Claimed:** part 1. The plan does not say where the two parts divide; we set part 1 as a paid
request end to end with the `exact` scheme. With the crate an axum server returns a 402 with
Stellar payment requirements, then verifies and settles the payment through a facilitator. Part 2
is in Tranche #3; its plan is `upto`, the buyer side, more frameworks and crates.io.

- Code: [`packages/sdk/rust`](../../packages/sdk/rust/), crate `stellar-x402`, Apache-2.0. CI runs
  its 117 tests on Rust 1.97.1 and checks that it builds on Rust 1.81, its minimum.
- **Check on testnet** (2026-11-12): a payment from the unmodified `@x402/fetch` client settled,
  [`e1ce215ff1d83658…`](https://stellar.expert/explorer/testnet/tx/e1ce215ff1d83658dbb64e3e0c46d7cb4aedcb172dfc9f8eda1de810b1cd40e4).
  A second payment sent twice got 200, then 402
  ([`b831d67e60389ad4…`](https://stellar.expert/explorer/testnet/tx/b831d67e60389ad432746fbd46a235dd8c3fe30a5091e14d96290a5246a56afc)).
- **Check its use.** Two of our own services charge per request with it, on three routes each. Both
  pin the crate at commit `ff5933c2` in public manifests: the
  [Stellar Prices API](https://github.com/rumblefishdev/stellar-prices-api/blob/d817982a84ddd1e730f10f9d39fb08b6f6c9d839/packages/prices-api/Cargo.toml#L104)
  and
  [SorobanScan](https://github.com/rumblefishdev/soroban-block-explorer/blob/b62caeb436dfa5870324cf2780b21385b06326fe/crates/api/Cargo.toml#L41).
  These routes take testnet USDC until the mainnet launch. The six payments of 3.4 went through
  them.

  ```bash
  curl -s -o /dev/null -w '%{http_code}\n' \
    https://prices-api.sorobanscan.com/x402/v1/assets/native/price   # 402
  ```

**Differs from the plan.**

1. **A crate of its own.** Plan (TA §7): a Stellar scheme plugin for `rust-x402` or `x402-axum`
   "where possible". Delivered: a crate of its own on axum and tower. `rust-x402` is GPL-3.0,
   which our license commitment (§5) rules out, and `x402-axum` has no Stellar scheme.
2. **Another crate now supports Stellar.** TA §7 says no Rust x402 crate does. Since then `r402`
   0.21.0 has a Stellar `exact` scheme. On 2026-11-12 we tested it against our facilitator, and
   we keep it as a second implementation to compare with.
3. **Signing.** Plan (TA §7): the crate builds and signs Soroban authorization entries. Part 1 is
   the seller side, which signs nothing. The buyer side is in part 2's plan.

### 3.6 D6

> Security audit engagement & dev-side prep only — routed to SCF Audit Bank, see §2

**Claimed:** not complete. **The engagement has not started**, and the preparation is written in
part.

- **Why.** §2 schedules the engagement to start in Milestone 2. On 2026-11-24 we asked in SCF's
  Discord how to apply to the Audit Bank. Another funded team answered that the application form
  comes by email when a tranche is approved, and that theirs came with their second tranche. SCF
  staff did not answer. We have not received the form, so we could not apply.
- **What an auditor can start from:**
  - [`docs/threat-model.md`](../threat-model.md): the `upto` contract, `/verify` RPC failover,
    authorization-entry expiry, settlement fees, API keys, the facilitator key, monitoring and
    search.
  - [ADR 0015](../adr/0015-hot-key-full-power.md): what a stolen facilitator key can reach (about
    130 XLM, no buyer's or seller's tokens) and how we recover. We rehearsed the recovery on
    testnet on 2026-11-26.
  - [`docs/upto-proxy-testnet-report.md`](../upto-proxy-testnet-report.md): the contract's
    behaviour and costs.
- **Not written yet:**
  - the audit scope of the `upto` contract (entry points, storage, trust assumptions);
  - three sections of the threat model: catalog integrity, authorization-entry validation, and
    SSRF through Bazaar metadata.

**Differs from the plan.** Plan (§2): the engagement starts in Milestone 2. Not delivered. We
apply when SCF sends the form; Field 4 of the completion form asks for it.

## 4. Commitments at the tranche boundary

The Panel Review response repeats two commitments at every tranche boundary.

- **nDCG@10 run** (§4): 0.819, section 3.1. The next run is at the Tranche #3 sign-off.
- **License re-audit** (§5): 365 npm packages (180 shipped), and 239 and 159 Rust crates in the two
  Cargo workspaces. None is under AGPL, GPL, SSPL or an LGPL-only license:
  [`milestone-2-license-audit.md`](./milestone-2-license-audit.md).

## 5. What is not claimed

| Not claimed                                                           | Where it is                           |
| --------------------------------------------------------------------- | ------------------------------------- |
| Mainnet. The facilitator refuses `stellar:pubnet`                     | Tranche #3                            |
| Packages on npm and crates.io. They are used from this repository     | Tranche #3                            |
| `upto` in `/settle`, and `upto` helpers in the SDK and the crate      | Tranche #3                            |
| The merge of the `upto` specification (3.3)                           | Tranche #3                            |
| Example integrations. The two services appear only as users of D4, D5 | Tranche #3                            |
| An audit engagement or report (3.6)                                   | After SCF sends the Audit Bank's form |
| Paying for MCP tools. The MCP server pays HTTP resources only (3.2)   | Backlog, in no tranche yet            |

## 6. Live endpoints and repository

| Endpoint                                                    | Access                                         |
| ----------------------------------------------------------- | ---------------------------------------------- |
| `$FAC/discovery/search?query=…`, `$FAC/discovery/resources` | Public, rate-limited per IP                    |
| `$FAC/supported`, `$FAC/health`                             | Public                                         |
| `$FAC/verify`, `$FAC/settle`                                | Public, rate-limited per IP; no key on testnet |

Repository: <https://github.com/rumblefishdev/stellar-x402> (Apache-2.0). Repository links in this
PDF point at the tag `tranche-2-evidence`.
