---
id: "0126"
title: "Serve testnet and mainnet on one address, with a facilitator process and a database server per network"
type: FEATURE
status: active
owner: karolkow
milestone: 2
related_adr: ["0004", "0011", "0012", "0013", "0016"]
related_tasks: ["0077", "0038", "0026", "0027", "0171"]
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
- What follows was noted when one process was planned. A process per network answers the items
  on the registry's, the limiter's and the spend budgets' stores; the others stand.
- From 0105: `/verify` and `/settle` already read the body before they count a request and
  require an API key by `paymentRequirements.network` (`http/admit.ts`), so nothing there changes
  with two networks, but the registry (`stores.apiKeys`) and the counters it uses must become the
  request's network's. The key rule holds only while a settlement's network comes from that field
  (threat model, "Naming another network to skip the key"). Today the field is read twice: by
  `namedNetwork` from the raw body for the key rule, and from the parsed requirements by the
  checks, which refuse any network but the process's own. Once the handler picks a store and a
  signer by network, read it once and hand the same value to the key rule and the handler, so the
  two can't come apart (from the review of #185, 2026-11-13). Pubnet's compose services need one
  for the key script (`node dist/keys.js`), as `migrate-testnet` is for migrations.
- From 0105, before pubnet opens: a flood of made-up keys is unthrottled (threat model, "Requests
  without a valid key, in bulk"), and each one of the right form reads the registry. Since #185
  that read has a pool of its own (3 connections), so the flood no longer holds up the counters
  or a request without a key; keep that when each network gets its own store and pools. What is
  left: a request with a real key waits behind the flood's reads. Decide whether the edge stops
  it (0038) or a guard on refusals does, with the faults the threat model lists (from Stanisław's
  review of #185, 2026-11-13).
- From 0107, before pubnet opens (2026-11-24):
  - add `stellar:pubnet` to infra's `networks` (`infra/envs/production.json`), so pubnet gets its
    own `signer-failures` and `budget-nearing` alarms, and fire-test `budget-nearing` for `free`;
  - size the registry's pool (3 connections): every pubnet settlement now reads its account's plan
    there, inside the settle budget, so a slow read can use up the budget;
  - point the portal at pubnet's database: until then the hub's usage counts testnet's, where no
    payment has a key, and shows 0;
  - run once by hand the runbook's Logs Insights query for `spend_limit_reached` and its
    `keys plan` Docker command ("Account plans").
- From the review of #236 (0107, 2026-11-24):
  - the pruner's horizon is per network: it deletes `spend_reservations` by age alone, 62 days
    on a network that requires a key and 7 elsewhere, so a pass with testnet's horizon over
    pubnet's database would delete the month's rows and give every account its quota back
    (Stanisław). Start after 0157's `compose()` test for the keyed wiring exists;
  - take `ACCOUNT_PLANS`, `SPEND_FREE_STROOPS` and `SPEND_GLOBAL_STROOPS` from the server's `.env`
    through `${…}` in both `deploy/production/compose.yaml` and `portal.compose.yaml`: neither
    passes them today, so both services run on the defaults built into their images, and one
    value read by both keeps the facilitator and the portal on the same plans without a pull
    request (Oskar; the runbook's "Account plans" says how it is until then). Check what each
    service does with an empty value before using `${…:-}`;
  - log in the portal when a row names a plan its config lacks, as the facilitator's
    `account_plan_unknown` does: today it shows `free` silently (Oskar).

## Open Questions

None on the layout. A process per network answers what `ready` reports, which database holds the
catalog and the IP limiter's counters, and what a failed startup check stops: each process decides
for itself. Open until 0171: the keys already issued in testnet's registry.

## Acceptance Criteria

- [ ] The router and a process per network are ready to serve `stellar:testnet` and
      `stellar:pubnet` on one address, each with its own channel pool, key, RPC endpoints and
      database server; mainnet stays switched off
- [ ] A payment for a network a process doesn't serve is `invalid_network`
- [ ] One network's lease lost or database down doesn't stop `/settle` on the other
- [ ] A failed or rolled-back deploy of one network leaves the other running
- [ ] Each network's spend budgets, the global one included, count only its own fee account's fees
- [ ] `deploy/` gives each network its own secret files, OpenBao socket mount and AppRole files
- [ ] The "until 0126" notes in ADR 0004, ADR 0011 and the spine are gone
- [ ] Once pubnet has its database, the mainnet sellers are seeded into its catalog with
      `pnpm seed` (0155 decision 6: testnet's catalog holds testnet's listings only)
- [ ] The layout is recorded in ADR 0004, 0011, 0012 and 0013 and the spine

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
6. **The work goes out as eleven PRs.** Docs first (the layout is confirmed there), then the deploy
   scripts taking a network, the seed guard, the router, the router beside the facilitator, host
   signals per network, mainnet's database and backups, mainnet's OpenBao socket and key, alarm
   rules for two processes, and mainnet's facilitator with its own deploy, switched off. The eleventh
   renames testnet on the server by its network, in a planned break of about ten minutes, so both
   networks are named alike.
