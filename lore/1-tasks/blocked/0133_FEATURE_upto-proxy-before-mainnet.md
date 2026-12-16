---
id: "0133"
title: "Settle what ADR 0010 leaves open for UptoProxy before mainnet, and describe the contract for the audit"
type: FEATURE
status: blocked
owner: okarcz
milestone: 3
related_adr: ["0010"]
related_tasks: ["0003", "0034", "0035", "0015", "0109", "0121", "0173", "0185"]
tags: [upto, contracts, mainnet, audit, priority-medium, effort-medium, payments]
links:
  - ../../../docs/adr/0010-upto-proxy-design.md
  - ../../../contracts/upto-proxy/README.md
  - ../../../docs/threat-model.md
history:
  - date: "2026-11-12"
    status: backlog
    who: claude
    note: >
      Created with okarcz from the Milestone 2 plan: mainnet is prepared in M2 and launched in M3,
      and the audit that starts in M2 (0121) needs the contract's scope.
  - date: "2026-12-03"
    status: backlog
    who: okarcz
    note: >
      Moved to milestone 3 in the Payments-lane cleanup: mainnet launches in M3, and this must be
      done before UptoProxy deploys there. The audit is now the SCF Audit Bank's (0121), so the
      audit scope item may shrink to a hand-over.
  - date: "2026-12-07"
    status: active
    who: okarcz
    note: "okarcz starts it: settle UptoProxy's open points before it deploys on mainnet."
  - date: "2026-12-07"
    status: active
    who: okarcz
    note: >
      okarcz decides two points: mainnet ships without `cancel` (ADR 0010), and the stolen-key risk
      for `upto` is accepted, with a threshold change bound to re-consider a separate key (ADR 0015).
  - date: "2026-12-07"
    status: active
    who: okarcz
    note: >
      okarcz decides the fee criterion is met by the calculation, and spawns 0173 for the mainnet
      deployment and its measured fee; the audit scope goes to `docs/security/` once the Audit
      Bank says what format it wants.
  - date: "2026-12-07"
    status: blocked
    who: okarcz
    note: >
      Blocked on an outside dependency: the SCF Audit Bank sends the audit's details, its format
      included, only after M2 is closed and approved. The audit scope (the last criterion) waits for
      them; everything else is merged in #317.
  - date: "2026-12-16"
    status: blocked
    who: okarcz
    note: >
      okarcz folds 0188 (run Almanax on UptoProxy) into this task as an optional step before the
      hand-over, and deletes 0188: it waits on the same Audit Bank details.
---

# Settle what ADR 0010 leaves open for UptoProxy before mainnet, and describe the contract for the audit

## Summary

As the team that will deploy `UptoProxy` to mainnet, we want the points ADR 0010 put off "before
the mainnet deployment" decided, and the contract described for the auditor, so the audit reviews
the contract we will deploy.

## Context

- ADR 0010 leaves three things for later:
  - **`cancel(from, nonce)`**: rejected for v1, "it would have to be added before the mainnet
    deployment".
  - **The TTL cap's margin under the fee ceiling**: it depends on the rent rate and on rent the
    token charges in the same settlement, and "must be checked again before mainnet".
  - **The protocol version**: `extend_ttl_with_limits` needs protocol 26 or later.
- There is no mainnet deployment yet (`contracts/upto-proxy/README.md`).
- The SCF Audit Bank runs the audit (0121), so the audit scope is a hand-over to it. The
  maintainers of the upstream scheme may also ask
  for an audit of the contract before they merge it (0034).
- A change to the contract's interface changes `scheme_upto_stellar.md`, which is under review
  upstream (0034), so a decision to add `cancel` has to reach that review.

## Implementation Plan

- Decide `cancel` for mainnet: add it, or record in ADR 0010 why mainnet ships without it.
- Measure the TTL extension's cost against the fee ceiling at mainnet's rent rate, with a token
  that extends itself in the same settlement.
- Check the protocol version on mainnet against what the contract needs.
- Write the audit scope for the contract: entry points, storage, trust assumptions, the threat
  model's `upto` section, the testnet report, known limits.
- Optional, before the hand-over (from 0188): run Almanax, the AI scanner on Stellar's security
  tools list that 0185 left out, once on `contracts/upto-proxy` at a commit on `develop`. It is a
  hosted service that needs okarcz's account; the repository is public, so it sees nothing new.
  Its results vary between runs, so it stays out of CI. Triage each finding as 0185 did (fix it,
  or explain why it doesn't apply), and add an Almanax section with the run's date, the commit
  and the raw report to `docs/security/upto-proxy-tool-scan.md`.

## Findings

### Protocol version (checked 2026-12-07)

Mainnet runs protocol 30, and `extend_ttl_with_limits` needs 26 or later, so the contract can run
there as it is. `getNetwork`, `getVersionInfo` and `getLatestLedger` on three public mainnet RPCs
(gateway.fm, sorobanrpc.com, Lightsail) at 09:50 UTC, ledger 65,869,969, all gave the same:

| Field | Value |
| --- | --- |
| `protocolVersion` | 30 |
| Passphrase | `Public Global Stellar Network ; September 2015` |
| RPC | `30.0.1-6b6ec60c` |
| stellar-core | `30.0.0` |

- 0111 measured protocol 29 on mainnet on 2026-11-04, so mainnet moved to 30 since then.
- The contract builds with `soroban-sdk` 28.0.0 (`contracts/Cargo.toml`). A contract built with an
  older SDK runs on a newer protocol, so this doesn't block mainnet; the audit scope names the
  SDK version.
- `contracts/upto-proxy/README.md` (Availability) still says "testnet runs 29"; 0111 measured 30
  on testnet. It is corrected with this task's other contract changes.

### TTL extension and fee at mainnet's rent rate (calculated 2026-12-07)

Calculated, not measured on a deployment: there is no mainnet deployment, and deploying before the
audit would fix an address the auditor hasn't seen. Everything below comes from reads
(`getLedgerEntries` on the config settings) and simulations (`simulateTransaction` of
`ExtendFootprintTTL`, never submitted).

How:

1. Testnet's rent for our contract today: `ExtendFootprintTTL` on `UptoProxy`'s code and instance
   (`CDPHI4…`), simulated for 720 and 1,440 extra ledgers; the difference is the rent for 720.
2. Mainnet against testnet: the same simulation on an entry of the same size on both, the USDC SAC
   instance (464 bytes): 0.436 stroops per ledger on mainnet, 0.949 on testnet, a ratio of 0.459.
3. A code entry's rent counts the WASM's module memory cost, and the memory cost parameters are
   the same on both networks (95 of 95), so the ratio holds for the code too. Every fee setting
   outside rent (instructions, writes, transaction size) is also the same, so testnet's base
   settlement carries over.

| Entry | Testnet today (simulated) | Mainnet (×0.459) |
| --- | ---: | ---: |
| `UptoProxy` code (3,727-byte WASM) | 60.4 stroops per ledger | 27.7 stroops per ledger |
| `UptoProxy` instance (96 bytes) | 0.21 | 0.10 |
| A SAC instance (464 bytes) | 0.949 | 0.436 (simulated on mainnet) |

| Settlement on mainnet | Made of | Estimate | Of 250,000 |
| --- | --- | ---: | ---: |
| Normal | base ~41,000, temporary entries' rent ~3,400 | ~44,000 | 18% |
| Extends the proxy by 720 ledgers | + ~5,800 per extension, ~20,000 code, ~70 instance | ~70,000 | 28% |
| Everything stacked, as testnet's 330,032 on 2026-10-09 | + the SAC instance by 54,689 ledgers, ~23,800 | ~94,000 | 38% |
| Worst case: the SAC instance by 7 days (120,960 ledgers) | ~52,800 in place of the above | ~123,000 | 49% |

- At today's mainnet rate even the worst case fits the default 250,000-stroop ceiling, about 2×
  under it, so mainnet's rent alone doesn't call for a higher `upto` ceiling in 0015. Of the
  worst case, ~76,000 is rent and ~47,000 is the rest: rent would have to grow about 2.7× to take
  it over.
- Rent grows with the network's state: mainnet holds about 1.9 GB of a 3 GB target, and past the
  target the rate rises much faster (growth factor 5,000). The weekly review is the place to
  watch it.
- Testnet's rate in the testnet report (198.8 stroops per ledger) is out of date: testnet changed
  `ContractLedgerCostV0` at ledger 5,385,212, after the report's measurement at 5,105,712. Our code
  costs 60.4 stroops per ledger on testnet today.
- Mainnet's minimum TTLs are longer: 17,280 ledgers for a temporary entry (720 on testnet) and
  2,073,600 (120 days) for a persistent one (120,960 on testnet). Every mainnet settlement pays
  rent on the nonce and allowance entries for at least a day, even with a 5-minute window. The
  base above includes it, and a shorter window can't lower it on mainnet.
- Limits: the estimate assumes a settlement splits into the same parts as in the testnet report.
  Computing the rate straight from `soroban-env-host`'s formula didn't match the simulations
  (about 6× low on mainnet), so this relies on simulations and the ratio of identical entries,
  not on the formula. The exact fee is measured when the contract deploys on mainnet.

### What the upstream spec settles (read 2026-12-07)

The upstream spec `scheme_upto_stellar.md` (x402-foundation/x402#3781, tip `a38160af`) was approved
on 2026-12-01 at `a3ac96fe`. Two commits after that approval apply the reviewer's own suggestion:
facilitator-delegated mode settles only at the request of the `payTo`'s resource server. It isn't
merged: `reviewDecision` is still `REVIEW_REQUIRED`. Its text is close to final, and any change to
the contract now changes an approved spec and reopens its review.

- **`cancel`: the spec leaves it out.** The Appendix fixes the interface (`settle_upto` with ten
  arguments, no `cancel`), and Security Considerations 1 calls the contract immutable, "no admin,
  no upgrade". The spec bounds an open authorization instead: its window is at most about a day
  (`maxTimeoutSeconds` up to 86,400 s, and the contract refuses more than 17,280 ledgers), and a
  client can move its balance away (item 6, as the server's credit risk). Setting the allowance to
  `0` (item 4) is not a cancel: the client's signed entry holds a nested `approve(max)`, which sets
  it again at settlement. Proposed: ADR 0010 records that mainnet ships without `cancel`, for these
  reasons, with the reopened upstream review as the cost of adding it.
- **TTL constants: they are in the spec.** The Appendix (Availability) names
  `extend_ttl_with_limits(518_400, 120, 720)`, so the mainnet measurement has to fit those
  constants; if the fee goes over, the facilitator's fee ceiling changes, not the contract. The
  spec quotes the rent rate "on testnet" (198.8 stroops per ledger); mainnet's is what this task
  measures. It also says a deployment with fewer than about one settlement an hour runs down and
  its operator extends it: an operations step on mainnet, next to 0109.
- **Protocol version: the spec names none,** so the check above stands.
- **Audit scope: the spec is its core.** It is the normative description: the order of execution,
  errors, event and TTL constants in the Appendix, and the assumptions in Security Considerations
  1–12. The scope can point at it, with the README, the threat model and the testnet report. The
  spec's deployment table has `stellar:pubnet` as TBD, so our mainnet address goes upstream in a
  separate pull request after the deployment; where the contract's source lives long-term is left
  to the maintainers.
- **Stolen key (ADR 0015): the spec allows an answer without a contract change.** A facilitator
  publishes any key as `extra.receiverAuthorizer` in `/supported`, not necessarily the fee account,
  so a separate receiver authorizer key fits the spec. The spec also says a facilitator keeps
  treating a retired key as its own until every authorization bound to it has expired (at most
  `maxTimeoutSeconds`). The 2026-12-01 rule (settle only for the `payTo`'s resource server) stops
  others who saw a payload, not a thief who holds the key and signs alone. Short windows are the
  resource server's choice through `maxTimeoutSeconds`, capped only at a day; whether a
  facilitator may refuse longer windows isn't in the spec and is checked if that option is chosen.

So the spec settles two points toward an unchanged contract (no `cancel`, the TTL constants stay),
and point 5 can be answered on the facilitator's side. This task becomes decisions, a measurement
and documents, not a contract change. The 2026-12-01 rule also has to reach the facilitator, in
0015, which wires `upto` into `/settle`.

## Decisions

| # | What is decided | From | Recorded in |
| --- | --- | --- | --- |
| 1 | Mainnet ships without `cancel(from, nonce)`: the approved spec has none, windows last at most a day, and adding it brings back contract storage, reopens the spec's review and needs a new WASM, measurement and audit | okarcz, 2026-12-07 | ADR 0010, Alternatives |
| 2 | The stolen-key risk for facilitator-delegated `upto` is accepted: the fee account stays the receiver authorizer, with no separate key and no window cap. A theft overcharges payers only in favour of the signed `payTo`, within windows of at most a day. A facilitator-side window cap was weighed and not taken, since it stops long jobs from settling in delegated mode | okarcz, 2026-12-07 | ADR 0015, Decision |
| 3 | A change to the fee account's thresholds takes `upto` into account and re-considers a separate receiver authorizer key, because a medium threshold above the hot key's weight stops delegated `upto` | okarcz, 2026-12-07 | ADR 0015, Decision |
| 4 | The fee criterion is met by the calculation at mainnet's rent rate; the measured fee moves to 0173, which deploys the contract after its audit | okarcz, 2026-12-07 | 0173 |
| 5 | The audit scope goes to `docs/security/upto-proxy-audit-scope.md`, at the commit on `develop` after this task's decisions merge; its format waits on the Audit Bank | okarcz, 2026-12-07 | this task, 0121 |

## Acceptance Criteria

- [x] ADR 0010 records the decision on `cancel` for mainnet with its reason (Decisions, 1); if it is added, the
      contract, its tests and the spec draft carry it
- [x] Given mainnet's rent rate, when a settlement extends the proxy's TTL together with a token's
      instance, then its measured fee is under the `upto` fee ceiling, and the numbers are recorded
      (calculated, Findings; the measurement on the mainnet deployment moved to 0173)
- [x] The protocol version the contract needs is checked against mainnet's and recorded (Findings,
      Protocol version)
- [ ] The audit scope for `UptoProxy` is written and handed to 0121
- [x] ADR 0015's `upto` trigger is answered before mainnet (Decisions, 2 and 3): how a stolen facilitator key's power
      over open facilitator-delegated authorizations is limited (for example a separate receiver
      authorizer key, or short windows), recorded in ADR 0015 or a new ADR
