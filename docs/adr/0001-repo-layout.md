# ADR 0001: One monorepo plus upstream forks

- Status: accepted
- Date: 2026-09-29, amended 2026-12-14 and 2026-12-15 (task 0075: the developer guide stays in
  this repo)

## Context

The project ships a facilitator, the Bazaar, an MCP server, SDK helpers, a Soroban contract,
examples, a conformance report and docs. Most of it shares types and config and is released
together. Some work must land in other repos: the `upto` scheme in `x402-foundation/x402` and
an entry for our facilitator in `stellar/stellar-docs` (at first the whole developer guide was to
go there; see the 2026-12-15 amendment below).

## Decision

- One pnpm monorepo, `stellar-x402`, in our GitHub org, Apache-2.0.
- SDK helpers live in our own package, `packages/sdk`, created when its first helper exists.
- The `UptoProxy` contract lives in `contracts/upto-proxy`. We offer it to upstream
  `contracts/stellar/` once the x402 Technical Steering Committee agrees.
- Upstream work happens in forks: `x402-foundation/x402` for `scheme_upto_stellar.md` and the
  `upto` scheme classes, and `stellar/stellar-docs` for a Community Facilitators entry that
  links to the developer guide.
- The service depends on the published `@x402/*` npm packages, not on the fork.
- The developer guide lives in `docs/developer-guide/` and is not carried upstream:
  `stellar/stellar-docs` already has a neutral client and agent guide and takes no pages centred
  on a contributor's own product (amended 2026-12-15, task 0075; the list entry is task 0190).

## Consequences

One CI setup and one place for reviewers to look. Packages can still be published separately.
Until the upstream `upto` release ships, the monorepo uses a local build of the fork.
