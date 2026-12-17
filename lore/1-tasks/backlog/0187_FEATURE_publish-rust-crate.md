---
id: "0187"
title: "Publish the Rust crate stellar-x402 on crates.io, after the facilitator settles upto"
type: FEATURE
status: backlog
milestone: 3
related_adr: ["0001"]
related_tasks: ["0140", "0015", "0034", "0109", "0171", "0178", "0186"]
tags: [sdk, rust, release, upto, priority-medium, effort-small, platform]
links:
  - ../../../packages/sdk/rust/README.md
  - ../../../.github/workflows/release-rust-crate.yml
history:
  - date: "2026-12-15"
    status: backlog
    who: akot
    note: >
      Split from 0140, which prepared the release and published nothing. Waits for 0015: the first
      public version is not to offer an `upto` that no facilitator of ours settles. 0140 is closed,
      and its first criterion, an `upto` payment through our facilitator, is here too.
---

# Publish the Rust crate stellar-x402 on crates.io, after the facilitator settles upto

## Summary

As a Rust developer, I want to install `stellar-x402` from crates.io, so that I do not depend on a
git branch. 0140 made the release one step, a tag. This task takes that step once `upto` works
from the crate to the chain through our facilitator.

## Context

- **Waits for 0015** (akot, 2026-12-15): `/settle` for `upto`, and `/supported` listing it, which
  0015 itself puts after 0178 and 0109. Until then a route priced with `upto` does not start
  against our facilitator (0140, decision 10).
- A version on crates.io cannot be deleted, only yanked, so what 0.1.0 says about `upto` stays.
  The scheme's spec (x402-foundation/x402#3781, task 0034) is not merged upstream yet and may
  still change.
- Ready from 0140: version 0.1.0, the metadata, the licence, the changelog, the workflow
  `.github/workflows/release-rust-crate.yml`, and a dry run in CI on every push. The workflow
  itself has never run.
- The name `stellar-x402` was free on crates.io on 2026-12-14.

## Implementation

- Settle an `upto` payment on testnet from the crate through our facilitator (0140's first
  criterion) before anything is published.
- Bring the crate up to date: the README's three notes that name 0015, the spec as it is then, the
  `@x402/express` version its answers follow, and the API key on testnet if 0171 asks for one.
- The owner's part (akot): the crates.io account that owns the crate, an API token in the
  repository's `crates-io` environment as `CARGO_REGISTRY_TOKEN`, and the environment's rules (who
  may release, tags `rust-v*` only).
- Push the tag `rust-v0.1.0` on a commit of `develop`, as the README's "Release" says.
- After it: the README and `docs/guides/rust-seller.md` install the crate from crates.io in place
  of git.

## Acceptance Criteria

- [ ] Given a route priced with `upto` on the crate, when an unmodified x402 client pays it, then
      the server settles the actual amount through our testnet facilitator before the tag is
      pushed, and the transaction's hash is recorded for the Tranche #3 evidence (0140's first
      criterion, moved here)
- [ ] `stellar-x402` 0.1.0 is on crates.io under Apache-2.0, published by the workflow from the tag
- [ ] docs.rs has built its documentation with every feature
- [ ] Given a new project with `stellar-x402 = "0.1"` in its `Cargo.toml`, when the guide is
      followed, then it reaches a paid request on testnet
