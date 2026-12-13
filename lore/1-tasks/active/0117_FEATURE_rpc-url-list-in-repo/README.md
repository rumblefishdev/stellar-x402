---
id: "0117"
title: "Decide how the RPC URL list is kept, so its order can be seen and reviewed"
type: FEATURE
status: active
milestone: 3
owner: okarcz
related_adr: ["0011", "0013"]
related_tasks: ["0026", "0029", "0045", "0077", "0038", "0126"]
tags: [facilitator, deploy, rpc, priority-medium, effort-medium, payments]
links:
  - ../../../../docs/runbook.md
  - ../../../../docs/adr/0011-facilitator-hosting.md
history:
  - date: "2026-11-06"
    status: backlog
    who: okarcz
    note: "Raised while measuring Karol's RPC order question (0029 decision 8) from the server; okarcz parks it for M2."
  - date: "2026-12-03"
    status: backlog
    who: okarcz
    note: >
      Moved to milestone 3 in the Payments-lane cleanup: the choice matters before mainnet
      launches in M3, likely on a keyed RPC provider.
  - date: "2026-12-04"
    status: active
    who: okarcz
    note: "okarcz starts it: write up the options for keeping the RPC URL list, for the team to choose."
  - date: "2026-12-04"
    status: active
    who: okarcz
    note: >
      okarcz proposes option 2 (URLs in the repo, only the key secret), for the team to agree or
      challenge in this task's pull request before any code or ADR 0011 change.
  - date: "2026-12-07"
    status: active
    who: okarcz
    note: >
      Open question answered: four of five keyed mainnet providers checked take the key in the
      URL's path, so option 2 needs no header field; gateway.fm's key placement is not documented.
  - date: "2026-12-07"
    status: active
    who: okarcz
    note: >
      Converted to a directory for notes; okarcz adds how sorobanscan keeps its RPC endpoints
      (R-sorobanscan-rpc-endpoints), a precedent for option 2.
  - date: "2026-12-07"
    status: active
    who: okarcz
    note: >
      Proposal narrowed after Karol's review on #311: a plain list per network now, placeholders
      and the key file only once 0038 picks a keyed provider; the list lives in deploy/<network>/;
      the playbook refuses to overwrite a hand-edited list, and the runbook says the pull request
      merges first; keys will be one rpc-keys.<network> file per network.
  - date: "2026-12-08"
    status: active
    who: okarcz
    note: >
      Karol approved #311 and it merged; the team agrees on option 2. ADR 0011 records it
      (amended 2026-12-08): the list in deploy/<network>/, placeholders and rpc-keys.<network>
      only with 0038's first keyed provider, the emergency path and its two guards, the fingerprint
      mapped through git log, and options 1, 3 and 4 under Alternatives. Next: build the list.
  - date: "2026-12-08"
    status: active
    who: okarcz
    note: >
      okarcz starts the build on develop, ahead of 0126's open pull requests, which rebase over it
      (pubnet's list comes with #321). The list goes in as deploy/testnet/rpc-urls.testnet, the
      playbook guards it with a stamp of the last copy, and the facilitator's code doesn't change
      (Decisions).
---

# Decide how the RPC URL list is kept, so its order can be seen and reviewed

## Summary

As the team running the facilitator, we want to see which RPC URLs each network uses and in what
order, and to change them through a reviewed pull request, without putting an RPC provider's API
key in our public repo.

## Context

- Today `RPC_URLS` is a systemd credential on the server, encrypted with the host key: one file per
  version, `rpc-urls.<network>.<date>.cred`, and a symlink naming the active one (ADR 0011,
  runbook, Credentials). `x402-creds` decrypts it at the unit's start, Compose mounts it, and the
  facilitator reads it once at startup through `RPC_URLS_FILE` (`apps/facilitator/src/config.ts`).
  The order is the priority: `RPC_URLS[0]` is where calls start and where the probe brings them
  back (spine AD-3).
- It is a credential on purpose: an RPC URL can carry an API key, mainnet will likely use a keyed
  provider, and the repo is public. A key pushed to git stays in its history, forks and caches, so
  a leak means rotating it with the provider. ADR 0013 also keeps testnet and mainnet on the same
  setup.
- What this costs today:
  - nobody sees the current order without decrypting the file on the server;
  - a change goes through no pull request, so there is no review and no reason in the history,
    only a runbook step and a note in 0026;
  - mapping an old log line's `RPC_URLS[i]#<fingerprint>` back to its URL needs the old `.cred`
    files.
- Found on 2026-11-06, when Karol asked to put gateway.fm first on testnet (0029 decision 8).
  Measured from `ch-prod-01`, 25 `getLatestLedger` calls each: SDF median 2.67 s (p90 4.09 s,
  max 4.31 s), gateway.fm median 0.12 s (p90 0.15 s, max 0.23 s), all 200, the same ledger. Whether
  and when to swap the order belongs to 0029, not to this task.
- With 0077 each network has its own list, so whatever is chosen covers both.

## Options

1. **An encrypted file in the repo** (SOPS with age, or ansible-vault), decrypted by the playbook.
   Pull requests and history, but the ciphertext stays public for good, a new key needs guarding,
   and the diff can't show a reviewer that the order changed.
2. **URLs in the repo, only the key secret**, e.g. `https://provider.example/${RPC_KEY_1}`, filled
   in at startup. The order and providers are readable in a pull request and testnet needs no
   secret; it needs code (placeholders, a startup check that none is left, logs still without the
   filled URL), and providers put a key in the path, the query or a header.
3. **The repo names a secret in AWS Secrets Manager**, which the playbook fetches into the `.cred`.
   A pattern we already use, with versions and CloudTrail, but a pull request shows only the name.
4. **No change to how it runs, plus a register of versions** in the runbook or 0026 (date, URLs
   with any key masked, fingerprints). Visible and no new mechanism, but nothing keeps the register
   in step with the server.

Whatever is chosen, a change through `develop`, `deploy/production` and a second person's approval
is slow when an RPC fails at night, so a manual swap on the server may need to stay as the
emergency path.

## Proposal (okarcz, 2026-12-04): option 2

**Why option 2.** It is the only option in which a reviewer sees an order change in the pull
request's diff, which is what this task is for. It keeps the API key out of git by design, not by
encryption, so no ciphertext stays public. And git history becomes the register of versions:
the dated `.cred` files are no longer needed to read an old list. Option 1's diff is ciphertext,
option 3's pull request shows only a secret's name, and option 4's register is kept in step by
hand.

**How it would work now.** (Narrowed on 2026-12-07 after Karol's review on #311.)

- One list file per network in the repo, in `deploy/<network>/` next to that network's
  `compose.yaml`, which the playbook already copies to `/srv/x402/<environment>/`
  (`deploy/ansible/playbook.yaml`). The order in the file is the priority, as `RPC_URLS` is today.
  `deploy/production/` stays for what both networks share. 0126 names these directories by
  network.
- The list holds public URLs only, so it needs no secret on either network. No RPC we use today
  takes a key: testnet runs on SDF's and gateway.fm's public URLs, and whether mainnet pays for an
  RPC is 0038's question (ADR 0011).
- The facilitator reads the file as it reads `RPC_URLS_FILE` today. Nothing changes in its code
  or its log fingerprint.

**Later, with the first keyed provider (0038).** Built only when a keyed URL goes into a list;
until then nothing about the list file changes.

- A keyed URL holds a placeholder in place of its key: `https://provider.example/${RPC_KEY_1}`.
- The keys are one systemd credential per network, `rpc-keys.<network>`, encrypted with the host
  key: the `<name>.<network>` naming of ADR 0011, and one `FILE_SETTINGS` entry in
  `apps/facilitator/src/config.ts`. Only that file changes when a provider rotates a key, and that
  needs no pull request.
- At startup the facilitator fills each placeholder from its key. It refuses to start when a
  placeholder has no key, and when a key is given that no placeholder uses.
- The filled URL never reaches a log. The fingerprint in `RPC_URLS[i]#<fingerprint>`
  (`apps/facilitator/src/logger.ts`) is computed from the URL with its placeholder, not from the
  filled URL, so `git log` on the list file maps any past log line back to its URL. A URL without
  a key hashes the same either way, so fingerprints logged before the placeholders still match.

**Emergency path.** When an RPC fails at night, the runbook's manual step stays: change the order
in the file on the server and restart the facilitator. Two guards keep a later playbook run from
silently bringing the failed order back (Karol, #311):

- the runbook says the pull request with the same change merges before the next playbook run;
- the playbook stops when the server's list differs from the repo's, and overwrites it only with
  an explicit override flag.

**Where a mainnet provider puts its key (checked 2026-12-07).** In the URL's path or query, a
placeholder covers it; in an HTTP header only, the list would need a header field per URL, which is
more code. SDF runs no public mainnet RPC, so mainnet needs another provider. From the providers on
Stellar's [RPC providers page](https://developers.stellar.org/docs/data/apis/rpc/providers),
okarcz picked five keyed ones to check in their docs:

| Provider | Key in the URL's path | Key in a header | Source |
| --- | --- | --- | --- |
| Validation Cloud | yes, the only way shown: `https://mainnet.stellar.validationcloud.io/v1/<KEY>` | not documented | [docs](https://docs.validationcloud.io/v1/stellar) |
| Alchemy | yes, in its Stellar example: `https://stellar-mainnet.g.alchemy.com/v2/<KEY>` | `Authorization: Bearer`, documented for Ethereum only | [Stellar quickstart](https://www.alchemy.com/docs/reference/stellar-api-quickstart) |
| QuickNode | yes: `https://<name>.stellar.quiknode.pro/<TOKEN>/` | `x-token`, which its docs recommend | [endpoint security](https://www.quicknode.com/docs/stellar/endpoint-security) |
| Ankr (premium) | yes, the last path segment, a rule for every chain; the Stellar segment is not confirmed | not documented | [premium basics](https://www.ankr.com/docs/rpc-service/getting-started/basics-premium/) |
| gateway.fm | not documented | not documented | [docs](https://docs.gateway.fm/rpc/stellar/) only say keys are made at admin.gateway.fm and double the rate limit |

None of them documents a key in the query.

What it means for option 2:

- Four of five take the key in the path, so a placeholder in the path covers them, and no header
  field is needed.
- QuickNode recommends its header because it keeps the token out of URLs and logs. Our logs
  name a URL only as `RPC_URLS[i]#<fingerprint>`, so a path key is safe as long as the filled URL
  never reaches a log or an error message, which this proposal already requires.
- gateway.fm stays unknown until someone logs in to its admin portal or asks its support.
- Its docs now give `https://rpc.mainnet.stellar.gateway.fm` for mainnet, where Stellar's page and
  our notes use `soroban-rpc.mainnet.stellar.gateway.fm`. Which one is current is checked before it
  goes into the mainnet list.

**A precedent in our own projects (checked 2026-12-07).** sorobanscan, our Soroban explorer, keeps
its RPC list in its repo, ordered per network, with free public endpoints only and no key. That is
option 2 without a placeholder. Its mainnet list starts with sorobanrpc.com, gateway.fm, Ankr and
OnFinality. A mainnet list of public endpoints would need no secret either; whether public
endpoints carry the payment path is a separate question
([R-sorobanscan-rpc-endpoints](notes/R-sorobanscan-rpc-endpoints.md)).

The team agreed on 2026-12-08 (Karol's approval on #311), and ADR 0011 records option 2 (Keys,
secrets and access; Alternatives considered; Consequences).

## Decisions (building the list, 2026-12-08)

| # | What is decided | From | Recorded in |
| --- | --- | --- | --- |
| 1 | Built now on `develop`, not after 0126's open pull requests: they rebase over it, and #321 adds pubnet's list in `deploy/pubnet/` | okarcz | this task |
| 2 | One pull request for the whole switch (file, compose, unit, playbook, runbook, tests): the switch is all or nothing | okarcz | this task |
| 3 | One URL per line, **each ending with a comma**, and no parser change. A plain list breaks an image from before the move, whose parser splits on commas only: the runbook restarts the facilitator on the running image after the playbook, and a rollback goes back to an older one | okarcz, after the runbook's "A change under `deploy/`" | ADR 0011, runbook |
| 4 | The playbook stops when the server's copy is neither the copy it made last (a SHA-256 stamp beside it) nor already the repo's, unless run with `-e rpc_urls_override=true`. Compared with the repo's alone, as the proposal said, every pull request's change would stop it | okarcz | ADR 0011, playbook, runbook |
| 5 | Proved by deploy tests: the list's format, its mount, the unit without the credential, and the guard's tasks and their order. The guard itself first runs on the server | okarcz | `deploy/test/playbook.test.ts` |
| 6 | The old `rpc-urls.testnet.*.cred` files stay on the server: they alone map fingerprints logged before the move | proposed by Claude, confirmed by okarcz | runbook |
| 7 | A list change takes effect at a restart of `x402@production` after the playbook, which never restarts the facilitator; the runbook says so | proposed by Claude, confirmed by okarcz | runbook |
| 8 | No comments in the list file: the pull request and git history carry the reason | proposed by Claude, confirmed by okarcz | this task |

## Acceptance Criteria

- [x] The team has chosen an option (or another), and ADR 0011 records it with the reason
      (option 2, 2026-12-08)
- [ ] Given the chosen way, when someone wants to know a network's RPC URLs and their order, then
      they can read it without decrypting a file on the server, and no API key is in the repo
- [ ] Given a change to the list, when it is made, then it is reviewed and its reason is kept, and
      an emergency swap on the server is still possible (runbook)
- [ ] Given a log line's `RPC_URLS[i]#<fingerprint>` from any past version, when it is looked up,
      then it maps back to its URL
