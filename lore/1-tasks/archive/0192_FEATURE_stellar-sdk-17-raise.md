---
id: "0192"
title: "Raise @stellar/stellar-sdk to 17, so the @x402/* 2.34 update in #329 can land"
type: FEATURE
status: completed
owner: akot
related_adr: []
related_tasks: ["0145", "0147"]
tags: [dependencies, upstream, payments, priority-medium, effort-medium]
links:
  - ../../../docs/architecture/m1-spine.md
history:
  - date: "2026-12-16"
    status: backlog
    who: okarcz
    note: >
      Created after CI failed on Dependabot PR #329 (@x402/* 2.31 → 2.34). The work is done on
      #329's branch, as 0147's row 3 says, not on a branch of its own.
  - date: "2026-12-23"
    status: active
    who: akot
    note: >
      Started, on #329's branch. The target is 2.35, npm's latest, not 2.34. 0163's npm release
      waits for this, so that its peer dependencies are the versions npm installs by default.
  - date: "2026-12-23"
    status: completed
    who: akot
    note: >
      PR #329 merged (9086a8f7): `@x402/*` 2.35 and stellar-sdk 17.5.0, one copy. The code of #407
      and #416 was ported on the same branch, and its link proofs run again on testnet. All CI
      checks passed; the conformance gate wasn't run.
---

# Raise @stellar/stellar-sdk to 17, so the @x402/* 2.34 update in #329 can land

## Summary

Dependabot PR #329 raises the `@x402/*` group from 2.31 to 2.34. `@x402/stellar` 2.34 needs
`@stellar/stellar-sdk` 17.5.0, while every workspace manifest pins `^16.4.1` (AD-14), so the
lockfile holds both copies and the build fails. Raise the whole workspace to 17, on #329's branch.

## Context

- 0147 made a Dependabot `@x402/*` PR a notice for a person, who finishes the raise on its branch
  (its row 3), and foresaw this case: 2.32 and later need stellar-sdk ^17.4.0.
- CI on #329 (2026-12-16): `@stellar-x402/sdk#build` fails in `packages/sdk/src/buyer/check.ts`
  (TS2345, TS2339, lines 137–168). `getRpcClient` from `@x402/stellar` returns a v17 `rpc.Server`,
  and `check.ts` gives it a v16 `xdr.LedgerKey`. `node (24)` and `search-model-image` fail,
  `node (22)` is cancelled.
- Casts aren't a fix: two copies at runtime mix XDR classes (`check.ts`, `sent.ts:41`), and a v16
  object can be refused or misread by v17 code.
- The facilitator and signer-pool have the same mix (v16 signer and transactions reaching v17
  `ExactStellarScheme` and `FacilitatorStellarSigner`), not yet seen because CI stops at the SDK.

## Implementation

- Change AD-14 in `docs/architecture/m1-spine.md`: `@x402/*` on `~2.34.0`, `@stellar/stellar-sdk`
  on the range `@x402/stellar` 2.34 asks for.
- Every manifest that pins `^16.4.1` (11 of them, `grep '"@stellar/stellar-sdk"'`), then one copy
  in the lockfile (`pnpm why @stellar/stellar-sdk`).
- Port the v17 API changes: `packages/sdk` (`check.ts`, `sent.ts`), `packages/signer-pool`, the
  facilitator (`settlement/upstream.ts`, `settle.ts`, `verify-upto.ts`), and the rest the typecheck
  finds.
- Update the pinned versions in `packages/signer-pool/test/xdr-fixture.test.ts`.
- Read the `@x402/*` 2.32–2.34 changelogs for behavior changes in verify and settle.

## Acceptance Criteria

- [x] `pnpm why @stellar/stellar-sdk` shows one version
- [x] AD-14 names the new versions
- [x] CI is green on #329's branch: build, typecheck and `pnpm test`
- [x] `exact` and `upto` `/verify` and `/settle` run once on testnet with the raised versions

## Implementation Notes

- `@x402/*` on `~2.35.0` and `@stellar/stellar-sdk` on `^17.4.0` in every manifest; the lockfile
  holds one copy, 17.5.0.
- The XDR reads were ported with a type-driven script, then reviewed by hand in `packages/sdk`,
  `packages/signer-pool` and the facilitator.
- Tests written against v16's shapes through casts compiled and failed at run time; they were
  rebuilt on the real v17 shapes.
- Testnet, 2026-12-23: `settle-smoke.ts` 5 of 5 checks, `upto-verify.ts` 9 of 9, `upto-settle.ts`
  16 of 16. The new buyer also paid a deployed seller through the deployed facilitator, still on
  2.31 and v16 (`e2e/test/mcp.e2e.test.ts`, 8 of 8).
- After the review of #329, the same day: `pnpm contracts:e2e` 61 of 61 with all three tokens, on a
  deployment of its own. `upto-verify.ts` 10 of 10,
  now with an `AddressV2` payment; `nonce-after-expiry.ts` and `front-run-probe.ts` run again.
- Not run: the conformance gate.

## Issues Encountered

- Two live scripts passed the typecheck and threw at run time, found in the review: one narrowed the
  credentials to the older kind, the other had a cast around a `ContractId`. CI runs neither.

## Future Work

- 0015: a testnet run of `/verify` for a self-managed `upto` payment with a `C…` seller, before
  `/supported` lists `upto`. Only unit tests cover it, for both kinds of credentials.

## Upstream 2.31 to 2.35, compared from the published packages

- `verify` and `settle` of `exact` on Stellar keep their rules; only the XDR calls changed.
- The client's payment-failure hook now also runs when the hook before signing throws. Our hook
  gives back only an amount that was counted. One `startCall` that created two payments would give
  back the first one, already sent: 0162 must not do that.
- `@x402/express` clears the handler's headers when a settlement fails.
- 0130's fix isn't in 2.35, so `packages/bazaar/src/service-metadata.ts` stays.

## Design Decisions

### Emerged

1. **The buyer signs either kind of address credentials.** SDK 17 asks the RPC to record
   `AddressV2` (CAP-71), which our guard refused, so every payment from the SDK would have failed.
   The guard still compares the whole transfer, and for `AddressV2` the payer's address too.
   `checkPayment` finds a payment under either kind.
2. **`simulateUpto` takes either kind in a recorded simulation.** Otherwise every self-managed
   `upto` payment with a `C…` seller would have been refused.
3. **The muxed-source tests write their transaction by hand.** SDK 17 builds no contract call from
   an `M…` source, but a client can still send one, so the check stays tested.
4. **`checkTrustline` gives its limit to `rpc.Server`**, whose `timeout` works from 17.
5. **`upto-verify.ts` links the seller's key to its `payTo`.** The script was stale since #393:
   two of its cases failed on that, not on the new versions.
