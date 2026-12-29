---
id: "0195"
title: "Make mainnet ready for its first seller: funds, channels, backups and the runbook"
type: FEATURE
status: active
owner: karolkow
milestone: 3
related_adr: ["0007", "0011", "0012", "0013"]
related_tasks: ["0191", "0171", "0038", "0099", "0126", "0169", "0196", "0213"]
tags: [facilitator, mainnet, deploy, runbook, priority-high, effort-large, platform]
links: []
history:
  - date: "2026-12-17"
    status: active
    who: karolkow
    note: >
      Split from 0191. Started with the restore drill's steps in the runbook.
---

# Make mainnet ready for its first seller: funds, channels, backups and the runbook

## Summary

Mainnet settles payments with one channel and 20 XLM, its backups were restored only while the
database was empty, and the runbook gives most procedures for testnet alone. This task brings mainnet
to what a seller can rely on. It can run beside 0191 and 0194.

## Context

- ADR 0011 asks for a restore drill with `pgbackrest check` and `verify` on testnet before mainnet. No
  record of one was found (2026-12-17), so the drill runs on both networks, testnet first.

## Implementation

### Before the first seller's key

1. Done on 2026-12-17: a restore drill of both databases (runbook, The database's restore drill).
   - Testnet's, on the server: backup `20261217-105903F`, the restore took 42 s and the copy opened
     in 2 s. Every row was the same (327 settlements), no WAL was missing in 14 days (20,646
     segments), and `verify` found nothing, in 19 minutes.
   - Mainnet's, away from the server, from the Storage Box's read-only account with the backup
     secret's passphrase: backup `20261217-023002F` and 551 WAL segments after it. `verify` passed and
     each table had as many rows as the live one (1 settlement, 1 API key, 22 migrations). It
     compared the counts, not each row.
2. Done on 2026-12-18: the fee account holds 100 XLM, so `global` (50 XLM a day) fits ADR 0007's
   `global ≤ float − alarm` (75 XLM).
3. Four more channels exist since 2026-12-18, five in all (transaction
   `819326d2fc7f2c2b957a481f767b7ce5390be413592d7e0636a99fa0facc65c7`). Five settle about 5 payments per
   ledger, and `global` pays for about 0.5 a second on average. All five are in
   `CHANNELS_PUBNET` on the server since the deploy of 2026-12-23, whose start logs `channels: 5`:
   - `GBQM6KPAE66CSEGHSNTALAOHAYCQ2XPJUQMKWQ7VNXTUSILA634MWZAA`, in use since the first payment
   - `GDHPEEEGFNQWUH4JCOKKBU5LA4ORGEG7M2INXM6YGJVTEXCB3IRG4OEZ`
   - `GABXKSRQFSVE7A7CKJLSTUF4Z3ZW56UKNX2R45N64ZTB7NXMVOUGXS67`
   - `GAFNUP3R33LILHVQ5R3WZZGONRGVCPRKE4QW5S4KKBQVN4NPLZLPZA7U`
   - `GCJ3GKQU5ADQYRJ7SAQMO6RB4B3L3U7S4PBGMOYPVVGA72PQGZVV3J6S`

### Notes, moved from 0171

- The runbook gives mainnet's commands since 2026-12-18 (Mainnet's unit, "Testnet's commands, for
  mainnet"): a rule, the names it doesn't give, and a deploy by hand. The team lead tops
  up mainnet's account (agreed 2026-12-18); when they are away, anyone on the team who can. A restore into the live
  database has no commands for two of its steps, on either network (0038).
- The fee account's top-up is written out (Topping up the fee account, Mainnet). Do it once for real
  with a small amount: at the default global budget the account falls from the 25 XLM alarm to
  10 XLM in about 7 hours.
- The account plans (`ACCOUNT_PLANS`, `SPEND_FREE_STROOPS`, `SPEND_GLOBAL_STROOPS`) from the
  server's `.env` through `${…}` in `deploy/pubnet/compose.yaml`, and `ACCOUNT_PLANS` in
  `portal.compose.yaml` (the portal reads no other): today both run on their images' defaults. The
  portal reads `/srv/x402/production/.env` and mainnet's facilitator `/srv/x402/pubnet/.env`, so
  decide where the one value lives. Check what each does with an empty value before `${…:-}`
  (from 0126, Oskar's review of #236).
- The rehearsal also stops one network's database and takes its lease, and shows the other still
  settles (0126's criterion, never exercised there).
- Mainnet's search model has `restart: unless-stopped`, as testnet's: after any start of the
  unit it keeps running and comes back at every boot, also after a failed first deploy stopped
  `x402@pubnet`. Its database, started by the deploy's `Wants=`, stays up until a reboot.
- The playbook names testnet through a variable and spells mainnet out. Once it does the same
  for both, each such task loops over the two networks.
- Both networks' RPC list guards read one flag, `rpc_urls_override`: with both lists edited by
  hand, a run that replaces testnet's on purpose replaces mainnet's too, unnoticed. The loop
  above gives each network its own.
- The fee values need no way in: 0010 recommends today's defaults for mainnet. Read what 0010
  couldn't from the first real settlements: the time from send to inclusion, and any
  `txInsufficientFee`.
- CI starts testnet's Postgres and portal from their compose files, never mainnet's database
  (`deploy/scripts/check-production-postgres.sh`); the weekly `verify` of 0169 is testnet's.
- `.github/workflows/pgbackrest-image.yml` and the runbook name testnet's compose file as the one
  place that pins pgBackRest's image; with mainnet's service there are two.
- Once mainnet takes payments, run once by hand the runbook's Logs Insights query for
  `spend_limit_reached`, filtered to `@logStream = "facilitator-pubnet"`, and its `keys plan`
  command in mainnet's `facilitator` container ("Account plans"): testnet has issued keys but
  never reads one, so neither shows anything there (from 0126).
- After the next promotion, run the playbook: a deploy alone doesn't install
  `/etc/needrestart/conf.d/x402.conf` (0213), and until it is there an Ubuntu update can still
  restart every x402 unit, databases first. Then check that needrestart reads it (runbook, "Reboots
  and Docker upgrades").
- Check the edge's limits and the registry's pool of 3 on mainnet's traffic.
- From 0191: on the server, check that a container on one facilitator's network can't reach the
  router's other addresses. The rehearsal shows it on another machine's Docker only.
- From 0191: mainnet's logs ship into testnet's group, `/x402/production/app`, as streams with a
  `-pubnet` suffix. Decide whether mainnet gets a group of its own: access and retention are per
  group.

## Acceptance Criteria

- [ ] Mainnet has each operational piece testnet has — WAL push, daily backup, stamps and their
      alarms per network, watchdog, snapshot — each shown working once, and a restore drill
      (2026-12-28: the push's and the backup's alarms and the watchdog, docs/monitoring.md, Drills)
- [ ] Stopping testnet's facilitator doesn't stop a mainnet settle, and the other way round
      (2026-12-28: with mainnet hung, a testnet payment settled. With testnet stopped, the explorer's
      API could not sell on mainnet; #437 fixes it, and the payment is repeated after the router's deploy)
- [ ] An Ubuntu update that touches a library our units use leaves every `x402*` unit running:
      after the playbook run, needrestart's log lists them as deferred (from 0213)
