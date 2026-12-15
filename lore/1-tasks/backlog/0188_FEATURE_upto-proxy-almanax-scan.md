---
id: "0188"
title: "Run Almanax on UptoProxy and add its findings to the scan report"
type: FEATURE
status: backlog
milestone: 3
related_adr: []
related_tasks: ["0185", "0133"]
tags: [upto, contracts, audit, security, payments, priority-low, effort-small]
links:
  - ../../../docs/security/upto-proxy-tool-scan.md
history:
  - date: "2026-12-15"
    status: backlog
    who: okarcz
    note: "Spawned from 0185 future work."
---

# Run Almanax on UptoProxy and add its findings to the scan report

## Summary

0185 ran Scout and cargo-audit on `contracts/upto-proxy`. Almanax, the AI scanner on Stellar's
security tools list, wasn't run: it is a hosted service that needs an account and access to the
repository. Run it once before the SCF Audit Bank's audit, so that a model trained on Soroban audits
reads the contract's logic, which Scout's rules don't cover.

## Context

- The scan report, `docs/security/upto-proxy-tool-scan.md`, says Almanax can be added later.
- The repository is public, so giving Almanax the code exposes nothing new. Its results vary
  between runs, so it stays out of CI.

## Implementation

- Sign up and run Almanax on `contracts/upto-proxy` at a commit on `develop`; record its version or
  date and the commit.
- Triage each finding as in 0185: fix it, or explain why it doesn't apply.
- Add an Almanax section and the raw report to `docs/security/`.

## Acceptance Criteria

- [ ] Almanax's findings on `contracts/upto-proxy` are in the scan report, each fixed or explained
- [ ] The run's date, the commit and how it ran are recorded
