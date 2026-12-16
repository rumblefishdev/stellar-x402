---
id: "0189"
title: "Log a failed read of a token's kind, which answers wasm in silence"
type: FEATURE
status: active
owner: akot
related_adr: ["0011"]
related_tasks: ["0161", "0107", "0024"]
tags: [facilitator, observability, payments, priority-low, effort-small]
links: ["https://github.com/rumblefishdev/stellar-x402/pull/382"]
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

- [ ] Given a read of a token's kind that throws, when `kind` answers, then it answers `wasm` as
      before and logs `asset_kind_read_failed` once
- [ ] Given more failed reads of the same token within the cooldown, then nothing more is logged
- [ ] Given USDC, or a kind already cached, then no read and no log
