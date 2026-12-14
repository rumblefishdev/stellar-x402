---
id: "0026"
title: "Public testnet deployment"
type: FEATURE
status: completed
owner: okarcz
milestone: 1
related_adr: ["0011", "0012", "0013"]
related_tasks: ["0012", "0014", "0022", "0017", "0020", "0013", "0039", "0036", "0047", "0099", "0100", "0118", "0127"]
tags: [facilitator, deploy, priority-high, effort-medium, platform]
links:
  - ../../../docs/planning/m1-epics.md
  - ../../../docs/architecture/m1-spine.md
history:
  - date: "2026-10-07"
    status: backlog
    who: claude
    note: "Created by 0012 from M1 Story 2.5 (Platform lane)."
  - date: "2026-10-19"
    status: backlog
    who: okarcz
    note: "0047 (ADR 0013): the facilitator key moves to OpenBao Transit on the Hetzner server; adds its deployment and runbook."
  - date: "2026-10-20"
    status: backlog
    who: okarcz
    note: "Added where RPC_URLS lives and keeps its old values, from Stan's PR #41 review."
  - date: "2026-10-20"
    status: backlog
    who: okarcz
    note: "0047 (ADR 0013 amended): the unseal backup secret in AWS, the restore drill, the fee float and manual top-ups."
  - date: "2026-10-21"
    status: backlog
    who: stkrolikiewicz
    note: "Units per network for deploys, Postgres and rollback, secrets in tmpfs, backups from the host, deploy/testnet, from Oskar's and Adam's PR #24 reviews."
  - date: "2026-10-22"
    status: backlog
    who: stkrolikiewicz
    note: "Reading secrets from files (`*_FILE`) moved here from 0020, which was nearly done when #24 was rebased."
  - date: "2026-10-22"
    status: backlog
    who: stkrolikiewicz
    note: "PR #24 round three: pgBackRest backups, migrations before the old facilitator stops, testnet deploys record their digest for mainnet."
  - date: "2026-10-22"
    status: backlog
    who: stkrolikiewicz
    note: "Public URL through Cloudflare Tunnel on sorobanscan.com, from Marek's and Marcin's Slack proposal; no Caddy site block or Route 53 record."
  - date: "2026-10-23"
    status: backlog
    who: stkrolikiewicz
    note: "An Ansible playbook provisions x402's parts of the server, confirmed with Marek; deploys stay a digest over SSH (ADR 0011)."
  - date: "2026-10-23"
    status: backlog
    who: stkrolikiewicz
    note: "PR #24 round four: Compose exit codes and a start limit, the tunnel token for nonroot, 7844 over UDP and TCP, the zone settings that stay off, token rotation in the runbook; 0062 named as the tunnel's prerequisite."
  - date: "2026-10-28"
    status: backlog
    who: stkrolikiewicz
    note: "0077: one facilitator for both networks in a production environment (x402@production, deploy/production, no promotion step), a database per network; the deploy waits for listed too."
  - date: "2026-10-28"
    status: active
    who: stkrolikiewicz
    note: "Started with reading secrets from files (`*_FILE`); the server parts follow #79's names, and signing waits for 0036."
  - date: "2026-10-28"
    status: active
    who: stkrolikiewicz
    note: "Oskar's review of #79: x402-db-testnet@production, wanted rather than required by x402@production, secret files named per network, and only migrate-testnet beside the facilitator holding testnet's database password."
  - date: "2026-10-30"
    status: active
    who: stkrolikiewicz
    note: >
      Keys and settings before the first deploy (#96). The deploy key's public half is
      deploy/ansible/files/deploy-production.pub, SHA256:DDjhArrC+m/iaBZ3WUSYc/GdswEia1yc1CxK+/dZoFw;
      its private half exists only as the production environment's DEPLOY_SSH_KEY. HOST_KEY pins
      ch-prod-01's ed25519 key, SHA256:xHEsZRyqxld+80uqEtAGBv98/3DqjpoEuG9WPbnSPzI, read from
      /etc/ssh/ssh_host_ed25519_key.pub on the server over SSH checked against the admin's
      known_hosts. The production environment deploys only from deploy/production, needs one
      approval from any of six reviewers (stkrolikiewicz, karolko9, karczuRF, adamkoot, kowalski,
      mmisiorek) and never the person who started the deploy, has no admin bypass, and holds
      DEPLOY_HOST as a secret. The repo's default workflow permissions are read-only, and Actions
      can't create or approve pull requests.
  - date: "2026-10-30"
    status: active
    who: stkrolikiewicz
    note: "The production environment's reviewers are the x402 team only: stkrolikiewicz, karolko9, karczuRF and adamkoot; kowalski and mmisiorek came off the list."
  - date: "2026-10-30"
    status: active
    who: stkrolikiewicz
    note: >
      ch-prod-01 is set up up to the facilitator. deploy/production exists, protected by a ruleset
      (a pull request with one approval, no deletion or force push, no bypass). The playbook ran
      from develop, last at bb0660c, whose check run changed only compose.yaml. The four credentials are
      encrypted with the host key: the database password and URL, the RPC URLs (version
      2026-10-30: SDF's and gateway.fm's testnet RPC) and the tunnel token.
      x402-db-testnet@production and x402-tunnel@production run on the fixed subnets of #98, after
      the first start failed on Docker's empty address pool. cloudflared passed UDP and TCP 7844
      and uses QUIC; Browser Integrity Check is off for the hostname (soroban-infrastructure#2).
      The public URL answers 502: the tunnel is up and the facilitator isn't. Before the first
      deploy: the signer and channels (0036 and OpenBao on the server), then the GHCR package
      made public after the first image.
  - date: "2026-11-02"
    status: active
    who: stkrolikiewicz
    note: >
      OpenBao's project (deploy/openbao), its unit and the playbook's steps, tried locally on
      OpenBao 2.7.2: init with one recovery share under the static seal, Transit and an AppRole,
      a signature through testnet's socket from a container running as uid 1000 that verifies
      against the key, and a restart that unseals by itself. Raft needs a TCP listener for its
      cluster address, so admin is a loopback listener inside the container instead of a host
      socket (ADR 0013 amended). The step that moved testnet off an old key is gone: nothing ran
      on one (0036 decision 15).
  - date: "2026-11-03"
    status: active
    who: stkrolikiewicz
    note: >
      OpenBao runs on ch-prod-01. The playbook from develop at d413e75 changed only OpenBao's
      directories, compose file, config, unit and volumes. OpenBao started on 2026-11-02 at 16:25
      UTC and was initialised at 16:28 with one recovery share; the backup secret was created and
      read back the same. The admin's shell was lost before step 4, and init's root token with it:
      a root token from the recovery key in AWS (policy root) proved the backup, and init's token
      was revoked by its accessor. Then the Transit key stellar-testnet, the policy and AppRole
      x402-testnet, both AppRole credentials (each decrypts to 36 bytes), and the root token
      revoked on 2026-11-03 at 08:58:39 UTC (audit log). The key's account
      GAVE5V5IOMNNBOZXGZSQOP447L2QLCG6ELIIPO6CFJLGZVY4YIK3KKRP holds 10,000 XLM from Friendbot,
      and 20 channels came in two transactions (2c966cac…, 34973a78…); on Horizon each has the key
      as its only signer and 1.5 XLM. Only the admin user is in the docker group. The firmware
      exposes no TPM (no ACPI TPM2 or TCPA table, no SMBIOS type 43, no /dev/tpm*); most likely the
      Ryzen 9 3900's fTPM is off in the BIOS, which wasn't checked. The .env values
      (FACILITATOR_ADDRESS_TESTNET, CHANNELS_TESTNET) and the facilitator wait for #102.
  - date: "2026-11-04"
    status: active
    who: stkrolikiewicz
    note: >
      The first deploy. #119 merged develop at 49790a8 (with 0091's #118 and #120) into
      deploy/production as e577fe6 at 12:32 UTC, and the push started Deploy production (run
      41830217640) although the workflow isn't on main; the image job built
      sha256:a56db8b2… by 12:34. While the deploy job waited for the production environment, the
      playbook ran, before the deploy rather than after it as the runbook then said; the runbook
      now allows both. The playbook from origin/deploy/production at e577fe6 changed two things,
      the hardened compose.yaml and /etc/logrotate.d/x402-openbao; x402-db-testnet@ and
      x402-tunnel@ were
      restarted onto it, and docker inspect showed Postgres as 999:999, cloudflared as
      65532:65532 and OpenBao as openbao, each with drop [ALL], add [] and no-new-privileges. The
      GHCR package x402-facilitator was made public (an anonymous token lists its tags). karczuRF
      approved the deploy, which ran from 12:57:07 to 12:57:37 UTC. /health answers ready, signer
      ok and listed; /supported lists exact on stellar:testnet with fees sponsored and the signer
      GAVE5V5I…KKRP. Not yet: a /settle through OpenBao, the facilitator container's inspect, and
      Run workflow (a rollback by digest), which needs the workflow on main: #126 puts a stub
      there. Making develop the default branch would remove that stub and deploy-board.yml's pin;
      a repo setting for the team, not decided.
  - date: "2026-11-05"
    status: active
    who: okarcz
    note: >
      okarcz takes over the server side from Stan: the second deploy and its checks, the no-seed,
      logrotate and audit-log checks, the backups and the restore drill. Karol has 0029. #126
      (main's stub, squashed) merged to main as 0e73532 and #125 to develop. The second deploy:
      before it, the running facilitator had only OPENBAO_ROLE_ID_FILE and OPENBAO_SECRET_ID_FILE,
      and no file under /srv/x402 set the plain names #121 refuses. Under deploy/ only the two
      .env.example files had changed, which the playbook doesn't install, so no playbook run.
      #132 merged develop at 1f7ece4 into deploy/production as 1df2055 at 11:46 UTC; the image job
      built sha256:e6bfaa1a… by 11:48 (run 42021731996), Stan approved the deploy, which ran from
      12:15:46 to 12:16:19 UTC. x402-deploy@production: the migration applied nothing, then
      "service facilitator is not running" at 12:15:59 (the probe's first try, with the old
      container already gone), the new one started at 12:15:59.7 and "deployed" at 12:16:17.
      digest and digest.good are both e6bfaa1a…, GitHub's production deployment records it beside
      a56db8b2…, and x402@, x402-db-testnet@, x402-tunnel@ and x402-openbao are active. /health
      answers ready, signer ok and listed; /supported 200. docker inspect: facilitator node,
      Postgres 999:999, cloudflared 65532:65532 and OpenBao openbao, each with drop [ALL], add []
      and no-new-privileges; migrate-testnet's config shows ALL and no-new-privileges:true.
  - date: "2026-11-05"
    status: active
    who: okarcz
    note: >
      Signing, seeds and logrotate checked on ch-prod-01, read-only. Karol's 0029 trial run
      (upstream 8827cf1) settled 18 payments from 11:07 to 11:19 UTC: 22 settled lines in
      x402@production's journal, three a pending answer and then success with the same hash on the
      client's repeat. OpenBao's audit log has 37 transit/sign/stellar-testnet responses that day,
      none with an error: a pair about 11 ms apart before each settlement (the channel's inner
      transaction and the fee bump), and one at 12:16:17, the deploy's signer check. On Horizon
      testnet, 17 of the 18 (c7b1bdfb… to 14ab0cc3…, ledgers 5570642 to 5570783; the first was cut
      from the log excerpt) are successful fee bumps with fee_account GAVE5V5I…KKRP and a different
      channel as each inner source. No Stellar secret (S and 55 base32 characters) in /srv, /etc,
      /home, /root, /opt or /usr/local, in our four containers' env or in the facilitator's
      journal; /var/lib/docker and the image weren't searched, and the key was made in OpenBao
      with exportable=false. logrotate hasn't rotated audit.log yet: its state file shows
      2026-11-05 00:00, the first sight of a config the playbook installed on 2026-11-04, so the
      first rotation is due after 00:00 UTC on 2026-11-06.
  - date: "2026-11-05"
    status: active
    who: okarcz
    note: >
      The backups' Storage Box access, set up and tested. Stan made two sub-accounts on BX21
      ch-prod-01-backup (SSH on port 23, ed25519 host key
      SHA256:XqONwb1S0zuj5A1CDxpOSuD2hnAArV1A3wKY7Z3sdgM): u595862-sub2 writes, home /x402,
      reachable only from ch-prod-01; u595862-sub3 reads only, home /x402/data, so its
      authorized_keys isn't the write account's. The data goes in /x402/data/pgbackrest and
      /x402/data/openbao. The write key was made on ch-prod-01 in /run and kept only as the
      host-encrypted credential /srv/x402/backup/creds/storage-box-ssh-key.cred
      (--name=storage-box-ssh-key, fingerprint SHA256:B7SozkS7mimbWA1OLyEdfRJ/Yp0i/T5pfTnWJB4bQU0).
      The restore key was made on okarcz's machine in /dev/shm and kept only in the backup
      secret, as storage_box_ro_ssh_key with storage_box_ro_user u595862-sub3 (fingerprint
      SHA256:cusjUd5fHX1CBCnAj1e7Fnn9E6iK9PUNgLN8aVxwgw0). It is version 2ce8bec6…; the
      original stays as AWSPREVIOUS 226d488f…, and no other field changed. Tests, with the host key
      pinned: from ch-prod-01, sub2 logged in with the credential's key and lists data/openbao
      and data/pgbackrest, both empty. From outside Hetzner, sub3 logged in with the key read from
      the secret and lists the same two, and its mkdir failed. Left open: data/.ssh, which holds
      sub3's keys, belongs to sub2, so a compromised server could change them, as it could delete
      the backups; Storage Box snapshots were asked about for that. pgBackRest runs on the host
      (okarcz), and Borg's key mode is still to decide.
  - date: "2026-11-05"
    status: active
    who: okarcz
    note: >
      Storage Box snapshots, which answer the data/.ssh point above. Stan turned on BX21's
      automatic snapshots: daily, 7 kept (BX21 has 20 slots), raised to 14 if space allows; he
      checks the space after the explorer's weekly Borg prune and compact on Monday. .zfs is
      read-only and only the Hetzner Console or API deletes a snapshot, so the write key on
      ch-prod-01 can't touch them: a server that is taken over can wipe the live repositories, not
      the last 7 days. A snapshot covers the whole box, the explorer's ClickHouse backups too, so
      a restore from one copies our files from .zfs/snapshot with the box's main account, never a
      Console rollback, which reverts the whole box. That path needs the main account; the normal
      restore reads the live repositories with u595862-sub3 and the backup secret. For ADR 0013,
      with the backups: this, and the read-only account's own directory (Stan).
  - date: "2026-11-05"
    status: active
    who: okarcz
    note: >
      Borg's key mode decided, after a question to Stan: repokey, with borg key export in the
      backup secret's borg_key_export. 0047's rule meant that the Storage Box alone must not
      decrypt a backup, and a key locked by the passphrase keeps that, as pgBackRest's cipher-pass
      does; the export covers a damaged key in the repository. Chosen over keyfile, whose only gain
      is against someone with the box and not the passphrase, already stopped by a long random
      passphrase and by OpenBao's own encryption of the Raft snapshot. From Stan: a passphrase
      change replaces borg_passphrase and borg_key_export in one put-secret-value, since the
      export is encrypted with it; and the restore drill imports the export into a local copy of
      the repository, since the read-only account can't write to it. Both are in ADR 0013 and
      this task's Implementation.
  - date: "2026-11-05"
    status: active
    who: okarcz
    note: >
      The backups split into two pull requests, OpenBao's snapshots first (okarcz): host only, no
      facilitator restart, and the signing key is the bigger loss. pgBackRest follows, its WAL
      copied by archive_command into a volume the host pushes from with a .path unit (okarcz,
      Stan's #24 pattern). Each is tested by a local round trip, not a CI job (okarcz). The first,
      on lore-0026-openbao-snapshots: x402-openbao-snapshot (bash, set -euo pipefail) logs in with
      the AppRole x402-snapshot (policy read on sys/storage/raft/snapshot, token_ttl 5m), the IDs
      as JSON over stdin; saves the snapshot in the container's /tmp, copies it to /run/x402/backup
      and checks it is a whole gzip before one borg create, so a failed save leaves no archive;
      prunes to 14 daily, compacts and touches /var/lib/x402/last-ok/openbao-snapshot, 0027's
      stamp. Its "borg ARGS" mode runs any Borg command for an admin with the same credentials.
      The timer runs daily at 03:15 UTC (15 min random delay, Persistent); the playbook installs
      borgbackup, the script, units, policy and the pinned known_hosts, and enables the timer
      without starting it. Logs stay in the journal. Local round trip on 2026-11-05, Ubuntu 24.04's
      Borg 1.2.8 in containers and a stand-in box over SSH on port 23: init and key export through
      the admin mode, a snapshot run, the snapshot token refused on the Transit key, a failed run
      with OpenBao stopped left the stamp unchanged, and a fresh OpenBao restored from a copy of
      the repository whose key was removed and imported from the export held the same Transit
      key. Deploy tests 92 (+7), each new one failed by a mutant. ch-prod-01 runs Ubuntu 24.04.3
      with borgbackup 1.2.8-1 already installed (the explorer's), the version tested and the
      box's borg-1.2; our job keeps its own BORG_BASE_DIR. The runbook's setup is still to run.
  - date: "2026-11-06"
    status: active
    who: okarcz
    note: >
      logrotate checked on ch-prod-01. The first rotation ran at 00:00:15 UTC: audit.log.1
      (587128 B, last entry 2026-11-05T15:22:07Z) and a new audit.log made by OpenBao on the
      postrotate SIGHUP (owner OpenBao's user, mode 0600, config nocreate), empty since nothing
      reached OpenBao overnight. systemctl restart x402@production at 08:16:02 (same digest
      e6bfaa1a…, nothing else restarted): audit.log's first entry 08:16:16.225, one AppRole login
      and one transit/sign each with request and response, the facilitator's signer_checked at
      08:16:16.279 and no signer_failed, /health ready, signer ok and listed at 08:16:19. The
      server's x402@ unit predates 0027 (journald, no stop hook) until the next playbook run.
  - date: "2026-11-06"
    status: active
    who: okarcz
    note: >
      Review of #140 (four reviewers, 5 decisions, 8 patches, 6 rejected), all applied. The script
      now holds a lock for the whole run, so an admin's borg call can't delete the night's files;
      sets its cleanup trap before the decrypt; and waits up to 5 minutes for OpenBao to be
      unsealed and active (bao status is_self, checked on OpenBao 2.7.2) before it logs in, for
      the run a timer catches up at boot. The service skips a run until the AppRole's credential
      exists, since an enabled timer starts after any reboot. New deploy/test/openbao-snapshot
      test runs the real script with fake docker, borg and sleep (the stamp only after create,
      prune and compact; none on an empty or partial snapshot or any failed step; the cleanup;
      the unseal wait; borg mode; the lock), each case failed by a mutant; deploy tests 108
      (+16). The runbook's passphrase change stores the new passphrase on the server before the
      repository changes, stops the timer, has setup's guards and says how to recover from each
      step; it also documents the read-only account's key and both keys' fingerprints. The box's
      owners know we depend on it: Stan, who holds its main account, made our two sub-accounts on
      2026-11-05. Left to the team: how the repository is checked between restore drills
      (Summary).
  - date: "2026-11-06"
    status: active
    who: okarcz
    note: >
      Stan's review of #140 (1 blocking, 6 non-blocking), all taken as he suggested. The runbook's
      first-run step ends by turning on the snapshots alarm group (check-series, the flag by pull
      request, deploy, fire-test), since production.json still has it off. Setup step 3 refuses
      when a passphrase is stored and removes the one it wrote if borg init finds a repository
      already there; the path for an existing repository comes with the restore drill. The
      passphrase change runs borg list before deleting the old passphrase. The service retries a
      failed run after 20 minutes (Restart=on-failure), and the timer runs at 03:15 UTC whatever the
      host's zone. Deploy tests 109 (+1), the retry and the UTC each failed by a mutant. The
      repository check was decided by the team on Slack (Summary), now backlog task 0118. A shared
      /run/x402/backup between this job and pgBackRest's is for the pgBackRest PR.
  - date: "2026-11-09"
    status: active
    who: okarcz
    note: "From 0027's decision 71: 0026 turns on the backups and snapshots alarm groups once their jobs run, fires each alarm once and records it (new criterion)."
  - date: "2026-11-12"
    status: active
    who: karolkow
    note: "From 0029, closed: 0026 turns on the upstream alarm group with the next production deploy, and reruns the conformance gate after the testnet reset of 2026-12-16 (two new criteria)."
  - date: "2026-11-25"
    status: active
    who: okarcz
    note: >
      OpenBao's snapshot job set up on the server (runbook, OpenBao snapshots, setup steps 2-5).
      Borg 1.2.8 on the server; step 3 made the repokey-blake2 repository and wrote
      borg_passphrase and borg_key_export to the backup secret (version d62ee577, read back the
      same); step 4 made the x402-snapshot policy and AppRole from a root token generated from
      the recovery key, then revoked it. The first run saved openbao-2026-11-25T10:34:43Z (32281
      bytes), snapshot_age_seconds dropped from 1e9 to 44 at 10:35 UTC, and the timer is started
      (next run 2026-11-26 03:21 UTC). The snapshots flag stays off until Stan's switch to 0139's
      rules (#242), at his request: today the flag also makes the CloudWatch alarm #242 removes.
      Step 3's credential came out 0644 (systemd-creds follows the umask) and was set to 0600 by
      hand; no runbook change (okarcz), since every creds directory is root 0700 (playbook), so
      the file's mode exposes nothing.
  - date: "2026-11-25"
    status: active
    who: okarcz
    note: "Criterion on the durable stores and the runbook's deploy and rollback steps ticked, with its evidence."
  - date: "2026-11-25"
    status: active
    who: okarcz
    note: >
      OpenBao's restore drill passed, run by okarcz in Docker on okarcz's machine from the new runbook
      section (OpenBao snapshots, The restore drill), using only the backup secret (version
      d62ee577) and the Storage Box. The laptop stands in for ADR 0013's throwaway machine
      (okarcz): the restored OpenBao and Borg ran with no network, and the only connection out
      was rsync from the read-only account u595862-sub3. The copy of the repository with its
      own key removed refused, then opened with the secret's borg_key_export and passphrase
      (Borg 1.2.8); openbao-2026-11-25T10:34:43Z gave the 32281-byte snapshot the server logged.
      A fresh OpenBao 2.7.2 with the secret's seal key (ID and SHA-256 checked, no previous key,
      seal stanza and version equal to the secret's) took the restore without -force and
      unsealed by itself; the secret's recovery key generated a root token, x402-testnet's
      AppRole logged in, and stellar-testnet's Transit key is GAVE5V5I...KKRP, the fee account
      in production.json and its only signer on Horizon. CloudTrail's GetSecretValue on the
      secret over 90 days: Stan's setup reads of 2026-11-02/03, okarcz's of 2026-11-05 and
      today's setup and drill, none unknown. Two runbook fixes from the run: config.hcl also
      needs chmod 0444 (step 1's umask made it 0600, and OpenBao exited on permission denied),
      and the removal uses shred -f for the 0444 files. Next drill: quarterly, or after a seal
      key rotation, Borg passphrase change or OpenBao upgrade.
  - date: "2026-11-26"
    status: active
    who: okarcz
    note: >
      The snapshots alarm group turned on by pull request, after Stan's switch to 0139's rules:
      "snapshots": true in production.json and make rules, which adds x402-snapshot-age to the
      monitoring VM's rule file; no AWS deploy, since the group makes no CloudWatch alarm now.
      monitoring.md gets the snapshot-age section, and the runbook's turn-on step follows the
      rules. After the merge Stan puts the rules on the VM, okarcz fires it once, and Stan
      records it in monitoring.md.
  - date: "2026-11-26"
    status: active
    who: okarcz
    note: >
      x402-snapshot-age fired on purpose after Stan put #268's rule on the VM. A drill textfile
      can't fire it, since the rule takes the minimum over every snapshot_age_seconds series, so
      okarcz set the real stamp's mtime (/var/lib/x402/last-ok/openbao-snapshot) 27 hours back
      with touch -c; the probe wrote 97245, and Slack got FIRING at 16:14 and RESOLVED at 16:19
      UTC after the mtime was restored to 1795691014 (11:03:34 UTC), checked with stat. The
      snapshot and the Borg repository weren't touched. The journal shows the first unattended
      night succeeded (openbao-2026-11-26T03:26:05Z, 32281 bytes) and the stamp's 11:03 is a run
      by hand during 0048's drill (35353 bytes, after the new Transit key version); 3 archives so
      far. The snapshots half of the decision-71 criterion is done; backups waits on pgBackRest.
  - date: "2026-11-27"
    status: active
    who: okarcz
    note: >
      The upstream alarm group on (0029 decision 23). check-series passed at 08:13 UTC on the
      08:00 run's first upstream_files_changed point (0) and again at 09:05. Stan agreed in
      Slack before the merge: 0138's idea of folding both into one watch-findings alarm was
      never built. #273 set "upstream": true and pinned the group and both alarm names in the
      tests; the alarms stay in CloudWatch after 0139, since their series is in x402-watch.
      okarcz deployed the Alarms stack with the soroban-admin profile at 09:08:49 (21 alarms
      now) and fired each with make fire-test ALARM=…: upstream-changed ALARM 09:14:57, OK
      09:16:10; upstream-silent ALARM 09:18:02, OK 09:39:03 (evaluated less often); all
      seen in #stellar-x402-bot. Recorded in monitoring.md, Drills "2026-11-27: the upstream
      alarms". Left: the backups half of decision 71 (pgBackRest) and the gate rerun after
      the 2026-12-16 testnet reset.
  - date: "2026-11-30"
    status: active
    who: okarcz
    note: >
      pgBackRest's design, before any code. (1) The WAL alarms watch the host push, since
      archive_command only copies a segment into the WAL folder and pg_stat_archiver can't see a
      push that fails: wal-stale reads /var/lib/x402/last-ok/wal-push, touched when pgBackRest has
      confirmed a push of at least one segment (the lease closes one every minute, ADR 0011), 10
      minutes; wal-failing fires when more than 10 segments wait in the folder (about 10
      minutes behind, 160 MB); pg_stat_archiver stays a metric (wal_copy_failing), not an alarm. (2) Where
      pgBackRest comes from (okarcz, after a team doc): our own image, debian:trixie-slim with
      PGDG's pgbackrest 2.60.1, built in CI to GHCR and pinned by digest, run as uid 999 by our
      units with docker compose run --rm, like migrate-testnet. This replaces 11-05's "on the
      host": Ubuntu 24.04's apt has 2.50, which predates Postgres 17 support (2.52); PGDG's .deb
      pulls postgresql-common and libpq5 onto the shared server; /var/lib/docker is root:root 710;
      and since 2.59.0 pgBackRest refuses every command but restore as root without allow-root
      (src/config/load.c). pgBackRest inside postgres-testnet was weighed and dropped: the
      database would need a route out of the internal db network and would hold the Storage Box
      key and the passphrase, and the only login roles are postgres (superuser, which the
      facilitator uses) and x402_portal. Checked in the 2.60.1 source and on the server: backup
      only reads pg1-path (storagePgWrite is used by restore alone), so the data volume mounts
      read-only; the push runs archive-push in sync mode once per waiting segment, since async
      reads pg_wal/archive_status; backup waits up to archive-timeout (default 1 min) for its WAL
      in the repository, so ours is 5 minutes, room for a container start, an SSH login and a
      small backlog; the container
      joins edge, which reached the Storage Box on 23 (10 of the /28's 13 addresses free);
      pg_hba trusts the local socket, so its volume is a tmpfs owned by 999, mode 0700, mounted
      only into postgres-testnet and the pgBackRest service, like OpenBao's socket; libssh2
      1.11.1 (trixie) prefers ECDSA host keys before ed25519 and repo-sftp-host-key-check-type
      defaults to strict, so storage-box.known_hosts gains the box's ecdsa-sha2-nistp521 key,
      SHA256:oDHZqKXnoMtgvPBjjC57pcuFez28roaEuFcfwyg8O5c, which matches Hetzner's published list
      as the ed25519 one already there does. The push stays a .path unit (11-05). ADR 0011
      amended. The roles finding goes into 0022's separate-roles option below, not a task
      (okarcz). Left: the build, rolled out with 0120's Postgres image.
  - date: "2026-11-30"
    status: active
    who: okarcz
    note: >
      Postgres and pgBackRest move from uid 999 to 5432 (okarcz, picker). On the server uid 999
      is pcp (Performance Co-Pilot, gid 988) and gid 999 is systemd-journal; pcp's pmcd is active
      and listens on 0.0.0.0 and [::] port 44321, and ps shows postgres-testnet as pcp. Checked
      READ-ONLY by okarcz: sudo -u pcp kill -0 on Postgres's pid answers allowed, since signals
      compare only the uid, so a pmcd break-in or an admin's pkill -u pcp stops testnet's
      Postgres; sudo -u pcp can't read /proc/<pid>/root (denied by the gid, not AppArmor: no
      denial logged), so the files are out of its reach. 5432 is free on the server (no user,
      group or process; deploy's subuid and subgid range is 100000+65536; UID_MIN 1000, UID_MAX
      60000), above the system range that packages fill downward from 999, as pcp took 999.
      Moved now, while PR 1's image and PR 2 are not on the server: the pgBackRest image makes
      postgres 5432:5432; compose's user:, the postgres-password.testnet credential's owner, the
      WAL folder and the socket tmpfs follow in PR 2, with a chown -R of the data volume in the
      archive_mode restart that rides with 0120, never before it (the compose file and units
      reach the server through the playbook). The playbook reserves 5432 with a system user and
      group that can't log in (okarcz, picker), like the x402 user, so no new user takes it and
      ps names it. Open for PR 2: a new volume gets the image's /var/lib/postgresql owned by
      999, so a first start (mainnet, a rebuilt server) needs its own chown step; and check in
      the local rig that the image's entrypoint and postgres run as a uid its /etc/passwd lacks.
      PR 2's other two decisions (okarcz, pickers): the WAL folder is a host directory,
      /var/lib/x402/wal/testnet (owner 5432, 0700) under a root-only /var/lib/x402/wal (0700),
      bind-mounted, not a named volume; the passphrase is an encrypted credential that
      decrypts to a pgBackRest config file ([global] and repo1-cipher-pass=…), mounted as a
      Compose secret at /etc/pgbackrest/conf.d/cipher.conf, never environment:. ADR 0011
      amended.
  - date: "2026-11-30"
    status: active
    who: okarcz
    note: >
      pgBackRest's runtime (PR 2), built against a local rig first (okarcz, pickers):
      deploy/test/live/pgbackrest/run.sh runs compose.yaml's real postgres-testnet and
      pgbackrest-testnet with an override (an SFTP server for the box), calls the same push
      script the server's .path unit runs, and passes only when a restore into an empty volume
      gives back row A (before the full backup) and row B (only in WAL pushed after it); then
      check and verify. Passed on 2026-11-30. The server proves only what is its own (the box's
      path, host keys, account): stanza-create and check by hand, then the drained folder, a
      fresh wal-push stamp, the first timer backup in info, and verify; the restore stays with
      the drill (okarcz). The riskiest piece named: archive_command failing silently, pg_wal
      growing until the shared disk is full; the copy succeeds on an identical existing file, so
      a retry after a crash can't block forever. 0120's Postgres restart already happened
      (pgvector live since 3c614bfd), so archive_mode's restart is a planned stop of its own, not
      0120's; the window in which the files say 5432 and the data 999 is closed by the unit, which
      chowns the volume at any start that finds it otherwise (okarcz), files first and its top
      directory last. The rig found: Docker copies the image's 999-owned /var/lib/postgresql into
      an empty volume at every mount (nocopy on the mount); pgBackRest's backup and check refuse
      an archive_command without "pgbackrest" (the folder is /pgbackrest-wal in the containers,
      which keeps archive-check; chosen by Claude over archive-check=n, okarcz told);
      repo1-sftp-host-key-hash-type is required; --type=full only on the command line; initdb as
      a uid /etc/passwd lacks works. A restore can't use pgBackRest's restore_command, the
      Postgres image having no pgBackRest: archive-get into a folder, restore_command=cp. The
      push waits 60 s after a failure, so the path unit retries once a minute, not in a loop
      against the shared box. The Storage Box key is the snapshot job's (the same sub-account),
      copied; the passphrase is a new field, pgbackrest_cipher_pass, in the backup secret.
      Daily full backup at 02:30 UTC, kept 14 days. Postgres's data: one database, x402 (168
      settlements, 3 API keys, 7 listings on 2026-11-30), the portal's role in it too. Left
      before the first run: the image digest pinned (after #291), repo1-path checked on the box.
  - date: "2026-11-30"
    status: active
    who: okarcz
    note: >
      PR 2's code review before the draft. The passphrase stays a field of the backup secret,
      pgbackrest_cipher_pass (okarcz, picker), now in ADR 0013's list, ADR 0011 and the drill's
      note. Fixed: the path unit watches only hex-named files (PathExistsGlob), since a dot-named
      copy left by a failed cp started pushes with nothing to send until the start limit stopped
      the unit; pgBackRest's lock path is a tmpfs volume every run shares; the restore steps stop
      the services, keep the old data, run x402-pg-owner by hand and fetch WAL only from the
      chosen backup's start; deploy/test/pgbackrest.test.ts runs the owner fix and the push's exit
      codes, and units.test.ts pins compose's load-bearing settings; storage-box.known_hosts gains
      the box's ECDSA key (okarcz's ssh-keyscan on the server, SHA256:oDHZqKXn…O5c, as recorded on
      11-30). Deferred: the host probe still reads pg_stat_archiver for wal-stale and
      wal-failing; PR 3 moves them to the wal-push stamp and the folder count, with tests, before
      the backups group is on. Checked and dropped: a tmpfs volume keeps uid 5432, mode 0700, with
      or without nocopy. Deploy tests 183/183, run.sh passed again.
  - date: "2026-12-01"
    status: active
    who: okarcz
    note: >
      #292's production-postgres check found that uid 5432 breaks the readiness command
      (x402-db-testnet@'s ExecStartPost and the checks): with no /etc/passwd entry libpq can't
      name the user, and pg_isready answers "no attempt" (okarcz reproduced it in one container),
      so the unit would have failed its start on the server. run.sh never ran pg_isready.
      Fixed with PGUSER=postgres in postgres-testnet's environment, which covers every libpq tool
      run through docker compose exec (okarcz, picker, over -U in the commands or a passwd
      entry). The check also makes its WAL folder and gives it to the compose file's user:, mode
      0700, as the playbook does (okarcz), since Compose made it root's and archive_command
      failed.
  - date: "2026-12-01"
    status: active
    who: okarcz
    note: >
      PR 3 split in two (okarcz, picker): 3a, stacked on #292, moves the host probe's WAL checks
      off pg_stat_archiver with the backups group still off; 3b, after the server's first run,
      runs check-series, turns the group on and fires each alarm. In 3a the probe sends
      wal_failing 1 when more than 10 segments wait in /var/lib/x402/wal/testnet or the folder
      can't be listed, never 0 for a listing that fails (okarcz: the riskiest silent-green case);
      wal_last_archived_age_seconds becomes wal_push_age_seconds, the age of the wal-push stamp;
      pg_stat_archiver's check becomes wal_copy_failing, a metric with no alarm (okarcz, pickers,
      renamed now since the alarms were never on). Proof is host-probe.test.ts cases (okarcz).
      Emerged (Claude): files starting with a dot are archive_command's copies in progress and
      don't count; a path that isn't a folder reads as failing; wal_copy_failing drops the age
      column; the unreadable-folder test skips as root, since root lists any folder.
  - date: "2026-12-01"
    status: active
    who: okarcz
    note: >
      Adam's (approved, 5 fixes) and Karol's (16 questions) reviews of #292, checked against the
      branch. Decided (okarcz, pickers): the push stays a .path unit, fixed rather than replaced
      by a loop service (Karol's suggestion): the container script pushes only regular files with
      hex names, fails on a folder it can't read, and an empty run is a failure (exit 3), so the
      unit's minute's wait applies; the service has no start limit (StartLimitIntervalSec=0),
      since short runs while segments arrive tripped systemd's default and stopped the path unit
      for good. pgBackRest gets a Storage Box sub-account of its own before the first run, home
      /x402/data/pgbackrest, repository in repo/ (apart from its .ssh), so its key reaches neither
      data/openbao nor data/.ssh; pgbackrest.conf's user waits for the name Hetzner gives it (TODO).
      The restore's steps 4-5 stay the rig's; a restore on the server or a new one, with which key
      and path, goes to 0038, and the restored role's old password is noted. Fixed: the portal
      check chowns its volume and makes its WAL folder; the runbook's 5432:5432 and the grep in
      the Postgres log (StandardOutput is a file); the socket itself 0700
      (unix_socket_permissions), since the entrypoint makes the directory 3775 at each start; the
      ALTER SYSTEM stop-gap removed (-c overrides it) and "never delete waiting segments" in its
      place, ADR 0011's "nothing piles up" qualified; archive_command's cmp branch syncs the
      folder; x402-creds' temporary file is per run (the push and the backup decrypt the same
      credential); restore step 1 is a fenced block that checks Postgres is down; First run
      rehearses the populated volume's chown on a copy, names FileSyncError (fsync@openssh.com),
      and a new server's passphrase comes from the backup secret; a new cluster's steps (empty
      the folder, stanza-upgrade, full backup), which a Stellar testnet reset doesn't need.
      Not done here: a scheduled verify (it exits 0 on errors), proposed for the backlog.
  - date: "2026-12-01"
    status: active
    who: okarcz
    note: >
      Karol's review of #291 (5 questions). Debian's security fixes reach the pinned image
      through Dependabot (okarcz, picker): .github/dependabot.yml opens a weekly pull request to
      develop when debian:trixie-slim's digest changes, and the Dockerfile names the base in FROM
      itself, since Dependabot doesn't read an ARG; the digest's pin in compose.yaml stays a
      reviewed change of its own. develop has no branch protection, so the workflow's comment no
      longer calls its code reviewed, and the image carries org.opencontainers.image.revision.
      The digest names the image, not the tag: a rerun pushes a new digest under the same tag.
      The unpinned syntax line is gone (BuildKit's built-in frontend has COPY --chmod).
      :unpinned in #292's compose.yaml is a placeholder until the digest's pin.
  - date: "2026-12-02"
    status: active
    who: okarcz
    note: >
      pgBackRest's own Storage Box sub-account. Stan made u595862-sub4 (home
      /x402/data/pgbackrest, SSH, External reachability off); okarcz made its key on ch-prod-01
      as the host-encrypted credential /srv/x402/production/creds/storage-box-ssh-key.cred
      (--name=storage-box-ssh-key, ed25519, SHA256:3iHVeMtW4owLUNS2aoAAnYkaIotVpBIqvSPNoCO4XvA)
      and Stan put the public half in its authorized_keys; Hetzner keeps a random password,
      stored nowhere, since a sub-account's password can't be turned off. Correction to the
      2026-11-05 entry and the runbook: Hetzner has no IP allowlist for a sub-account, so
      "reachable only from ch-prod-01" means only from Hetzner's network, for sub2 and sub4
      alike; a login from outside it answers a plain "Permission denied" (Stan). An sftp login
      from ch-prod-01 as sub4 with the new key (read-only, 2026-12-02): pwd /home, the home
      holds only .ssh, / can't be read, and the box serves under sub4's name the same ed25519
      (SHA256:XqONwb1S…) and ECDSA (SHA256:oDHZqKXn…) keys as under sub2's. Decisions (okarcz,
      picker): pgbackrest.conf uses sub4's own host name, with the box's keys pinned under it in
      storage-box.known_hosts (sub2 keeps only its ed25519 line, Borg's), instead of keeping
      sub2's name; repo1-path is /home/repo, checked on the box first: Stan advised relative
      paths, but pgBackRest 2.60.1 refuses a path option that doesn't start with / (parse.c,
      repo-path is type path), and /repo would point at the unreadable root. sub3 reaches the
      repository by the relative pgbackrest/repo. The scheduled verify from Karol's point 10 is
      backlog task 0169. #291 merged (3e0165ce); pgbackrest-image.yml run 46848438950 pushed
      sha256:aa7b0e212ee2efbb205d736fc85b42cabc3846ea31f9da8800cb0c26a2a4ced0, now pinned in
      compose.yaml. The GHCR package x402-pgbackrest was already public (it took the public
      repo's visibility): an anonymous token fetches that manifest.
  - date: "2026-12-02"
    status: active
    who: okarcz
    note: >
      pgBackRest's First run (runbook), done on production with the tenth deploy. Step 1: the
      cipher passphrase as the credential pgbackrest-cipher.conf.cred and as
      pgbackrest_cipher_pass in the backup secret (put-secret-value, version 25fcae2d…
      AWSCURRENT); the credential came out 0644 (the runbook's block sets no umask), chmod 600 by
      hand, under the 0700 creds directory. Promotion #300 (develop 71fd935b onto
      deploy/production 56c3b77a), approved by Adam and Karol; Karol's note fixed the order,
      since the migration's CREATE EXTENSION vector needs Postgres on the pgvector image and a
      deploy never restarts Postgres. Step 2: the playbook from 56c3b77a (check mode changed=7,
      then changed=8, failed=0; nothing restarted). Step 3: a rehearsal on a copy of the
      volume (66 MB, 999:999) with the pinned pgvector image as 5432 recovered and started
      (vector 0.8.7 available, 15 tables); the runbook's block lacked a 5432 tmpfs for the socket
      (the image's /var/run/postgresql is 999's), added. Then the restart window: x402@ stopped,
      x402-db-testnet@ restarted (x402-pg-owner: "is 999:999, chowning it to 5432:5432"),
      x402-tunnel@ restarted, x402@ started; Postgres on pgvector/pgvector:0.8.7-pg18-trixie as
      5432:5432, archive_mode on, /health ready and listed on 830c836e, /supported 200. The
      search network's 172.31.200.48/28 was free beforehand. The deploy job of run 46877636629
      approved by Adam (Prevent self-review: the one who merged the promotion can't approve
      it): sha256:e0ca2d52eb870cdd448617a26df4f1b2d5c1fe96b3c7e9a1f6385d4d7b1bd0fd, vector 0.8.7
      created, facilitator and search-model healthy, /health commit 56c3b77a. Step 4:
      stanza-create on sub4 in 885 ms; it fsyncs every file through fsync@openssh.com, so the
      box takes that extension (Karol's question 11 on #292). Step 5: the stanza marker, the
      .path unit and the timer (next 2026-12-03 02:30 UTC); the first push sent the 35 segments
      waiting since the restart, then one a minute; check passed in 1.5 s (segment …33 archived
      under /home/repo/archive/testnet/18-1/). check comes after step 5, since only the push
      sends the segment it waits for; the runbook now says so. Step 6: the first full backup
      20261202-130954F (55.8 s; 33.3 MB of database, 4 MB in the repository), stamp
      pgbackrest-backup at 13:10:50; info status ok, WAL 00000001000000000000000C to …35;
      verify ended successfully with no lines between begin and end. Left for First run's done:
      the next night's timer adds a backup. The backups group turned on (production.json,
      make rules): make check-series GROUP=backups checks nothing in CloudWatch since 0139's
      switch and points to the rules' selectors on the monitoring VM, checked there once the rule
      file is on it; then each of the three rules is fired once and recorded in monitoring.md.
  - date: "2026-12-02"
    status: active
    who: okarcz
    note: >
      The 2026-12-16 testnet reset was cancelled (stellar-docs#3197) and none is scheduled, so
      the criterion on rerunning the gate after that reset is moot: the report's 18 settlements
      stay on chain and nothing needs rerunning. No follow-up task (okarcz). REPORT.md no longer says a
      reset is scheduled; docs/scf/ stays as approved.
  - date: "2026-12-03"
    status: active
    who: okarcz
    note: >
      First run's done: the timer's first backup, 20261203-023001F (the first overall,
      20261202-130954F, was made by hand on 2026-12-02; full, 33.3 MB, 02:30:01 to
      02:31:25 UTC, Result=success; expire kept everything, retention not met), and the stamp
      pgbackrest-backup at 02:31:25. Stan put #301's rules on the monitoring VM at about 13:53
      UTC on 2026-12-02 (pinned at 048a6779, soroban-infrastructure#29): x402-wal-failing,
      x402-wal-stale and x402-backup-age inactive, health ok, and at 13:54 wal_failing 0,
      wal_push_age_seconds 39, backup_age_seconds 2560, which is check-series for the backups
      group. The drill, after a heads-up to Stan: the backup stamp's mtime set 27 h back at about
      10:07:30 and restored at 10:12:49, x402-backup-age firing 10:12, resolved 10:17;
      x402-wal-testnet@production.path stopped 10:06:25 to 10:22:14, x402-wal-stale and
      x402-wal-failing both firing 10:20, resolved 10:25 (16 segments waited, all pushed by
      10:23). All six messages seen in Slack; monitoring.md has the times and Drills "2026-12-03:
      the backups alarms". The backups and snapshots alarms criterion met. Stop the push at least
      16 minutes: both WAL rules fired 14 minutes after the stop, and Slack needs time to show
      them.
  - date: "2026-12-03"
    status: completed
    who: okarcz
    note: >
      Closed after #303 (fa1581c8, 106a50ee), all ten acceptance criteria met. The facilitator
      runs at x402-facilitator.sorobanscan.com on the Hetzner server under Docker Compose, signs
      through OpenBao Transit over its socket, and keeps PostgreSQL with WAL archiving and a daily
      pgBackRest backup to the Storage Box; every alarm group is on and drilled, the backups group
      last (2026-12-03). The reset rerun criterion is moot (reset cancelled). Follow-ups already
      in the backlog: 0118 (weekly Borg check), 0169 (weekly pgBackRest verify), 0099 (key theft
      tool), 0100 (TPM check), 0127 (theft and secret-read watch); the pgBackRest row for the evidence goes to 0132.
---

# Public testnet deployment

## Summary

As a anyone integrating with or testing the facilitator, including the gate, I want the facilitator at a public HTTPS testnet URL, so that the e2e proxy and real resource servers can reach it.

**Story:** [M1 Story 2.5](../../../docs/planning/m1-epics.md#story-25-public-testnet-deployment) · **Lane:** Platform · **Covers:** FR21 prerequisite; NFR4, NFR9

**Decision (2026-11-06, the team on Slack):** how the Borg repository of OpenBao's snapshots is
checked between the quarterly restore drills. The daily job never reads old chunks back, and
deduplication makes every later archive reuse them, so a damaged chunk breaks each archive after it
while the stamp stays fresh. The options were: `borg check --verify-data` (decrypts every chunk,
seconds at our size) in the weekly review; `--repository-only` (on-disk checksums only) in the
weekly review; a weekly timer with its own stamp and a 0027 alarm; or nothing until the drill.
Chosen: the weekly timer with `--verify-data`, its own stamp and a 0027 alarm, done after the
CloudWatch change, as backlog task 0118.

## Context

- Needs [ADR 0011](../../../docs/adr/0011-facilitator-hosting.md) as revised in 0039 and 0077,
  the 0022 adapters and the OpenBao signer (0036).
- Related tasks: 0014, 0022, 0017, 0039, 0036, 0047.

## Implementation

- Dockerfile, image build and the deploy trigger from ADR 0011.
- Secrets and stores configured on the platform; runbook updated.
- From 0039 ([ADR 0011](../../../docs/adr/0011-facilitator-hosting.md), revised; one facilitator
  for both networks in a `production` environment since 0077): Docker Compose on the company
  Hetzner server (x86_64), project `x402-production`, owned by its own Linux user `x402`, apart
  from ClickHouse's `app` project, in `/srv/x402` (the ClickHouse project's deploy overwrites its
  own directory). Production serves testnet for now.
  - `/srv/x402/production/` holds the compose file, `deploy.sh`, `digest` and the encrypted
    credentials; the Ansible playbook puts the first two there from a reviewed commit (below).
  - `facilitator`: memory limit 512 MiB, one CPU, no restart policy (systemd restarts it),
    `stop_grace_period` 180 s, healthcheck on `/health` every 10 s set in the compose service,
    not the image (a Node one-liner, 5 s timeout, 30 s `start_period`, 3 failures), no published
    port.
  - `migrate-testnet`: a one-off service of the facilitator image in the `migrate` profile, memory
    limit 512 MiB, with its healthcheck disabled,
    run only by `docker compose run --rm`, with its own statement and query timeouts instead of
    the app pool's 10 s and 15 s (`migrateMain` uses `createPool` today).
  - A systemd timer on the host restarts the `facilitator` container when it is `unhealthy`,
    every 30 s, with a 10 s stop timeout: found by its Compose project and service labels,
    skipping one-off containers, and only while `x402@production.service` is `active`.
  - `postgres-testnet`: PostgreSQL 18 pinned by digest, memory limit 1 GiB, `stop_grace_period`
    120 s, a set `shm_size`, data on a volume mounted at `/var/lib/postgresql` (the 18 image
    moved `PGDATA` to `/var/lib/postgresql/18/docker` and refuses the old `…/data` mount),
    reachable only from the facilitator and the migration service.
  - Networks `x402-production-edge` (`cloudflared` and the facilitator) and
    `x402-production-db` (`internal: true`, the facilitator, each network's Postgres and
    migration service), both part of the production compose project, on fixed subnets
    (`172.31.200.0/28` and `172.31.200.16/28`) since the server's Docker address pool is taken.
    Only the facilitator and `migrate-testnet` hold testnet's database password.
  - `cloudflared`: Cloudflare's tunnel connector pinned by digest, memory limit 128 MiB, under
    its own unit `x402-tunnel@production.service`, enabled at boot and untouched by deploys, so
    it keeps forwarding while the facilitator drains; `x402@production` runs after it. The unit
    decrypts the tunnel token, an encrypted systemd credential, and `cloudflared` reads it from a
    file (`--token-file`; check that the pinned version has it), never from `environment:`. The
    token file is mode 0400 for `nonroot` (uid 65532; check it on the pinned digest). The
    server must allow outbound connections on port 7844, UDP and TCP.
  - OpenBao (ADR 0013): one container for both networks in `/srv/x402/openbao/`, its own project
    `x402-openbao`, pinned by digest, memory limit 256 MiB and half a CPU, a listener socket per
    network in its own volume, mounted into the facilitator as an external volume, its own unit
    `x402-openbao.service` for the unseal credential. Its snapshots and restore drill follow
    ADR 0013 (task 0047).
  - Node `keepAliveTimeout` 125 s, above `cloudflared`'s 90 s idle keep-alive, with
    `headersTimeout` above it; the client IP from `CF-Connecting-IP` (0023). Sellers on Cloudflare
    Workers, or behind one NAT, share one rate-limit budget there: accepted on testnet (0060).
- From 0039, the image: `pnpm deploy --prod` with `injectWorkspacePackages: true`;
  `"files": ["dist"]` in `apps/facilitator/package.json` and a `.dockerignore` that excludes
  `.env*`; `node:22-slim` pinned by digest, `linux/amd64`, user `node`, read-only root filesystem.
  Images go to GHCR, tagged with the git SHA; the workflow builds on every deploy, only from
  `deploy/production`, and deploys the digest its build reports, never one read back from a tag.
  A successful deploy records its digest and SHA as a GitHub Deployment in the `production`
  environment, for rollback and the record; there is no promotion step (ADR 0011, 0038).
- From 0039, provisioning (ADR 0011): an Ansible playbook in `deploy/ansible/`, run by an admin
  from a reviewed commit, sets up x402's parts of the server: the `x402` user,
  `/srv/x402/production/`, the units and timers, the compose files, `deploy.sh`, the deploy
  user's `sudo` rule and forced command, `cloudflared`, and the pgBackRest config; 0027 adds the
  CloudWatch agent and its signing helper. It never touches the server's base setup (firewall, `daemon.json`, users), and CI
  never runs it.
- From 0039, the deploy:
  - GitHub Actions connects over SSH to the server's existing SSH port, with the server's host
    key pinned in the workflow's `known_hosts`, as a deploy user with one key per environment;
    the production key's `authorized_keys` entry fixes its environment
    (`command="/srv/x402/production/deploy.sh",restrict`), and the script accepts only an image
    digest (`sha256:` and 64 hex digits);
  - the deploy user isn't in the `docker` group: it may write only `digest.next` and run
    `sudo systemctl start x402-deploy@production`, its one `sudo` rule. `deploy.sh` holds a
    `flock` on `digest.next` while it writes it and starts the unit, which takes no lock of its
    own;
  - the `production` environment carries the protection rules from ADR 0011
    (`deploy/production` only);
  - `deploy/production` is a protected branch: a pull request from `develop` with an approving
    review, and no bypass, admins included;
  - `x402-deploy@production.service` (a oneshot, as root, `TimeoutStartSec` 60 min, the cap on a
    long migration from ADR 0011) sets a marker in `/run/x402/production/`, decrypts the
    credentials with `x402@production`'s script (the migrations need the database passwords),
    pulls the new image and runs each network's migration service (`migrate-testnet` today) from
    it while the old facilitator still serves;
    a failed migration fails the deploy and the old one keeps serving. Then it moves
    `digest.next` into `digest`, restarts `x402@production` and waits up to 120 s for
    `ready: true` and `listed: true` (`docker exec` with the healthcheck's one-liner); on both it
    writes `digest.good` and prunes all but the current and previous good images, and otherwise
    it puts `digest.good` back, restarts again and fails. The first deploy has no `digest.good`
    and fails into the alarms. `systemctl start` waits for it, so the job gets the result, and a
    dropped SSH session doesn't cut it;
  - `x402@production.service` decrypts the credentials to `/run/x402/production/` (tmpfs, 0700)
    and puts `digest.good` into `digest` unless the deploy's marker is there, then runs Compose
    in the foreground for the facilitator only (`--no-deps --exit-code-from facilitator`, since a
    plain `up` exits 0), without pulling or migrating, with `Restart=on-failure`, `RestartSec`
    5 s, a start limit of 5 in 300 s and `TimeoutStartSec` 60 s; `ExecStop` stops it. It wants
    and runs after `x402-db-testnet@production.service` (`Wants=`, not `Requires=`, so a
    database's restart never restarts the facilitator), which runs testnet's Postgres, decrypts
    its own credentials and has `TimeoutStopSec` 150 s, and it wants and runs after
    `x402-openbao.service`. All our units run Compose the same way, are `PartOf=docker.service`
    and run after it, the facilitator's with `TimeoutStopSec` 200 s, and they are enabled at
    boot;
  - it runs on a push to `deploy/production` unless only `lore/**`, `docs/**` or Markdown changed,
    and by hand, in a `concurrency` group with `cancel-in-progress: false`;
  - actions are pinned by commit SHA, with minimal token permissions, and the SSH key is an
    environment secret.
- From 0039, keys and secrets:
  - the facilitator signs through OpenBao Transit on the server (ADR 0013, 0036 a prerequisite);
  - the server's short-lived AWS credentials through IAM Roles Anywhere, for a role that only
    writes logs and metrics and is held only by the CloudWatch agent, come with 0027: the role,
    its profile, the agent, the certificate request and its renewal steps (0027 decision 6,
    agreed by Stan on 2026-11-03). The first deploy goes out without CloudWatch logs until 0027
    lands;
  - the database password and any keyed RPC URL are encrypted systemd credentials
    (`systemd-creds`), decrypted to `/run/x402/production/` and mounted as Compose `file:` secrets,
    never `environment:`. The files are named per network, so mainnet adds its own and renames
    none (ADR 0011): `database-url.testnet`, `rpc-urls.testnet`, `approle-role-id.testnet` and
    `approle-secret-id.testnet` by `node` (uid 1000), `postgres-password.testnet` by `postgres`
    (uid 5432, below), and `tunnel-token` by `nonroot` (uid 65532), each mode 0400. Each unit decrypts
    the files its container reads;
  - the config reads `DATABASE_URL_FILE`, `RPC_URLS_FILE` and the OpenBao AppRole files when
    they are set, and the plain variables otherwise, for local runs; the deploy points them at
    testnet's files;
  - no TLS to `postgres-testnet` on the internal network; `scram-sha-256` passwords.
- From 0039: backups of `postgres-testnet` go off the server with pgBackRest. `archive_command`
  copies each WAL segment into a WAL folder (`archive_timeout` 60 s), and a `.path` unit
  pushes what waits there; a timer runs a daily `pgbackrest backup`. The repository is of type
  `sftp`, in `pgbackrest/` on our own sub-account on the company's existing Storage Box (beside
  Borg's `openbao/`), compressed and encrypted, kept 14 days. Its passphrase and the Storage Box
  SSH key are encrypted systemd credentials, and the passphrase is also kept beside ADR 0013's
  backup secret in AWS Secrets Manager. The restore drill adds `pgbackrest check` and
  `pgbackrest verify`.
  - Since 2026-11-30 (history): pgBackRest 2.60.1 runs from our own image
    (`debian:trixie-slim` and PGDG's package, GHCR, pinned by digest) as uid 5432, a one-off
    Compose service started by our units with `docker compose run --rm`, on `edge`; Postgres
    stays on `db` only. It mounts the data volume read-only, the WAL folder (a host directory,
    `/var/lib/x402/wal/testnet`, under a root-only `/var/lib/x402/wal`), and the socket volume
    (a tmpfs owned by 5432, mode 0700, since `pg_hba` trusts the local socket). The passphrase
    reaches it as a config file in `/etc/pgbackrest/conf.d/`, a Compose secret. The push
    runs `archive-push` in sync mode once per waiting segment; `archive-timeout` is 5 minutes;
    `wal-failing` fires above 10 waiting segments; `storage-box.known_hosts` gains the box's
    ECDSA key.
  - Since 2026-11-30 (history): `postgres-testnet` and pgBackRest run as 5432:5432, not 999,
    which is the server's `pcp` (it could signal Postgres). `x402-db-testnet@`'s start chowns
    the data volume when it isn't 5432's (`x402-pg-owner`), so the `archive_mode` restart, a
    planned stop of its own, changes it, and the playbook reserves 5432 with a system user and
    group that can't log in.
- From 0039: the public URL is `x402-facilitator.sorobanscan.com` through Cloudflare Tunnel
  (ADR 0011; one hostname for both networks, task 0076). Prerequisites, set up by task 0062: the
  `sorobanscan.com` zone on Cloudflare, and the tunnel `x402` with its routing (the hostname to
  `http://facilitator:4021`, anything else 404) and DNS record, both Terraform in
  `soroban-infrastructure`'s `cloudflare/` (stkrolikiewicz applies it for now). The Compose
  service is `facilitator`, one for both networks. The compose file keeps `PORT` at 4021, and
  changing it means changing `cloudflare/x402.tf` too.
  Bot Fight Mode, Browser Integrity Check and "I'm Under Attack" stay off on the zone. Nothing
  goes into the ClickHouse project's repo.
  - **Before the first deploy:** Browser Integrity Check was `on` on 2026-10-28 (Cloudflare's
    default; `cloudflare/zone.tf` doesn't set it). It answers clients whose headers don't look
    like a browser with error 1010 at the edge, so the facilitator never sees the request. Turn
    it off for `x402-facilitator.sorobanscan.com` with a configuration rule in
    `soroban-infrastructure` (the rest of the zone keeps it for sorobanscan's site), checking which
    token permission the ruleset needs. Bot Fight Mode couldn't be read (the token has no Bot
    Management permission): check its toggle in the dashboard, Security → Bots. Done: Bot Fight
    Mode is off (2026-10-29), and the rule is applied (soroban-infrastructure#2, 2026-10-30); a
    request with no `User-Agent` reaches the tunnel instead of answering 1010.
- From 0039: `GET /health` answers 200 and reports `ready` and `listed` in its body (`listed`
  since 0019, `05dcfae`: a sweep has listed the non-final records).
- From 0039, the runbook: running the playbook from a reviewed commit, deploy, rollback
  (automatic on a failed deploy; by hand, redeploy an earlier digest), long migrations outside
  the deploy, reboots, fetching the tunnel token from Cloudflare (dashboard, API or
  `terraform output`) into its systemd credential, rotating that token and checking the
  tunnel's connector count, key rotation as an on-chain signer change (0027 adds renewing the
  Roles Anywhere certificate), and restoring the service on another machine.
- From 0013 ([ADR 0012](../../../docs/adr/0012-facilitator-state-store.md)), the database, on the
  server (ADR 0011):
  - the `postgres-testnet` container above, its credentials a Compose secret file;
  - the upgrade policy and a restore drill in the runbook; there is no failover on one server.
- From 0039, migrations: the deploy unit runs `node dist/migrate.js` in a one-off container of
  the new image, before the old facilitator stops, since the runtime image has no pnpm. Locally it is
  `pnpm --filter @stellar-x402/facilitator migrate` after `pnpm build`; the root has no `migrate`
  script.
- From 0022: at startup the facilitator checks that the database is reachable and every migration
  it knows is applied (a database ahead of the code passes, see below). A schema behind the code
  stops the start (#82), so `ready` leaves the schema out.
- Option from 0022's third review, to verify rather than a decision (a better approach may exist):
  - Separate database roles: a migrator that owns the schema, and an app role with DML only.
    `pnpm migrate` would then read its own URL variable. On 2026-11-30 production's only login
    roles were `postgres` (superuser) and `x402_portal`, so the facilitator most likely connects
    as the superuser (not checked directly), and a SQL injection could reach
    `COPY … TO PROGRAM` in the database container.
  - Measure commit latency under a flood of rate-limit `hit` calls running alongside `claim`.
  - Migrations are tracked by name only. A checksum of each migration's SQL would catch an edited
    one. 0022's first review judged this too small; it matters once a database is durable.
  - The startup schema check (0025/0026) should accept a database ahead of the code, i.e. every
    known migration applied. Otherwise a rollback to an earlier SHA refuses to start.
- From 0022: measure `addHash` and the full settle path on the testnet database this task creates;
  0022 had no instance to measure on (ADR 0012's Consequences).
- From 0009 (PR #41, decision 47): decide where `RPC_URLS` lives on the server and keep its old
  values.
  - A keyed RPC URL is a secret (ADR 0011), but the Hetzner move left its store open: ADR 0013
    covers only the signing key.
  - Logs name an endpoint `RPC_URLS[i]#<fingerprint>` (the first 8 hex digits of the entry's
    SHA-256), and `RPC_URLS[i]` can mean another URL after a redeploy. Matching an old line to a
    URL needs that URL: a store with versions, or each change recorded in the deploy history. A
    plain env file that is edited in place loses it.
  - From 0039: `RPC_URLS` is an encrypted systemd credential like the other secrets, one file per
    version (`rpc-urls.<date>.cred`), never edited in place. The unit names the active one; the
    older files are the history, so an old fingerprint maps back to its URL.

### The facilitator key in OpenBao (0047)

> [ADR 0013](../../../docs/adr/0013-facilitator-key-custody.md) replaces the SSM parameter for
> `FACILITATOR_SECRET` above. The facilitator moved to the company's Hetzner server; the rest of
> this task still follows ADR 0011 until a hosting ADR replaces it.

- **Containers:** OpenBao (the official image, pinned by digest) under its own unit,
  `x402-openbao.service`, and the facilitator under `x402@production` (ADR 0011, 0077), each
  unit passing in its own credentials. None gets the Docker socket. Swap and core dumps off for
  OpenBao.
- **Link:** a socket per network, each in its own volume, mounted into the one facilitator
  (ADR 0013 is updated in 0077), plus admin on a loopback listener inside OpenBao's container,
  which Raft needs for its cluster address (OpenBao takes that only from a TCP listener).
  OpenBao's compose service uses `network_mode: none`: it needs no network, nothing outside the
  container reaches the loopback listener, and on the server Docker's address pool has none to
  give, which fails a default network at start.
- **Keys:** one Transit key per network, generated inside OpenBao, `type=ed25519`,
  `exportable=false`, `allow_plaintext_backup=false`. One policy per network allowing only
  `transit/sign/<key>`, and one AppRole per network: `token_ttl` and `token_max_ttl` 1 h, a secret
  ID that doesn't expire, delivered as a Compose secret. User lockout off for AppRole (ADR 0013).
- **Unseal:** a static seal key as an encrypted systemd credential (`systemd-creds`, `host` mode).
  Note in the runbook whether the board has a TPM (ADR 0013's first upgrade); finding out before
  mainnet is 0100.
- **Init:** `bao operator init -recovery-shares=1 -recovery-threshold=1`. The static seal accepts
  these flags (OpenBao 2.7.2, 2026-11-02).
- **Backup secret** (ADR 0013): `x402/production/openbao-backup` in AWS Secrets Manager,
  `eu-central-1`, in the AWS account soroban-explorer and prices-api share; tags
  `Project=stellar-x402`, `Environment=production`; 30-day recovery window; default
  `aws/secretsmanager` key.
  - One JSON: `seal_key_hex`, `seal_key_id`, `seal_key_sha256`, `previous_seal_key_hex`,
    `previous_seal_key_id`, `recovery_key`, `borg_passphrase`, `borg_key_export`, `seal_config`,
    `openbao_version`, `storage_box_ro_user`, `storage_box_ro_ssh_key`,
    `pgbackrest_cipher_pass` (Postgres's backups, 2026-11-30), `updated`.
  - Made by hand from an admin's machine, never by CDK: the JSON goes over stdin to
    `aws secretsmanager create-secret`, so it never reaches a disk. Every change (a seal key
    rotation, a new Borg passphrase, an OpenBao upgrade) is a `put-secret-value` of the whole JSON;
    the old version stays as `AWSPREVIOUS`.
  - The server gets no AWS credentials that can read it: only the roles ADR 0011 names (today the
    logs-and-metrics role, ADR 0013). The runbook names the secret and its fields, never values.
- **Admin:** the root token revoked after setup, regenerated with the recovery key when needed
  through the legacy `/sys/generate-root/*` API (the 2.6+ CLI's `generate-root` needs a token);
  admin through SSH and `docker compose exec` on the loopback listener (with
  `disable_unauthed_generate_root_endpoints=false`); no UI.
- **Audit log:** a file on its own volume, rotated daily by the playbook's
  `/etc/logrotate.d/x402-openbao` (a year, compressed; SIGHUP makes OpenBao reopen it); alarm at
  90% disk, after the server's disk alarm at 80% (0027 decision 73).
- **Snapshots:** daily Raft snapshots to our own sub-account and Borg repository on the company's
  existing Hetzner Storage Box, keeping 14, set up like that box's other sub-account. Tell
  the team that owns the box that we depend on it. The job uses its own AppRole with a
  snapshot-only policy (`sys/storage/raft/snapshot`), its credential a systemd credential, over
  the admin listener. A second, read-only sub-account, its SSH key in the backup secret, is what
  a restore uses; its home is the repositories' directory, one below the write account's (ADR
  0013). Borg runs in **repokey** mode, and `borg key export` goes into the backup secret's
  `borg_key_export` anyway (okarcz with Stan, 2026-11-05): nothing on the Storage Box decrypts a
  backup by itself, since the key there is locked by the passphrase, as pgBackRest's
  `cipher-pass` is. The export is encrypted with the current passphrase, so a
  `borg key change-passphrase` replaces `borg_passphrase` and `borg_key_export` together, in one
  `put-secret-value`.
- **Fee float** (ADR 0013): refill to 100 XLM, alarms at 25 and 10 XLM, no upper limit, the same
  numbers on testnet for now. The alarms come from 0027's off-server check, which publishes the
  spendable balance, so `checkFacilitatorBalance`'s `minSpendableStroops` isn't set (0027
  decision 7).
- **Testnet on the OpenBao key:** nothing has run on another key, so nothing moves. An ordinary
  wallet funds the OpenBao key's account and creates its channels with `create-channels.ts`
  (0036 decision 15, #100); the facilitator starts in `openbao` signer mode with that account as
  its address (#102).
- **Runbook** in `docs/runbook.md`:
  - **restore drill:** on a throwaway machine with no route to production, using only the backup
    secret and the Storage Box: copy the Borg repository to the machine through the read-only
    account and `borg key import` the secret's export into that copy (the read-only account
    can't write to the repository, and this is the restore a damaged repository key needs),
    pull the newest snapshot from the copy, start OpenBao with the seal key and key
    ID, init, restore (first without `-force`, then with it), regenerate a root token with the
    recovery key (legacy API), issue an AppRole login, check that the Transit public key equals the on-chain
    signer, check the CloudTrail event history for reads that weren't drills, destroy the machine,
    log the result. First on testnet, before mainnet; then quarterly and after any seal key
    rotation, passphrase change or OpenBao upgrade;
  - **top-ups:** testnet with a short Friendbot script (Friendbot only creates accounts, so it
    funds a fresh account and merges it into the fee account); mainnet by a withdrawal from the
    company's exchange account to the fee account (no memo). **Who makes it, and a backup person:
    TBD before mainnet;**
  - **weekly review** (okarcz): from the first deploy, which alarms are in ALARM; after the
    mainnet deploy also the real fee spend (0027's `fee_charged_stroops` over 7 days, against the
    balance's change), the next refill amount, and whether ADR 0013's custody still fits the
    float;
  - a leaked token or secret ID: destroy the secret ID, revoke its tokens, issue a new one, and
    restart the facilitator, which reads it at start;
  - a restore of OpenBao from a snapshot: restart the facilitator, since a token newer than the
    snapshot answers 403 until its hour ends (0036). A new login worked after a restore in one run
    on OpenBao 2.7.2; the drill confirms it;
  - a suspected key theft: new Transit key, then one transaction signed by the old key: it creates
    the new key's own account, a `set_options` on each channel adds the new key and removes the
    old one, and an `accountMerge` moves the old fee account into it; check the theft alarm's
    history (its tool and rehearsal are 0099, before mainnet);
  - OpenBao upgrades and what `/settle` does meanwhile (it answers an error).

## Acceptance Criteria

- [x] Given the Hetzner server and Docker Compose of ADR 0011 (revised in 0039 and 0077), when a deploy runs, then a container image built from the repo is deployed to it as the ADR describes, and the service answers `/supported` at a public HTTPS URL
- [x] Given a running instance, when a new version is deployed, then the old process stops before the new one starts; the process is long-lived and never scaled to zero (2026-11-05, the second deploy, run 42021731996: the old container was gone at 12:15:59 before the new one started at 12:15:59.7, healthy at 12:16:17)
- [x] Given the facilitator key, when the service is deployed, then it signs through the testnet OpenBao Transit key, the raw key never reaches the facilitator's process, the image or the logs, and it is a testnet-only key (ADR 0013) (2026-11-05: 0029's 18 trial settlements signed through `transit/sign/stellar-testnet`, 0 errors in the audit log, fee bumps paid by `GAVE5V5I…KKRP` on testnet; no secret seed in the containers' env or the facilitator's journal; the key is `exportable=false`)
- [x] Given `DATABASE_URL_FILE` or `RPC_URLS_FILE`, when the service starts, then it reads the value from that file, and with neither set it falls back to `DATABASE_URL` and `RPC_URLS`
- [x] Given the durable stores from 0022, when the service runs, then it uses them, and `docs/runbook.md` has the deploy and rollback steps (2026-11-25: every store is PostgreSQL, the config refuses any other (`config.ts`), and production's `/health` at `0ff9b906` answers `ready` and `listed`, which need the lease and the sweep's read of open records from it; the runbook has Deploy and Rollback, the migration run before the restart and a rollback by an earlier digest)
- [x] Given the deployed facilitator, when it settles, then it signs through OpenBao Transit over the unix socket, no secret seed is on the server outside OpenBao, the backup secret exists in AWS, and a restore drill from it has passed (2026-11-05: signing over the socket, no seed in the server's files, and the backup secret since 2026-11-02 are shown; 2026-11-25: the restore drill passed, runbook "The restore drill", see history)
- [x] Given OpenBao's audit log on the server, when `logrotate` runs, then the file is renamed, OpenBao writes to a new `audit.log` and still signs, and old files past a year are removed (runbook, OpenBao) (2026-11-06: rotated at 00:00:15 UTC; OpenBao made the new `audit.log` on the SIGHUP (`nocreate`); after a facilitator restart at 08:16:02 its first entry is 08:16:16, the signer check's AppRole login and `transit/sign`, logged `signer_checked` at 08:16:16.279, and `/health` `signer: ok`; removal past a year rests on `rotate 365` and `maxage 365`)
- [x] Given pgBackRest archiving WAL with a first backup made, and OpenBao's daily snapshot run once, when each is true, then `make check-series` passes for its alarm group (`backups`: `wal-failing`, `wal-stale`, `backup-age`; `snapshots`: `snapshot-age`), the group is turned on and deployed, each alarm has fired once on purpose, and `docs/monitoring.md` says how and when (moved from 0027, its decision 71) (2026-11-26: `snapshots`, `snapshot-age` firing 16:14, resolved 16:19 UTC; 2026-12-03: `backups`, turned on by db5446df, after the rules reached the VM on 2026-12-02 (soroban-infrastructure#29) and the first backup `20261202-130954F`, made by hand (the timer's first, `20261203-023001F`, came that night); check-series met by Stan's reading of the rules' selectors on the VM at 13:54 (`wal_failing` 0, `wal_push_age_seconds` 39, `backup_age_seconds` 2560), since `make check-series GROUP=backups` checks nothing in CloudWatch after 0139 and points there; `backup-age` firing 10:12, resolved 10:17, `wal-stale` and `wal-failing` firing 10:20, resolved 10:25 UTC, all seen in Slack; monitoring.md, Drills "2026-12-03: the backups alarms")
- [x] Given the next production deploy, when it deploys the Watch stack with the upstream section (#149) and a 08:00 UTC run has published, then `make check-series GROUP=upstream` passes in the 3 hours after it, `"upstream": true` goes in `infra/envs/production.json`, the Alarms stack is deployed, `make fire-test` runs, and `docs/monitoring.md` moves `upstream-changed` and `upstream-silent` out of the alarms that are off (moved from 0029, its decision 23) (2026-11-27: check-series passed at 08:13 and 09:05 UTC on the 08:00 run's first point, value 0; "upstream": true by #273; the Alarms stack deployed both alarms at 09:08:49; `make fire-test` on each: `upstream-changed` ALARM 09:14:57, OK 09:16:10, `upstream-silent` ALARM 09:18:02, OK 09:39:03, all seen in Slack; monitoring.md moved both to the on-table, Drills "2026-11-27: the upstream alarms")
- [x] Given the testnet reset of 2026-12-16 (developers.stellar.org, Networks), when the facilitator settles again on the new network, then the conformance gate reruns against it, its results are committed, and `conformance/REPORT.md`'s settlements are refreshed: the reset removes the run's transactions from the network (moved from 0029) (moot, 2026-12-02: the reset was cancelled, stellar-docs#3197, and none is scheduled, so the report's 18 settlements stay on chain and nothing needs rerunning; okarcz chose no follow-up task. REPORT.md no longer says a reset is scheduled; docs/scf/ stays as approved)
