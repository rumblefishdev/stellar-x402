---
id: "0171"
title: "Switch mainnet on: the facilitator, the router's defaults and the portal"
type: FEATURE
status: completed
owner: karolkow
milestone: 3
related_adr: ["0004", "0011", "0012", "0013", "0018"]
related_tasks: ["0126", "0038", "0121", "0100", "0010", "0044", "0159", "0179", "0172", "0169", "0151", "0133", "0191"]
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
  - date: "2026-12-16"
    status: active
    who: karolkow
    note: >
      Narrowed to mainnet's first payment, with our own key: it comes before mainnet's alarms, the
      key on testnet and the signature check on the server. All of that and the rest of the list
      moved to 0191. The fee account exists and holds 20 XLM.
  - date: "2026-12-16"
    status: completed
    who: karolkow
    note: >
      Mainnet settled its first payment at 15:07:40 UTC: 0.01 XLM, `exact`, through the one address,
      with mainnet's first API key. Testnet still settles: the e2e suite passed at 7a8ed245, 32 tests
      and 1 skipped. Only our own key exists on mainnet. The alarms and the rest are in 0191.
---

# Switch mainnet on: the facilitator, the router's defaults and the portal

## Summary

0126 leaves mainnet's unit in place and switched off. This task starts it, sends it mainnet's
payments through the router, and ends with one small payment on mainnet. Everything that payment
doesn't need is in 0191.

## Context

- Mainnet takes only a key of its own registry, and only ours is issued. So after the router's deploy
  only we can pay, and 0191 finishes the alarms, the tunnel and the rest before the first seller's
  key (decided 2026-12-16; before, the whole list came first).
- Accepted until then: nobody is told when mainnet stops, and while it doesn't answer, `/supported`
  is a 503 for testnet too. The way back is the router's previous image.
- The fee account holds 20 XLM and the pool has one channel.
- Mainnet opens before the security review (0121) and before a phone or SMS route for the alarms
  (0151). Both run on their own. The RFP asks for "Security review before mainnet production";
  the evidence for Tranche #3 says why mainnet opened first: the review waits for the SCF Audit
  Bank, mainnet starts with `exact` only, and the facilitator's key reaches only its fee account
  (ADR 0015).
- Mainnet starts with `exact` only. `upto` on mainnet brings its own gates: 0133, ADR 0015's
  re-check of the hot key, and 0100.
- Testnet stays the router's default network. 0191 changes it.

## Implementation

In order (runbook, Opening mainnet):

1. Mainnet's files, backups, key and database on the server, its first deploy, its fee account and
   first channel. In the code: the parity test, and alarms, probes and dashboards per network.
2. The signature of our images (#381) and the router that knows mainnet (#378).
3. One promotion of `develop` to production (#387, 7a8ed245). Each of the three images carried its
   workflow's signature, checked before its deploy was approved.
4. Testnet's deploy, with its payment.
5. The router's deploy, with its payment, after mainnet's facilitator answered `ready` on the server.
   Then `/supported` listed both networks, and mainnet answered 401 without a key.
6. Mainnet's first API key, `operator:mainnet-first-payment`.
7. One `exact` payment of 0.01 XLM on mainnet, verified, settled and checked on chain. The fee account
   paid 0.0011078 XLM for it.

## Acceptance Criteria

- [x] A mainnet payment is verified and settled through the one address, and a testnet payment still is
- [x] `/supported` lists both networks
- [x] The parity test passes, and fails when a testnet unit is added without its mainnet one

## Issues Encountered

- **The promotion's approval went stale once.** Its head is `develop`, so a merge there after the
  approval dismissed it. It was approved again and merged at once.
- **The skipped e2e test** is the one for an address without mainnet.

## Design Decisions

### From Plan

1. **Mainnet opens with `exact` only,** and before the security review (0121).
2. **Testnet stays the router's default network.** 0191 changes it.

### Emerged

3. **The first payment comes before mainnet's alarms** (decided 2026-12-16). With no key issued but
   ours, no seller depends on mainnet yet.
4. **The server checks signatures only after that payment.** The check comes with the playbook, which
   waits for the alert rules. Until then a deploy takes any image in our registry (threat model).

## Future Work

0191: the tunnel's own networks, the alarms, an API key on testnet, then sellers.
