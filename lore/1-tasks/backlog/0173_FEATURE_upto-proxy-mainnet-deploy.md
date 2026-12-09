---
id: "0173"
title: "Deploy UptoProxy on mainnet after its audit, and measure a settlement's fee there"
type: FEATURE
status: backlog
milestone: 3
related_adr: ["0010", "0015"]
related_tasks: ["0133", "0121", "0015", "0171", "0034"]
tags: [upto, contracts, mainnet, priority-medium, effort-small, payments]
links:
  - ../../../contracts/upto-proxy/README.md
  - ../../../docs/upto-proxy-testnet-report.md
history:
  - date: "2026-12-07"
    status: backlog
    who: okarcz
    note: >
      Spawned from 0133: no task deployed UptoProxy on mainnet, and 0133's fee criterion moves here
      as a measurement on the deployment.
  - date: "2026-12-08"
    status: backlog
    who: okarcz
    note: >
      From 0176 (Stan's review on #337): a quiet proxy's rent is paid by hand when 0109's alarm
      fires, so the alarm watches the mainnet proxy before upto opens there.
  - date: "2026-12-09"
    status: backlog
    who: okarcz
    note: >
      From Stan's review on #337: `deploy-contract.sh` deploys and extends on testnet only, so the
      mainnet deployment needs another way, chosen when this task starts.
---

# Deploy UptoProxy on mainnet after its audit, and measure a settlement's fee there

## Summary

As the team that runs the facilitator, we want `UptoProxy` deployed on mainnet at the audited
commit, and a real settlement's fee measured there, so that `upto` can open on mainnet on the code
the auditor saw and within the fee ceiling.

## Context

- 0133 settles what ADR 0010 left for before mainnet and writes the audit scope. No task deployed
  the contract: 0015 wires `upto` into `/settle`, and 0171 switches the facilitator, the router and
  the portal on.
- The contract is immutable, so the deployed code is the audited code or a fix at a new address.
  `deploy/scripts/deploy-contract.sh upto-proxy` uses the WASM hash as the salt and extends the
  instance and code to the network's maximum TTL. On testnet that extension cost 108.6 XLM for the
  first self-extending deployment; on mainnet it is paid in real XLM.
- `deploy-contract.sh` can't deploy on mainnet as it is (Stan, review on #337). It sets
  `network=testnet` and has no network option, funds the deployer with friendbot, and builds the
  WASM again, so the ID follows from the local deployer key and build: another key or stellar-cli
  version gives another contract. Rerun against a live contract, it extends whatever ID it derives
  and still exits 0.
- 0133 calculated the fee at mainnet's rent rate on 2026-12-07: the worst stacked settlement comes
  to about 123,000 stroops, 49% of the default 250,000-stroop ceiling (0133, Findings). This task
  replaces that calculation with a measurement.
- Mainnet's minimum TTL for a temporary entry is 17,280 ledgers, so every settlement pays rent on
  its nonce and allowance entries for at least a day.

## Implementation

- Wait for the audit's findings on `UptoProxy` to be resolved (0121).
- Deploy the audited commit on mainnet and check that the WASM hash matches the one the audit
  names. Choose the way first: give `deploy-contract.sh` a network option and a funded mainnet
  deployer, or run `stellar contract deploy` by hand with the audited WASM file. Either way, check
  the hash before deploying, not after a fresh build.
- Measure settlements on mainnet: a normal one, one that extends the proxy by 720 ledgers, and one
  stacked with a token's instance extension, as the testnet report did.
- Record the contract ID and WASM hash in `contracts/upto-proxy/README.md` (Deployments). The
  upstream spec's table names `stellar:pubnet` as TBD, so the address goes upstream in a separate
  pull request, made only when okarcz asks for it.

## Acceptance Criteria

- [ ] Given the audit, when the contract deploys on mainnet, then its WASM hash is the audited one
      and the audit's findings on it are resolved
- [ ] Given mainnet's rent rate, when a settlement extends the proxy's TTL together with a token's
      instance, then its measured fee is under the `upto` fee ceiling, and the numbers are recorded
- [ ] The mainnet contract ID and WASM hash are in `contracts/upto-proxy/README.md`
- [ ] Before `upto` opens on mainnet, 0109's alarm watches the mainnet proxy's instance and code
      TTL: below about one `upto` settlement an hour, its rent is paid by hand (0176)
