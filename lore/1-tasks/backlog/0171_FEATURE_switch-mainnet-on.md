---
id: "0171"
title: "Switch mainnet on: the facilitator, the router's defaults and the portal"
type: FEATURE
status: backlog
milestone: 3
related_adr: ["0004", "0011", "0012", "0013", "0018"]
related_tasks: ["0126", "0038", "0121", "0100", "0010", "0044", "0159"]
tags: [facilitator, mainnet, launch, priority-medium, effort-medium, platform]
links: []
history:
  - date: "2026-12-03"
    status: backlog
    who: karolkow
    note: >
      Spawned from 0126: it makes mainnet ready and switched off, and this task turns it on.
  - date: "2026-12-11"
    status: backlog
    who: okarcz
    note: >
      From ADR 0018 decision 6 (#340): testnet's delegated upto turns keyless with the
      portal's move.
---

# Switch mainnet on: the facilitator, the router's defaults and the portal

## Summary

0126 leaves mainnet's unit in place and switched off: its database server (archiving WAL into a
folder of its own), OpenBao socket, facilitator and deploy. Its backups, its host signals and
their alarms come here (ADR 0016). This task starts it and changes what a seller, a buyer or the
hub sees from that moment.

## Context

- Waits for 0126, and for what decides and gates mainnet: 0038 (the availability setup), 0121 (the
  security review), 0100 (the server's TPM) and 0010 (the fee values).
- Follow-ups owned elsewhere: 0044 (the MCP on mainnet), 0159 (portal and hub alarms).

## Implementation

- The refusal of `stellar:pubnet` at start (`apps/facilitator/src/config.ts`) goes, with the test
  that names it.
- Mainnet gets every operational piece testnet has (ADR 0016; 0126 left them here):
  - first, a test in `deploy/test` that fails while a testnet unit, timer or alarm has no
    mainnet counterpart and is not on its list of shared pieces, each with its reason (OpenBao's
    snapshot is one): it keeps the two networks alike after this task too;
  - pgBackRest for mainnet: its service in `deploy/pubnet/compose.yaml`, its `[pubnet]` stanza,
    the push of `/var/lib/x402/wal/pubnet` (`x402-wal-pubnet@`) and the daily base backup
    (`x402-backup-pubnet@`), as testnet's; the database is recreated first, so the folder starts
    empty;
  - the success stamps, the host probe's signals and the `wal-failing`, `wal-stale` and
    `backup-age` alarms carry the network, so a healthy testnet can't hide a stalled mainnet
    (today all three are testnet's alone: `x402-host-probe`, `infra/src/lib/alarms/host.ts`);
  - `x402-watchdog@pubnet.timer` enabled with mainnet's units;
  - OpenBao's daily snapshot checked to hold mainnet's key too;
  - a restore drill of mainnet's backup, as the runbook asks of Postgres backups before mainnet;
  - infra's mainnet RPC endpoints and the sellers' uptime check, where they name testnet only.
- Mainnet's RPC URL list, `deploy/pubnet/rpc-urls.pubnet`: choose the providers for mainnet's
  payments, and add the playbook's copy and stamp guard as testnet's list has (0117). Mainnet's
  compose file already reads the file, so the unit can't start before it is there.
- Mainnet's funded account and channels, and its secret files, on the server; its facilitator's
  first deploy.
- The router sends `stellar:pubnet` to mainnet's facilitator; `/supported` lists both networks, and
  `/discovery/*` without a `network` answers mainnet's listings.
  From the reviews of the router (#314, 2026-12-09):
  - The table and the default network are constants in `apps/router/src/main.ts`, so the switch is
    a router deploy: it interrupts both networks for the length of the router's stop. The router
    refuses to start when the default network isn't in its table.
  - `/health`'s status, and the one readiness alarm that reads it, follow the default network. Once
    that is mainnet, a testnet facilitator that is down raises no alarm and shows only under
    `networks`: give each network its own readiness signal before the default changes. The
    conformance gate reads `commit` from the top of `/health` and pays on testnet: point it at
    `networks["stellar:testnet"]`.
  - A body the router can't read a network from goes to the default network's facilitator, so
    from the switch on mainnet's process answers, and counts, malformed traffic.
  - While either network's facilitator doesn't answer, `/supported` is a 503 for both: a seller's
    server that starts then answers its paid routes with an error until both answer.
- `stellar:pubnet` in infra's `networks`, its fee account and its scrape target, with the alarms
  fired once; `budget-nearing` for `free` can fire only on mainnet, the one network that reads a
  key.
  - The alarm texts that aren't one network's (`uptime`, `facilitator-silent`, `facilitator-failed`,
    `watchdog-restart`, the search ones) name the facilitator's unit and directory through
    `facilitatorInstances` (`infra/src/lib/names.ts`), which joins the networks with " or ". With
    one network that reads `x402@testnet`; with two it would read `x402@testnet or pubnet`, which
    names no unit. Make each of them one alarm per network, or word them for both, when
    `stellar:pubnet` joins `networks`.
- From the review of mainnet's unit (#321, 2026-12-09), before its first start:
  - OpenBao's unit reports ready once testnet's socket answers
    (`deploy/systemd/x402-openbao.service`); `x402@pubnet` orders itself after it, which doesn't
    show that mainnet's socket is there. Wait for both.
  - Mainnet's search model has `restart: unless-stopped`, as testnet's: after any start of the
    unit it keeps running and comes back at every boot, also after a failed first deploy stopped
    `x402@pubnet`. Its database, started by the deploy's `Wants=`, stays up until a reboot.
  - The `production-pubnet` environment must exist, with its reviewers, before the `refuse` job
    leaves `deploy-pubnet.yml`: GitHub creates a missing environment with no rule.
  - Mainnet's logs ship into testnet's group, `/x402/production/app`, as streams with a `-pubnet`
    suffix, and it writes none while it is off. Decide with its alarms whether it gets a group of
    its own: access and retention are per group.
- The account plans (`ACCOUNT_PLANS`, `SPEND_FREE_STROOPS`, `SPEND_GLOBAL_STROOPS`) from the
  server's `.env` through `${…}` in `deploy/pubnet/compose.yaml`, and `ACCOUNT_PLANS` in
  `portal.compose.yaml` (the portal reads no other): today both run on their images' defaults. The
  portal reads `/srv/x402/production/.env` and mainnet's facilitator `/srv/x402/pubnet/.env`, so
  decide where the one value lives. Check what each does with an empty value before `${…:-}`
  (from 0126, Oskar's review of #236).
- Once mainnet takes payments, run once by hand the runbook's Logs Insights query for
  `spend_limit_reached`, filtered to `@logStream = "facilitator-pubnet"`, and its `keys plan`
  command in mainnet's `facilitator` container ("Account plans"): testnet has issued keys but
  never reads one, so neither shows anything there (from 0126).
- After 0038 decides the edge and the registry's pool, check them on mainnet's traffic.
- The portal and its role move to mainnet's database, with the keys issued in testnet's registry
  decided first (carry them over, or let each holder take a new one; the count is re-measured then).
  With it, testnet's facilitator stops asking for a key and a payTo link on facilitator-delegated
  `upto`, since its registry gets no portal keys after the move (ADR 0018 decision 6).
- The mainnet sellers are seeded into mainnet's catalog.
- README and landing-page copy that say mainnet isn't live yet.
- The sellers the team runs move their x402 offers from testnet to mainnet: the API hub, the
  explorer's API and the Prices API (the team lead, 2026-12-08). Their docs are updated with it,
  and a repo skill holds the steps, so the next seller's move follows them.

## Acceptance Criteria

- [ ] A mainnet payment is verified and settled through the one address, and a testnet payment still is
- [ ] `/supported` lists both networks, and an unfiltered `/discovery/resources` answers mainnet's
- [ ] Stopping testnet's facilitator doesn't stop a mainnet settle, and the other way round
- [ ] The keys the hub issued before launch work, or their holders were told to take new ones
- [ ] Mainnet's alarms were each fired once
- [ ] Mainnet has each operational piece testnet has — WAL push, daily backup, stamps and their
      alarms per network, watchdog, snapshot — each shown working once, and a restore drill
- [ ] The parity test passes, and fails when a testnet unit is added without its mainnet one
- [ ] The mainnet sellers are seeded into mainnet's catalog with `pnpm seed` (0155 decision 6:
      testnet's catalog holds testnet's listings only; from 0126)
