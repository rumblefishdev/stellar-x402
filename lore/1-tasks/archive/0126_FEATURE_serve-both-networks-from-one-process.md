---
id: "0126"
title: "Serve testnet and mainnet on one address, with a facilitator process and a database server per network"
type: FEATURE
status: completed
owner: karolkow
milestone: 2
related_adr: ["0004", "0011", "0012", "0013", "0016"]
related_tasks: ["0077", "0038", "0026", "0027", "0171", "0172"]
tags: [facilitator, architecture, mainnet, priority-medium, effort-large, platform]
links:
  - ../../../docs/architecture/m1-spine.md
  - ../../../docs/adr/0011-facilitator-hosting.md
history:
  - date: "2026-11-09"
    status: backlog
    who: stkrolikiewicz
    note: >
      Split from 0077 as its PR C, the code. Mainnet is out of T1 (docs/planning/m1-epics.md), and
      testnet runs on one network as today, so the code moves to milestone 2 and 0077 closes with
      its docs (PR A #79, PR B #93).
  - date: "2026-12-02"
    status: active
    who: karolkow
    note: >
      Started: mainnet gets its own database and everything that depends on the network (portal,
      API hub, alarms, backups, catalog, MCP), not only a second store.
  - date: "2026-12-03"
    status: active
    who: karolkow
    note: >
      Layout decided (Design Decisions): a process and a PostgreSQL server per network behind a
      small router on the one domain. The task ends with mainnet ready and switched off. ADR 0004,
      0011, 0012 and 0013 and the spine still say one process; the first PR changes them, and the
      layout is confirmed there.
  - date: "2026-12-14"
    status: active
    who: karolkow
    note: >
      All eight PRs merged, the last #322. Left: the server's steps and two small PRs after
      testnet's break (Left to do).
  - date: "2026-12-15"
    status: completed
    who: karolkow
    note: >
      The server's steps ran on 2026-12-14 and the cleanup PR #362 merged. 7 of 8 criteria are met
      with tests and live answers; whether one network's database or lease failing spares the
      other is checked in 0171's rehearsal, where both networks run.
---

# Serve testnet and mainnet on one address, with a facilitator process and a database server per network

## Summary

Sellers use one address for both networks. A small router reads `network` from the body of
`/verify` and `/settle` and forwards the request to that network's facilitator, which is a process
of its own with its own database server, key, channel pool and RPC endpoints. This task makes all of
it ready with mainnet switched off; 0171 switches it on.

## Context

- Today: one `network` in `apps/facilitator/src/config.ts` (:388), read from `NETWORK` (:521).
- What the code must match: the spine (AD-12, AD-13, AD-17, AD-18), ADR 0004's dispatch by network,
  ADR 0012's database per network, ADR 0013's socket and AppRole per network. All from 0077's PR B.
- 0077's decisions this builds on: a database per network, a lease per network (10), spend budgets
  per network (11), the per-network keys and sockets (12), `/supported` per network (13).

## Implementation

- A facilitator process per network, the same image, each with its own secret files, OpenBao
  socket, AppRole, channel lease, spend budgets and store, as ADR 0011 names them
  (`database-url.<network>`, `rpc-urls.<network>`, …). A process refuses a network it doesn't
  serve with `invalid_network`.
- The router forwards and waits; it doesn't redirect, retry a `/settle`, or keep state. It passes
  the client's disconnect on to the facilitator.
- `/supported` lists both networks once mainnet is on; `/discovery/*` without a `network` answers
  one network's listings (Design Decisions).
- Deploy and roll back per network.
- The reminders noted from 0105 and 0107 when one process was planned (2026-12-07):
  - gone with a process per network: the pruner's horizon per network (each process computes it
    from its own network, `main.ts`), the registry and counters per network (each process builds
    its own stores), reading the network field once and the key rule resting on it (a process
    refuses any network but its own with `invalid_network`), and a compose service for the key
    script (mainnet's `facilitator` service runs it);
  - already 0171's: `stellar:pubnet` in infra's `networks` with its alarms, and the portal on
    mainnet's database;
  - moved to 0171: the one-off Logs Insights query and `keys plan`, and the account plans from the
    server's `.env`;
  - moved to 0038: the registry's pool and the flood of made-up keys, as one problem.

### Left to do

All done. The eight PRs merged on 2026-12-14, steps 1 and 2 ran that day, and step 3 is PR #362
(2026-12-15).

1. The GitHub environment `production-router` and the router's deploy key, its public half committed
   as `deploy/ansible/files/deploy-router-production.pub`, before the promotion (runbook, The
   router).
2. On the server: the promotion, testnet's planned break, the router's first deploy and the switch
   of the address to it (runbook, Moving testnet to /srv/x402/testnet and The router).
3. A day after the break, in one PR:
   - the one-off code of testnet's move goes: the playbook's guard, the removal of the old files,
     the disabling of the old units, and their tests in `testnet-dir.test.ts`;
   - testnet's unused EMF metrics channel goes: its directory and symlink in the playbook and its
     entry in `deploy/cloudwatch-agent/config.json`.

## Open Questions

None on the layout. A process per network answers what `ready` reports, which database holds the
catalog and the IP limiter's counters, and what a failed startup check stops: each process decides
for itself. The keys already issued in testnet's registry move to mainnet's unchanged (0171).

## Acceptance Criteria

- [x] The router and a process per network are ready to serve `stellar:testnet` and
      `stellar:pubnet` on one address, each with its own database server, OpenBao socket and
      place for its key, channels and RPC endpoints; mainnet stays switched off, and 0171 fills
      those places
- [x] A payment for a network a process doesn't serve is `invalid_network`
- [ ] One network's lease lost or database down doesn't stop `/settle` on the other (deferred to
      0171's rehearsal: each network has its own database server and lease, but nothing has
      stopped one yet)
- [x] A failed or rolled-back deploy of one network leaves the other running
- [x] Each network's spend budgets, the global one included, count only its own fee account's fees
- [x] `deploy/` gives each network its own secret files, OpenBao socket mount and AppRole files
- [x] The "until 0126" notes in ADR 0004, ADR 0011 and the spine are gone
- [x] The layout is recorded in ADR 0004, 0011, 0012 and 0013 and the spine

## Implementation Notes

- Testnet's process and mainnet's run the same image, each with its own compose project, database
  server, OpenBao socket, secrets directory and deploy unit (`deploy/testnet/`, `deploy/pubnet/`).
- The router (`apps/router`) forwards by the network a `/verify` or `/settle` body names and
  answers a network it doesn't serve with `invalid_network` itself; it serves the public address
  since 2026-12-14.
- Checked at the close: router tests 64/64, the facilitator's verify, settle, main, config, seed,
  spend-policy and lease tests 450/450, `deploy/` tests passing but for the 17 that need `flock`
  and other tools macOS lacks; live, a `stellar:pubnet` `/verify` and `/settle` get
  `invalid_network`.

## Issues Encountered

- Mainnet's unit has never started as `stellar:pubnet`: the code refuses it until 0171, so it was
  rehearsed off the server with testnet's network (#322).
- The networks still share one OpenBao, one router and one host: a sealed OpenBao stops signing
  on both, and a router deploy interrupts both. ADR 0016 and ADR 0011 accept this; 0171 lists the
  router's part.
- The spend tables carry no network column, so the budgets stay apart only while each process
  points at its own database server.

## Design Decisions

### From Plan

1. **A process per network behind one domain.** A small router sends a request to its network's
   facilitator, so a restart, deploy or crash of one network doesn't stop the other. The router
   is its own small Node program with a forwarding library, not a part of the facilitator, a
   Cloudflare Worker, nginx, Envoy or Caddy.
2. **The router forwards and waits.** A 307 redirect would leave it to each client to follow with
   the body and the key.
3. **A PostgreSQL server per network.** Measured on a laptop, PostgreSQL 18: a second database in one
   server lets a crash of testnet's backend drop mainnet's open connections (0.14–0.16 s, 8 runs)
   and a planned restart stop both (0.6–1.4 s). A schema per network is weaker: an advisory lock
   on mainnet's migration can be taken by testnet's role. 0077 already decided a database and a
   container per network.
4. **A discovery answer holds one network's listings.** Each network's catalog stays in its own
   facilitator, with no separate Bazaar program. A `/discovery/*` request that names no network gets
   mainnet's listings once mainnet is on, testnet's until then.
5. **The task ends with mainnet ready and switched off.** 0171 switches it on.
6. **The work goes out as eight PRs.** Docs; the deploy script taking a network; the seed
   guard; testnet's units and directory renamed by network in a planned break; the router; the
   router on the server with the switch of the address to it; mainnet's unit, switched off, with
   its backups off until 0171; and the rehearsal of mainnet's unit on testnet. The names the break
   can't change go to 0172.

### Emerged

7. **Mainnet's key, AppRole, credentials, deploy key, channels and RPC URL list are made in 0171.**
   Nothing uses them while mainnet is off.
8. **Mainnet's network is fixed in its compose file,** as testnet's is, not read from `.env`: only a
   rehearsal on the server needed to set it, and the rehearsal runs off the server.
9. **The router has its own GitHub environment and deploy key,** as the portal does. In a shared one
   the record of the deployed digest, found by environment and commit, can land on the other app's
   deployment, and a rollback reads that record.
