---
id: "0180"
title: "upstream-changed since 2026-11-28: the Stellar exact spec's examples were fixed upstream"
type: DOCS
status: backlog
owner:
related_adr: ["0009"]
related_tasks: ["0029", "0147"]
tags: [monitoring, conformance, priority-medium, effort-small]
links:
  - https://github.com/x402-foundation/x402/pull/4462
history:
  - date: "2026-12-01"
    status: backlog
    who: stkrolikiewicz
    note: >
      Spawned from alarm triage: x402-production-upstream-changed has been in ALARM since
      2026-11-28 08:01 UTC and no task handled it (0026 and 0147 only define and drill it).
      Written as 0170, which another task took first; committed as 0180 on 2026-12-09, the pin
      (`8827cf19`) and the alarm unchanged.
---

# upstream-changed since 2026-11-28: the Stellar exact spec's examples were fixed upstream

## Summary

`x402-production-upstream-changed` fired on 2026-11-28 and stays in ALARM. Upstream changed
`specs/schemes/exact/scheme_exact_stellar.md` after the gate's pin (`8827cf19`, set 2026-11-05).
The change fixes the examples only. Decide between bumping the pin and rerunning the gate, or
keeping the pin and saying why. Either way, write down what the latch costs until the pin moves.

## Context

- `watch_upstream` on every 08:00 UTC run since 2026-11-28 (`/aws/lambda/x402-production-watch`):
  `"pin":"8827cf19…","changed":["specs/schemes/exact/scheme_exact_stellar.md"]`.
- The change is upstream `ea714835` (#4462, 2026-11-27): the example `payTo` failed its StrKey
  checksum and was reused as the payer, the transaction strings were truncated (not base64
  XDR), and the settlement hash was shorter than 64 hex characters. No rule of the scheme
  changes: 6 lines added and 6 removed, all inside example blocks.
- Upstream `main` is 150 commits ahead of the pin (2026-12-01), so a bump brings in more than #4462.
- The alarm's period is one day and `TreatMissingData` is `ignore`. It reads 1 every day until
  the pin moves, so a later change upstream sends no new message (`docs/monitoring.md`,
  upstream-changed).

## Implementation Plan

### Step 1: Confirm that the suite doesn't read the spec's examples

Search the suite at the pin for any test that parses the example blocks. If none does, #4462
can't change a gate result.

### Step 2: Pin or message

- Bump `UPSTREAM_COMMIT` in `conformance/src/upstream.ts` to a current `main` and rerun the gate
  (`conformance/README.md`). The next 08:00 run publishes 0 and the alarm goes back to OK. Or:
- Keep the pin and post in `#stellar-x402-bot` why (examples only, #4462), naming who reads the
  daily `watch_upstream` line until the pin moves.

## Acceptance Criteria

- [ ] Step 1's answer is recorded here, with the files searched.
- [ ] Either the pin is bumped, the gate rerun and the alarm back to OK, or the channel message
      is posted and linked here.
- [ ] If the pin stays: who reads `watch_upstream` daily, and until when, is written here.
