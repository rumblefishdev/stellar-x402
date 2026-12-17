---
id: "0195"
title: "Make mainnet ready for its first seller: funds, channels, backups and the runbook"
type: FEATURE
status: active
owner: karolkow
milestone: 3
related_adr: ["0007", "0011", "0012", "0013"]
related_tasks: ["0191", "0171", "0038", "0099", "0126", "0169", "0196"]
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
2. The fee account's XLM or the daily budget: the account holds 20 XLM, while `global` allows 50 XLM
   a day, which breaks ADR 0007's `global ≤ float − alarm`.
3. 19 more channels: with one, payments settle one after another.

### Notes, moved from 0171

- The procedures in the runbook and `docs/monitoring.md` (deploy, rollback, the RPC list's swap,
  backups and a restore, the watchdog, the router's check after a deploy) give testnet's
  commands only. The runbook leaves mainnet's wallet, its backup and a restore on the server to
  0038, which lists none of them; and who tops up mainnet's account, with a stand-in, is to be
  named before mainnet (ADR 0013).
- Before mainnet is switched on, its fee account's top-up is written out step by step and done
  once for real with a small amount: the runbook has two lines on it, and at the default global
  budget the account falls from the 25 XLM alarm to 10 XLM in about 7 hours.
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
- Check the edge's limits and the registry's pool of 3 on mainnet's traffic.

## Acceptance Criteria

- [ ] Mainnet has each operational piece testnet has — WAL push, daily backup, stamps and their
      alarms per network, watchdog, snapshot — each shown working once, and a restore drill
- [ ] Stopping testnet's facilitator doesn't stop a mainnet settle, and the other way round
