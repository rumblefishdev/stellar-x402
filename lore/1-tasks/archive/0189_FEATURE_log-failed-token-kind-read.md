---
id: "0189"
title: "Log a failed read of a token's kind, which answers wasm in silence"
type: FEATURE
status: completed
owner: akot
related_adr: ["0011"]
related_tasks: ["0161", "0107", "0024"]
tags: [facilitator, observability, payments, priority-low, effort-small]
links:
  - "https://github.com/rumblefishdev/stellar-x402/pull/382"
  - "https://github.com/rumblefishdev/stellar-x402/pull/385"
history:
  - date: "2026-12-15"
    status: backlog
    who: akot
    note: >
      Spawned from 0161, from Stan's review of #382: the balance read now logs its failure, but a
      failed read of the token's kind before it still logs nothing.
  - date: "2026-12-15"
    status: active
    who: akot
    note: >
      Started: plan by GSD and BMAD in parallel, then a consensus to approve before any code.
  - date: "2026-12-16"
    status: completed
    who: akot
    note: >
      PR #385 merged (9 commits), approved by Stan; Karol's two findings fixed before the merge.
      asset_kind_read_failed for a kind read that fails or times out, at most once per token in
      15 minutes, and the token in the verified line. Facilitator 1711 tests passed (+8 new). The
      failed and the hung read checked on testnet behind an RPC proxy, before the review's fixes.
---

# Log a failed read of a token's kind, which answers wasm in silence

## Summary

`createAssetKinds` (`apps/facilitator/src/spend/asset-kinds.ts`) tells a SAC from a wasm token
by reading the token's instance. A read that throws is caught and answered as an unconfirmed
`wasm`, with nothing logged. During an RPC outage a SAC other than USDC is then taken for wasm in
silence: 0161's `pay_to_balance_read_failed` never fires for it, since the balance read runs only
for a SAC, and the payment keeps upstream's fee refusal with no trace of why.

## Context

- 0161 logged the failed balance read behind upstream's fee refusal; the kind read before it
  was out of its scope (its PR's "Please note", Stan's review of #382).
- `kind` answers `wasm` on an error on purpose: an unconfirmed kind is never taken for a SAC.
  That stays; only the silence changes.
- The same `AssetKinds` also serves the spend policy (the asset breaker runs only for wasm, and
  the tier), so a log in its catch covers every user of it, not only `/verify`.
- USDC is `known` and never read, so this concerns every other token.

## Implementation

- Give `createAssetKinds` a logger (`Pick<Logger, "warn">`), set in `buildChecks`.
- In `kind`'s catch, log `asset_kind_read_failed` (warn) with the network, the asset and the
  error, at most once per asset in a cooldown (0161's `cooldown` helper is private to
  `policy.ts`: move it where both can use it), since every payment in that token reads it again.
- README: the event and its level beside `pay_to_balance_read_failed`.

## Acceptance Criteria

- [x] Given a read of a token's kind that throws, when `kind` answers, then it answers `wasm` as
      before and logs `asset_kind_read_failed` once
- [x] Given more failed reads of the same token within the cooldown, then nothing more is logged
- [x] Given USDC, or a kind already cached, then no read and no log

## Implementation Notes

PR #385, merged on 2026-12-16 as `ef0f94cb`, in nine commits: `createAssetKinds` takes the
`network` and a `logger`, set in `buildChecks`; 0161's `cooldown(ms, max)` moves unchanged from
`spend/policy.ts` to `spend/cooldown.ts`; the kind read's timeout rejects through `withTimeout`, so
one `catch` takes a failure and a timeout; that `catch` logs `asset_kind_read_failed` (warn) with
the network, the token and the error. The last two commits are from Karol's review: the timeout
in `payToBalanceMissing` names both reads, and the `verified` line carries the token as `asset`.

Checked on testnet on 2026-12-16, before the review's two commits (script not committed): a
facilitator from `main()` behind a local proxy that broke only the read of XLM's SAC instance, by
an HTTP 503 and by a hang. Both kept upstream's `fee_exceeds_maximum` and logged as the README
says; a read let through answered `pay_to_balance_missing` with nothing logged.

## Issues Encountered

- **A timeout never reached the `catch`**: the kind read's own 5 s timer resolved to `undefined`.
  `FallbackRpc` gives each URL 10 s, so a hanging RPC always ends at that timer, and a log in the
  `catch` alone would have missed the usual outage.
- **A hung kind read gives two lines in `/verify`**: `payToBalanceMissing` bounds the kind and the
  balance read together at 3 s, so `pay_to_balance_read_failed` comes first and
  `asset_kind_read_failed` at 5 s. Within the cooldown only the first comes.

## Design Decisions

### From Plan

1. **The answer doesn't change**: a failed read is still an unconfirmed `wasm`, never cached.
2. **The log sits in `AssetKinds`**, so it covers the spend policy as well as `/verify`.

### Emerged

3. **The timeout is logged too**, as an `UpstreamTimeoutError`; the task named only the `catch`.
4. **Cooldown of 15 minutes per token**, at most 10,000 tokens, in each process: 0161's values.
5. **A contract that doesn't exist isn't logged**: the ledger did answer.
6. **The two lines for one hang stay** (agreed by Stan): keeping one would change 0161's timeouts.
   The 3 s error says "token kind or payTo balance read" instead (Karol's review).
7. **`verified` names the token** (Karol's review), so a fee refusal within the cooldown can be
   tied to it. An `asset` that isn't a contract address is left out: it is the client's own text,
   of any length.

## Future Work

- Not planned: the `settled` line doesn't name the token; it has the `settlementKey`.
