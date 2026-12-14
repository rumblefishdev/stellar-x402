# ADR 0004: One facilitator service; upstream verifies, we settle

- Status: accepted; one process for both networks superseded by
  [ADR 0016](0016-a-facilitator-per-network.md)
- Date: 2026-10-07, amended 2026-10-14 (task 0018: the checks around upstream verify),
  2026-10-16 (task 0009: the one-payer-entry and credential checks; repeats answered from the
  record), 2026-10-26 (task 0064: the tests run on PostgreSQL, with no in-memory fakes),
  2026-10-29 (task 0077: one service for both networks, the network picked per request) and
  2026-11-06 (the real reason the thin wrapper is rejected) and 2026-12-04 (task 0126: a process
  per network behind a router, [ADR 0016](0016-a-facilitator-per-network.md))

## Context

Tranche 1 needs a testnet facilitator (`/verify`, `/settle`, `/supported`), the channel-account
pool in the settle path ([ADR 0003](0003-settlement-channel-account-pool.md)), and the Bazaar
foundation (`/discovery/resources` and cataloging). Before this ADR, only
`packages/signer-pool`, `packages/config` and `contracts/upto-proxy` contained code. The
facilitator app was a placeholder.

`@x402/stellar` ships `ExactStellarScheme` for the facilitator role. Its public methods are
`verify()` and `settle()`. `settle()` builds a transaction with the facilitator as source,
submits it itself, and reports `failed` on timeout. All the detailed checks (simulation, auth
entries, events) are private. The RFP asks us to build on `@x402/stellar` rather than
reimplement verify and settle.

## Decision

- **A modular monolith with ports and adapters.**
  - `apps/facilitator` is the only deployable service that settles or catalogs, and its only
    composition root. It owns HTTP, environment and secrets, store adapters, rate limiting and
    wiring. The router of ADR 0016 and the portal (task 0106) are deployed beside it.
  - A process serves one network, the one in `NETWORK`, with its own channel pool, key, RPC
    endpoints and store. Testnet and mainnet each run their own process of the same image,
    behind a router on the one address ([ADR 0016](0016-a-facilitator-per-network.md)).
  - `packages/*` are libraries that take their dependencies through constructors. They never
    read `process.env` and never open a store or socket themselves.
  - `packages/config` is the leaf of the dependency graph.
- **Upstream verifies.** `/verify` uses `ExactStellarScheme.verify()`. Signature, auth scope,
  `Address`/`AddressV2` credentials, simulation and event checks stay upstream's job. We add only
  the channel-address check ([ADR 0005](0005-channel-accounts-as-facilitator-source.md)), exactly
  one auth entry for the payer, a minimum remaining validity
  ([ADR 0006](0006-settlement-record.md)), and a refusal of source-account auth entries, which
  upstream refuses too, because they would authorize as the channel. Before upstream, we also
  pick the payment's network from its requirements, reject a network we don't serve and a V0
  envelope, and bound upstream's call with a deadline; an error inside upstream is a 500, not a
  verdict (spine AD-3).
- **We settle.** For a new payment, `/settle` calls upstream `verify()` again (the spec requires
  settle to verify independently), then submits through `SettlementSubmitter` in
  `packages/signer-pool`. A repeat of a known payment is answered from its record without the
  checks: once it landed, its nonce is used on chain and upstream's simulation fails
  ([ADR 0006](0006-settlement-record.md)). The
  spec's balance-change check runs in the pool's `checkSimulation` hook. Upstream `settle()` is
  never called, and nothing else in the service calls `sendTransaction`.
- **State only through ports the facilitator owns.** These are `SettlementStore`,
  `CatalogStore`, `RateLimitStore` and `SpendStore`. The backing store is chosen by task 0013;
  the tests run on it too (task 0064).
- **Cataloging never blocks settle.** It starts only after a settlement succeeds, runs
  fire-and-forget, and its errors never reach the caller
  ([ADR 0008](0008-bazaar-catalog-integrity.md)).

## Rationale

- **The pool would otherwise ship unused.** It is a funded Tranche 1 line item, so the gate's
  settled transaction should come from it.
- **Thin wrapper rejected.** Upstream's `settle()` does take several source accounts and a
  fee-bump signer (`@x402/stellar` 2.28 `exact/facilitator`), but it can't settle through a pool
  safely:
  - its default signer choice is round-robin with no check that an account is free, so two
    settlements at once can get the same account and one of them fails;
  - a `sendTransaction` that throws, or polling that runs out, ends as a failure, the first with no
    hash, though the transaction may still land, and the client then signs and pays again;
  - it has no `settlement_pending` answer.

  A testnet run on 2026-10-20 showed the first two: 5 of 10 and 5 of 20 concurrent settlements
  landed through round-robin, and two transactions reported failed landed (`bf908925…`,
  `8e7b9e6a…`). Upstream's `main` still has both paths (`scheme.ts`, 2026-10-22).

- **Verification stays with upstream.** Reusing its `verify()` keeps us in step with
  `scheme_exact_stellar.md` as it changes, and keeps the RFP's "build on existing tooling".
- **One service fits Tranche 1.** The RFP architecture already describes one facilitator
  service, not microservices, and the workspace dependencies already point this way.
- **Ports let 0013 and 0014 decide later.** The store and hosting choices can come after the
  code exists, without rework.

## Alternatives considered

- **Thin wrapper around upstream `ExactStellarScheme`.** Fastest way to the gate, but it can
  answer failed for a payment that lands and has no `pending` path (see Rationale). Rejected.
- **Upstream wrapper now, pool later.** Reopens ADR 0003 and delivers the pool unused in
  Tranche 1. Rejected.
- **Separate services** (for example Bazaar in its own process). No current need; it adds
  deployment and consistency cost. Rejected for now. The router of ADR 0016 is not one: it holds
  no settlement or catalog logic; it forwards, and answers `/supported` and its own health.

## Consequences

- Our settle path must stay in step with the spec's settle rules; upstream updates to `verify()`
  come for free.
- `apps/facilitator` holds all I/O policy, which keeps the libraries easy to test.
- Upstream `ExactStellarScheme` must be constructed with our fee values
  ([ADR 0007](0007-fee-abuse-containment.md)), so verify and settle apply the same ceiling; one
  per network, with that network's RPC endpoints and fee values.

## References

- [M1 architecture spine](../architecture/m1-spine.md): AD-1, AD-3, AD-7, AD-8
- [ADR 0003](0003-settlement-channel-account-pool.md)
- [`scheme_exact_stellar.md`](https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_stellar.md)
- [RFP technical architecture](../rfp/x402-facilitator-bazaar-technical-architecture.md)
