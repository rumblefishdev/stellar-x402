---
id: "0207"
title: "Run the conformance suite for upto and publish the report"
type: FEATURE
status: backlog
milestone: 3
related_adr: ["0009", "0018"]
related_tasks: ["0015", "0034", "0182", "0028", "0029", "0210"]
tags: [conformance, upto, tests, priority-medium, effort-medium, dev-tools]
links:
  - ../../../conformance/REPORT.md
  - ../../../docs/rfp/07-x402-facilitator-bazaar.md
history:
  - date: "2026-12-22"
    status: backlog
    who: karolkow
    note: >
      Created from a check of Tranche #3's line items against the open tasks: no task held the
      conformance report for `upto`.
---

# Run the conformance suite for upto and publish the report

## Summary

As the grant's reviewer, I want the conformance report to show a settled transaction for each scheme
the facilitator settles, so that `upto` is proven the way `exact` was.

## Context

- Tranche #3's line item: "Conformance test suite + report (canonical clients, wire-level, settled tx
  hash per scheme)".
- [`conformance/REPORT.md`](../../../conformance/REPORT.md) covers `exact` alone: 18 of 18 scenarios on
  testnet, 2026-11-10. The gate runs the unmodified suite of `x402-foundation/x402` with
  `--schemes=exact`.
- It waits for `upto` in our testnet `/supported` (0015, after 0178 and 0109).
- The suite can run Stellar `upto` unmodified only once upstream has it. The specification (#3781) and
  the `@x402/stellar` classes are not merged (0034).
- 0182 tests `upto` with our own e2e suite. That is not this report: its client is ours.

## Implementation

- Check which `upto` scenarios for Stellar the upstream suite has at the commit we would pin.
- If upstream has none by the Tranche #3 sign-off, bring the owner the choice of what the report runs
  instead, and say in the report what differs from "canonical clients".
- Extend the gate's on-chain check to `upto`: the actual amount moves, not the maximum, and our
  signer pays the fee.
- Run `exact` again on the same facilitator commit, so one report covers both schemes.

## Acceptance Criteria

- [ ] `conformance/REPORT.md` has at least one settled transaction hash for `exact` and one for `upto`,
      each read back from the chain by the gate
- [ ] The report names the suite's commit, the facilitator's commit and every client used, and says of
      each whether it is upstream's, unmodified
- [ ] The raw results are saved in `conformance/results/`, as for the `exact` run
