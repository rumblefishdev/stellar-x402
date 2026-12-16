---
id: "0190"
title: "List our facilitator in stellar-docs' Community Facilitators"
type: DOCS
status: backlog
milestone: 3
related_adr: ["0001"]
related_tasks: ["0075", "0171"]
tags: [docs, dev-tools, priority-medium, effort-small]
links:
  - "https://github.com/stellar/stellar-docs/blob/main/docs/build/agentic-payments/x402/index.mdx"
  - "https://github.com/stellar/stellar-docs/blob/main/CONTRIBUTING.md"
  - "https://sorobanscan.com/api/docs/x402"
history:
  - date: "2026-12-14"
    status: backlog
    who: bstruzyk
    note: >
      Spawned from 0075: the guide is written in this repo's `docs/developer-guide/` first, and
      the PR to `stellar/stellar-docs` that ADR 0001 names comes after it.
  - date: "2026-12-15"
    status: backlog
    who: bstruzyk
    note: >
      Scope changed from carrying the whole three-role guide to one entry in the Community
      Facilitators list. stellar-docs refuses promotional pages for a contributor's own product,
      and PR #3117 already added a neutral seller and agent guide. The entry's draft, its links
      and what to fix first were checked against the live pages on 2026-12-15.
---

# List our facilitator in stellar-docs' Community Facilitators

## Summary

As a developer reading Stellar's x402 docs, I want our facilitator listed next to the other
community facilitators, so that I find it, its source and its docs where I look for one.

## Context

- RFP 07 asks for a "Role-based developer guide for Stellar Developer Docs"
  (`docs/rfp/07-x402-facilitator-bazaar.md`, line 123). ADR 0001 planned a PR carrying the guide
  from 0075 to a fork of `stellar/stellar-docs`.
- That PR would not be accepted as planned (checked 2026-12-15 on `stellar/stellar-docs` at
  `9d07640`):
  - `CONTRIBUTING.md`, "Promotional and third-party content": no marketing copy for a
    contributor's own product; third-party tools belong on the list pages built for them, and an
    entry says what the thing does, not why to choose it.
  - PR #3117 (merged 2026-11-13) already added `seller-and-agent-guide.mdx`, a neutral seller and
    agent guide built on the stock `@x402` packages. A second guide centred on our facilitator
    would duplicate it.
- The page built for us: `docs/build/agentic-payments/x402/index.mdx`, section
  `### Community Facilitators` (line 96). Two entries are there, Vellar and Rail402, each a
  paragraph of what it serves, then **Source**, **Docs** and a `<Note>` with its networks and
  audit status. The maintainer asked that new entries follow the Vellar pattern (#3116) and that
  `upto` be mentioned only once it is in the x402 spec.
- No one from this repo has contributed to `stellar/stellar-docs` yet, and there is no
  `rumblefishdev/stellar-docs` fork.

### Which of our pages to link (checked 2026-12-15)

- `https://sorobanscan.com/api/docs/x402`: the API reference (OpenAPI 3.1): base URL, the API key
  (pubnet only), `/verify`, `/settle`, `/supported`, `/health`, `/discovery/resources`, schemas.
  Neutral, no "Soon". **Use it as Docs.** It doesn't say how a seller gets listed (the `bazaar`
  extension, listing after the first settled payment, the check of the seller's 402); 0075's
  `docs/developer-guide/seller.md` does.
- `https://sorobanscan.com/api/x402-facilitator/`: the landing page. **Don't link it**: it is
  marketing copy ("Every facilitator settles. Ours also sells.", a comparison table against
  "Settlement-only facilitator"), most of its features are marked "Soon" (search, `/mcp`,
  ranking, mainnet, `upto`), and it says "One host for both networks" while that is 0126, still
  active, and `/supported` lists testnet only.

## Implementation

- Wait until `docs/developer-guide/seller.md` (0075) is on `develop`, so the entry can point a
  seller at how to get listed.
- Fork `stellar/stellar-docs` and add one entry under `### Community Facilitators`, after
  Rail402, in the Vellar pattern. Draft:

  ```mdx
  #### Rumble Fish x402 Facilitator

  [Rumble Fish x402 Facilitator](https://github.com/rumblefishdev/stellar-x402) serves the standard
  `/verify`, `/settle`, and `/supported` endpoints for the `exact` scheme and implements the Bazaar
  discovery extension: a resource carrying discovery metadata is cataloged after a settled payment,
  once the facilitator has checked the seller's own unpaid 402, and the catalog is listed at
  `/discovery/resources`. It sponsors the settlement transaction fee, though classic accounts still
  fund their own base and trustline reserves. Its
  [seller guide](https://github.com/rumblefishdev/stellar-x402/blob/develop/docs/developer-guide/seller.md)
  takes a route from a new testnet account to a listing.

  - **Source**: https://github.com/rumblefishdev/stellar-x402
  - **Docs**: https://sorobanscan.com/api/docs/x402

  <Note>

  Testnet only, and not independently audited. See the project's
  [security notes](https://github.com/rumblefishdev/stellar-x402/tree/develop/docs/security) for
  more information.

  </Note>
  ```

- Before opening the PR, re-check every sentence against what is live: `/supported`, the
  networks (mainnet goes into the `<Note>` only once 0171 has opened it), the audit status
  (`docs/security/README.md`), and that `upto` is still left out unless it is in the spec.
- One concern per PR, as `CONTRIBUTING.md` asks: the entry alone. Optional, separate, neutral
  PRs to `seller-and-agent-guide.mdx` (the `trust proxy` trap behind a TLS proxy, checking that
  `payTo` can receive the asset, checking the unpaid 402 with `curl`) are not part of this task.
- Once the PR is open, name it in `docs/developer-guide/README.md`. (ADR 0001 already says the
  guide stays here and upstream gets this entry: amended under 0075 on 2026-12-15.)

## Acceptance Criteria

- [ ] A PR to `stellar/stellar-docs` adds our facilitator under Community Facilitators, in the
      Vellar pattern (description, Source, Docs, Note)
- [ ] The entry links to `docs/developer-guide/seller.md`, as ADR 0001 and
      `docs/developer-guide/README.md` say it does
- [ ] Every claim in the entry matches the live facilitator on the day the PR is opened
- [ ] `docs/developer-guide/README.md` names the upstream PR
