---
id: "0185"
title: "Run a security analysis tool on UptoProxy before the audit"
type: FEATURE
status: completed
owner: okarcz
milestone: 3
related_adr: ["0010"]
related_tasks: ["0003", "0035", "0121", "0133", "0188"]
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
  - date: "2026-12-15"
    status: completed
    who: okarcz
    note: >
      PR #373 merged. Scout 0.3.19 (39 detectors): 1 critical, a false positive, and 1
      enhancement (soroban-sdk 28 vs 30, left to 0133). cargo-audit 0.23.0: 6 vulnerabilities,
      16 warnings; only heapless reaches the WASM, in types strkey doesn't use. Testnet WASM
      matches a build of develop and the upstream spec. cargo audit runs in CI on contract
      changes and by hand. Code review: 2 decisions, 10 patches applied. Almanax spawned as 0188.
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
  Soroban-specific security rules. No dependency scanner (`cargo audit` or `cargo deny`) ran on
  `contracts/` before this task.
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
- Put the reports and the triage in `docs/security/`.
- Decide whether Scout or `cargo audit` joins CI's `contracts` job; if it does, add it.

## Acceptance Criteria

- [x] Scout's report on `contracts/upto-proxy` is in `docs/security/`, with each finding fixed or
      explained
- [x] `cargo audit` on `contracts/Cargo.lock` is clean, or each advisory is explained
- [x] The tool versions and the commit they ran on are recorded
- [x] A recorded decision on whether these tools run in CI

## Implementation Notes

- **Scan, 2026-12-15** (`docs/security/upto-proxy-tool-scan.md`, raw JSON in
  `docs/security/upto-proxy-tool-scan/`). Scout 0.3.19: 1 critical (`unrestricted_transfer_from`
  at `lib.rs:163`, a false positive: `from` authorizes the call and its `approve` first) and 1
  enhancement (soroban-sdk 28 vs 30, left to 0133). cargo-audit 0.23.0: 6 vulnerabilities and 16
  warnings; only `heapless` 0.8.0 reaches the WASM, through `stellar-strkey`, and its advisories
  cover types strkey doesn't use.
- **Scout ran from Docker** (`coinfabrik/scout`, digest in the report): the local install needs
  Rust 1.98, newer than the contract's 1.97.1.
- **CI:** `.github/workflows/contracts-audit.yml` runs `cargo-audit` 0.23.0 when `contracts/**`
  changes. `contracts/.cargo/audit.toml` ignores the 5 build-only vulnerabilities, each with its
  reason. Checked locally: with the file the scan exits 0 with 16 warnings; without it, it fails on
  6 vulnerabilities.

## Design Decisions

### Emerged

1. **No link from 0133's audit scope** (okarcz, 2026-12-15). The criterion "the audit scope (0133)
   links the results" was dropped. The scope isn't written yet (0133 is blocked on the Audit Bank),
   and the report is listed in `docs/security/README.md`, next to where the scope will go.
2. **`cargo audit` in CI for contract changes only; Scout by hand** (okarcz, 2026-12-15). A
   separate workflow with a path filter, because the advisory database changes daily and on every
   PR a new advisory in a build tool would fail PRs that don't touch the contracts. It fails on
   vulnerabilities only, so heapless's unsound warnings stay visible without blocking. Scout stays
   out of CI: it needs Rust 1.98 through its Docker image, and its one finding is already triaged.
3. **Installed with `cargo install --locked`, pinned to 0.23.0, and run as `cargo-audit audit`**
   (proposed, confirmed at the implementation checkpoint). No new third-party action, at about two
   minutes a run. The binary runs directly because `cargo audit` in `contracts/` would make rustup
   fetch the pinned 1.97.1 toolchain first.
4. **No scheduled audit run; a manual trigger instead** (okarcz, 2026-12-15, code review of #373).
   The workflow runs on contract changes and by hand (`workflow_dispatch`), for example before the
   audit. A new advisory against an unchanged lockfile shows up at the next contract change.
5. **The ignore list is guarded by a rule, not a CI step** (okarcz, 2026-12-15, code review of
   #373). A `soroban-sdk` or dependency change must re-run the `cargo tree` check for each ignored
   crate (`contracts/.cargo/audit.toml`, the scan report). The SDK upgrade is the only realistic
   way those crates reach the WASM, and it is a planned change (0133).

## Issues Encountered

- **Scout wouldn't install locally.** `cargo-scout-audit` 0.3.19 and `cargo-dylint` need Rust 1.98
  (the machine's stable was 1.97.1), and a build script failed to fetch `rustup-init`. Fix:
  CoinFabrik's Docker image `coinfabrik/scout`, pinned by digest in the report.
- **Scout writes every format to one path.** `--output-format json,md,html` with one
  `--output-path` kept only the last file; each format needed its own run.
- **The first activation commit on develop missed the frontmatter.** `git mv` was staged before
  the edit, so `26da875b` moved the file without `status: active` and `owner`; `3512169f` fixed it.

## Future Work

- Run Almanax, the AI scanner on Stellar's security tools list, once someone has an account, and
  add its findings to the scan report: **0188**.
