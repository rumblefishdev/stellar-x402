---
id: "0172"
title: "Rename testnet's remaining production names, in stages"
type: FEATURE
status: backlog
milestone: 3
related_adr: ["0011", "0016"]
related_tasks: ["0126"]
tags: [deploy, infra, priority-low, effort-medium, platform]
links: []
history:
  - date: "2026-12-04"
    status: backlog
    who: karolkow
    note: >
      Spawned from 0126: it renames testnet's units and directory by network; the names that
      can't change within its break wait for this task.
  - date: "2026-12-14"
    status: backlog
    who: karolkow
    note: >
      From #321's comparison of the two networks: testnet's log streams, deploy workflow and
      deploy key are renamed here too.
---

# Rename testnet's remaining production names, in stages

## Summary

0126 renames testnet's systemd units and server directory from `production` to `testnet`, in one
short break (ADR 0016). The names that can't change that fast keep `production`. This task moves
them, one stage at a time, so every name on the server and in AWS says which network it serves.

## Context

- Kept by 0126: the Docker project and networks (`x402-production*`), the Postgres data volume
  (Docker can't rename a volume), the CloudWatch log groups (`/x402/production/app` and
  `/metrics`), the SSM parameters under `/x402/production/`, the logging certificate's CN, and
  the GitHub environment `production`. With that environment go the two names made after it, its
  workflow (`deploy-production.yml`) and its deploy key (`deploy-production.pub`), and testnet's
  log streams without a network in their name (`facilitator`, `facilitator-stderr`, `deploy`),
  beside mainnet's with `-pubnet`; no alarm reads a stream by its name. 0126 does move testnet's log files, to
  `/var/log/x402/testnet`; they still ship to the `production` log groups.
- Each name is read in several places (the playbook, the units, the host probe, the infra
  alarms, the deploy workflow), so a stage changes one name everywhere at once.

## Implementation

- One stage per name, each with its own pull request, runbook step and rollback.
- The data volume moves by a copy in a planned break, after a fresh backup.
- AWS names: create the new ones beside the old, switch, then delete the old.
- From 0126's router work: once the switch of the public address to the router has held, the
  tunnel leaves testnet's `edge` network and the portal joins `x402-entry` in its place. Until
  then the tunnel is on both, so that the switch and its way back are one Terraform line; after
  it, testnet's facilitator shares `edge` with neither. The tunnel then needs a network of its
  own for its route out (`x402-entry` is internal), and the change restarts the tunnel and the
  portal. The portal still shares testnet's `db` network with its facilitator, for the registry.

## Acceptance Criteria

- [ ] No name on the server or in AWS that belongs to testnet says `production`
- [ ] Each stage kept testnet's settles running, or stopped them only in a planned break
- [ ] Every alarm and backup check fired once after its stage
