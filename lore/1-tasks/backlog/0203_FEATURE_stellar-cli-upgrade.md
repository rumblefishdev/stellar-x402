---
id: "0203"
title: "Upgrade the stellar CLI past 28.1.0, without moving a deployed contract's ID"
type: FEATURE
status: backlog
related_adr: []
related_tasks: ["0015", "0109", "0173", "0202"]
tags: ["dev-tools", "contracts", "effort-small", "priority-low"]
links: []
history:
  - date: 2026-12-21
    status: backlog
    who: okarcz
    note: >
      Spawned from 0015 slice 5 PR 2: the testnet deploy of the link verifier warned that the
      network runs protocol 30 and stellar-cli 28.1.0 supports 28.
---

# Upgrade the stellar CLI past 28.1.0, without moving a deployed contract's ID

## Summary

CI pins `stellar/stellar-cli@v28.1.0` (`.github/workflows/ci.yml`) to build the contracts, and
`contracts/README.md` names the same version for local builds and deploys. Testnet runs protocol
30; on 2026-12-21 `deploy-contract.sh link-verifier` warned that the CLI supports 28 and that the
network settings it fetched may be incomplete. The deploy went through. Raise the CLI to a version
that supports protocol 30, in CI, the README and the admin's machine together.

## Context

- **The risk is a contract's ID, not the build.** `deploy/scripts/deploy-contract.sh` salts the
  deployment with the built wasm's hash, so the ID follows from the deployer key and the build.
  If another CLI version builds different wasm, rerunning the script deploys and extends a second
  contract instead of the one in use (Stan, #337; 0109, 0173). Deployed by the script on testnet:
  `upto-proxy` (wasm `a3d7bd0a…`, `CDPHI4JY…`) and `link-verifier` (wasm `ee427e7d…`,
  `CCTPOX43…`, 2026-12-21).
- The CLI is used by CI's contract build, `deploy-contract.sh` (build, `keys`, `contract id`,
  `deploy`, `extend`), the runbook's SAC deploy (`stellar contract asset deploy`) and the TTL
  renewals of 0109 and 0202 (`stellar contract extend`, `restore`).
- `extend` reads `max_entry_ttl` from the fetched network settings, the setting the warning
  concerns; on 2026-12-21 it still extended to about 180 days.
- Separate from 0192, which raises the npm `@stellar/stellar-sdk` to 17 for #329.

## Implementation

- Pick the version: the oldest release that supports protocol 30 and still builds with the
  workspace's `soroban-sdk` (CI's comment: soroban-sdk 28 needs stellar-cli 25.2+).
- Build every contract with the old and the new CLI and compare the wasm hashes. If any changes,
  write down in the runbook and `deploy/README.md` that `deploy-contract.sh` must not be rerun
  for that contract; renew it by `stellar contract extend --id` instead.
- Raise CI's pin, `contracts/README.md`'s line and the runbook's "25.2+" mentions together.
- Run `stellar contract extend` once on testnet with the new CLI against the deployed verifier.

## Acceptance Criteria

- [ ] CI builds the contracts with the new CLI, green
- [ ] The wasm hashes of every contract, old CLI against new, are recorded, and any change is
      handled as above
- [ ] The README and the runbook name the new version
- [ ] One testnet `extend` with the new CLI shows no protocol warning
