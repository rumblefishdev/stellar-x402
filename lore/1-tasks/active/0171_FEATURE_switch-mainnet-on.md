---
id: "0171"
title: "Switch mainnet on: the facilitator, the router's defaults and the portal"
type: FEATURE
status: active
owner: karolkow
milestone: 3
related_adr: ["0004", "0011", "0012", "0013", "0018"]
related_tasks: ["0126", "0038", "0121", "0100", "0010", "0044", "0159", "0179", "0172", "0169", "0151", "0133"]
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
  - date: "2026-12-14"
    status: backlog
    who: karolkow
    note: >
      From #321: mainnet's key, credentials and deploy key are made here, after 0100; a deploy
      first checks that our workflow built the image; and what a comparison of mainnet's unit
      with testnet's found written nowhere.
  - date: "2026-12-14"
    status: backlog
    who: karolkow
    note: >
      No longer waits for 0100: mainnet starts with its credentials in `host` mode, as testnet's.
  - date: "2026-12-15"
    status: backlog
    who: karolkow
    note: >
      Waits split into preparation, which can start now, and opening to payments. 0010 gates
      nothing; added the phone route for alarms (0151) and `exact` only at launch.
  - date: "2026-12-15"
    status: backlog
    who: karolkow
    note: >
      Opening no longer waits for the security review (0121) or the phone route for alarms
      (0151): both run on their own, and the Tranche #3 evidence says why.
  - date: "2026-12-15"
    status: active
    who: karolkow
    note: >
      Started with mainnet's files, backups and first start; the whole list lands before the router
      sends mainnet payments.
  - date: "2026-12-15"
    status: active
    who: karolkow
    note: >
      Steps 1 to 4 of the runbook's Opening mainnet ran on ch-prod-01, from deploy/production at
      95b97149; the rehearsal passed on that commit first. The playbook finished before 15:00 UTC
      (16 changed, 0 failed). At 15:02 UTC OpenBao got the Transit key stellar-pubnet (version 1,
      not exportable), the policy and AppRole x402-pubnet and both AppRole credentials; the root
      token was revoked and an OpenBao snapshot ran. The key's account is
      GDEBVX3RMCI7FIYNJWICZOUIMGUWX5D2OHWVEFZBUB6PWYNX7H3D3ICK, not on mainnet yet. At 15:03 UTC
      mainnet's database started, with the stanza pubnet and a first full backup
      (20261215-150358F). Don't run step 2 again: the key exists, and a second run makes a second
      secret ID. One departure from the runbook: testnet did not run the promotion's image yet,
      which only step 6 needs. Still to check before the account holds any XLM: the snapshot in
      Borg's list, and a restore that finds the key. Steps 5 and 6 wait for a channel, so mainnet's
      facilitator is not running.
  - date: "2026-12-15"
    status: active
    who: karolkow
    note: >
      Checked on the server after step 4: the snapshot of 15:02 UTC is in Borg's list, the recovery
      key is gone, and the AppRole x402-pubnet has one secret ID. Its login signed a test value, the
      signature verifies against the account above, and the same login was refused testnet's key.
      OpenBao's audit log shows no testnet path in step 2. Testnet settled a payment at 15:25 UTC.
      Still to do before the account holds any XLM: a restore that finds stellar-pubnet.
  - date: "2026-12-15"
    status: active
    who: karolkow
    note: >
      The OpenBao restore drill passed for both networks, on the snapshot of 15:02 UTC, from only
      the secret in AWS and the repository on the Storage Box, read with the read-only account. The
      restored OpenBao ran outside the server with no network. In it the AppRoles x402-testnet and
      x402-pubnet logged in, each key signed a test message, and both addresses are the expected
      ones. So nothing in the backup stands in the way of XLM on mainnet's accounts.
  - date: "2026-12-15"
    status: active
    who: karolkow
    note: >
      Step 5 ran at 17:54 UTC: mainnet's first channel is
      GBQM6KPAE66CSEGHSNTALAOHAYCQ2XPJUQMKWQ7VNXTUSILA634MWZAA. On chain it holds 1.5 XLM, its own
      key has weight 0 and mainnet's hot key is its only signer. Mainnet's env file names it. Step 6
      waits for testnet to run the promotion's image (95b97149) and settle a payment.
  - date: "2026-12-15"
    status: active
    who: karolkow
    note: >
      The restore drill of mainnet's database passed, on its first full backup (20261215-150358F)
      and the 5 WAL segments after it, from only the secret in AWS and the repository on the Storage
      Box, read with the read-only account. pgBackRest's verify found no error, and the restored
      Postgres started outside the server with no network, with the system identifier of the live
      database. Neither has tables yet: the first deploy makes them, so the drill runs once more
      after it, and then compares the rows. The runbook still has no steps for it.
  - date: "2026-12-16"
    status: active
    who: karolkow
    note: >
      Mainnet's first deploy: sha256:879ad5cd…51d4, built from 95b97149, the image a testnet
      payment settled through the same morning. All 22 migrations applied, and the facilitator
      came up ready, listed and signing. Payments stay closed: the router doesn't know mainnet,
      and the fee account doesn't exist yet.
---

# Switch mainnet on: the facilitator, the router's defaults and the portal

## Summary

0126 leaves mainnet's unit in place and switched off: its database server (archiving WAL into a
folder of its own), OpenBao socket, facilitator and deploy. Its backups, its host signals and
their alarms come here (ADR 0016). This task starts it and changes what a seller, a buyer or the
hub sees from that moment.

## Context

- The whole list below comes before the router sends mainnet payments, alarms included: mainnet
  opens with every operational piece testnet has. The database and the facilitator start first
  (the runbook's Opening mainnet, steps 1 to 6), since an alarm is fired once against a running
  unit.
- Opening mainnet to payments waits for:
  - the parts of 0038 that gate traffic, decided 2026-12-15: a promotion must settle a payment on
    testnet first; `production-pubnet` has `production`'s reviewers and rules; Cloudflare stays on
    the Free plan. The registry's pool isn't decided: it starts at 3, as on testnet, and is
    checked on mainnet's traffic (below);
  - 0126's last PR and 0179's part 2: the threat model has the router's entry.
- Mainnet opens before the security review (0121) and before a phone or SMS route for the alarms
  (0151). Both run on their own. The RFP asks for "Security review before mainnet production";
  the evidence for Tranche #3 says why mainnet opened first: the review waits for the SCF Audit
  Bank, mainnet starts with `exact` only, and the facilitator's key reaches only its fee account
  (ADR 0015). The refusal of `stellar:pubnet` in `config.ts` goes here, though its message still
  names 0048, done on 2026-11-26.
- Mainnet starts with `exact` only. `upto` on mainnet brings its own gates: 0133, ADR 0015's
  re-check of the hot key, and 0100.
- 0010 gates nothing: mainnet starts with today's fee values (below).
- Follow-ups owned elsewhere: 0044 (the MCP on mainnet), 0159 (portal and hub alarms).

## Implementation

- The refusal of `stellar:pubnet` at start (`apps/facilitator/src/config.ts`) goes, with the test
  that names it.
- Mainnet gets every operational piece testnet has (ADR 0016; 0126 left them here):
  - first, a test in `deploy/test` that fails while a testnet unit, timer or alarm has no
    mainnet counterpart and is not on its list of shared pieces, each with its reason (OpenBao's
    snapshot is one): it keeps the two networks alike after this task too. Units alone miss most
    of what the comparison below found, so it also reads the playbook, `deploy/libexec` and the
    alert rules for testnet's name;
  - pgBackRest for mainnet: its service in `deploy/pubnet/compose.yaml`, its `[pubnet]` stanza,
    the push of `/var/lib/x402/wal/pubnet` (`x402-wal-pubnet@`) and the daily base backup
    (`x402-backup-pubnet@`), as testnet's; the database is recreated first, so the folder starts
    empty;
  - the success stamps, the host probe's signals and the `wal-failing`, `wal-stale` and
    `backup-age` alarms carry the network, so a healthy testnet can't hide a stalled mainnet
    (today all three are testnet's alone: `x402-host-probe`, `infra/src/lib/alarms/host.ts`). The
    rules group by `network` first, and only then does mainnet join `X402_NETWORKS` and the scrape
    targets: `wal-stale`, `backup-age`, `search-model-down` and `facilitator-silent` read both as
    one until then, so a healthy testnet would hide mainnet. A test holds that order. The probe's
    50 s limit is raised or its timeouts cut then: each network adds up to 30 s;
  - `x402-watchdog@pubnet.timer` enabled with mainnet's units;
  - OpenBao's daily snapshot checked to hold mainnet's key too;
  - a restore drill of mainnet's backup, as the runbook asks of Postgres backups before mainnet;
  - infra's mainnet RPC endpoints and the sellers' uptime check, where they name testnet only.
- Mainnet's RPC URL list, `deploy/pubnet/rpc-urls.pubnet`: choose the providers for mainnet's
  payments, and add the playbook's copy and stamp guard as testnet's list has (0117). Mainnet's
  compose file already reads the file, so the unit can't start before it is there.
- Mainnet's identity on the server, none of it made in 0126, since nothing used it:
  its Transit key, policy and AppRole in OpenBao, its credentials and `.env`, its deploy key, the
  `production-pubnet` environment and the stub of `deploy-pubnet.yml` on `main` (the runbook's
  "Mainnet's unit", steps 3 to 6). Then its funded account and channels.
- Before the first deploy, a check that our workflow built the image: today a deploy takes any
  digest of our image name. The workflow that builds the image signs or attests it, and mainnet's
  deploy verifies that for its digest and refuses without it. The router's image and deploy get
  the same: once mainnet is on, the router carries its `/verify` and `/settle`, and a forged one
  could answer a seller `success` for a payment that never settled (from 0126).
- A payment after the router's deploy too, before its table lists mainnet: a router that breaks
  `/settle` breaks both networks at once, and Deploy production's payment doesn't run for a push that
  changes only the router. `deploy-router-production.yml` pays once on testnet after each deploy, a
  rollback by digest included, and marks no digest. Left: its first run.
- Mainnet's deploy takes only a digest that a testnet payment settled through: `deploy-production.yml`
  pays once after each deploy of a new image and marks the digest on the `production` environment's deployment, and
  `deploy-pubnet.yml` refuses a digest without the mark. This is what a promotion must pass (0038). A
  deploy by hand on the server skips it: the first deploy, and an emergency.
- Mainnet's first deploy, then one on every promotion, as `deploy-pubnet.yml` and the runbook say.
- The rehearsal also stops one network's database and takes its lease, and shows the other still
  settles (0126's criterion, never exercised there).
- The rehearsal of mainnet's unit, `deploy/scripts/check-pubnet-unit.sh`, run again before the
  first start (ADR 0016).
- The router sends `stellar:pubnet` to mainnet's facilitator; `/supported` lists both networks, and
  `/discovery/*` without a `network` answers mainnet's listings.
  From the reviews of the router (#314, 2026-12-09):
  - The table and the default network are constants in `apps/router/src/main.ts`, so the switch is
    a router deploy: it interrupts both networks for the length of the router's stop. The router
    refuses to start when the default network isn't in its table.
  - `/health`'s status, and the one readiness alarm that reads it, follow the default network. Once
    that is mainnet, a testnet facilitator that is down raises no alarm and shows only under
    `networks`: give each network its own readiness signal before the default changes. The
    conformance gate already reads testnet's own part (0179).
  - The e2e suite expects `invalid_network` for pubnet while the deployed router lists no pubnet
    signers, and its two 401 tests from then on (`e2e/test/service.e2e.test.ts`, 0179): nothing
    to edit, but run it once after the switch.
  - A body the router can't read a network from goes to the default network's facilitator, so
    from the switch on mainnet's process answers, and counts, malformed traffic.
  - While either network's facilitator doesn't answer, `/supported` is a 503 for both: a seller's
    server that starts then answers its paid routes with an error until both answer.
- `stellar:pubnet` in infra's `networks`, its fee account and its scrape target, with the alarms
  fired once; `budget-nearing` for `free` can fire only on mainnet, the one network that reads a
  key.
  - Done: each alarm's text names its own network's unit and directory, through the alert's
    `network` label.
  - `watch-errors` in CloudWatch counts a failed run of the off-server check, whichever network it
    missed. Once mainnet joins `networks`, one network's unread balance keeps it on and the other's
    sends no message: done with `watch-silent`, one alarm
    per network, beside `watch-errors`.
- From the review of mainnet's unit (#321, 2026-12-09), before its first start:
  - Done: OpenBao's unit reports ready once both networks' sockets exist
    (`deploy/systemd/x402-openbao.service`), as `x402@pubnet` orders itself after it.
  - Mainnet's search model has `restart: unless-stopped`, as testnet's: after any start of the
    unit it keeps running and comes back at every boot, also after a failed first deploy stopped
    `x402@pubnet`. Its database, started by the deploy's `Wants=`, stays up until a reboot.
  - The `production-pubnet` environment must exist, with its reviewers, before the `refuse` job
    leaves `deploy-pubnet.yml`: GitHub creates a missing environment with no rule.
  - Mainnet's logs ship into testnet's group, `/x402/production/app`, as streams with a `-pubnet`
    suffix, and it writes none while it is off. Decide with its alarms whether it gets a group of
    its own: access and retention are per group.
- From the comparison of mainnet's unit with testnet's (#321, 2026-12-14): what testnet has and
  mainnet would lack, or what stops being true with two facilitators.
  - Alerts. A metric of `scope: "process"` (`packages/metrics-catalog`) carries no network, so
    with two facilitators scraped:
    - a deploy or restart of one network fires the other's alerts again: a rule for a single event also
      fires on a counter above 0 while any facilitator is younger than the window
      (`max(facilitator_started…)`, `event()` in `infra/src/lib/rules.ts`);
    - `facilitator-silent` (`absent()`) and `search-model-down` (`max`) stay quiet while either
      network is healthy;
    - `http-500`, `verify-rpc-unavailable`, `facilitator-failed` and `watchdog-restart` don't say
      which network.

    Done: every rule on a network's own series groups and joins by `network`, the alert's text takes
    its unit from that label, and `deploy/metrics/rules/two-networks.test.yml` shows both networks.
    Left: the rules loaded on the monitoring VM once the server's series carry the label, then
    mainnet in the probe's, the scrape's and infra's lists, in one change.
  - The host probe's `openbao_up` and `wal_copy_failing` read testnet's socket and database alone.
  - Done: every dashboard panel on a network's own series reads the network picked in the menu, and
    `deploy/test/dashboards.test.ts` keeps it so. The server's panels and the list of scrape targets
    show the whole server.
  - The playbook names testnet through a variable and spells mainnet out. Once it does the same
    for both, each such task loops over the two networks.
  - Both networks' RPC list guards read one flag, `rpc_urls_override`: with both lists edited by
    hand, a run that replaces testnet's on purpose replaces mainnet's too, unnoticed. The loop
    above gives each network its own.
  - The facilitator refuses to start while one RPC URL doesn't answer, so a restart then leaves
    mainnet down, and once the router lists it, `/supported` is a 503 for testnet too. Settle
    before the router's step whether a start needs every URL or one.
  - The first real payment comes after the router lists mainnet (the runbook's steps 8 and 9).
    Settle whether one goes straight to mainnet's facilitator first.
  - The fee values need no way in: 0010 recommends today's defaults for mainnet. Read what 0010
    couldn't from the first real settlements: the time from send to inclusion, and any
    `txInsufficientFee`.
  - Mainnet's backups share testnet's Storage Box account, key and passphrase, under a stanza of
    their own (decided 2026-12-15): both keys would lie on the same server, so a second account
    would not protect against someone who breaks into it.
  - Decide whether 0172's network for the tunnel lands first: the tunnel's one way out is
    testnet's `edge` network, so on a rebuilt server mainnet has no public address until
    testnet's project has started once.
  - The procedures in the runbook and `docs/monitoring.md` (deploy, rollback, the RPC list's swap,
    backups and a restore, the watchdog, the router's check after a deploy) give testnet's
    commands only. The runbook leaves mainnet's wallet, its backup and a restore on the server to
    0038, which lists none of them; and who tops up mainnet's account, with a stand-in, is to be
    named before mainnet (ADR 0013).
  - Before mainnet is switched on, its fee account's top-up is written out step by step and done
    once for real with a small amount: the runbook has two lines on it, and at the default global
    budget the account falls from the 25 XLM alarm to 10 XLM in about 7 hours.
  - CI starts testnet's Postgres and portal from their compose files, never mainnet's database
    (`deploy/scripts/check-production-postgres.sh`); the weekly `verify` of 0169 is testnet's.
  - The router passes on a facilitator's `/supported` kinds as they come
    (`apps/router/src/router.ts`): keep only the kinds of the network it asked.
  - On the server, check that a container on one facilitator's network can't reach the router's
    other addresses: the rehearsal shows it on another machine's Docker only.
  - The balance alarms keep one pair of thresholds for both networks, 25 and 10 XLM
    (`infra/envs/production.json`; decided 2026-12-15): raise mainnet's if they prove too low.
  - Two comments in `packages/metrics-catalog` say both networks share one database, the reason
    given for `store_prune_failures_total` and `search_card_failures_total` carrying no network:
    each network has its own since ADR 0016.
  - `.github/workflows/pgbackrest-image.yml` and the runbook name testnet's compose file as the one
    place that pins pgBackRest's image; with mainnet's service there are two.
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
- Check the edge's limits and the registry's pool of 3 on mainnet's traffic.
- The portal and its role move to mainnet's database, and the keys issued in testnet's registry move
  with it unchanged: nobody who took a key has to take a new one or edit their code. Copy the rows
  of `api_keys`, `api_key_copies` and `account_plans`, and keep the portal's `KEY_ENCRYPTION_KEY`: a
  sealed copy opens only under it. No key is issued or revoked between the copy and the portal's
  move. Decide how the rows are checked before the copy: whoever broke into testnet's facilitator
  could have added a key or raised a plan there (threat model, "Router"). Re-count the keys then.
  With it, testnet's facilitator stops asking for a key and a payTo link on facilitator-delegated
  `upto`, since its registry gets no portal keys after the move (ADR 0018 decision 6).
- Decide before the portal moves whether testnet stays keyless (from 0126). For `exact` it
  needs no key and ignores one that is sent (ADR 0007), so a seller with a mistyped key learns it
  only on mainnet. Either testnet stays so, or it checks a key that is sent, or it requires one. Checking on
  testnet needs the keys kept in step in both networks' databases, and changes ADR 0018 decision 6.
  The router passes a key on to both networks, so it needs no change either way.
  Decide with it whether one key works on both networks or each network has its own, for example by
  a prefix per network. Today the move copies testnet's keys to mainnet, so a key read in transit on
  testnet spends on mainnet. A key per network stops that only if the seller's client sends each
  network its own key: today's SDK client sends its one key whatever the network.
- The mainnet sellers are seeded into mainnet's catalog.
- README and landing-page copy that say mainnet isn't live yet.
- The sellers the team runs bring their x402 offers to mainnet: the API hub, the explorer's API and
  the Prices API (the team lead, 2026-12-08). The explorer's API sells on both networks, each with
  its own data, so testnet keeps a seller to try for free (the owner, 2026-12-16). The Prices API has
  mainnet's data only, so it moves and leaves testnet. Their docs are updated with it, and a repo
  skill holds the steps, so the next seller's move follows them. Then the sellers probe reads
  mainnet's sellers too, and testnet's list loses the Prices API
  (`uptime.sellers` in `infra/envs/production.json`).

## Acceptance Criteria

- [ ] A mainnet payment is verified and settled through the one address, and a testnet payment still is
- [ ] `/supported` lists both networks, and an unfiltered `/discovery/resources` answers mainnet's
- [ ] Stopping testnet's facilitator doesn't stop a mainnet settle, and the other way round
- [ ] Every active key the hub issued before launch works on mainnet, and the hub still shows it to its
      owner
- [ ] Whether testnet needs an API key, and whether one key works on both networks, is decided and recorded in ADR 0007
- [ ] Mainnet's alarms were each fired once
- [ ] Mainnet has each operational piece testnet has — WAL push, daily backup, stamps and their
      alarms per network, watchdog, snapshot — each shown working once, and a restore drill
- [ ] With both networks scraped, a restart of one fires no alert of the other's, and a stopped
      facilitator or search model of either fires its own
- [ ] Mainnet's deploy refuses an image our workflow didn't build, shown once with such an image
- [x] The parity test passes, and fails when a testnet unit is added without its mainnet one
- [ ] The mainnet sellers are seeded into mainnet's catalog with `pnpm seed` (0155 decision 6:
      testnet's catalog holds testnet's listings only; from 0126)
