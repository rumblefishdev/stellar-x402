---
id: "0210"
title: "M3 evidence package for SCF's Tranche #3 verification"
type: DOCS
status: backlog
milestone: 3
related_adr: []
related_tasks: ["0132", "0128", "0135", "0140", "0171", "0121", "0034", "0207", "0208", "0209"]
tags: [docs, scf, evidence, priority-high, effort-medium]
links:
  - ../../../docs/scf/milestone-2-evidence.md
  - ../../../docs/scf/README.md
history:
  - date: "2026-12-22"
    status: backlog
    who: karolkow
    note: >
      Created from a check of Tranche #3's line items against the open tasks: M1 (0128) and M2 (0132)
      each had an evidence task, M3 had none.
---

# M3 evidence package for SCF's Tranche #3 verification

## Summary

As the team asking SCF for Tranche #3, we want the evidence document to grow with the work, so that
the last days of the milestone go to checking it, not to writing it.

## Context

Tranche #3's line items, from the approved plan, and the tasks that hold them on 2026-12-22:

| Line item | Tasks |
| --- | --- |
| SDK helpers: Rust seller crate, part 2 of 2 (completion) | 0140 (done), 0187 |
| Conformance test suite + report (canonical clients, wire-level, settled tx hash per scheme) | 0207 |
| Example integrations: Prices API, Block Explorer, Express/TS demo (mainnet gating) | 0196, 0208 |
| Security audit findings remediation, dev-side response only | 0121, 0133 |
| `upto` scheme: upstream merge follow-through / TSC engagement documentation | 0034 |
| Production readiness: runbook, monitoring, mainnet launch of Bazaar/MCP | 0171 (done), 0191, 0195 |

- The tranche's heading adds professional user testing (0209).
- M2's evidence moved to this tranche `upto` in `/settle` (0015), a listing check, `upto` helpers and
  the npm release of the TypeScript SDK (0163), and the crates.io release (0187).
- Two commitments repeat at every tranche boundary: the dependency licence audit and the nDCG@10 run.
  The nDCG@10 run then repeats monthly for 6 months after launch (0135, Future Work). Nobody runs it
  yet, and mainnet settles since 2026-12-16.
- Mainnet opened before the security review. The evidence says why (0171, 0121).
- The pattern is M2's: `docs/scf/milestone-2-*.md`, `build-pdf.sh`, a tag for the links.

## Implementation

- Start `docs/scf/milestone-3-evidence.md` with one section for each line item and its done signal. A
  pull request that finishes an item adds its evidence there.
- Record what differs from the plan, item by item, as M2's evidence does.
- At the end: the licence audit, the nDCG@10 run (`apps/facilitator/test/live/search-eval.ts` on
  0135's set), the video, the form answers, the PDF and the tag.
- Decide who runs the monthly nDCG@10 and where its results are kept.

## Acceptance Criteria

- [ ] `docs/scf/milestone-3-evidence.md` has a section for each line item, and every claim in it links
      to evidence in the repo or on chain
- [ ] The licence audit at the Tranche #3 boundary is committed with its commands
- [ ] The nDCG@10 result at the sign-off is in the document, with the query set's commit
- [ ] The monthly nDCG@10 run has an owner and a place for its results
- [ ] The video, the form answers, the PDF and the tag exist as in M2, and the form is submitted
