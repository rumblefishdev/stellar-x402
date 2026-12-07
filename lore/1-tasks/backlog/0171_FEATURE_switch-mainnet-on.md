---
id: "0171"
title: "Switch mainnet on: the facilitator, the router's defaults and the portal"
type: FEATURE
status: backlog
milestone: 3
related_adr: ["0004", "0011", "0012", "0013"]
related_tasks: ["0126", "0038", "0121", "0100", "0010", "0044", "0159"]
tags: [facilitator, mainnet, launch, priority-medium, effort-medium, platform]
links: []
history:
  - date: "2026-12-03"
    status: backlog
    who: karolkow
    note: >
      Spawned from 0126: it makes mainnet ready and switched off, and this task turns it on.
---

# Switch mainnet on: the facilitator, the router's defaults and the portal

## Summary

0126 leaves everything for mainnet in place and switched off: its database server, key, channels,
backups, alarms, facilitator and deploy. This task starts it and changes what a seller, a buyer or
the hub sees from that moment.

## Context

- Waits for 0126, and for what decides and gates mainnet: 0038 (the availability setup), 0121 (the
  security review), 0100 (the server's TPM) and 0010 (the fee values).
- Follow-ups owned elsewhere: 0044 (the MCP on mainnet), 0159 (portal and hub alarms).

## Implementation

- The refusal of `stellar:pubnet` at start (`apps/facilitator/src/config.ts`) goes, with the test
  that names it.
- Mainnet's funded account and channels, and its secret files, on the server; its facilitator's
  first deploy.
- The router sends `stellar:pubnet` to mainnet's facilitator; `/supported` lists both networks, and
  `/discovery/*` without a `network` answers mainnet's listings.
- `stellar:pubnet` in infra's `networks`, its fee account and its scrape target, with the alarms
  fired once.
- The portal and its role move to mainnet's database, with the keys issued in testnet's registry
  decided first (carry them over, or let each holder take a new one; the count is re-measured then).
- The mainnet sellers are seeded into mainnet's catalog.
- README and landing-page copy that say mainnet isn't live yet.

## Acceptance Criteria

- [ ] A mainnet payment is verified and settled through the one address, and a testnet payment still is
- [ ] `/supported` lists both networks, and an unfiltered `/discovery/resources` answers mainnet's
- [ ] Stopping testnet's facilitator doesn't stop a mainnet settle, and the other way round
- [ ] The keys the hub issued before launch work, or their holders were told to take new ones
- [ ] Mainnet's alarms were each fired once
