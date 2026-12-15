---
id: "0185"
title: "Run a security analysis tool on UptoProxy before the audit"
type: FEATURE
status: active
owner: okarcz
milestone: 3
related_adr: ["0010"]
related_tasks: ["0003", "0035", "0121", "0133"]
tags: [upto, contracts, audit, security, payments, priority-medium, effort-small]
links:
  - ../../../contracts/upto-proxy/README.md
  - ../../../docs/security/README.md
  - ../../../docs/threat-model.md
history:
  - date: "2026-12-15"
    status: backlog
    who: okarcz
    note: >
      Created after a check found that no security analysis tool (Scout, Almanax or another)
      has been run on contracts/upto-proxy.
  - date: "2026-12-15"
    status: active
    who: okarcz
    note: "Started by okarcz."
---

# Run a security analysis tool on UptoProxy before the audit

## Summary

No security analysis tool has been run on `contracts/upto-proxy`. Run one on it, at minimum
CoinFabrik's Scout for Soroban (`cargo scout-audit`), and fix or explain each finding before the
contract goes to the SCF Audit Bank (0121, 0133). That way, the auditors don't spend time on
findings a free tool already reports.

## Context

- **What has run so far** (checked on 2026-12-15): clippy with `-D warnings` in CI
  (`.github/workflows/ci.yml`, `pnpm contracts:lint`), proptest property tests
  (`amount_properties.rs`, `settlement_properties.rs`, `ttl.rs`), the adversarial review in 0035
  (2 medium, 3 low, 4 info findings, all fixed) and the PR #14 review. Clippy has no
  Soroban-specific security rules. No dependency scanner (`cargo audit` or `cargo deny`) runs on
  `contracts/`.
- The contract builds with Rust 1.97.1 (`contracts/rust-toolchain.toml`) and soroban-sdk 28.0.0.
  Scout may need a different toolchain from ours; check which one before running it.
- `docs/security/` holds the review reports. The audit scope is 0133's.

## Implementation

- Run Scout on `contracts/upto-proxy` at the commit on `develop`, and save its report.
- Run `cargo audit` (RustSec advisories) on `contracts/Cargo.lock`.
- Optionally run another tool if one is free and covers Soroban (for example Almanax). Record
  which tools were chosen and why.
- Triage every finding: fix it, or explain why it doesn't apply (false positive or accepted risk).
  A fix that changes the WASM means a new deployment and an update to the README and the
  deploy env.
- Put the reports and the triage in `docs/security/`, and link them from the audit scope (0133).
- Decide whether Scout or `cargo audit` joins CI's `contracts` job; if it does, add it.

## Acceptance Criteria

- [ ] Scout's report on `contracts/upto-proxy` is in `docs/security/`, with each finding fixed or
      explained
- [ ] `cargo audit` on `contracts/Cargo.lock` is clean, or each advisory is explained
- [ ] The tool versions and the commit they ran on are recorded
- [ ] The audit scope (0133) links the results
- [ ] A recorded decision on whether these tools run in CI
