# Runbook

The facilitator's `production` environment on the company Hetzner server
([ADR 0011](adr/0011-facilitator-hosting.md)): a facilitator for testnet and one for mainnet, behind
one router and Cloudflare Tunnel at `https://x402-facilitator.sorobanscan.com`. The procedures write
testnet's names; for mainnet's, see [Testnet's commands, for mainnet](#testnets-commands-for-mainnet).
Commands on the server run as an admin with `sudo`; the admins are the explorer's
(`soroban-block-explorer`'s `infra-hetzner/ansible`). The portal's backend runs beside it, with a deploy of its own (The
portal's backend, below).

## What is where

| Where                                      | What                                                                                                       |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `/srv/x402/testnet/compose.yaml`           | testnet's Compose project, still named `x402-production` (task 0172)                                       |
| `/srv/x402/testnet/.env`                   | testnet's public settings: the Transit key's name and version, its address and channels                    |
| `/srv/x402/testnet/deploy.sh`              | the deploy key's forced command                                                                            |
| `/srv/x402/testnet/rpc-urls.*`             | testnet's RPC URL list from the repo, and `.sha256`, the stamp of the copy the playbook made               |
| `/srv/x402/testnet/digest`                 | the image `x402@testnet` runs; `digest.good` the last ready one                                            |
| `/srv/x402/testnet/digest.next`            | the digest a deploy is installing; the deploy user writes only each deploy's own such file                 |
| `/srv/x402/testnet/creds/*.cred`           | testnet's credentials, encrypted with the host key                                                         |
| `/run/x402/testnet/`                       | testnet's credentials decrypted for the containers (tmpfs)                                                 |
| `/srv/x402/pubnet/`                        | mainnet's unit, as testnet's (Mainnet's unit)                                                              |
| `/srv/x402/production/`                    | the shared unit, one for every network: the portal, the tunnel, the CloudWatch agent's key and certificate |
| `/srv/x402/production/portal.*`            | the portal's: `portal.compose.yaml`, and `portal.digest`, `.good` and `.next` as the facilitator's         |
| `/srv/x402/production/router.*`            | the router's: `router.compose.yaml`, and `router.digest`, `.good` and `.next` as the portal's              |
| `/srv/x402/production/tunnel.compose.yaml` | the tunnel's Compose project `x402-tunnel-production`                                                      |
| `/srv/x402/production/creds/*.cred`        | the shared unit's credentials: the tunnel token, the portal's, the CloudWatch agent's key                  |
| `/run/x402/production/`                    | the shared unit's credentials decrypted for the containers (tmpfs)                                         |
| `/srv/x402/openbao/`                       | OpenBao's Compose project `x402-openbao`, its config and seal key                                          |
| `/run/x402/openbao/`                       | the decrypted seal key; the recovery key for a moment (tmpfs)                                              |
| `/usr/local/libexec/x402/`                 | the units' scripts (`deploy/libexec`)                                                                      |
| `/etc/systemd/system/x402*`                | the units (`deploy/systemd`)                                                                               |
| `/etc/needrestart/conf.d/x402.conf`        | keeps Ubuntu's updates from restarting the units (Reboots and Docker upgrades)                             |
| `/etc/x402/`                               | the CloudWatch agent's config, the rotation's, the helper's ARNs, the Storage Box's pinned host key        |
| `/srv/x402/backup/creds/*.cred`            | the backup jobs' credentials, decrypted by the snapshot script on the host, not for a container            |
| `/run/x402/backup/`                        | the snapshot job's decrypted files (tmpfs), removed when it ends, or by the next run after a kill          |
| `/var/lib/x402/borg/`                      | Borg's cache and the repository's last-seen state                                                          |
| `/var/log/x402/`                           | the files the CloudWatch agent ships (The CloudWatch agent)                                                |
| `/var/lib/x402/last-ok/`                   | the stamps a backup or snapshot job touches after it succeeds                                              |

| Unit                                | Runs                                                      |
| ----------------------------------- | --------------------------------------------------------- |
| `x402@testnet`                      | the facilitator                                           |
| `x402-db-testnet@testnet`           | testnet's PostgreSQL                                      |
| `x402@pubnet`                       | mainnet's facilitator, skipped until its first deploy     |
| `x402-db-pubnet@pubnet`             | mainnet's PostgreSQL                                      |
| `x402-tunnel@production`            | `cloudflared`, for the router and the portal              |
| `x402-openbao`                      | OpenBao, the signer of every network                      |
| `x402-deploy@testnet`               | a deploy (a oneshot, started by `deploy.sh`)              |
| `x402-portal@production`            | the portal's backend                                      |
| `x402-portal-deploy@production`     | its deploy (a oneshot, started by `deploy-app.sh portal`) |
| `x402-router@production`            | the router, the public address of every network           |
| `x402-router-deploy@production`     | its deploy (a oneshot, started by `deploy-app.sh router`) |
| `x402-watchdog@testnet.timer`       | every 30 s, restarts an `unhealthy` facilitator           |
| `x402-deploy@pubnet`                | mainnet's deploy, by hand on the server until 0171        |
| `x402-watchdog@pubnet.timer`        | as testnet's, for mainnet's facilitator                   |
| `amazon-cloudwatch-agent`           | the CloudWatch agent, as `cwagent`                        |
| `x402-cloudwatch-credentials.timer` | every hour, the agent's 12-hour AWS keys                  |
| `x402-host-probe.timer`             | every minute, the host's signals as metrics               |
| `x402-logrotate.timer`              | every 10 minutes, rotates `/var/log/x402`                 |
| `x402-openbao-snapshot.timer`       | daily at 03:15 UTC, OpenBao's snapshot to the Storage Box |

Status at a glance:

```sh
systemctl list-units 'x402*'
sudo /usr/local/libexec/x402/x402-compose testnet exec -T facilitator \
  node -e "fetch('http://'+process.env.LISTEN_HOST+':4021/health').then((r) => r.text()).then(console.log)"
curl -s https://x402-facilitator.sorobanscan.com/supported   # what each network settles, also while it is down
```

## The playbook

It puts x402's parts on the server and touches nothing else (`deploy/ansible/playbook.yaml`). Run
it from a commit on `deploy/production`, never from `develop` or a working branch: root runs what
it installs, so whoever runs it, and from which commit, is the boundary around production.
`deploy/production` takes only an approved pull request with no bypass (Before the first deploy);
`develop` takes pushes without a review. Each promotion moves `deploy/production`'s tip, and an
older commit would put older files back, so fetch it first, as below.

```sh
git status --short  # must print nothing: a local edit or new file would ride along unreviewed
git fetch origin && git switch --detach origin/deploy/production
cd deploy/ansible   # inventory.ini from inventory.ini.example, git-ignored
ansible-playbook -i inventory.ini playbook.yaml --check --diff
ansible-playbook -i inventory.ini playbook.yaml
```

It enables the units, mainnet's included, and starts only the timers of the watchdogs, the host
probe and the rotation; `x402@pubnet` stays skipped until its first deploy (Mainnet's unit). A changed unit or compose file takes
effect at that unit's next restart; a restart of `x402@testnet` drains it, so plan it like a
deploy. A run that changes a facilitator's addresses or names on the router's or the metrics
agent's network (task 0191) restarts the metrics agent at its end, so until each running
facilitator restarts (`x402@testnet`, and `x402@pubnet` if it runs), the agent finds no target
there and `target-down` fires. An image from before task 0191's `METRICS_HOST` keeps `/metrics` on
the router's address, where the agent doesn't look: deploy the newer image, or the alarm stays.

**A run that stops part way** leaves some files new and some old, and systemd may still hold the
old units: a unit and the compose file or script it names can then disagree until the next run.
Run it again at once, to the end. The CloudWatch agent's and the metrics agent's restarts come at
the run's end, and systemd's reload after the units are copied; the second run, which finds the
files already new, may ask for neither. So after it:
`sudo systemctl daemon-reload && sudo systemctl restart amazon-cloudwatch-agent x402-metrics`. A
promotion that renames something a unit and its files share (task 0126's) runs its first playbook
in a planned break, with the services it touches stopped.

**A change under `deploy/`** reaches the server in this order:

1. The pull request to `deploy/production` merges. Its image job starts at once, since the
   workflow ignores only `lore/**`, `docs/**`, `**/*.md`, the portal's and the router's own files,
   `deploy/pubnet/**`, their workflows and the shared `deploy-app.yml` (`paths-ignore` in `deploy-production.yml`); its `deploy` job then waits for the
   production environment's approval. Approved before step 2, it runs with the files already on
   the server, so a change under `deploy/` must still work with the old ones until step 3. When
   it can't, for example a new credential the new image reads, split it into two pull requests:
   the files first, written to work with the image that runs, through steps 1 to 3; then the
   image change, as a plain deploy. A promotion carries everything waiting on `develop`, so the
   image change stays off `develop` until the files' promotion has been through steps 1 to 3.
2. The playbook from that merge, as above, at one of two times. Before approving the `deploy` job,
   which waits for the production environment: run step 3 too, and approve only once both have
   ended, so the deploy starts the new image on the new files (2026-11-04). Or once that deploy
   has ended. Run during the deploy, it would replace `deploy.sh` and the compose file under it.
   When the new image's migration needs what only step 3's restart brings, run steps 2 and 3
   before approving: on 2026-12-02 the migration's `CREATE EXTENSION vector` needed Postgres on
   the pgvector image, which a deploy never restarts (the tenth deploy, 0026). The approval is
   someone else's than whoever merged the promotion (Prevent self-review: the merge starts the
   run), so one of the other reviewers approves.
   After the deploy, wait for the workflow run, not the unit: `x402-deploy@testnet` starts
   only after the image job and the SSH step, so right after the merge it is still inactive and
   looks ended. The run can take as long as a migration:

   ```sh
   gh run list --branch deploy/production --workflow deploy-production.yml --limit 1
   gh run watch <run id> --exit-status
   ```

   The run ends with the testnet payment. If only its `payment` job failed, the deploy itself is
   done.

3. A restart of each unit whose files changed. Testnet's compose file is the facilitator's and
   its database's: stop the facilitator first, which drains, so no settlement loses its database
   mid-request, then restart the others and start it again. The tunnel has its own file, and its own
   order (below).
   OpenBao's compose file and `config.hcl` are `x402-openbao`'s alone. Run it while `/settle` is
   idle: the drain then ends in seconds, and the whole window takes 30 to 60 s. With every unit
   at its cap it can take about 8 minutes, past `uptime`'s 7; once that alarm is on, post in the
   channel first.

   ```sh
   sudo systemctl stop x402@testnet
   sudo systemctl restart x402-openbao   # only when its files changed; /settle is down anyway
   sudo systemctl restart x402-db-testnet@testnet
   sudo systemctl start x402@testnet
   ```

   **The tunnel** (`tunnel.compose.yaml`) carries both networks, and a stop gives its requests 10 s.
   So stop the router first: it takes no new request and answers the ones it has, for up to 125 s.
   The public address is down from that stop until the router is back, on both networks, and so
   are the API hub's calls to the portal. Run this right after the playbook: until both restart,
   the tunnel and the portal can be on different networks. A portal deploy, or a tunnel that
   crashes and comes back, in between leaves the portal's address answering 502 until the other one
   restarts too:

   ```sh
   sudo systemctl stop x402-router@production
   sudo systemctl restart x402-tunnel@production
   sudo systemctl start x402-router@production
   sudo systemctl restart x402-portal@production   # only when its files changed
   ```

   Then check that both addresses answer through the tunnel, and that neither container is still on
   testnet's `edge`:

   ```sh
   curl -s https://x402-facilitator.sorobanscan.com/health   # `networks` in the body
   curl -s https://x402-portal.sorobanscan.com/health        # {"ready":true}
   sudo docker inspect -f '{{json .NetworkSettings.Networks}}' \
     x402-tunnel-production-cloudflared-1 x402-portal-production-portal-1 | jq -c keys
   ```

   `x402@testnet` starts `digest.good`, so the new image isn't running yet. If step 2 ran
   before the approval, approve the waiting `deploy` job now. When the new compose file runs a
   service only the new image holds, as the search model does (ADR 0014), that service fails on
   `digest.good` while the facilitator runs: search ranks by words alone until the deploy starts
   the new image. If step 1's deploy failed,
   **Run workflow** on `deploy/production` again now.

Then check that each container kept what its compose file drops (task 0091):

```sh
for p in x402-production x402-pubnet x402-tunnel-production x402-portal-production x402-router-production x402-openbao x402-metrics; do  # one each: repeated label filters must all match
  sudo docker ps -q --filter label=com.docker.compose.project=$p
done | xargs -r sudo docker inspect --format \
  '{{.Name}} user={{.Config.User}} drop={{.HostConfig.CapDrop}} add={{.HostConfig.CapAdd}} {{.HostConfig.SecurityOpt}}'
sudo /usr/local/libexec/x402/x402-compose testnet --profile migrate config migrate-testnet \
  | grep -A1 -E 'cap_drop|security_opt'
```

Each running container shows `drop=[ALL]`, `add=[]` and `[no-new-privileges:true]`, and Postgres
`user=5432:5432`. `migrate-testnet` runs only during a deploy,
so the second command reads its settings from the compose file instead: `ALL` and
`no-new-privileges:true`.

## Credentials

Encrypted systemd credentials in `/srv/x402/testnet/creds/` for testnet's units and in
`/srv/x402/production/creds/` for the shared unit's (the tunnel, the portal, the CloudWatch agent;
OpenBao's in `/srv/x402/openbao/creds/`), one per file, each decrypted by the unit whose container reads it
([ADR 0011](adr/0011-facilitator-hosting.md)). The backup jobs' are in `/srv/x402/backup/creds/`
and go to no container: the snapshot script decrypts its own on the host, into
`/run/x402/backup/`, and removes them when it ends (OpenBao snapshots):

| Credential                  | Read by                        | Decrypted by         |
| --------------------------- | ------------------------------ | -------------------- |
| `database-url.testnet`      | facilitator, `migrate-testnet` | `x402@`, the deploy  |
| `approle-role-id.testnet`   | facilitator                    | `x402@`              |
| `approle-secret-id.testnet` | facilitator                    | `x402@`              |
| `postgres-password.testnet` | `postgres-testnet` (5432)      | `x402-db-testnet@`   |
| `tunnel-token`              | `cloudflared`                  | `x402-tunnel@`       |
| `portal-*` (three)          | the portal's backend           | `x402-portal@`       |
| `seal-key`                  | `openbao`                      | `x402-openbao`       |
| `storage-box-ssh-key`       | Borg (in `backup/creds/`)      | the snapshot job     |
| `borg-passphrase`           | Borg                           | the snapshot job     |
| `snapshot-role-id`          | the snapshot job's login       | the snapshot job     |
| `snapshot-secret-id`        | the snapshot job's login       | the snapshot job     |
| `storage-box-ssh-key`       | pgBackRest (its own account's) | the push, the backup |
| `pgbackrest-cipher.conf`    | pgBackRest (the passphrase)    | the push, the backup |

The two `storage-box-ssh-key` credentials are different keys of different sub-accounts
(pgBackRest, First run): neither reaches the other's repository.

Write one without the value reaching the disk, the shell history or the screen:

```sh
read -rs value   # paste, Enter
(umask 077; printf %s "$value" | sudo systemd-creds encrypt --with-key=host --name=NAME - /srv/x402/DIR/creds/NAME.cred)
unset value
```

`DIR` is `testnet` for a credential testnet's units read, `production` for the tunnel's, the
portal's and the CloudWatch agent's (the table's "Decrypted by").

`systemd-creds` warns that `/var/lib/systemd/credential.secret` "is not located on encrypted media,
using anyway". That is `host` mode: the key it encrypts with sits on the server's disk. A TPM is
ADR 0013's first upgrade (Not here yet).

`systemd-creds` writes the file with the umask it runs under, and `sudo` runs it under the union
of the caller's umask and its own 022: after `umask 077` (in a subshell, as above) the file is
0600, without it 0644 (`pgbackrest-cipher.conf.cred` came out 0644 on 2026-12-02). The `creds`
directories are root's 0700, so a 0644 file inside one is still unread by others, but every
credential should be 0600: over `ssh`, put `umask 077;` before the `sudo`, and for the blocks
below that don't yet, set it first. Credentials written before then:

```sh
sudo find /srv/x402/*/creds -name '*.cred' -perm /077 -exec chmod 600 {} +
```

- **The database password**, once, before `x402-db-testnet@testnet` first starts: Postgres
  takes it only when it creates the database.

  ```sh
  pw=$(openssl rand -hex 24)
  printf %s "$pw" | sudo systemd-creds encrypt --with-key=host --name=postgres-password.testnet - \
    /srv/x402/testnet/creds/postgres-password.testnet.cred
  printf 'postgres://postgres:%s@postgres-testnet:5432/x402' "$pw" |
    sudo systemd-creds encrypt --with-key=host --name=database-url.testnet - \
      /srv/x402/testnet/creds/database-url.testnet.cred
  unset pw
  ```

- **The RPC URLs** are no longer a credential: they are in the repo (The RPC URL list, 0117).
  Keep the old `rpc-urls.testnet.<date>.cred` files and their symlink: they are the only way to
  map a `RPC_URLS[i]#<fingerprint>` logged before the list moved back to its URL.

- **The tunnel token**: below.

## The RPC URL list

Each network's RPC URLs are a file in the repo, `deploy/testnet/rpc-urls.testnet`, one public URL
per line, each ending with a comma; the order is the priority (ADR 0011, 0117). The comma lets
every image read the file as `RPC_URLS`'s comma list, the ones from before the move too, so a
rollback still starts. The playbook copies it to `/srv/x402/testnet/rpc-urls.testnet`, and the
facilitator reads it through `RPC_URLS_FILE` at its start only.

**A change** is a pull request that edits the file: the diff shows the order, the review and the
reason stay in git. Once it reaches `deploy/production` (A change under `deploy/`), run the
playbook, then restart the facilitator, a drain:

```sh
sudo systemctl restart x402@testnet
```

**An RPC that fails at night.** Change the order in the server's copy, then restart:

```sh
sudoedit /srv/x402/testnet/rpc-urls.testnet   # keep one URL per line, each with its comma
f=/srv/x402/testnet/rpc-urls.testnet
n=$(grep -c '' "$f")
if grep -vnxE 'https://[^[:space:],@]+,' "$f"; then echo "fix the lines above"
elif [ "$n" -lt 1 ] || [ "$n" -gt 3 ]; then echo "$n URLs: the facilitator takes 1 to 3"
else echo ok; fi
sudo systemctl restart x402@testnet   # only once the check above printed just "ok"
```

The check prints any line that isn't one URL with its comma: a dropped comma would glue two URLs
into one. It also counts the lines, so an empty file or more than 3 URLs (`MAX_RPC_URLS`) stops it
too; `grep -c ''` counts a last line without its newline, which `wc -l` misses. The facilitator
refuses all three at its start, and `Restart=on-failure` would keep restarting it. It also refuses to
start while one URL doesn't answer: remove that line instead of moving it. Mainnet's list is the same
with `pubnet` for `testnet`.

Then open the pull request with the same file, and merge it before the next playbook run. The
playbook stops when the server's copy is neither what it copied last (its stamp,
`rpc-urls.testnet.sha256`) nor already the repo's, so a run can't quietly bring the failed order
back. To replace a hand edit on purpose, run it with `-e rpc_urls_override=true`. Each copy the
playbook replaces stays beside it as `rpc-urls.testnet.<number>.<date>~`, so a hand edit that
added a URL and never reached a pull request still maps back.

**A log line's `RPC_URLS[i]#<fingerprint>`** maps back to its URL through the file's history:

```sh
# every version's URLs with their fingerprints, newest first: commit, fingerprint, URL
f=deploy/testnet/rpc-urls.testnet
git log --format=%h -- "$f" | while read -r c; do
  git show "$c:$f" 2>/dev/null | tr -d , | while read -r url; do
    printf '%s %s %s\n' "$c" "$(printf %s "$url" | sha256sum | cut -c1-8)" "$url"
  done
done
```

A line logged before 0117 maps through the old `.cred` files instead (Credentials), and one from
a hand edit through the playbook's `~` copies above.

**The move from the credential,** once: the playbook from the pull request that brings the file
copies it, the compose file and the unit, and the restart above switches the facilitator to the
file. `/run/x402/testnet/rpc-urls.testnet`, the last decrypted copy, goes at the next reboot,
or remove it after the restart.

## Before the first deploy

- The deploy key: `ssh-keygen -t ed25519 -N '' -C x402-deploy-production -f deploy-production`;
  the public half into `deploy/ansible/files/deploy-production.pub` by pull request, the private
  half into the `production` environment's secret
  (`gh secret set DEPLOY_SSH_KEY --env production < deploy-production`), then
  `shred -u deploy-production`.
- The host key: the server's `/etc/ssh/ssh_host_ed25519_key.pub`, read on the server, into
  `HOST_KEY` in `.github/workflows/deploy-app.yml`, the job of every deploy, by pull request.
- The server's address: the repository's secret `DEPLOY_HOST`, one for every deploy (a variable would
  print it in every run's public log). An environment's secret of the same name wins over it,
  so a new environment gets none, and the old copies in `production` and `production-portal` are
  deleted once the router's first deploy has shown that this one works.
- The `production` environment: deployment branches limited to `deploy/production`, required
  reviewers with "Prevent self-review" on, since a dispatched `digest` skips the pull request, and
  the variable `DEPLOY_PORT`. `deploy/production` is protected: a pull request with an
  approving review, approved after its last push by someone other than whoever made it (a push to
  `develop` while a promotion is open lands in it), no bypass.
- The repo's Actions settings: default workflow permissions read-only, and "Allow GitHub Actions
  to create and approve pull requests" off, so no workflow can approve its own way onto
  `deploy/production` (both were the other way on 2026-10-29).
- The playbook, then the credentials, then `sudo systemctl start x402-db-testnet@testnet` and
  `sudo systemctl start x402-tunnel@production`. The playbook makes every network the tunnel joins,
  so it needs no facilitator first.
- OpenBao set up, with testnet's key, policy and AppRole in it (OpenBao, below).
- Outbound 7844 over UDP and TCP allowed on the server (`cloudflared`).
- Cloudflare: Browser Integrity Check off for the hostname, Bot Fight Mode off (0026).
- The signer (0036), and the key's account and channels (OpenBao, step 6).
- `/srv/x402/testnet/.env` with the Transit key's name and version, its address and its
  channels, from OpenBao's steps 4 and 6: public values, so a plain file, owned by `x402`,
  mode 0644, which the playbook leaves alone. They change together, so they live together, and a
  new key needs no pull request (ADR 0015). `compose.yaml` requires all four: without them `x402@`,
  the deploy's `migrate-testnet` and the `docker compose` commands here stop at interpolation.

  ```sh
  printf 'OPENBAO_KEY_TESTNET=%s\nOPENBAO_KEY_VERSION_TESTNET=%s\nFACILITATOR_ADDRESS_TESTNET=%s\nCHANNELS_TESTNET=%s\n' \
    KEY_NAME KEY_VERSION ADDRESS CHANNELS |
    ssh SERVER 'sudo install -o x402 -g x402 -m 0644 /dev/stdin /srv/x402/testnet/.env'
  ```

  `KEY_NAME` and `KEY_VERSION` are the Transit key's, from OpenBao's step 4: `stellar-testnet`
  and `1` on a first setup, and something else after a "lost access" rebuild. This writes the
  whole file, so use it only for a new `.env`; to change one value, edit only its line, as
  [channel-quarantined](monitoring.md#channel-quarantined) does for `CHANNELS_TESTNET`.

  A server set up before the key's name and version moved here (2026-11-24, task 0048) has only
  the last two lines: add the first two before the playbook run that copies this `compose.yaml`.
  From that copy on, any start of `x402@` stops at interpolation without them, so the playbook
  refuses to copy the compose files while an existing `.env` lacks any of the four names. The
  command adds the lines once, after a newline if the file doesn't end with one:

  ```sh
  ssh SERVER 'sudo sh -euc '\''f=/srv/x402/testnet/.env
    grep -q "^OPENBAO_KEY_TESTNET=" "$f" && exit 0
    [ -z "$(tail -c1 "$f")" ] || echo >> "$f"
    printf "OPENBAO_KEY_TESTNET=stellar-testnet\nOPENBAO_KEY_VERSION_TESTNET=1\n" >> "$f"'\'''
  ```

- After the first image is pushed: the GHCR package `x402-facilitator` made public, so the server
  pulls without a login.

The first deploy has no `digest.good`: if it fails, there is nothing to go back to and the
facilitator stays down.

## Deploy

A pull request from `develop` to `deploy/production`, approved and merged; the workflow
**Deploy production** builds the commit's image and sends the digest its build reports. By hand:
**Run workflow** on `deploy/production`. On the server, through the same lock:

```sh
sudo -u x402-deploy env SSH_ORIGINAL_COMMAND=sha256:… /srv/x402/testnet/deploy.sh
```

After a deploy from GitHub, the workflow's `payment` job settles one payment on testnet through the
public address and marks the digest; **Deploy pubnet** takes only a marked digest. Testnet
requires an API key, so the job needs a testnet key in the secret `E2E_API_KEY` of the GitHub
environment `testnet-payment`, which allows only `deploy/production` and has no reviewers: without
the key the payment ends in a 401. A failed payment leaves testnet on the new
image. If testnet or friendbot was down, or the router was restarting, re-run the job: it asks the
facilitator which commit it runs and refuses any other than its own. A rollback isn't paid for
again: an older digest keeps the mark it earned. If settlement is broken, cancel the run if it still
goes, since a rollback waits for it, and roll back (below).

The deploy unit decrypts the database URL, checks that our workflow built the image (A refused
image, below), pulls it, runs `migrate-testnet` while the old facilitator serves, then restarts
`x402@testnet` on the new image and waits up to 120 s for `ready`, `listed` and `signer` ok. A
failed migration changes nothing. The deploy labels the image
it pulls `x402-facilitator-testnet:<the digest's 64 hex>`, the facilitator starts from that label, and a good
deploy removes this network's labels other than the new and the previous good one's; Docker
deletes an image once no label is left on it. An image that never got a label keeps only
the name it was pulled under and no deploy removes it: one pulled before the labels existed, or for
a migration by hand. After the first deploy with labels, and after such a migration, remove each
once (`sudo docker image ls --digests ghcr.io/rumblefishdev/x402-facilitator`, then
`sudo docker image rm ghcr.io/rumblefishdev/x402-facilitator@<digest>` for a digest that no
directory's `digest` or `digest.good` names). Follow a deploy with
`sudo tail -F /var/log/x402/testnet/deploy.log`; `journalctl -u x402-deploy@testnet` has only
its start and end.

A deploy that lowers `SETTLE_BUDGET_MS` makes the new process close the old process's live claims
early. A sweep closes a claim with no hash at its start plus its own budget plus 5 s, and a repeat
at its start plus the budget, each with its own process's budget. Those buyers get
`settle_exact_stellar_interrupted` with `extra.retryable`, and repeating the same payment settles
it. Expect one round of such answers. No money moves for a closed claim: the store refuses its
hash.

### A new Node base

Dependabot opens one pull request to `develop` that raises `node:22-slim` in the facilitator's, the
router's and the portal's Dockerfile (`.github/dependabot.yml`). CI builds the three images. Merge
it: the next promotion builds all three and deploys testnet's facilitator, the router and the portal,
so the router restarts too. Mainnet's facilitator keeps the old base until its own deploy by hand
(Mainnet's unit).

### A new version of an image we run

Postgres with pgvector, OpenBao, cloudflared, Prometheus and node-exporter: Dependabot opens a pull
request to `develop` for each. Merging it restarts nothing.

1. Read the release notes between the two versions.
2. Dependabot raises the compose files only. On its branch, raise the same version and digest where
   else it stands: `git grep -n "<image>:<old version>" -- .github deploy`. For Postgres,
   OpenBao and Prometheus a test keeps the pull request red until `ci.yml` has the new image too.
   Prometheus stands there three times: raise the step that checks the agent's config
   (`check config`), and leave the two that check the rules, and the rule tests, on the monitoring
   VM's version. No CI job starts cloudflared or node-exporter.
3. After the merge it reaches the server as any change under `deploy/` (The playbook). The playbook
   itself restarts the metrics agent, so Prometheus and node-exporter change during its run. The
   other three change at their unit's next restart, a reboot's included: plan that restart with the
   playbook's run.
4. After OpenBao's: raise `openbao_version` in the backup secret, which the restore drill compares,
   and in this runbook's example of that secret, and run the drill (OpenBao snapshots).

How OpenBao's and the database's own upgrades go, and what `/settle` does meanwhile, isn't written
yet (the end of this runbook): settle that before merging one of theirs.

### A refused image

On the server since 2026-12-23, shown on 2026-12-28 (task 0191). Every deploy, from GitHub
or by hand, of a facilitator, the router or the portal, first checks on the server that the image
carries the signature of the workflow that builds it, on `deploy/production` (`x402-verify-image`,
which runs cosign from its pinned image). Without it the deploy fails before the pull: nothing
restarts, and `digest` and `digest.good` stay. GitHub's `deploy` job shows only that the unit
failed; the reason is in the deploy's log, cosign's line first:

```
Error: no signatures found
refused ghcr.io/rumblefishdev/x402-facilitator@sha256:…: no valid signature of deploy-production.yml on deploy/production found within 120 s; nothing that runs was changed
```

- **`no signatures found`:** our workflow didn't sign this digest. It is older than the check, or it
  isn't ours: if nobody on the team started this deploy, treat the deploy key as stolen.
- **`no matching CertificateIdentity`:** another workflow or branch signed it. After a deploy
  workflow is renamed, the name in `x402-deploy` or `x402-app-deploy` must follow.
- **A network error, or no line of cosign's:** GHCR or Sigstore didn't answer the server in 120 s.
  Deploy the same digest again later.

**While Sigstore is down** (<https://status.sigstore.dev>) nothing new is deployed: the workflow's
image job fails at **Build and sign the image**, or the server refuses. What runs keeps running, and
a failed start still goes back to `digest.good`, which is neither checked nor pulled. Wait, then
re-run the failed job. There is no switch to skip the check.

**Going back to an image from before the check** is refused too, by hand and through the workflow.
Revert the application's change on `deploy/production` instead, never the whole promotion that
brought the signing: without the signing its workflow builds an image the server refuses.

**A new version of cosign** changes the signing (`.github/actions/build-image/action.yml`) and the
server's check (`x402-verify-image`) in one commit, but the server gets its file only from the
playbook. So after that promotion's merge run the playbook first, then approve its deploys:
otherwise the old version checks what the new one signed, and a changed signature format refuses
every deploy. Before the playbook, check from a checkout that the new version accepts the digests
that run now, so they can still be deployed as a way back.

**Once, when the check first reaches the server** (task 0191). The promotion that brings the signing
changes all three workflows, so each builds and signs an image. The server checks nothing until the
playbook brings `x402-verify-image`; until then it deploys signed and unsigned images alike. In this
order:

1. **Before that promotion's merge,** approve or reject every deploy run that still waits: a newer
   run queues behind it.
2. **Before each approval,** check the new digest from a checkout of `deploy/production`, on any
   machine with Docker and GNU `timeout`. A signing that went wrong shows here, not once the server
   refuses every deploy:

   ```sh
   deploy/libexec/x402-verify-image ghcr.io/rumblefishdev/x402-facilitator@sha256:… deploy-production.yml
   deploy/libexec/x402-verify-image ghcr.io/rumblefishdev/x402-router@sha256:… deploy-router-production.yml
   deploy/libexec/x402-verify-image ghcr.io/rumblefishdev/x402-portal@sha256:… deploy-portal-production.yml
   ```

3. **The playbook** only once testnet, mainnet, the router and the portal each run a signed image:
   from then on no unsigned one can be deployed, as a way back neither. Then the same check once on
   the server, with `sudo /usr/local/libexec/x402/x402-verify-image`.

## Rollback

- **Automatic:** a new image that isn't `ready`, `listed` and `signer` ok in 120 s is replaced by
  `digest.good`, and the deploy fails. OpenBao being down fails it the same way.
- **By hand:** deploy an earlier digest. Each deployment's status carries it; a tag doesn't, since
  any workflow that may write packages can overwrite one:

  ```sh
  gh api 'repos/rumblefishdev/stellar-x402/deployments?environment=production&per_page=10' \
    --jq '.[] | "\(.id) \(.sha[:7]) \(.created_at)"'
  gh api repos/rumblefishdev/stellar-x402/deployments/ID/statuses --jq '.[].description' | grep -x 'sha256:[0-9a-f]*'
  gh workflow run deploy-production.yml --ref deploy/production -f digest=sha256:…
  ```

  The server refuses a digest our workflow didn't sign, so one from before the check too (A refused
  image, above). The older image's migrations are already applied, and every migration is
  expand/contract, so it runs on the newer schema.

  `gh workflow run` and **Run workflow** need the workflow on the default branch, `main`, so `main`
  holds a stub of `deploy-production.yml` for that alone (#126). The form opens on `main`: choose
  **Use workflow from → `deploy/production`**; a run from `main` fails and says so. A run uses
  `deploy/production`'s own file, and a push to `deploy/production` starts one without the stub
  (2026-11-04). Keep the stub's `name` and inputs the same as the real file's, since the form and
  `-f` read them from `main`. If GitHub refuses, deploy the digest on the server instead (Deploy,
  above).

## Long migrations

An online migration (a backfill, an index build) runs in the deploy, under the deploy unit's
60-minute cap, which covers the restart after it too. A deploy stopped by the cap or by hand
stops its migration container and ends with the facilitator on `digest.good`; the next deploy
continues from the steps the migration finished (ADR 0012), and nothing in the schema needs
undoing.

- **Disk first.** A backfill writes about 1.2 GiB of WAL per 2 million rows, and the table grows
  about a third. Until pgBackRest is here, the WAL stays in `pg_wal` until checkpoints recycle
  it; with it, each segment leaves as it closes. Compare the database volume's free space with
  the table's size (`pg_total_relation_size`, in the query below):

  ```sh
  df -h "$(sudo docker volume inspect -f '{{.Mountpoint}}' x402-production-postgres-testnet)"
  ```

- **Testnet first,** outside mainnet's busy hours and away from 00:00 UTC, when the production
  ClickHouse on the same disks writes the most. Each network's deploy migrates its own
  database alone (ADR 0016), so testnet's deploy goes first.
- **Progress:** each step logs as it ends and every 50 backfill batches. An index build, a
  `VALIDATE` or a wait for another run's lock is quiet until task 0080, so read what it does
  before stopping it:

  ```sh
  cd /srv/x402/testnet
  sudo FACILITATOR_IMAGE=unused docker compose exec postgres-testnet psql -U postgres -d x402 -c \
    "select pid, application_name, state, wait_event_type, wait_event,
            now() - query_start as running, left(query, 80)
       from pg_stat_activity where datname = 'x402' and pid <> pg_backend_pid()"
  ```

  The runner's sessions are named `x402-migrate`. An index build's progress is in
  `pg_stat_progress_create_index`; a run waiting for another's lock is an idle session polling
  `pg_try_advisory_lock`, with no wait event.

- **Stopping a run:** `sudo systemctl stop x402-deploy@testnet`. The lock on `digest.next` is
  released with it.
- **Longer than the cap:** run it ahead of the deploy, from the new image, in a unit of its own
  so a dropped SSH session doesn't stop it; the deploy then finds it applied. It gets the database's
  URL, so the image is checked first, as a deploy checks it (A refused image, above).

  ```sh
  sudo /usr/local/libexec/x402/x402-verify-image \
    ghcr.io/rumblefishdev/x402-facilitator@sha256:… deploy-production.yml &&
  sudo /usr/local/libexec/x402/x402-creds testnet database-url.testnet:1000 &&
  sudo systemd-run --unit=x402-migrate --collect --working-directory=/srv/x402/testnet \
    -p StandardOutput=append:/var/log/x402/testnet/deploy.log -p StandardError=inherit \
    --setenv=FACILITATOR_IMAGE=ghcr.io/rumblefishdev/x402-facilitator@sha256:… \
    docker compose run --rm --name x402-testnet-migrate-testnet migrate-testnet
  sudo tail -F /var/log/x402/testnet/deploy.log   # shipped with the deploys' lines
  ```

  Deploy once `systemctl is-active x402-migrate` says `inactive`; a deploy meanwhile fails on the
  container's name before anything stops. To stop it, `sudo systemctl stop x402-migrate`, then
  `sudo docker stop x402-testnet-migrate-testnet` in case the container outlived the unit.

## Reboots and Docker upgrades

Nothing to do beforehand. The facilitator stops first and drains (up to 180 s) while Postgres,
the tunnel and OpenBao are still up, then those stop (Postgres's grace is 120 s). At boot they
start first, each unit decrypting its credentials again and OpenBao unsealing itself, then `x402@`
with `digest.good`. A
`docker-ce` upgrade stops and starts them the same way through `PartOf=docker.service`.
Afterwards: `systemctl list-units 'x402*'`, the `/supported` check above and `bao status`, which
says `Sealed false` and exits 2 when sealed. A sealed OpenBao passes the other two: with a wrong
seal key its container runs and its socket exists, so the unit is active, while `/supported` is
static and every `/settle` fails.

```sh
cd /srv/x402/openbao && sudo docker compose exec -T openbao bao status
```

**Ubuntu's automatic updates** restart no `x402*` unit (task 0213). After an upgrade, `needrestart`
restarts the services that still use an old library; `/etc/needrestart/conf.d/x402.conf`, from the
playbook, takes ours out. Our units' `docker compose` processes keep the old library until their
next restart; the containers have libraries of their own. containerd still restarts, and containers
run on through it. What an update left alone is under `Service restarts being deferred` in
`/var/log/unattended-upgrades/unattended-upgrades-dpkg.log`. That needrestart reads the file, in
list mode, which restarts nothing:

```sh
sudo needrestart -v -r l -l 2>&1 | grep conf.d  # [main] eval /etc/needrestart/conf.d/x402.conf
```

## The watchdog

Every 30 s, while `x402@testnet` is active, it stops an `unhealthy` facilitator with a 10 s
timeout and restarts the unit; it leaves a deploy, a reboot or a drain alone. Its restarts are in
`journalctl -u x402-watchdog@testnet`, and each one counts `watchdog_restarts_total`, which
fires `watchdog-restart`. Five starts in 300 s, a crash loop's, leave `x402@testnet` `failed`;
the deploy and the watchdog reset that count before their own restarts. After fixing the cause:
`sudo systemctl reset-failed x402@testnet` and start it.

The router has the same watchdog, `x402-router-watchdog@production.timer`, for
`x402-router@production`: every network's requests pass through it, and nothing else restarts a
router that hangs without exiting. Its restarts are in
`journalctl -u x402-router-watchdog@production` and count `watchdog_restarts_total` too. A
facilitator that is down or hangs doesn't trip it: the router still answers its healthcheck, with
a 503.

A crash after `ready` in cycles of a minute or more never reaches that limit, so every end of
`x402@testnet` but a success counts `facilitator_failures_total`, which fires
`facilitator-failed`: a crash, a failed start, a drain cut short, a `dockerd` crash, and the
watchdog's kill of a hung process, which fires `watchdog-restart` beside it. A planned stop (a
deploy, a drain, `systemctl stop`) is a success: Compose's 130 after the stop signal is listed in
the unit's `SuccessExitStatus`. The line in
`/var/log/x402/host/metrics.log` says how it ended (`result`, `exit_code`, `exit_status`), and
the reason is at the end of `facilitator.log` or `facilitator.err.log` just before it.

## The tunnel token

The tunnel `x402` and its routing are Terraform in `soroban-infrastructure`'s `cloudflare/`. Its
token lives only in Cloudflare; fetch it with the API token from AWS Secrets Manager
(`soroban/cloudflare/infrastructure-api-token`, `AWS_PROFILE=soroban-admin`) and pipe it to the
server, so it never lands on a disk:

```sh
export CF_API_TOKEN=$(aws secretsmanager get-secret-value \
  --secret-id soroban/cloudflare/infrastructure-api-token --query SecretString --output text)
api=https://api.cloudflare.com/client/v4/accounts/ACCOUNT_ID/cfd_tunnel
tunnel=$(curl -s -H "Authorization: Bearer $CF_API_TOKEN" "$api?name=x402&is_deleted=false" |
  jq -r '.result[0].id')
curl -s -H "Authorization: Bearer $CF_API_TOKEN" "$api/$tunnel/token" | jq -j .result |
  ssh SERVER 'umask 077; sudo systemd-creds encrypt --with-key=host --name=tunnel-token - /srv/x402/production/creds/tunnel-token.cred'
ssh SERVER sudo systemctl restart x402-tunnel@production
```

Anyone with the token can run a second connector and receive part of the traffic. Check that
ours is the only one, from the server's IP:

```sh
curl -s -H "Authorization: Bearer $CF_API_TOKEN" "$api/$tunnel/connections" |
  jq '.result[] | {id, client_id, conns: [.conns[].origin_ip]}'
```

To rotate it: give the tunnel a new secret, 32 random bytes in base64 (a `PATCH` of
`$api/$tunnel` with `tunnel_secret`; not yet tried, so check Cloudflare's API reference the first
time), fetch the new token into the credential as above, restart the unit, then clean up the old
connections (`DELETE $api/$tunnel/connections`): ours reconnects with the new token, a connector
with the old one can't. Check the connections again.

## The deploy key and the host key

Both are pinned in the repo, so a change to either is a pull request, and it reaches
`deploy/production` only together with everything else waiting on `develop`. Until it does,
deploy by hand on the server (Deploy, above).

- **A new host key,** after a reinstall: CI refuses the server, as it should. Read the new
  `/etc/ssh/ssh_host_ed25519_key.pub` on the server itself, through Hetzner's console or a session
  you trust, never from a scan; pin it in `HOST_KEY` by pull request, in `deploy-app.yml` (the
  job of every deploy), and record its fingerprint in task 0026's history. Once that is on
  `deploy/production`, start testnet's and the router's deploys with **Run workflow**: a change to
  `deploy-app.yml` alone starts only the portal's.
- **A leaked or lost deploy key,** here testnet's; each deploy has its own key, on its own line:
  1. On a leak, cut the old key off at once: delete its line; its deploys stop until step 3, and
     the others go on. It is `x402-deploy`'s file, not the one of `deploy`, the admin user, in
     `/home/deploy`. The first command lists the scripts that have a key, each with its app's name
     if it takes one (`/srv/x402/production/deploy-app.sh portal`); put the leaked key's between
     the quotes of the second, whole. `sed` says nothing when no line matches, so the last one must
     no longer list it:

     ```sh
     keys=/var/lib/x402-deploy/.ssh/authorized_keys
     sudo cut -d, -f1 "$keys"
     sudo sed -i '\#"/srv/x402/testnet/deploy.sh"#d' "$keys"
     sudo cut -d, -f1 "$keys"
     ```

  2. Make a new pair as in "Before the first deploy": the private half into `DEPLOY_SSH_KEY`, the
     public half into `deploy/ansible/files/deploy-production.pub` by pull request.
  3. Once that is on `deploy/production`, run the playbook from it (The playbook, above), then
     **Run workflow** on `deploy/production`: the merge's own deploy failed on the old key, and
     nothing else starts one. The playbook writes `authorized_keys` whole, from the repo's public
     halves. Record the new key's fingerprint in task 0026's history.

## OpenBao

The facilitator key of every network, in Transit ([ADR 0013](adr/0013-facilitator-key-custody.md)):
one container, the Compose project `x402-openbao` in `/srv/x402/openbao/`, run by `x402-openbao`.
It has no network. Testnet's facilitator reaches it over a unix socket in the volume
`x402-openbao-testnet`, mounted into nothing else, and an admin, as root or in the `docker` group,
through `docker compose exec`:

```sh
cd /srv/x402/openbao && sudo docker compose exec openbao bao status
```

It unseals itself at every start with the seal key `x402-openbao` decrypts. Its storage (Raft) and
audit log are the volumes `x402-openbao-data` and `x402-openbao-audit`, made by the playbook. A
request OpenBao can't write to the audit log fails, so a full disk stops `/settle`. The playbook's
`/etc/logrotate.d/x402-openbao` rotates that log daily and keeps a year, compressed: `logrotate`
renames the file, and SIGHUP makes OpenBao open a new one. About 5 MB a day at 1,000 settlements.
After a playbook run that changes it, check one rotation by hand:

```sh
sudo logrotate -d /etc/logrotate.d/x402-openbao   # reads it, rotates nothing
sudo logrotate -f /etc/logrotate.d/x402-openbao
cd /srv/x402/openbao && sudo docker compose exec -T openbao ls -l /openbao/logs
```

A new `audit.log` that grows beside `audit.log.1`, and `signer: "ok"` in `/health` (What is
where, above), mean OpenBao reopened it and still signs.

**Setting it up,** once, after the playbook. The seal key and init's answer travel between the
admin's machine and the server over SSH and never reach a disk, so they live only in the admin's
shell: keep it open until step 5. Lost after step 3's `create-secret`, the backup secret has what
it held (**A lost shell**, below). Lost before it, between `init=` and `create-secret`, init's
answer is gone for good, and init can't run again on the same Raft storage, so OpenBao starts over
with new volumes. A stopped container still holds its volumes, so `down` comes before `rm`:

```sh
ssh SERVER sudo systemctl stop x402-openbao
ssh SERVER 'cd /srv/x402/openbao && sudo docker compose down'
ssh SERVER sudo docker volume rm x402-openbao-data x402-openbao-audit
ssh SERVER 'sudo docker volume create x402-openbao-data && sudo docker volume create x402-openbao-audit'
```

Then step 1 again, which writes a new `seal-key.cred`.

1. The seal key: 32 random bytes in hex, with no newline, which OpenBao refuses. Its ID is
   `current_key_id` in `deploy/openbao/config.hcl`. Keep `$seal_key` for step 3.

   ```sh
   seal_key=$(openssl rand -hex 32)
   printf %s "$seal_key" |
     ssh SERVER 'sudo systemd-creds encrypt --with-key=host --name=seal-key - /srv/x402/openbao/creds/seal-key.cred'
   ssh SERVER sudo systemctl start x402-openbao
   ```

2. Init, with ADR 0013's one recovery share:

   ```sh
   init=$(ssh SERVER 'cd /srv/x402/openbao && sudo docker compose exec -T openbao \
     bao operator init -recovery-shares=1 -recovery-threshold=1 -format=json')
   ```

   `printf %s "$init" | jq -r .root_token` is the token for step 4.

3. The backup secret `x402/production/openbao-backup`, as ADR 0013 makes it, from the root of this
   repo (`AWS_PROFILE=soroban-admin`). The JSON goes over stdin, so it never reaches a disk. The
   previous seal key's pair stays empty until a rotation, and the Borg and Storage Box fields until
   the snapshots (OpenBao snapshots).

   ```sh
   backup=$(seal_key=$seal_key recovery_key=$(printf %s "$init" | jq -r '.recovery_keys_b64[0]') \
     sha=$(printf %s "$seal_key" | shasum -a 256 | cut -d' ' -f1) \
     seal_config=$(sed -n '/^seal "static"/,/^}/p' deploy/openbao/config.hcl) \
     jq -n '{
       seal_key_hex: env.seal_key, seal_key_id: "x402-openbao-1", seal_key_sha256: env.sha,
       previous_seal_key_hex: "", previous_seal_key_id: "", recovery_key: env.recovery_key,
       borg_passphrase: "", borg_key_export: "", seal_config: env.seal_config,
       openbao_version: "2.7.2", storage_box_ro_user: "", storage_box_ro_ssh_key: "",
       updated: (now | todate)
     }')
   printf %s "$backup" | aws secretsmanager create-secret --region eu-central-1 \
     --name x402/production/openbao-backup --secret-string file:///dev/stdin \
     --tags Key=Project,Value=stellar-x402 Key=Environment,Value=production
   ```

   Read it back while nothing depends on it. AWS must hold what went in:

   ```sh
   back=$(aws secretsmanager get-secret-value --region eu-central-1 \
     --secret-id x402/production/openbao-backup --query SecretString --output text)
   [ "$back" = "$backup" ] && echo same
   ```

   And its recovery key must work: **A new root token** (below), which takes it from this secret,
   then `bao token revoke -self` and leave that root shell. Init's root token stays valid for
   step 4.

4. Per network, in a root shell on the server with init's root token, one line at a time: `read`
   takes the next line of a paste as the token, and `docker compose exec` reads stdin and swallows
   the rest. Mainnet's listener and socket volume are in the repo since 0126 (Mainnet's unit).

   ```sh
   sudo -i
   cd /srv/x402/openbao
   read -rs BAO_TOKEN && export BAO_TOKEN   # paste the root token, Enter
   bao() { docker compose exec -T -e BAO_TOKEN openbao bao "$@"; }
   bao secrets enable transit && bao auth enable approle   # the first network only

   n=testnet
   bao write -f transit/keys/stellar-$n type=ed25519 exportable=false allow_plaintext_backup=false
   printf 'path "transit/sign/stellar-%s" {\n  capabilities = ["update"]\n}\n' $n |
     bao policy write x402-$n -
   bao write auth/approle/role/x402-$n token_policies=x402-$n token_no_default_policy=true \
     token_ttl=1h token_max_ttl=1h secret_id_ttl=0
   v=$(bao read -field=role_id auth/approle/role/x402-$n/role-id) && [ -n "$v" ] &&
     printf %s "$v" | systemd-creds encrypt --with-key=host --name=approle-role-id.$n - \
       /srv/x402/$n/creds/approle-role-id.$n.cred
   v=$(bao write -f -field=secret_id auth/approle/role/x402-$n/secret-id) && [ -n "$v" ] &&
     printf %s "$v" | systemd-creds encrypt --with-key=host --name=approle-secret-id.$n - \
       /srv/x402/$n/creds/approle-secret-id.$n.cred
   unset v
   bao read -format=json transit/keys/stellar-$n   # .data.keys["1"].public_key
   ```

   `v` is checked first because a pipe would run `systemd-creds` even when `bao` fails, and
   overwrite the credential with an empty one.

   The key's address goes into `FACILITATOR_ADDRESS_TESTNET` (0036). From its public key, in
   `packages/signer-pool` on the admin's machine:

   ```sh
   node -e 'console.log(require("@stellar/stellar-sdk").StrKey.encodeEd25519PublicKey(Buffer.from(process.argv[1], "base64")))' PUBLIC_KEY
   ```

5. `bao token revoke -self`, `unset BAO_TOKEN`, and leave the root shell. On the admin's machine,
   `unset seal_key init backup back`.

6. The key's own account, which pays the fee bumps (ADR 0013), then its channels, from
   `packages/signer-pool` on the admin's machine (#100). `create-channels.ts` checks neither: it
   makes channels for any valid address, and a wrong one leaves their reserves under a key that
   isn't ours. On testnet Friendbot creates the account, and a one-off wallet that Friendbot funds
   pays the channels; its secret lives only in this shell. Mainnet's wallet comes with 0038.

   ```sh
   curl -sf "https://friendbot.stellar.org?addr=ADDRESS" >/dev/null && echo created
   export FUNDER_SECRET=$(node -e 'console.log(require("@stellar/stellar-sdk").Keypair.random().secret())')
   funder=$(node -e 'console.log(require("@stellar/stellar-sdk").Keypair.fromSecret(process.env.FUNDER_SECRET).publicKey())')
   curl -sf "https://friendbot.stellar.org?addr=$funder" >/dev/null && echo funded
   NETWORK=testnet pnpm exec tsx scripts/create-channels.ts ADDRESS 20
   unset FUNDER_SECRET funder
   ```

   It prints the channels' addresses for `CHANNELS_TESTNET` (0036); 20 channels hold ADR 0013's
   ~30 XLM of reserves. If it stops after a batch landed, stderr has that batch's channels
   (`channel setup … landed: …`): run it again for the rest and join both lists.

**A new root token,** when an admin needs one again, from the recovery key in the backup secret.
The CLI's `generate-root` needs a token, so this is the legacy `/sys/generate-root` API, which the
admin listener answers without one (ADR 0013). First, on the admin's machine, the recovery key
goes from the backup secret to a file in `/run`, a tmpfs, that only root reads. It never passes
the clipboard or the screen: on 2026-11-03 a paste from the clipboard reached `read` empty.

```sh
AWS_PROFILE=soroban-admin aws secretsmanager get-secret-value --region eu-central-1 \
  --secret-id x402/production/openbao-backup --query SecretString --output text |
  jq -er .recovery_key |
  ssh SERVER 'sudo sh -c "umask 077; cat > /run/x402/openbao/recovery-key"'
```

If you stop here, remove it: `ssh SERVER sudo rm -f /run/x402/openbao/recovery-key`.

Then in a root shell on the server, one line at a time; the values go over stdin, because the
arguments of a command show in `ps`:

```sh
sudo -i
cd /srv/x402/openbao
bao() { docker compose exec -T -e BAO_TOKEN openbao bao "$@"; }
key=$(cat /run/x402/openbao/recovery-key) && rm /run/x402/openbao/recovery-key
[ ${#key} -eq 44 ] && echo ok || echo 'bad key: stop here'
n=$(bao read -field=otp_length sys/generate-root/attempt)
otp=$(openssl rand -base64 48 | tr -dc A-Za-z0-9 | head -c "$n")
nonce=$(printf %s "$otp" | bao write -field=nonce sys/generate-root/attempt otp=-)
encoded=$(printf %s "$key" | bao write -field=encoded_token sys/generate-root/update key=- nonce="$nonce")
export BAO_TOKEN=$(encoded=$encoded otp=$otp python3 -c 'import base64, os; e, o = os.environ["encoded"], os.environ["otp"]; print(bytes(a ^ b for a, b in zip(base64.b64decode(e + "=" * (-len(e) % 4)), o.encode())).decode())')
unset key otp nonce encoded
bao token lookup -format=json | python3 -c 'import json, sys; print(json.load(sys.stdin)["data"]["policies"])'   # ['root']
```

If a line after `nonce=` fails, the attempt stays open: a rerun answers 400 (`root generation
already in progress`) and `nonce` stays empty. `bao delete sys/generate-root/attempt` clears it,
with no token. When done, step 5 again.

**A lost shell,** after step 3's `create-secret`: `$init` is gone, and init's root token with it,
though it stays valid. A new root token as above, then, in the same root shell, one line at a
time, every other root token revoked by its accessor. Before step 4 those are the only other
tokens: init's, and step 3's if its `revoke -self` didn't run. `</dev/null` keeps each `bao`
from reading the terminal.

```sh
self=$(bao token lookup -format=json </dev/null | python3 -c 'import json, sys; print(json.load(sys.stdin)["data"]["accessor"])')
for a in $(bao list -format=json auth/token/accessors </dev/null | self=$self python3 -c 'import json, sys, os; print(" ".join(a for a in json.load(sys.stdin) if a != os.environ["self"]))'); do bao write -format=json auth/token/lookup-accessor accessor=$a </dev/null | python3 -c 'import json, sys; sys.exit("root" not in json.load(sys.stdin)["data"]["policies"])' && bao write auth/token/revoke-accessor accessor=$a </dev/null >/dev/null && echo "revoked $a"; done
```

The check prints every other token's accessor, policies and creation time, so here nothing:

```sh
for a in $(bao list -format=json auth/token/accessors </dev/null | self=$self python3 -c 'import json, sys, os; print(" ".join(a for a in json.load(sys.stdin) if a != os.environ["self"]))'); do bao write -format=json auth/token/lookup-accessor accessor=$a </dev/null | python3 -c 'import json, sys; d = json.load(sys.stdin)["data"]; print(d["accessor"], d["policies"], d["creation_time"])'; done
```

Then step 4 in this shell, without its `read`, and step 5 (`unset self` too).

## OpenBao snapshots

Once a day `x402-openbao-snapshot.timer` saves a Raft snapshot and sends it to our Borg repository
on the Storage Box ([ADR 0013](adr/0013-facilitator-key-custody.md), task 0026). It logs in with
the AppRole `x402-snapshot`, whose policy allows only `sys/storage/raft/snapshot`, keeps 14 daily
archives and touches `/var/lib/x402/last-ok/openbao-snapshot` when every step passed. 0027's
`snapshot-age` alarm reads that stamp. Its output is in `journalctl -u x402-openbao-snapshot`.

A failed run is tried again twice, 20 minutes apart, then the unit stays failed until the next
night's timer. To run it by hand after fixing what failed, clear the limit first, or the start
is refused for up to 3 hours after the night's first try:

```sh
sudo systemctl reset-failed x402-openbao-snapshot.service
sudo systemctl start x402-openbao-snapshot.service
```

The 3 hours count from the first of the three starts, a start by hand included. One that fails
again in the 3 hours before 03:15 uses up the limit for the timer's run as well, and that night
has no snapshot: clear the limit again after the last failed try.

| Storage Box (BX21 `ch-prod-01-backup`, port 23)   | Home                    | Use                                   |
| ------------------------------------------------- | ----------------------- | ------------------------------------- |
| `u595862-sub2`, reachable only from Hetzner's net | `/x402`                 | writes: the snapshots, `data/openbao` |
| `u595862-sub3`, reachable from outside            | `/x402/data`            | reads only: a restore, its key in AWS |
| `u595862-sub4`, reachable only from Hetzner's net | `/x402/data/pgbackrest` | writes: Postgres's backups            |

Hetzner has no IP allowlist for a sub-account: with External reachability off, any machine in
Hetzner's network reaches the account, not only ch-prod-01, and a login from outside it answers a
plain "Permission denied", even with the right password. The key is what keeps others out.
A sub-account always has a password as well (Hetzner can't turn it off); the box's main account
set a random one and kept it nowhere. Over SFTP `u595862-sub4` sees its home as `/home`, and `/`
can't be read (checked from ch-prod-01 on 2026-12-02): use paths relative to the home, as Borg and
the restore drill do, or under `/home` where a tool needs an absolute one.

The box's host key is pinned in `deploy/ansible/files/storage-box.known_hosts`
(`SHA256:XqONwb1S0zuj5A1CDxpOSuD2hnAArV1A3wKY7Z3sdgM`). The box takes its own daily snapshots too,
which our keys can't delete. A restore from one copies our directory out of `.zfs/snapshot` with
the box's main account, never a rollback in the Console, which reverts the whole box.

**Borg runs in repokey mode:** the repository's key is on the box, locked by the passphrase, and
`borg key export` is in the backup secret too, so a damaged key in the repository can be replaced.
Nothing on the box decrypts a snapshot by itself.

`x402-openbao-snapshot borg ARGS` runs any Borg command on the repository with the job's
credentials, host key and settings, and removes the decrypted files after. It takes the job's lock,
so during the night's run it waits for it (up to 10 minutes):

```sh
sudo /usr/local/libexec/x402/x402-openbao-snapshot borg list
sudo /usr/local/libexec/x402/x402-openbao-snapshot borg check --repository-only
```

### Setting it up

Once, after a playbook run with this job (it installs Borg, the script, the policy file and the
host key, and enables the timer without starting it; until step 4 makes the AppRole's credential,
a run the timer starts after a reboot is skipped).

1. **The Storage Box key**, made on the server on 2026-11-05, its private half only in this
   credential (`SHA256:B7SozkS7mimbWA1OLyEdfRJ/Yp0i/T5pfTnWJB4bQU0`). Again, in a root shell:

   ```sh
   umask 077; t=$(mktemp -d /run/x402-keygen.XXXXXX)
   ssh-keygen -q -t ed25519 -N '' -C 'x402-backup@ch-prod-01 (u595862-sub2)' -f "$t/key"
   systemd-creds encrypt --with-key=host --name=storage-box-ssh-key "$t/key" /srv/x402/backup/creds/storage-box-ssh-key.cred
   cat "$t/key.pub"; shred -u "$t/key"; rm -rf "$t"
   ```

   The public half goes to whoever holds the box's main account, for `/x402/.ssh/authorized_keys`.

   **The read-only account's key,** for a restore from outside the server, made on the admin's
   machine on 2026-11-05 (`SHA256:cusjUd5fHX1CBCnAj1e7Fnn9E6iK9PUNgLN8aVxwgw0`) and kept only in
   the backup secret, as `storage_box_ro_user` and `storage_box_ro_ssh_key`. Again, from the root
   of this repo, with nothing else in the secret changing:

   ```sh
   (
   set -eu
   export AWS_PROFILE=soroban-admin AWS_REGION=eu-central-1
   id=x402/production/openbao-backup
   umask 077; t=$(mktemp -d /dev/shm/x402-keygen.XXXXXX); trap 'shred -u "$t/key" 2>/dev/null; rm -rf "$t"' EXIT
   ssh-keygen -q -t ed25519 -N '' -C 'x402-restore (u595862-sub3)' -f "$t/key"
   cur=$(aws secretsmanager get-secret-value --secret-id $id --query SecretString --output text)
   new=$(printf %s "$cur" | k=$(cat "$t/key") jq -c '.storage_box_ro_user = "u595862-sub3" | .storage_box_ro_ssh_key = env.k | .updated = (now | todate)')
   strip='del(.storage_box_ro_user, .storage_box_ro_ssh_key, .updated)'
   [ "$(printf %s "$cur" | jq -S "$strip")" = "$(printf %s "$new" | jq -S "$strip")" ] || { echo "other fields changed"; exit 1; }
   printf %s "$new" | aws secretsmanager put-secret-value --secret-id $id --secret-string file:///dev/stdin --query VersionId --output text
   [ "$(aws secretsmanager get-secret-value --secret-id $id --query SecretString --output text)" = "$new" ] && echo "secret: read back the same"
   cat "$t/key.pub"
   )
   ```

   The public half goes to whoever holds the box's main account, for `u595862-sub3`'s
   `authorized_keys` (`/x402/data/.ssh/`). Check it from outside Hetzner: it lists `openbao` and
   `pgbackrest`, and a `mkdir` fails.

2. **Borg on both ends.** The box keeps several Borg versions for us; the script asks for
   `borg-1.2` (`BORG_REMOTE_PATH`), whose major version must be the server's package's:

   ```sh
   borg --version   # 1.2.x; for another major, change BORG_REMOTE_PATH by pull request first
   ```

   Step 3's `borg init` is the first call to the box, so it fails there if the box lacks it.

3. **The passphrase and the repository,** from the admin's machine at the root of this repo. The
   passphrase lives in this subshell's memory, then only in the credential and the backup secret.
   The export and the passphrase go into AWS in one `put-secret-value`, since the export is
   encrypted with the passphrase. Nothing changes the secret unless every other field stays the
   same.

   ```sh
   (
   set -eu
   export AWS_PROFILE=soroban-admin AWS_REGION=eu-central-1
   id=x402/production/openbao-backup
   cred=/srv/x402/backup/creds/borg-passphrase.cred
   stored=$(ssh SERVER "sudo sh -c 'test -e $cred && echo stored || echo none'") || stored=
   case $stored in
     none) ;;
     stored) echo "a passphrase is already stored: this step is done"; exit 1 ;;
     *) echo "ssh failed: nothing was checked or written"; exit 1 ;;
   esac
   pass=$(openssl rand -base64 32 | tr -d '\n')
   printf %s "$pass" | ssh SERVER "sudo systemd-creds encrypt --with-key=host --name=borg-passphrase - $cred"
   ssh SERVER 'sudo /usr/local/libexec/x402/x402-openbao-snapshot borg init -e repokey-blake2' ||
     { ssh SERVER "sudo rm $cred"; echo "borg init refused (a repository already there?): passphrase removed"; exit 1; }
   export_=$(ssh SERVER 'sudo /usr/local/libexec/x402/x402-openbao-snapshot borg key export :: -')
   [ "${export_#BORG_KEY }" != "$export_" ] || { echo "no key export"; exit 1; }
   cur=$(aws secretsmanager get-secret-value --secret-id $id --query SecretString --output text)
   new=$(printf %s "$cur" | p=$pass e=$export_ jq -c '.borg_passphrase = env.p | .borg_key_export = env.e | .updated = (now | todate)')
   strip='del(.borg_passphrase, .borg_key_export, .updated)'
   [ "$(printf %s "$cur" | jq -S "$strip")" = "$(printf %s "$new" | jq -S "$strip")" ] || { echo "other fields changed"; exit 1; }
   printf %s "$new" | aws secretsmanager put-secret-value --secret-id $id --secret-string file:///dev/stdin --query VersionId --output text
   [ "$(aws secretsmanager get-secret-value --secret-id $id --query SecretString --output text)" = "$new" ] && echo "secret: read back the same"
   )
   ```

   The step refuses to run twice: a stored passphrase stops it before anything is written (an SSH
   or sudo failure stops it too, and says "ssh failed", not that one is stored), and a
   `borg init` that finds a repository already on the box removes the passphrase it just stored,
   so the job is never left with one that opens nothing. A rebuilt server with the repository
   still on the box takes the secret's `borg_passphrase` instead; that path comes with the restore
   drill. If it stopped after `borg init`, the repository is still empty: delete it and the
   credential, then run step 3 again:

   ```sh
   sudo /usr/local/libexec/x402/x402-openbao-snapshot borg delete ::   # asks for YES
   sudo rm /srv/x402/backup/creds/borg-passphrase.cred
   ```

4. **The AppRole,** in a root shell with a root token (A new root token, above):

   ```sh
   bao policy write x402-snapshot - < /srv/x402/openbao/x402-snapshot.hcl
   bao write auth/approle/role/x402-snapshot token_policies=x402-snapshot token_ttl=5m token_max_ttl=5m </dev/null
   v=$(bao read -field=role_id auth/approle/role/x402-snapshot/role-id </dev/null) && [ -n "$v" ] &&
     printf %s "$v" | systemd-creds encrypt --with-key=host --name=snapshot-role-id - \
       /srv/x402/backup/creds/snapshot-role-id.cred
   v=$(bao write -f -field=secret_id auth/approle/role/x402-snapshot/secret-id </dev/null) && [ -n "$v" ] &&
     printf %s "$v" | systemd-creds encrypt --with-key=host --name=snapshot-secret-id - \
       /srv/x402/backup/creds/snapshot-secret-id.cred
   unset v
   ```

   `</dev/null` keeps each `bao` from reading the rest of a pasted block as its input. Then step 5
   of OpenBao's setup: revoke the root token and leave the shell.

5. **The first run,** then the timer:

   ```sh
   sudo systemctl start x402-openbao-snapshot.service
   journalctl -u x402-openbao-snapshot -n 30 --no-pager   # "snapshot saved, … bytes"
   sudo /usr/local/libexec/x402/x402-openbao-snapshot borg list
   ls -l /var/lib/x402/last-ok/openbao-snapshot
   sudo systemctl start x402-openbao-snapshot.timer
   systemctl list-timers x402-openbao-snapshot.timer
   ```

   A first run that fails is tried twice more by itself, and a start by hand counts too: after
   three starts in 3 hours the next one is refused. Fix the cause, then
   `sudo systemctl reset-failed x402-openbao-snapshot.service` before starting it again.

   Then the `snapshots` alarm group goes on (`infra/README.md`), so a run that fails every night
   alerts instead of showing only in the journal. Since 0139's switch its alarm is the Prometheus
   rule `x402-snapshot-age` on the monitoring VM, not a CloudWatch alarm
   ([monitoring, The Prometheus rules](monitoring.md#the-prometheus-rules)), so no AWS deploy.
   From `infra/`:

   ```sh
   # "snapshots": true in infra/envs/production.json, by pull request, with:
   make rules   # adds x402-snapshot-age to deploy/metrics/rules/x402-production.yml
   ```

   After the merge the rule file goes on the VM, where
   `snapshot_age_seconds{project="x402"} < 93600` must return a value (the series is there even
   with no stamp, at the probe's 1e9), and the rule is fired once on purpose and recorded in
   [monitoring.md](monitoring.md#as-prometheus-rules).

### Changing Borg's passphrase

The export is encrypted with the passphrase, so both fields of the backup secret change together.
The new passphrase is stored on the server before the repository changes, so a step that fails
never leaves the repository under a passphrase nobody has. The timer and the job are stopped
meanwhile; stopping the service also cancels a retry that is waiting to start, and ends a
snapshot that is running at that moment. The last line's start makes a fresh one.

```sh
(
set -eu
export AWS_PROFILE=soroban-admin AWS_REGION=eu-central-1
id=x402/production/openbao-backup
c=/srv/x402/backup/creds
ssh SERVER 'sudo systemctl stop x402-openbao-snapshot.timer x402-openbao-snapshot.service'
pass=$(openssl rand -base64 32 | tr -d '\n')
printf %s "$pass" | ssh SERVER "sudo systemd-creds encrypt --with-key=host --name=borg-passphrase - $c/borg-passphrase.next.cred"
printf %s "$pass" | ssh SERVER 'sudo sh -c "BORG_NEW_PASSPHRASE=\$(cat) /usr/local/libexec/x402/x402-openbao-snapshot borg key change-passphrase ::"'
ssh SERVER "sudo mv $c/borg-passphrase.cred $c/borg-passphrase.old.cred && sudo mv $c/borg-passphrase.next.cred $c/borg-passphrase.cred"
export_=$(ssh SERVER 'sudo /usr/local/libexec/x402/x402-openbao-snapshot borg key export :: -')
[ "${export_#BORG_KEY }" != "$export_" ] || { echo "no key export"; exit 1; }
cur=$(aws secretsmanager get-secret-value --secret-id $id --query SecretString --output text)
new=$(printf %s "$cur" | p=$pass e=$export_ jq -c '.borg_passphrase = env.p | .borg_key_export = env.e | .updated = (now | todate)')
strip='del(.borg_passphrase, .borg_key_export, .updated)'
[ "$(printf %s "$cur" | jq -S "$strip")" = "$(printf %s "$new" | jq -S "$strip")" ] || { echo "other fields changed"; exit 1; }
printf %s "$new" | aws secretsmanager put-secret-value --secret-id $id --secret-string file:///dev/stdin --query VersionId --output text
[ "$(aws secretsmanager get-secret-value --secret-id $id --query SecretString --output text)" = "$new" ] && echo "secret: read back the same"
ssh SERVER 'sudo /usr/local/libexec/x402/x402-openbao-snapshot borg list --last 1'   # the new passphrase opens the repository
ssh SERVER "sudo rm $c/borg-passphrase.old.cred"
# The unit may be at its retry limit from the night's failed tries; "not loaded" means it isn't.
ssh SERVER 'sudo systemctl reset-failed x402-openbao-snapshot.service || :'
ssh SERVER 'sudo systemctl start x402-openbao-snapshot.service x402-openbao-snapshot.timer'
)
```

Then `journalctl -u x402-openbao-snapshot -n 30 --no-pager` shows the run, and the restore drill
follows when it is next due.

**If it stopped partway,** the timer and the service stay stopped, with no retry waiting, and
the alarm fires a day later:

- Before `change-passphrase`: the repository is unchanged. Delete `borg-passphrase.next.cred`
  and start the timer. If the stop ended that night's run or cancelled its retry, start the
  service too, after `reset-failed` (OpenBao snapshots, above).
- After it, before the swap: the new passphrase is in `borg-passphrase.next.cred`. Run the swap
  line and the rest by hand, reading the passphrase back with
  `sudo systemd-creds decrypt --name=borg-passphrase $c/borg-passphrase.next.cred -`.
- After the swap, before AWS: the server works; the secret still has the old passphrase and
  export, which still open a copy of the repository (the restore drill imports the export). Run
  the lines from `export_=` on, with `pass` read from the credential as above.
- To go back to the old passphrase on the repository: `borg key import` the secret's
  `borg_key_export` (it is locked by `borg_passphrase`), and move `borg-passphrase.old.cred` back.

### The restore drill

It proves the backup, using only the backup secret and the Storage Box (ADR 0013): the read-only
account copies the Borg repository, the secret's export replaces the copy's key, the newest
snapshot goes into a fresh OpenBao with the secret's seal key, a root token comes from the
secret's recovery key, an AppRole logs in, and the Transit key's address is the one on chain.
Before mainnet (first on testnet), then every quarter, and after any seal key rotation, Borg
passphrase change or OpenBao upgrade.

This drill is OpenBao's. Postgres's backups have their own
([The database's restore drill](#the-databases-restore-drill)).

It runs in Docker on the admin's machine, which stands in for ADR 0013's throwaway machine: the
restored OpenBao has no network (its own `network_mode: none`), Borg runs in a container with no
network on the copy, and the only connection out is the copy from the box's read-only account. It
writes nothing on the server, the box or AWS; reading the secret is one CloudTrail event, which
step 9 lists. Everything secret lives in a directory in `/dev/shm`, a tmpfs, which step 10
removes; if you stop before it, run step 10. One shell from step 1 to step 10, at the root of
this repo, Docker and `jq` installed, and `aws sso login --profile soroban-admin` done.

1. **The workspace and the secret.** Each field goes to its own file, the seal key and the
   recovery key with no newline, as OpenBao and step 6 need them:

   ```sh
   umask 077
   d=$(mktemp -d /dev/shm/x402-drill.XXXXXX)
   AWS_PROFILE=soroban-admin aws secretsmanager get-secret-value --region eu-central-1 \
     --secret-id x402/production/openbao-backup --query '{v:VersionId,s:SecretString}' --output json > "$d/secret.json"
   s() { jq -er ".s | fromjson | .$1" "$d/secret.json"; }
   jq -r .v "$d/secret.json"   # the version the drill reads, for the record
   s storage_box_ro_ssh_key > "$d/ro-key"
   s borg_key_export > "$d/borg-key"
   printf %s "$(s borg_passphrase)" > "$d/borg-passphrase"
   printf %s "$(s seal_key_hex)" > "$d/seal-key"
   printf %s "$(s recovery_key)" > "$d/recovery-key"
   [ "$(s seal_key_id)" = x402-openbao-1 ] && echo "seal key ID ok"
   [ "$(shasum -a 256 < "$d/seal-key" | cut -d' ' -f1)" = "$(s seal_key_sha256)" ] && echo "seal key hash ok"
   [ -z "$(s previous_seal_key_id)" ] && echo "no previous seal key"
   ```

   Three `ok` lines. After a seal key rotation the previous pair is set: add it to step 4's
   `seal "static"` as `previous_key_id` and `previous_key`, as on the server.

2. **The copy of the repository,** through the read-only account `u595862-sub3`, whose home is
   the repositories' directory. The box's host key is the one pinned for the write account:

   ```sh
   sed -n 's/^\[u595862-sub2\./[u595862-sub3./p' deploy/ansible/files/storage-box.known_hosts > "$d/known_hosts"
   rsync -a -e "ssh -p 23 -i $d/ro-key -o IdentitiesOnly=yes -o IdentityAgent=none -o BatchMode=yes \
     -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$d/known_hosts" \
     u595862-sub3@u595862-sub3.your-storagebox.de:openbao/ "$d/repo/"
   du -sh "$d/repo"
   ```

3. **Borg, and the secret's key in the copy.** Borg 1.2 from Ubuntu 24.04, the server's package,
   in a container. The copy's own key is removed first, so the export is what opens it:

   ```sh
   docker build -q -t x402-drill-borg - <<'EOF'
   FROM ubuntu:24.04
   RUN apt-get update && apt-get install -y --no-install-recommends borgbackup && rm -rf /var/lib/apt/lists/*
   EOF
   borg() { docker run --rm -i --network none --user "$(id -u):$(id -g)" -v "$d:/d" -e BORG_REPO=/d/repo \
     -e BORG_BASE_DIR=/d/borg -e BORG_PASSCOMMAND='cat /d/borg-passphrase' --entrypoint "${E:-borg}" x402-drill-borg "$@"; }
   borg --version   # borg 1.2.x
   E=python3 borg -c 'import configparser as c; p = c.ConfigParser(interpolation=None); p.read("/d/repo/config"); p.remove_option("repository", "key"); p.write(open("/d/repo/config", "w"))'
   borg list || echo "no key in the copy: expected"
   borg key import /d/repo /d/borg-key
   borg list
   ```

   `borg list` fails once, then lists the archives: the export and the passphrase open the
   repository.

4. **A fresh OpenBao** from `deploy/openbao`, under its own project and volume names, with the
   secret's seal key. The seal stanza and the version must be the secret's:

   ```sh
   cp -r deploy/openbao "$d/openbao"
   sed -i -e 's/^name: x402-openbao$/name: x402-openbao-drill/' \
     -e 's/name: x402-openbao-\(data\|audit\|testnet\|pubnet\)$/name: x402-drill-openbao-\1/' "$d/openbao/compose.yaml"
   grep -n 'name:' "$d/openbao/compose.yaml"
   [ "$(sed -n '/^seal "static"/,/^}/p' "$d/openbao/config.hcl")" = "$(s seal_config)" ] && echo "seal stanza ok"
   grep -q "openbao/openbao:$(s openbao_version)@" "$d/openbao/compose.yaml" && echo "version ok"
   chmod 0444 "$d/seal-key" "$d/openbao/config.hcl"   # read inside by uid 100 (step 1's umask made them 0600); the directory stays 0700
   docker volume create x402-drill-openbao-data && docker volume create x402-drill-openbao-audit
   dc() { SECRETS_DIR=$d docker compose -f "$d/openbao/compose.yaml" "$@"; }
   bao() { dc exec -T -e BAO_TOKEN openbao bao "$@"; }
   dc up -d
   sleep 5; bao status   # Initialized false
   init=$(bao operator init -recovery-shares=1 -recovery-threshold=1 -format=json </dev/null)
   export BAO_TOKEN=$(printf %s "$init" | jq -r .root_token); unset init
   ```

   The names are `x402-openbao-drill` and `x402-drill-openbao-…`, never the server's. Init's root
   token only serves the restore, which replaces it.

5. **The newest snapshot, restored:**

   ```sh
   a=$(borg list --last 1 --format '{archive}')
   echo "$a"
   borg extract --stdout "::$a" openbao.snap > "$d/openbao.snap"
   gzip -t "$d/openbao.snap" && ls -l "$d/openbao.snap"
   dc exec -T openbao sh -c 'cat > /tmp/raft.snap' < "$d/openbao.snap"
   bao operator raft snapshot restore /tmp/raft.snap
   ```

   With the right seal key under the same ID it is accepted as it is. If it answers `could not
verify hash file`, run it again with `-force` and record that it needed it; `-force` can't get
   round a wrong seal key, which leaves OpenBao sealed. The restore finishes in the background:

   ```sh
   unset BAO_TOKEN
   for i in $(seq 30); do bao status -format=json 2>/dev/null | jq -e '.sealed == false' > /dev/null && break; sleep 2; done
   bao status   # Sealed false
   ```

6. **A root token from the recovery key,** through the legacy API, as on the server (OpenBao, A
   new root token), with the key from the file:

   ```sh
   key=$(cat "$d/recovery-key")
   [ ${#key} -eq 44 ] && echo ok || echo 'bad key: stop here'
   n=$(bao read -field=otp_length sys/generate-root/attempt)
   otp=$(openssl rand -base64 48 | tr -dc A-Za-z0-9 | head -c "$n")
   nonce=$(printf %s "$otp" | bao write -field=nonce sys/generate-root/attempt otp=-)
   encoded=$(printf %s "$key" | bao write -field=encoded_token sys/generate-root/update key=- nonce="$nonce")
   export BAO_TOKEN=$(encoded=$encoded otp=$otp python3 -c 'import base64, os; e, o = os.environ["encoded"], os.environ["otp"]; print(bytes(a ^ b for a, b in zip(base64.b64decode(e + "=" * (-len(e) % 4)), o.encode())).decode())')
   unset key otp nonce encoded
   bao token lookup -format=json | jq -c .data.policies   # ["root"]
   ```

7. **An AppRole login,** testnet's, with a new secret ID issued in this copy only:

   ```sh
   rid=$(bao read -field=role_id auth/approle/role/x402-testnet/role-id </dev/null)
   sid=$(bao write -f -field=secret_id auth/approle/role/x402-testnet/secret-id </dev/null)
   printf '{"role_id":"%s","secret_id":"%s"}' "$rid" "$sid" |
     BAO_TOKEN= bao write -format=json auth/approle/login - | jq -c .auth.policies   # ["x402-testnet"]
   unset rid sid
   ```

8. **The Transit key against the chain.** The address of the restored key must be testnet's
   facilitator address (`FACILITATOR_ADDRESS_TESTNET`, the fee account), and that account's
   signer on chain:

   ```sh
   pub=$(bao read -format=json transit/keys/stellar-testnet | jq -r '.data.keys[(.data.latest_version | tostring)].public_key')
   addr=$(cd packages/signer-pool && node -e 'console.log(require("@stellar/stellar-sdk").StrKey.encodeEd25519PublicKey(Buffer.from(process.argv[1], "base64")))' "$pub")
   echo "$addr"
   curl -s "https://horizon-testnet.stellar.org/accounts/$addr" | jq -c '[.signers[] | {key, weight}]'
   ```

   The address is the one `feeAccounts` gives testnet (`infra/envs/production.json`), and Horizon
   lists it as a signer of its own account.

9. **Reads of the secret that weren't drills,** in CloudTrail's 90 days (the read-only profile is
   enough; it pages slowly, a few minutes):

   ```sh
   AWS_PROFILE=soroban-readonly aws cloudtrail lookup-events --region eu-central-1 \
     --lookup-attributes AttributeKey=EventName,AttributeValue=GetSecretValue \
     --start-time "$(date -u -d '-90 days' +%FT%TZ)" --output json |
     jq -r '.Events[] | (.CloudTrailEvent | fromjson) as $e
       | select(($e.requestParameters.secretId // "") | contains("openbao-backup"))
       | "\(.EventTime) \($e.userIdentity.arn | sub(".*/"; "")) \($e.sourceIPAddress) \($e.errorCode // "ok")"'
   ```

   Each line must be one we know: a setup or rotation step in this runbook, or a drill. One that
   isn't is the suspected key theft of ADR 0013.

10. **Removal,** also after a drill that stopped partway:

    ```sh
    unset BAO_TOKEN pub addr a
    dc down
    docker volume rm x402-drill-openbao-data x402-drill-openbao-audit x402-drill-openbao-testnet \
      x402-drill-openbao-pubnet
    shred -fu "$d"/ro-key "$d"/borg-key "$d"/borg-passphrase "$d"/seal-key "$d"/recovery-key "$d"/secret.json
    rm -rf "$d"; unset d
    docker image rm x402-drill-borg
    ```

Record the result in the task that ran it: the date, the secret's version, the archive, whether
the restore needed `-force`, the address, the login, and the CloudTrail lines.

### Testing locally

The script takes its paths from the environment, so it runs against a throwaway OpenBao and a
container standing in for the box: `X402_CREDS_DIR` (plain files instead of credentials, left in
place), `X402_OPENBAO_DIR` (a copy of `deploy/openbao` with its own volume names),
`X402_STAMPS`, `X402_KNOWN_HOSTS`, `BORG_REPO`, `BORG_REMOTE_PATH` and `BORG_BASE_DIR`. 0026's
implementation notes have the run of 2026-11-05: a snapshot, the restore of it into a second
OpenBao through a copy of the repository with its key imported from the export, and the same
Transit key after it.

## Lost access to the facilitator's accounts

The key keeps its full power on the fee account and the channels
([ADR 0015](adr/0015-hot-key-full-power.md)), so a thief can add a signer, remove ours and take
the float. This section moves the facilitator to a new key by one of two paths, which step 2 picks:

- **A, the move,** while the old key still signs: the old key moves the channel accounts, and the
  fee account's XLM when the chain allows, to the new key (task 0099). The new key keeps the
  channel accounts the thief hasn't taken.
- **B, abandon,** when the old key is gone for good: a new fee account and new channel accounts,
  and the old ones abandoned with their XLM (about 130 XLM at launch).

Shown for testnet; mainnet's names come with 0038.

**When:**

- The facilitator refuses to start with `extra-signer` from `checkChannel`, or a channel or the fee
  account has a signer, threshold or weight nobody on the team set.
- XLM left the fee account that no settlement or top-up explains (`balance-critical`, the theft
  alarm once 0127 turns it on).
- OpenBao's data is lost and a restore from a snapshot failed.

Not for a planned rotation while our key still works: that one keeps the accounts (ADR 0013, 0099;
not here yet).

**With facilitator-delegated `upto` on** (`UPTO_VERIFY`), a new fee account leaves the payments in
flight unpaid: their clients signed for the old fee account as receiver authorizer, and the
facilitator signs only for its current one (ADR 0017 decision 6 isn't built yet; 0015 slice 4
decision 9). Don't rotate the fee account for a planned reason while delegated `upto` runs. After a
theft there is no choice: the sellers of those payments ask their clients to pay again, after each
payment's deadline.

1. **Stop the facilitator** and note the time:

   ```sh
   sudo systemctl stop x402@testnet
   ```

   Tell whoever tops up the fee account to send nothing until step 7 is done: until step 6 the
   public `/supported` names the old account, and `feeAccounts` does until step 7.

2. **Decide whether this server stays.** A new key in an OpenBao that someone else can read is
   stolen the same way.

   | What happened                                                                                                                                     | Then                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
   | ------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
   | A secret ID or token seen outside the server, and OpenBao's audit log shows every signature came from the facilitator's token at its settle times | Not this section: the key wasn't used. OpenBao has no network (`network_mode: none`), so a credential can't sign from outside the server. Keep the accounts and cut off the one that leaked: testnet's secret ID or an AppRole token, [Cutting off one AppRole](#cutting-off-one-approle) with `cut=x402-testnet`, then step B1's new secret ID lines; a root token, by its accessor ([A lost shell](#openbao)); the snapshots' secret ID, the same with `cut=x402-snapshot`, then a new one with step 4 of "OpenBao snapshots → Setting it up". Then start `x402@testnet` again: step 1 stopped it, and it reads a new secret ID only at a start. |
   | A signature the facilitator didn't make, root on the server, code in the facilitator's container, or you don't know                               | The server doesn't stay: whoever signed was on the server or in the container. Stop here: a clean server, set up with "Before the first deploy", and every secret the server held rotated ([Credentials](#credentials)). Its OpenBao starts from the newest snapshot, which still holds the old key, and path A runs there ("From a clean server", at path A's end). If no snapshot holds the key, OpenBao's steps 1–6 with the two changes below, then path B from step B4.                                                                                                                                                                       |
   | OpenBao's disk, with no break-in, and the restore failed                                                                                          | The server stays. OpenBao starts over with new volumes, as its "Setting it up" says (stop `x402-openbao`, `compose down`, the two volumes removed and made again): the failed restore's Raft data makes `init` refuse, and a running OpenBao keeps the old seal key, so the next restart can't unseal. Then OpenBao's steps 1–5 make a new `stellar-testnet` at version 1, with the two changes below; skip step B1. Path B: no old key is left to move with.                                                                                                                                                                                      |

   The backup secret lives in AWS, so it outlives any server: in the last two rows it already
   exists, and two of OpenBao's steps change:

   - **Step 3 updates the backup secret, it doesn't create it.** `create-secret` fails on the
     existing `x402/production/openbao-backup`. Never delete it and create it again: its Borg
     passphrase and key export are the only copy of them off the server, and the backups need
     them. Write the new seal key,
     recovery key and seal config into it and keep its Borg and Storage Box fields, with the
     variables of step 3:

     ```sh
     id=x402/production/openbao-backup
     cur=$(aws secretsmanager get-secret-value --region eu-central-1 --secret-id $id --query SecretString --output text)
     new=$(printf %s "$cur" | seal_key=$seal_key recovery_key=$(printf %s "$init" | jq -r '.recovery_keys_b64[0]') \
       sha=$(printf %s "$seal_key" | shasum -a 256 | cut -d' ' -f1) \
       seal_config=$(sed -n '/^seal "static"/,/^}/p' deploy/openbao/config.hcl) \
       jq -c '.seal_key_hex = env.seal_key | .seal_key_sha256 = env.sha | .recovery_key = env.recovery_key
         | .seal_config = env.seal_config | .updated = (now | todate)')
     printf %s "$new" | aws secretsmanager put-secret-value --region eu-central-1 --secret-id $id \
       --secret-string file:///dev/stdin --query VersionId --output text
     ```

   - **Then the snapshots' AppRole again:** "OpenBao snapshots → Setting it up", step 4. The old
     one went with the old storage, so every nightly snapshot fails until it runs.

### Cutting off one AppRole

Paths A and B use this, and so does step 2's first row. One OpenBao holds every network's AppRole,
so only the named role is cut off: `sys/leases/revoke-prefix/auth/approle/login` would revoke
mainnet's token too, and a facilitator keeps a refused token until 5 minutes before it expires, so
mainnet's settlements would fail for up to 55 minutes (0099 decision 52).

In a root shell with a root token and its `bao()` ([A new root token](#openbao)), one block per
paste. `cut` is the role, which is also the name of its policy:

```sh
cut=x402-testnet
```

`tokens_of ROLE` prints the accessors of the tokens that hold the role's policy. It fails when it
couldn't read one, so an empty answer can be trusted:

```sh
tokens_of() {
  local all a bad=0
  all=$(bao list -format=json auth/token/accessors </dev/null |
    python3 -c 'import json, sys; print(" ".join(json.load(sys.stdin)))') || return 1
  [ -n "$all" ] || return 1   # the root token's own is always there
  for a in $all; do
    bao write -format=json auth/token/lookup-accessor accessor=$a </dev/null |
      policy=$1 python3 -c 'import json, os, sys; d = json.load(sys.stdin)["data"]; os.environ["policy"] in d["policies"] and print(d["accessor"])' ||
      { echo "not read: $a" >&2; bad=1; }
  done
  return $bad
}
```

The secret IDs first, so nobody logs in again between the two loops:

```sh
ids=$(bao list -format=json auth/approle/role/$cut/secret-id </dev/null |
  python3 -c 'import json, sys; print(" ".join(json.load(sys.stdin)))') && echo "ids: $ids"
for a in $ids; do
  bao write auth/approle/role/$cut/secret-id-accessor/destroy secret_id_accessor=$a </dev/null && echo "destroyed $a"
done
```

Then the tokens it issued:

```sh
for a in $(tokens_of $cut); do
  bao write auth/token/revoke-accessor accessor=$a </dev/null >/dev/null && echo "revoked $a"
done
```

The check. The first line must list no secret ID, and the second must print `no token left`:

```sh
bao list auth/approle/role/$cut/secret-id </dev/null
left=$(tokens_of $cut) && [ -z "$left" ] && echo "no token left" || echo "not done: $left"
```

`not read` is most likely a token that expired between the list and its lookup: run the block again.

### A: the move

The old key moves what is still ours to a new key in one transaction, or two when the fee account
is drained or gone (task 0099, `move-key`): the new key's account, every channel account the old
key still alone signs for, and the old fee account's XLM when the chain allows the merge. A channel
account the thief already took is reported as lost and replaced (A7). In a root shell on the
server, one command per paste, as in OpenBao's step 4; the clock runs from step 1. Shown for the
first move (`stellar-testnet` → `stellar-testnet-2`); a second one takes the next number.

The theft alarm fires on the move: the old fee account's XLM leaves it (decision 4 of 0099). Expect
it, and read its history in A10.

Durations come from the testnet rehearsal (0099), per step and in all, intact and fallback:
_(rehearsal: not run yet)_.

A1. **A root token** on this server: [A new root token](#openbao), in a root shell that stays open
to A9. The facilitator's AppRole secret may be what leaked, so the move never uses it.

```sh
n=testnet
NEW=stellar-$n-2
role=x402-${NEW#stellar-}
cut=x402-$n   # the old key's AppRole; on the second move x402-$n-2
```

A2. **Cut off the old key's AppRole:** [Cutting off one AppRole](#cutting-off-one-approle), with
A1's `cut`, so a leaked secret ID or token signs nothing more. It gets no new secret ID: the
facilitator moves to the new key's AppRole in A6. Mainnet's token must survive it. Before:

```sh
before=$(tokens_of x402-pubnet) && echo "mainnet: ${before:-no token now}"
```

(`tokens_of` comes from that section: paste its block first.) And after:

```sh
after=$(tokens_of x402-pubnet) && [ "$after" = "$before" ] && echo "mainnet untouched" || echo "changed: $after"
```

A mainnet token lives an hour, so `changed` can also be one that expired or a new login: the audit
log shows which. `/health` can't tell, since its `signer` is only the latest signature's outcome.

A3. **The new key,** under its own name (decision 3 of 0099), so the old AppRole's policy can't
sign with it:

```sh
bao write -f transit/keys/$NEW type=ed25519 exportable=false allow_plaintext_backup=false </dev/null
```

A4. **The dry run.** The CLI runs in a one-off container of the facilitator's image, where the
socket and the network's env are; the root token goes in on stdin, never as an argument or in
the environment. It loads the accounts, picks the mode and prints the plan; it signs nothing.

```sh
printf %s "$BAO_TOKEN" | /usr/local/libexec/x402/x402-compose $n run --rm --no-deps -T \
  facilitator node dist/move-key.js --new-key $NEW
```

Read: the new key's address (it goes into `.env` in A8), the mode, the channel accounts to move
and the lost ones, whether the merge is planned and why not, and the fee. `intact`: the old fee
account pays for one transaction. `fallback`: it is drained, gone, or no longer the old key's
alone, and the outside wallet creates the new account first (A5). Lost channel accounts are
replaced in A7.

_Not yet checked: whether `compose run` finds its secret files with `x402@` stopped
(`/run/x402/testnet`); the rehearsal settles it._

A5. **The move:** the same line with `--send`.

```sh
printf %s "$BAO_TOKEN" | /usr/local/libexec/x402/x402-compose $n run --rm --no-deps -T \
  facilitator node dist/move-key.js --new-key $NEW --send
```

In `fallback` mode it first prints the new address and 100 XLM, and waits: send them from the
outside wallet (the one that tops up the float), in that wallet's own app, so its secret never
reaches this server. It reads the chain about every 5 seconds and goes on once the account
exists; Ctrl-C there is safe, since nothing is signed yet.

It prints the transaction's hash before it sends, then the result and the check after: each
moved channel account passes `checkChannel` for the new key, the old fee account is gone and
the new one has only the new key. When it says the transaction may have reached the network,
or that it can't tell, look the hash up before anything else: **don't run it again blindly.** A
failed check after a move that landed says so, and the move isn't run again either.

A6. **The new key's policy and AppRole,** whose role ID and secret ID replace the facilitator's
credentials under the same file names, so nothing in `deploy/` changes. Paste the `s=` line
and its continuation lines as one, as in path B's step B1.

```sh
printf 'path "transit/sign/%s" {\n  capabilities = ["update"]\n}\n' $NEW | bao policy write $role -
bao write auth/approle/role/$role token_policies=$role token_no_default_policy=true \
  token_ttl=1h token_max_ttl=1h secret_id_ttl=0 </dev/null
r=$(bao read -field=role_id auth/approle/role/$role/role-id </dev/null) && [ -n "$r" ] &&
  printf %s "$r" | systemd-creds encrypt --with-key=host --name=approle-role-id.$n - \
    /srv/x402/$n/creds/approle-role-id.$n.cred
s=$(bao write -f -field=secret_id auth/approle/role/$role/secret-id </dev/null) && [ -n "$s" ] &&
  printf %s "$s" | systemd-creds encrypt --with-key=host --name=approle-secret-id.$n - \
    /srv/x402/$n/creds/approle-secret-id.$n.cred
[ -n "$r" ] && [ "$(systemd-creds decrypt --name=approle-role-id.$n \
  /srv/x402/$n/creds/approle-role-id.$n.cred -)" = "$r" ] && echo "role ok" || echo 'role bad: stop here'
[ -n "$s" ] && [ "$(systemd-creds decrypt --name=approle-secret-id.$n \
  /srv/x402/$n/creds/approle-secret-id.$n.cred -)" = "$s" ] && echo "credential ok" || echo 'credential bad: stop here'
unset r s
```

A7. **Lost channel accounts replaced,** only if A4 or A5 listed any: new ones for the new key's
address with `create-channels.ts`, as in OpenBao's step 6, funded by the outside wallet. The
old key isn't needed for them. Their addresses join `CHANNELS_TESTNET` in A8.

A8. **`.env`:** path B's step B3, with `OPENBAO_KEY_TESTNET=$NEW`, `OPENBAO_KEY_VERSION_TESTNET=1`,
the new address from A4, and `CHANNELS_TESTNET` without the lost channel accounts and with
A7's.

A9. **Start it, check the signer and settle once:** path B's step B4. Then `bao token revoke -self;
unset BAO_TOKEN`, and leave the root shell. The clock stops at the first settlement.

A10. **The alarms on the new fee account:** path B's step B5. The theft alarm fired on the move;
its history must show no other drop from the old fee account than the move's. Another one is
what the thief took: record it in the weekly review.

**From a clean server** (step 2's second row; 0099 decision 50). The old key and the new one must
be in one OpenBao, and the new one must never be in an OpenBao the thief can read. So the clean
server's OpenBao starts from the newest snapshot, which holds the old key: its seal key and
recovery key from the backup secret, the snapshot restored with `-force`, as in
[The restore drill](#the-restore-drill)'s steps 4–6, on the clean server instead of the admin's
machine. Then path A from A1, with one step in A2's place, before anything but OpenBao starts:
every AppRole is cut off, not only the old key's, since mainnet's and the snapshots' credentials
were on the server that was broken into (0099 decision 53).

```sh
roles=$(bao list -format=json auth/approle/role </dev/null |
  python3 -c 'import json, sys; print(" ".join(json.load(sys.stdin)))') && echo "roles: $roles"
for r in $roles; do
  for a in $(bao list -format=json auth/approle/role/$r/secret-id </dev/null |
    python3 -c 'import json, sys; print(" ".join(json.load(sys.stdin)))'); do
    bao write auth/approle/role/$r/secret-id-accessor/destroy secret_id_accessor=$a </dev/null && echo "$r: destroyed $a"
  done
done
unset r
bao write -f sys/leases/revoke-prefix/auth/approle/login </dev/null
for r in $roles; do echo "$r:"; bao list auth/approle/role/$r/secret-id </dev/null; done   # no secret ID under any
```

Leave `x402@pubnet` stopped until its new credentials below. Once A9's first settlement works, and
before its `revoke -self`, the old key goes from this OpenBao, so the next snapshot no longer holds
it:

```sh
bao write transit/keys/stellar-$n/config deletion_allowed=true </dev/null
bao delete transit/keys/stellar-$n </dev/null
```

Then, in the same shell and only now, since it changes `n`, new credentials for mainnet's AppRole:
`n=pubnet` and the two `v=` lines of OpenBao's step 4, each `bao` with `</dev/null`. Its key, policy
and role came back with the snapshot. The snapshots' AppRole gets its own with step 4 of
"OpenBao snapshots → Setting it up". Then A9's `revoke -self`, and `x402@pubnet` can start.

The move waits for the clean server, so the thief has longer: fallback mode and A7 bound the loss.
_Not rehearsed:_ the testnet rehearsal runs path A on the server that stays (0099 decision 36).

### B: abandon

The old key's accounts are left to the thief; everything is made new. Steps B1-B5:

B1. **A new version of the key, and new credentials.** In a root shell with a root token ([A new
root token](#openbao)), one command per paste, each with its indented continuation lines, as
in OpenBao's step 4. The key keeps its name, so
the AppRole's policy (`transit/sign/stellar-testnet`) still fits and nothing in the repo
changes. `min_encryption_version` stops anyone signing with an older version; then the
AppRole is cut off, and a new secret ID goes into the facilitator's credential.

```sh
sudo -i
cd /srv/x402/openbao
read -rs BAO_TOKEN && export BAO_TOKEN   # paste the root token, Enter
bao() { docker compose exec -T -e BAO_TOKEN openbao bao "$@"; }
n=testnet
bao write -f transit/keys/stellar-$n/rotate </dev/null >/dev/null
v=$(bao read -field=latest_version transit/keys/stellar-$n </dev/null) && echo "version $v"
bao write transit/keys/stellar-$n/config min_encryption_version=$v </dev/null >/dev/null
```

[Cutting off one AppRole](#cutting-off-one-approle), in this shell, with `cut=x402-$n`. Then:

```sh
s=$(bao write -f -field=secret_id auth/approle/role/x402-$n/secret-id </dev/null) && [ -n "$s" ] &&
  printf %s "$s" | systemd-creds encrypt --with-key=host --name=approle-secret-id.$n - \
    /srv/x402/$n/creds/approle-secret-id.$n.cred
[ -n "$s" ] && [ "$(systemd-creds decrypt --name=approle-secret-id.$n \
  /srv/x402/$n/creds/approle-secret-id.$n.cred -)" = "$s" ] && echo "credential ok" || echo 'credential bad: stop here'
unset s
bao read -format=json transit/keys/stellar-$n </dev/null   # .data.keys["<v>"].public_key
bao token revoke -self; unset BAO_TOKEN
```

Paste the `s=` line and its two continuation lines as one: they take the secret ID and write
the credential in one command, and `[ -n "$s" ]` stops an empty one. The check after it
compares the credential with `$s`, so it must print `credential ok`; a byte count alone would
pass on the old file, whose destroyed secret ID is 36 bytes too. Run each line once: in the
2026-11-26 drill an encrypt line most likely ran a second time after `unset s`, the
credential held nothing, and `x402@` failed at its start (step B4). A line that wraps in the
terminal can also reach the shell cut, which is why the loops are on several lines.

The address comes from that public key with OpenBao's step 4 `node -e` line. Note `v`: it goes
into `.env` in step B3.

B2. **A new fee account and new channels** for that address: OpenBao's step 6. On testnet Friendbot
funds the fee account with 10,000 XLM; mainnet's float comes from the company's exchange account
([Topping up the fee account](#topping-up-the-fee-account)).

B3. **The four values in `.env`**, written whole, with the version from step B1. They go to
`.env.new` first, are read back, and only then replace `.env`: a write straight to `.env` that
stops half way (a placeholder the shell refuses, Ctrl-C) leaves it empty, and every start of
`x402@` then stops at interpolation. It writes the four values only: add back by hand any
comment line the old file had. Each block is its own paste:

```sh
printf 'OPENBAO_KEY_TESTNET=%s\nOPENBAO_KEY_VERSION_TESTNET=%s\nFACILITATOR_ADDRESS_TESTNET=%s\nCHANNELS_TESTNET=%s\n' \
  stellar-testnet VERSION ADDRESS CHANNELS |
  ssh SERVER 'sudo install -o x402 -g x402 -m 0644 /dev/stdin /srv/x402/testnet/.env.new'
ssh SERVER 'sudo cat -A /srv/x402/testnet/.env.new'
```

`cat -A` ends every line in `$` and shows nothing else. Only then, the move, which keeps the
old file as `.env.old` and refuses a `.env.new` without its channels; the Compose check shows
the four values as Compose reads them:

```sh
ssh SERVER 'cd /srv/x402/testnet && sudo grep -q "^CHANNELS_TESTNET=G" .env.new && sudo cp -p .env .env.old && sudo mv .env.new .env && sudo /usr/local/libexec/x402/x402-compose testnet config facilitator | grep -E "OPENBAO_KEY|FACILITATOR_ADDRESS|CHANNELS" | cut -c1-90'
```

B4. **Start it, and check the signer.** A well-formed version, or an address the channels accept,
doesn't stop the start, even when it's wrong: the
facilitator runs, `/health` says `signer: failed`, the log has `signer_failed` with its reason
(`address_mismatch` for a wrong address, `error` for a version below `min_encryption_version`,
which OpenBao answers with a 500, `denied` for a credential), and every settle fails until it
is fixed.

```sh
sudo systemctl start x402@testnet
sudo /usr/local/libexec/x402/x402-compose testnet exec -T facilitator \
  node -e "fetch('http://'+process.env.LISTEN_HOST+':4021/health').then((r) => r.text()).then(console.log)"
curl -s https://x402-facilitator.sorobanscan.com/supported   # signers: the new address
```

`ready`, `listed` and `signer: "ok"`, and one paid request settles.

Three mistakes stop the start instead, before `/health` exists, so the check above has nothing
to talk to: a malformed version (`VERSION`, `v2`, `0`) fails the config check, an address
that isn't the channels' signer fails `checkChannels` with `facilitator-not-signer`, and an
empty secret ID credential (step B1) fails with `OPENBAO_SECRET_ID_FILE is empty`. `x402@`
restarts until systemd gives up (5 starts in 5 minutes). The journal has only systemd's
`status=1/FAILURE`; the reason (`startup_failed`, `facilitator-not-signer`) is in the
facilitator's own log, as in [The watchdog](#the-watchdog):
`sudo tail -n 20 /var/log/x402/testnet/facilitator.log`. Fix `.env`, then
`sudo systemctl reset-failed x402@testnet` and start it again. An empty credential needs
no change to `.env`: a new root token, the `cut`, `ids=` and `for` lines of
"Cutting off one AppRole" (they destroy the secret ID step B1 made), step B1's `s=` line and the check after it, then `reset-failed` and the
start. In the drill that took 4 minutes.

B5. **The alarms on the new fee account:** a pull request that changes `feeAccounts` in
`infra/envs/production.json`, then in `infra/` both stacks that hold the address:
`make diff-production-watch` and `make deploy-production-watch` (what Watch reads), then
`make diff-production-alarms` and `make deploy-production-alarms` (the text of `balance-low`
and `balance-critical`, "Top up <account>"). Until both run, those alarms read the old account
and fire as it drains, and their text tells whoever is on call to top up the abandoned account
the thief holds: don't. The facilitator doesn't wait for this.

### After either path

- An OpenBao snapshot now, so the new key version is off the server before the nightly run:
  `sudo systemctl start x402-openbao-snapshot.service`, checked as in
  [OpenBao snapshots](#openbao-snapshots). It replaces that day's earlier archive, since
  `prune --keep-daily 14` keeps the last of each day.
- The old addresses stay under the old key for good. Nothing may trust them: no contract may take a
  channel address as an authority, and `upto`'s receiver authorizer is always the current key
  (ADR 0015).
- Open `upto` authorizations bound to the old address can't be revoked; they expire within their
  window (threat model, "A stolen key charges open `upto` authorizations").
- Record the time, the steps' durations, and on path B the abandoned addresses and the XLM left
  behind, in the weekly review.

## Topping up the fee account

`balance-low` (below 25 XLM, about 5 days of settlements) and `balance-critical` (below 10 XLM,
about a day) name the network and the fee account, from `infra/envs/production.json`'s
`feeAccounts` (0027). At 5 XLM 0024's floor stops settlement. Top-ups are by hand, never from a key
on the server (ADR 0013).

**Testnet.** Friendbot only creates accounts, so a one-off account it funds with 10,000 XLM is
merged into the fee account, which moves its whole balance and deletes it. From
`packages/signer-pool` on the admin's machine, with the address from the alarm:

```sh
export TOPUP_SECRET=$(node -e 'console.log(require("@stellar/stellar-sdk").Keypair.random().secret())')
topup=$(node -e 'console.log(require("@stellar/stellar-sdk").Keypair.fromSecret(process.env.TOPUP_SECRET).publicKey())')
curl -sf "https://friendbot.stellar.org?addr=$topup" >/dev/null && echo funded
node -e '
const s = require("@stellar/stellar-sdk");
const kp = s.Keypair.fromSecret(process.env.TOPUP_SECRET);
const horizon = new s.Horizon.Server("https://horizon-testnet.stellar.org");
horizon.loadAccount(kp.publicKey()).then((a) => {
  const tx = new s.TransactionBuilder(a, { fee: s.BASE_FEE, networkPassphrase: s.Networks.TESTNET })
    .addOperation(s.Operation.accountMerge({ destination: process.argv[1] }))
    .setTimeout(60)
    .build();
  tx.sign(kp);
  return horizon.submitTransaction(tx);
}).then((r) => console.log("merged", r.hash));
' ADDRESS
unset TOPUP_SECRET topup
```

The merge reaches the fee account as `account_credited` alone, which `account-effects` lets
through, and the balance alarm reads OK at the off-server check's next run. Tried on 2026-11-05
between two one-off accounts: 9,999.99999 XLM arrived. If the fee account is gone, after
testnet's reset, Friendbot creates it again (OpenBao, step 6).

**Mainnet.** XLM sent by hand from the company's exchange account, or from a wallet. The team
lead makes it. The alarm names the address; if the team lead hasn't answered it, send it to them.
When they are away, anyone on the team who can send XLM does it.

**Lookalike addresses.** Someone sends 0.0001 XLM from an address that shares the first and the
last four characters with ours, seconds after each of our accounts is created. This happened to
the fee account and to the channels created so far. Their senders also land in the history of whoever funded
them. A copy from a wallet's or an exchange's history, or from "recent recipients", may be the
lookalike, and XLM sent there is gone. So the address in the send form always comes from step 1,
and is compared with it in full, every character.

1. The address, read from two places. Go on only if the first line prints `true` and the other two
   print the same address:

   ```sh
   curl -s https://x402-facilitator.sorobanscan.com/health | jq '.networks["stellar:pubnet"].ready'
   curl -s https://x402-facilitator.sorobanscan.com/supported | jq -r '.signers["stellar:pubnet"][]'
   jq -r '.feeAccounts["stellar:pubnet"]' infra/envs/production.json   # in the repo, on develop
   ```

   Anything but `true`: send nothing. Mainnet's facilitator is down, and `/supported` then gives
   its last answer (The router). After a key theft it is stopped on purpose, and both places still
   name the account the thief holds.

   If they differ, send nothing: after a key theft `.env` names the new account before
   `feeAccounts` does, and the alarm then names the account the thief holds (Lost access to the
   facilitator's accounts, step 7). Ask whoever runs that procedure which address is live.

2. The balance now, with that address for ADDRESS:

   ```sh
   curl -s https://horizon.stellar.org/accounts/ADDRESS |
     jq -r '.balances[] | select(.asset_type == "native").balance'
   ```

3. Paste step 1's address into the send form, then compare the form's address with step 1's,
   every character. Send 1 XLM, on the Stellar network, with no memo: the account is ours alone.
   An exchange may have a higher withdrawal minimum; then send that.
4. Wait until step 2's command prints the old balance plus what you sent. Only then send the
   rest the same way, step 3's comparison included: up to 100 XLM in all, the float ADR 0013
   sets.

Nothing restarts: the facilitator reads the balance by itself, and the balance alarms read OK at the
off-server check's next run.

## Extending the UptoProxy's TTL

`upto-proxy-ttl` fires when the network's UptoProxy has under 28 days before its instance or its
code is archived (task 0109). Settlements extend it only below 30 days, and only by about an hour
each, so a proxy without one `upto` payment an hour runs out about 180 days after its last
extension. An archived proxy makes every `upto` settlement pay for a restore first, over the fee
ceiling, so `upto` stops on that network until someone extends it; `exact` goes on. Its rent is paid
by hand, about twice a year: no keeper in the facilitator (task 0176).

Any funded account can pay it, not only the deployer's. `deploy/scripts/deploy-contract.sh` is not
the way: it extends the contract its own key and build would deploy, which may be another one
(#337). From any machine with `stellar` (stellar-cli), on testnet:

```sh
network=testnet
id=CDPHI4JYNSWNAQFXUAZAWTBUBYLZZRWFU6F6EJIHLSTAL6MJWXOVEA2X   # UPTO_PROXY in apps/facilitator/src/settlement/verify-upto.ts
stellar keys generate rent-payer --network "$network"   # or any funded identity you have
stellar keys fund rent-payer --network "$network"       # Friendbot, testnet only
stellar contract fetch --id "$id" --network "$network" --out-file proxy.wasm
# The highest TTL an entry can have is max_entry_ttl - 1 ledgers.
max=$(stellar network settings --network "$network" | grep -o '"max_entry_ttl":[0-9]*' | cut -d: -f2)
: "${max:?could not read max_entry_ttl}"
for target in "--id $id" "--wasm proxy.wasm"; do
  stellar contract extend $target --ledgers-to-extend $((max - 1)) --ttl-ledger-only \
    --source rent-payer --network "$network" --quiet
done
```

Each `extend` prints the ledger its entry now lives until: both about `max` ledgers past the latest
one. The facilitator reads the TTL every hour, so the alarm reads OK within about two hours. On
mainnet, put `mainnet` for `network`, the mainnet proxy's ID from `UPTO_PROXY`, and a funded
account of your own for `--source`; its rent costs XLM.

Tried on 2026-12-21 with stellar-cli 30.1.0, from a fresh Friendbot account that never deployed
anything: the instance went from ledger 8,820,871 to 9,477,906, the code to 9,477,907, and the
facilitator's `upto_proxy_ttl_ledgers` read 3,110,389, 180 days
(`apps/facilitator/test/live/upto-proxy-ttl.ts`).

## The link verifier's TTL

A contract (`C…`) payTo links through the link verifier (`contracts/link-verifier`, ADR 0018,
task 0015 slice 5 PR 2). The facilitator only simulates it, so no transaction renews its TTL: a
deploy extends it to the network's maximum, about 180 days, and then it has to be renewed by hand.
Since Protocol 23 a simulation restores archived entries itself, so an archived verifier still
proves, but the RPC may fall back to asking for a restore by hand, and then every contract payTo's
proof answers 503 `link_verifier_unavailable` (as it does when the verifier isn't on the ledger at
all); `G…` payTos aren't affected. Renewing on time avoids both.

The facilitator reads it at start and daily: `link_verifier_ttl_low` (warn) in its log under 30
days left, and the `link_verifier_ttl_ledgers` gauge (its alarm is task 0202). Renew it then.

**Renew it by its ID,** never by rerunning `deploy/scripts/deploy-contract.sh`: the script's ID
comes from the deployer key and a fresh build, so another key, or a stellar-cli version that builds
different wasm (task 0203), deploys and extends a second verifier and leaves this one to expire
(Stan, #337; task 0109). The ID in use, and its code's hash, are
`LINK_VERIFIER` and its comment in `apps/facilitator/src/links/c-proof.ts`, or the deployment's
`LINK_VERIFIER_CONTRACT_ID`. Any funded
account can pay; on testnet, `x402-testnet-deployer` on the admin's machine:

```sh
# READ-ONLY: the testnet verifier and its code's hash, from c-proof.ts
id=CCTPOX43ALIV77AGQ2DXKN5BU4YID6HJVAQRCO7O3UPYF3QM6U42U4AQ
hash=ee427e7da16e1382d09fd98633cf4706336941c08c79d5c1cbd02bd1f39a0894
# READ-ONLY (testnet): the network's maximum TTL
max=$(stellar network settings --network testnet | grep -o '"max_entry_ttl":[0-9]*' | cut -d: -f2)
# WRITE (testnet): extends the instance, then the code
stellar contract extend --id "$id" --ledgers-to-extend $((max - 1)) --ttl-ledger-only \
  --source x402-testnet-deployer --network testnet
stellar contract extend --wasm-hash "$hash" --ledgers-to-extend $((max - 1)) --ttl-ledger-only \
  --source x402-testnet-deployer --network testnet
```

Each `extend` prints the ledger it now lives until. An archived instance or code needs
`stellar contract restore` with the same arguments first. Not run yet; task 0202's drill runs it.

**Mainnet.** No verifier is deployed yet (task 0038). Its renewal is paid from the outside wallet
that tops up the float, never from a key on the server (ADR 0013).

## After a testnet reset

SDF resets testnet a few times a year, announced at least two weeks ahead
(<https://developers.stellar.org/docs/networks>): every account, trustline and contract is gone, our database and the catalog's listings are not. Two
things then stop a payment, in this order.

**The facilitator's own accounts.** The fee account and its channels are gone:
[watch-errors](monitoring.md#watch-errors) fires with `Account not found`. Friendbot creates the
fee account again and `create-channels.ts` its channels ([OpenBao](#openbao), step 6, with the
same address); `deploy/scripts/deploy-contract.sh` returns our contracts under the same IDs, as
long as the deployer key and the stellar-cli build are the same (task 0203). Check that the link
verifier it prints is `LINK_VERIFIER` in `apps/facilitator/src/links/c-proof.ts`: until a release
names a new one, contract payTos get 503 `link_verifier_unavailable`. To bridge the gap, set
`LINK_VERIFIER_CONTRACT_ID` to the printed ID in `/srv/x402/testnet/.env` (its line alone, as
[channel-quarantined](monitoring.md#channel-quarantined) edits `CHANNELS_TESTNET`) and restart
`x402@testnet`; remove the line once the release is out. The
whole drill, as one tested procedure, is still to be written (Not here yet, below).

**The catalog's seller.** The MCP CLI's README promises its reader a seller in the testnet
catalog, SorobanScan (task 0042). Its 402 and its listings survive a
reset, its `payTo` account and USDC trustline do not, so every payment fails
(`payto_trustline_missing` in the CLI) and [sellers](monitoring.md#sellers) fires within 15
minutes, its log saying `the payTo account does not exist`. The account's key is in AWS Secrets
Manager; the account comes back under the same address, so nothing is redeployed or listed again.

1. Wait until USDC's issuer is back on testnet (Circle recreates it; the script says so when it
   isn't) and the facilitator's fee account and channels are back (above); not until it settles,
   which needs this step. Then USDC's contract,
   `CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA` (`uptime.sellers.asset.contract`):
   the reset removes it too, and the issuer's return doesn't bring it back. While it is missing,
   every payment fails, whatever the accounts hold; the probe stops at the first step that fails,
   so it logs `contract: USDC's contract … does not exist` only once step 2 brought the account
   back. If Circle hasn't deployed it again, anyone can: the address follows from the asset, not
   from who deploys it. It takes stellar-cli (25.2+, as for contract builds) and a funded testnet
   identity. Use one of its own, not `deploy-contract.sh`'s `x402-testnet-deployer`: our
   contracts' IDs depend on that key, and making it here on a machine without it would later
   deploy them under other IDs. The first line makes the identity, the second funds it again
   after a reset (Friendbot refuses an account that exists, which is harmless).

   ```sh
   stellar keys address x402-sac-deployer || stellar keys generate x402-sac-deployer --network testnet
   stellar keys fund x402-sac-deployer --network testnet
   stellar contract asset deploy --asset USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5 \
     --source x402-sac-deployer --network testnet
   ```

   It prints the address above; a contract that already exists fails the call and changes nothing.

2. Pipe the seller's key from Secrets Manager into the script, naming the `payTo` it must
   be. The key is never an argument and never lands on disk; another account's key is refused
   before any request. Run from the repo's root after `pnpm install`:

   ```sh
   restore() (  # <secret id> <payTo>; a subshell, so pipefail ends with it
     set -o pipefail
     aws secretsmanager get-secret-value --secret-id "$1" --query SecretString --output text \
       --profile stellar --region eu-central-1 | node deploy/scripts/restore-pay-to.mjs "$2"
   )
   restore soroban/testnet/x402/pay-to GAE63ENKLHRYHJP4V3PYYSPIAKW7DLZ3JOYGS6TQSSJGDH5MGQFVZFVC
   ```

   It prints what it did and ends with `ready`: Friendbot when the account was gone,
   `changeTrust` when the trustline was. A rerun does nothing. `nothing came on stdin` means
   `aws` failed (an expired sign-in, another profile): its own error is the line above. A trustline the issuer deauthorized
   is not a reset: the script says so and exits 1, and only the issuer can fix it. The address is in
   `uptime.sellers.targets` in `infra/envs/production.json`.

3. Check: the probe's next run logs `"ok":true`
   ([The sellers probe](monitoring.md#the-sellers-probe), with a run by hand), and the alarm
   returns to OK. Then pay one route for real, as a reader would: the MCP CLI's
   `call_paid_http` on `https://api-testnet.sorobanscan.com/x402/v1/contracts/CDPHI4JYNSWNAQFXUAZAWTBUBYLZZRWFU6F6EJIHLSTAL6MJWXOVEA2X/interface`, with a
   buyer that has testnet USDC again (<https://faucet.circle.com>, after its own trustline). The
   route sells UptoProxy's interface, so first `deploy-contract.sh` has to return that contract
   (above) and the explorer has to index it.

The script was last run on 2026-12-01 against a fresh testnet account
(`deploy/test/live/restore-pay-to.ts`), not yet against a real reset. If a seller's key is lost,
its owners pick a new account and change the service's `payTo`: then the listing and
`uptime.sellers` change too ([sellers](monitoring.md#sellers), step 4).

## Account plans

Each API key holder's account has a plan on each network: payments a calendar month and a fee budget
per 24 h (task 0107). An account without a plan is on `free`, and every free account shares
`free`'s budget. The plans, the limits and what each refusal means are in the
[facilitator README](../apps/facilitator/README.md), "Accounts and plans". A seller who needs
more writes to us; until charging past the quota exists (0108), the operator raises its plan by
hand.

**Granting a plan.**

1. **Check that `global` holds it.** `SPEND_GLOBAL_STROOPS` must be at least `SPEND_FREE_STROOPS`
   plus the fee budget of every account on a raised plan, this one included: then no account,
   attacked or with a leaked key, takes more than its own day's budget from the others, and
   `global` never fills. `keys plans` (below) lists the raised accounts. At the defaults `global`
   (500,000,000) less `free` (250,000,000) leaves 250,000,000: ten `basic` accounts at 25,000,000,
   or two `pro` at 100,000,000 and two `basic`. The facilitator checks only that `free` is at most
   `global`; this sum is yours.
2. **No room: raise `global`, and the float first.** `global` stays at most the float less its
   25 XLM alarm (0024's rule, ADR 0007), so one window can't take the fee account to the alarm: a
   `global` of 60 XLM needs a float of at least 85 XLM. Top up (Topping up the fee account), then
   set `SPEND_GLOBAL_STROOPS` and restart the facilitator, which drains, so plan it like a deploy.
   No compose file passes the variable yet: see "Changing the plans themselves" below.
3. **Set the plan**, with why, in the facilitator's container of the account's network, so the
   command reads that service's database and its own `ACCOUNT_PLANS`, and refuses a plan the
   service doesn't have. Pass your login: `$USER` is unset under `docker exec`, and the row would
   record `operator:unknown` as who set it.

   ```sh
   sudo /usr/local/libexec/x402/x402-compose testnet exec -T -e USER="$USER" facilitator \
     node dist/keys.js plan discord:412345678901234567 basic asked on Discord
   sudo /usr/local/libexec/x402/x402-compose testnet exec -T facilitator node dist/keys.js plans
   ```

   It prints the row it wrote: owner, plan, when, by whom and the note. The plan holds from the
   account's next settlement, with nothing restarted, and its month's count is kept. Lowering a
   plan is the same command. An account's plan is one for both networks (0196); until they
   share a registry, set it on each. The hub's tab reads testnet's database until then.

   `warning: no API key was ever issued to <owner>` after the row means the plan is set on an
   owner that never held a key (a revoked key counts as one). A plan before the first key is fine;
   a typo in the id is not: the seller you meant keeps the plan it had, and whoever holds the
   mistyped account gets the new one once they sign in. No command removes a plan's row, so set
   the typo back with `keys plan <the mistyped owner> free`, which prints the same warning, as it
   is still an owner without a key; then set the right one. `keys list` shows every owner that
   had a key.

**Changing the plans themselves** is `ACCOUNT_PLANS`, in the facilitator's environment and the
portal's, with the same text in both: the facilitator counts by it and the portal shows the hub
the quota from it. Each takes it at its start. Today neither `deploy/testnet/compose.yaml` nor
`portal.compose.yaml` passes it, nor `SPEND_FREE_STROOPS` or `SPEND_GLOBAL_STROOPS`: each lists
its variables by name, so both services run on the defaults built into their images, which are
the same. Until 0171 a change is a pull request that adds the variable to both files with the
same value, deployed together. 0171 takes them from the server's `.env` through `${…}`, as
`FACILITATOR_ADDRESS` is today, so a change needs no pull request. Before removing a plan, move its accounts to another one: a row naming a plan the config
lacks counts as `free`, and its settlements log `account_plan_unknown`, at most once in 15
minutes for each account and plan name. The portal logs
nothing for such a row and shows the hub the `free` quota.

**Which accounts reach a limit.** Each refusal by a budget logs `spend_limit_reached` with the
budget's `scope`, an account's as `account:<owner>`, and `limit`: `count` for its monthly quota,
`stroops` for a fee budget. In Logs Insights on `/x402/production/app`:

```
filter event = "spend_limit_reached"
| stats count() as refusals by scope, `limit`
| sort refusals desc
| limit 50
```

An account refused with `stroops` many times a day is paying more than usual per settlement,
which a buyer's wallet can cause (threat model, "A buyer uses up a seller's quota"). `free` among
the scopes, beside many free accounts each at its own fee budget, looks like the free tier used up
by many accounts (threat model, "Shared budget exhaustion by Sybil self-payments"); the
`budget-nearing` alarm fires for `free` before that.

**The float on pubnet** is not decided yet: ADR 0013's 100 XLM, its alarm at 25 XLM and `global`
at 50 XLM are the starting figures. A typical pubnet settlement is charged 12,203 stroops, so
100 XLM is about 82,000 of them. Under a sustained attack on `free`, which costs up to 25 XLM a
day, the float falls to its alarm in about 3 days; every raised plan's budget that `global` must
hold raises the float with it (step 2).

## The CloudWatch agent

The only process on the server that talks to AWS (0027, its server-side spine): it ships the
files under `/var/log/x402/` to `/x402/production/app` and `/x402/production/metrics`, and the
server's memory and disk use to `x402-host`. Nothing is ordered after it, so an AWS or agent
outage stops no container. Its keys come from IAM Roles Anywhere: every hour
`x402-cloudwatch-credentials` runs `aws_signing_helper update --once` as `cwagent`, with the key
`/srv/x402/production/creds/cloudwatch-agent-key.cred` and the certificate
`/srv/x402/production/cloudwatch-agent.crt`, and writes 12-hour keys to
`/run/x402-cloudwatch/credentials`, which only `cwagent` reads. So the agent ships through a Roles
Anywhere outage of up to about 11 hours. The agent starts the helper at boot, and starts whether
it succeeded or not.

**Before the first start,** once, each step agreed separately (the AWS account is shared):

1. `/x402/production/server-ip` in SSM and the Telemetry stack (`infra/README.md`): the trust
   anchor, profile, logging role and the two log groups.
2. The ARNs into `deploy/ansible/inventory.ini` (`logging_trust_anchor_arn`,
   `logging_profile_arn`): `make telemetry-arns` in `infra/`. The playbook builds the role's ARN
   from their account.
3. The certificate. The key was made on the server on 2026-11-05 and its CSR
   (`CN=x402-cloudwatch-agent-production`, `CA:FALSE`, `digitalSignature`, `clientAuth`, as
   Roles Anywhere and the trust policy require) went to the ClickHouse project's CA holder, who
   signs it for 365 days; the explorer's `issue-client-cert.sh` makes its own key, so it signs
   our CSR instead. The certificate is public: commit it as
   `deploy/ansible/files/cloudwatch-agent-production.crt` by pull request to `deploy/production`.
   The playbook checks it (`deploy/scripts/check-agent-certificate.sh`) and that it is the key's
   before it copies it. Committed with #113: issued by `soroban-internal-ca-2026`, serial
   `5A0C505BB66E988BA8A444759F678B0B`, valid until 2027-11-05 11:17:43 UTC, its public key the
   CSR's.

**The admin step,** as `deploy` with sudo, after the playbook run from that merge:

```sh
sudo systemctl start x402-cloudwatch-credentials.service
journalctl -u x402-cloudwatch-credentials -n 5   # "Credentials will be refreshed at ..."
sudo test -s /run/x402-cloudwatch/credentials && echo ok
sudo systemctl start x402-cloudwatch-credentials.timer amazon-cloudwatch-agent
sudo /opt/aws/amazon-cloudwatch-agent/bin/amazon-cloudwatch-agent-ctl -a status
ps -o user= -p "$(systemctl show -p MainPID --value amazon-cloudwatch-agent)"   # cwagent
sudo grep -E ' E! |AccessDenied|Expired' /opt/aws/amazon-cloudwatch-agent/logs/amazon-cloudwatch-agent.log
sudo tail -n 8 /var/log/x402/host/metrics.log   # credentials_age_seconds under 3600
```

Then, with SSO, `aws logs tail /x402/production/metrics --log-stream-names host --since 5m` shows
the probe's lines, and `make check-series GROUP=host` in `infra/` the series.

**Where the logs are.** Each unit appends its output to a file the agent ships, so its history
outlives the server (0027 decision 1); `journalctl -u` keeps only a unit's own start and stop
lines. Testnet's units write under `testnet/`, mainnet's under `pubnet/`, the
shared unit's under `production/`; all ship to the same `/x402/production/` groups (task 0172
renames those). The watchdog, the host probe, the helper and the agent itself stay in the journal (the
agent's own log is `/opt/aws/amazon-cloudwatch-agent/logs/amazon-cloudwatch-agent.log`).

| `/var/log/x402/`               | Written by                                    | Stream, group                        |
| ------------------------------ | --------------------------------------------- | ------------------------------------ |
| `testnet/facilitator.log`      | `x402@testnet`, stdout                        | `facilitator` in `app`               |
| `testnet/facilitator.err.log`  | `x402@testnet`, stderr                        | `facilitator-stderr` in `app`        |
| `testnet/postgres-testnet.log` | `x402-db-testnet@testnet`                     | `postgres-testnet` in `app`          |
| `production/cloudflared.log`   | `x402-tunnel@production`                      | `cloudflared` in `app`               |
| `testnet/deploy.log`           | the deploys, their migrations, `x402-migrate` | `deploy` in `app`                    |
| `pubnet/facilitator.log`       | `x402@pubnet`, stdout                         | `facilitator-pubnet` in `app`        |
| `pubnet/facilitator.err.log`   | `x402@pubnet`, stderr                         | `facilitator-stderr-pubnet` in `app` |
| `pubnet/postgres-pubnet.log`   | `x402-db-pubnet@pubnet`                       | `postgres-pubnet` in `app`           |
| `pubnet/deploy.log`            | mainnet's deploys and their migrations        | `deploy-pubnet` in `app`             |
| `production/portal.log`        | `x402-portal@production`                      | `portal` in `app`                    |
| `production/router.log`        | `x402-router@production`                      | `router` in `app`                    |
| `production/router-deploy.log` | the router's deploys                          | `router-deploy` in `app`             |
| `production/portal-deploy.log` | the portal's deploys                          | `portal-deploy` in `app`             |
| `openbao/openbao.log`          | `x402-openbao`                                | `openbao` in `app`                   |
| `host/metrics.log`             | the host probe, the watchdog, `x402@`'s stop  | `host` in `metrics`                  |
| `metrics/agent.log`            | `x402-metrics`                                | `metrics-agent` in `app`             |

`x402-logrotate.timer` runs every 10 minutes and rotates each file once a day, empty or not, or
sooner once past 100 MB; it keeps 10, `*.log.1` as it was and the older ones compressed, and
deletes any older than 30 days. So no line stays on the server past the 30 days the hub's privacy
policy states, the facilitator's (whose lines name a pubnet caller) and the portal's alike (0106). A rotation during an AWS outage loses the app lines the agent
hadn't sent yet from CloudWatch, never from the server: they are in `*.log.1` (ADR 0011).

**The units' first move to files** (0027), after the admin step, in the window of The playbook's
step 3 with all four units restarted: the facilitator, OpenBao, the database and the tunnel.
`x402-deploy@testnet` takes its new unit at the next deploy. Then `/health` says `ready`, the
files above grow, and their streams arrive in both groups.

**Renewing the certificate,** yearly; the `certificate` alarm fires 30 days ahead. A new key each
time, kept as a dated version behind `cloudwatch-agent-key.cred`: a new file per change, never an
edit, and the symlink names the active one. The decrypted key goes through a pipe only:

```sh
d=$(date +%F); c=/srv/x402/production/creds
sudo sh -c "umask 077; openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 |
  systemd-creds encrypt --with-key=host --name=cloudwatch-agent-key - $c/cloudwatch-agent-key.$d.cred"
sudo systemd-creds decrypt --name=cloudwatch-agent-key "$c/cloudwatch-agent-key.$d.cred" - |
  openssl req -new -key /dev/stdin -subj /CN=x402-cloudwatch-agent-production \
    -addext 'basicConstraints=critical,CA:FALSE' -addext 'keyUsage=critical,digitalSignature' \
    -addext 'extendedKeyUsage=clientAuth'   # the CSR, for the CA holder
sudo systemd-creds decrypt --name=cloudwatch-agent-key "$c/cloudwatch-agent-key.$d.cred" - |
  openssl pkey -pubout -outform DER | openssl dgst -sha256 -r   # the public key's hash
```

Post the hash from your own account in the task or pull request that asks for the certificate: the
CA holder compares it with the CSR's before signing, so a CSR swapped on the way gets no
certificate. Only a hash from the account of one of the server's admins counts, since anyone can
comment in this public repo.

The CA holder signs the CSR for the same CN (soroban-block-explorer's
`docs/runbooks/internal-ca-and-certificates.md`, "Sign a CSR"), never with `issue-client-cert.sh`,
which would make a second key. The certificate goes through a pull request to `deploy/production`.
Once its deploy has ended, in one sitting: the key first, since the playbook refuses a certificate
that isn't the active key's.

```sh
# The first renewal only: today's key becomes its first dated version.
sudo mv "$c/cloudwatch-agent-key.cred" "$c/cloudwatch-agent-key.2026-11-05.cred"
sudo ln -sfn "cloudwatch-agent-key.$d.cred" "$c/cloudwatch-agent-key.cred"
```

Then the playbook, which now copies the certificate, and
`sudo systemctl start x402-cloudwatch-credentials.service` with the checks of the admin step. The
keys in the file last 12 hours, which covers the sitting; moving the symlink back undoes it.
Remove the old version once the start succeeded.

**Upgrading the agent or the helper** changes the version and the SHA-256 in the playbook's vars
by pull request. The agent's package is signed: verify it once, on a laptop, before pinning it,
and re-run the 0027 spike's stub case for its `PutMetricData` before it merges.

```sh
v=1.300074.1b2005; u=https://amazoncloudwatch-agent.s3.amazonaws.com
curl -fsSLO "$u/ubuntu/amd64/$v/amazon-cloudwatch-agent.deb"
curl -fsSLO "$u/ubuntu/amd64/$v/amazon-cloudwatch-agent.deb.sig"
curl -fsSL "$u/assets/amazon-cloudwatch-agent.gpg" | gpg --import
gpg --fingerprint 937616F3450B7D806CBD9725D58167303B789C72   # must be listed
gpg --verify amazon-cloudwatch-agent.deb.sig amazon-cloudwatch-agent.deb
sha256sum amazon-cloudwatch-agent.deb
```

AWS doesn't sign the helper's Linux build: its SHA-256 is the one the Roles Anywhere user guide's
credential helper page lists, which shows only the current version, so read it on the day of the
pin.

## The portal's backend

The backend of x402's API keys (`apps/portal`, task 0106): it issues, shows and revokes a seller's
key (0105) for the API hub. The hub (`rumblefishdev/sorobanscan-api-portal`, at
`https://sorobanscan.com/api`) signs members in with Discord and shows them an x402 tab. Its
backend calls this one server to server, at `https://x402-portal.sorobanscan.com/api/hub/v1/`,
with a token on each call that lives 60 seconds and names one account and one act (`read`,
`reveal`, `revoke` or `issue`), signed with a secret both hold. No browser calls it, and it has no
sign-in, session or CORS. The four calls, their answers and the settings are in its
[README](../apps/portal/README.md).

It is `x402-portal@production`, one container in a Compose project of its own,
`x402-portal-production` (`portal.compose.yaml`). The tunnel reaches it on `x402-portal`, which the
playbook makes and which holds only the two, and it reaches testnet's database on that project's
`db`. Neither has a route out. It has its own image, deploy key, workflow and digest files, so nothing below
restarts the facilitator, and a facilitator deploy never restarts it.

It writes the facilitator's registry, `api_keys`, and `api_key_copies`, a sealed copy of each key
it issues so that the hub can show the key again. Until the networks share a registry (0196) both
are testnet's. The facilitator asks for these keys there, so sellers pay with them.

```sh
systemctl status x402-portal@production
sudo /usr/local/libexec/x402/x402-app-compose portal production exec -T portal \
  node -e "fetch('http://127.0.0.1:4022/health').then((r) => r.text()).then(console.log)"
curl -s https://x402-portal.sorobanscan.com/health   # {"ready":true}
sudo tail -F /var/log/x402/production/portal.log
```

### Before its first deploy

In this order. Until the first deploy the unit is skipped at boot: it runs only once a deploy has
written `portal.digest`. It decrypts three credentials at each start, `portal-database-url` (step
3), `portal-key-encryption-key` (step 4) and `portal-hub-token-secret` (step 5); without one it
doesn't start.

1. **A facilitator deploy with the migration `0014_api_key_copies`** (Deploy, above). The backend
   runs no migration: on a database without `api_keys` or `api_key_copies` it logs
   `startup_failed`, naming the table, and exits. The table is there when this prints its name:

   ```sh
   cd /srv/x402/testnet
   sudo FACILITATOR_IMAGE=unused docker compose exec -T postgres-testnet \
     psql -U postgres -d x402 -tAc "SELECT to_regclass('api_key_copies')"   # api_key_copies
   ```

2. **The playbook**, from the commit that has the portal's files (The playbook). It installs the
   compose file, the units, `deploy-app.sh`, the portal's deploy key and its sudo rule, enables
   `x402-portal@production`, which its condition skips until the first deploy, and restarts the
   CloudWatch agent, whose config gained two files. Nothing else restarts.
3. **The database role.** The backend reads and writes the registry's two tables, and reads two
   things for the usage the hub shows (0107): `account_plans`, every account's plan row with the
   operator's note, and the view `account_usage`, the time of every account's payment the store
   still keeps, with its owner but no amount, fee or address. A leaked `portal-database-url`
   gives those too. Nothing else in the database: it can't read a settlement or the spend tables
   themselves, change a key's owner or hash, or delete a key's row. The two `SET`s keep the
   statements, with the password, out of Postgres's log if one fails. The rest is one
   transaction, and the credential is written only once it has committed: a failed run (a `GRANT`
   before `0014`, say) changes nothing, and the backend's password stays the role's.

   ```sh
   (
     cd /srv/x402/testnet || exit 1
     pw=$(openssl rand -hex 24) || { echo "stopped: openssl failed; nothing was changed" >&2; exit 1; }
     if sudo FACILITATOR_IMAGE=unused docker compose exec -T postgres-testnet \
       psql -U postgres -d x402 -v ON_ERROR_STOP=1 <<SQL
   SET log_statement = 'none';
   SET log_min_error_statement = 'panic';
   BEGIN;
   SELECT 'CREATE ROLE x402_portal'
     WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'x402_portal') \gexec
   ALTER ROLE x402_portal LOGIN PASSWORD '$pw';
   GRANT SELECT, INSERT ON api_keys TO x402_portal;
   GRANT UPDATE (state, revoked_at) ON api_keys TO x402_portal;
   GRANT SELECT, INSERT, DELETE ON api_key_copies TO x402_portal;
   GRANT SELECT ON account_plans, account_usage TO x402_portal;
   COMMIT;
   SQL
     then
       printf 'postgres://x402_portal:%s@postgres-testnet:5432/x402' "$pw" |
         sudo systemd-creds encrypt --with-key=host --name=portal-database-url - \
           /srv/x402/production/creds/portal-database-url.cred ||
         { echo "stopped: the role's new password is not in the credential; run this step again" >&2; exit 1; }
     else
       echo "stopped: the role was not made or changed; the credential is unchanged" >&2
       exit 1
     fi
   )
   ```

   On success psql prints `SET`, `SET`, `BEGIN`, `CREATE ROLE` (the first time only),
   `ALTER ROLE`, four `GRANT`s and `COMMIT`, and the step nothing more. A failed statement prints
   psql's `ERROR:`, then `stopped: the role was not made or changed; the credential is unchanged`,
   and the subshell exits 1. The subshell keeps `pw` and the `cd` out of your shell. Run again, it
   converges: the role keeps its grants and takes a new password, and the credential follows;
   that is also how the password changes later. Every run sets a new password, so restart
   `x402-portal@production` after it whenever the backend runs: it reads the credential when it
   starts, and its new connections fail until it has read the new one. The last `GRANT` (0107) is
   for the account's use the backend shows the hub: run this step again on the existing role once
   the facilitator has applied `0018_account_plans`, or `account` answers `usage: null` (logged as
   `hub_usage_unavailable`). `deploy/scripts/check-production-portal.sh` makes its role from these
   `GRANT` lines. A migration that replaces one of the four objects (the view `account_usage`
   included, by `DROP VIEW` and `CREATE VIEW`) must grant again: the grants are the object's, not
   the name's. The grants don't keep anyone else from the copies: the facilitator connects as the
   database's owner, so only the encryption does (0106 decision 18).

4. **The key encryption key**, on the server. It seals the copies and is kept nowhere else; a
   second one would leave every copy sealed under the first unable to open (Its other secrets,
   below), so this makes none when the credential exists:

   ```sh
   c=/srv/x402/production/creds/portal-key-encryption-key.cred
   if sudo test -e "$c"; then echo "$c exists: kept"; else
     openssl rand -base64 32 | tr -d '\n' |
       sudo systemd-creds encrypt --with-key=host --name=portal-key-encryption-key - "$c"
   fi
   ```

5. **The hub's token secret**, in AWS Secrets Manager, and its copy on the server (0106 decision
   23). The secret is `sorobanscan-hub/production/x402-token` in `eu-central-1`, in the account of
   the `stellar` profile, as JSON:

   ```json
   { "current": "<base64 of 32 bytes>", "previous": "<base64 of 32 bytes>" }
   ```

   `current` is required and `previous` optional, each exactly what `openssl rand -base64 32`
   prints. The hub's backend reads it through AWS, signs with `current` only, and reads it again
   after 5 minutes. This backend reads a copy, the credential `portal-hub-token-secret`, once,
   when it starts, and accepts a token under `current` or `previous`; it refuses to start without
   one, or with anything else (0106 decision 26). Its container holds no AWS credentials. Whoever
   can read the secret can sign a token for any Discord account, `issue` included.

   It is made once, by akot, with a value no one sees. Every command here, this one included,
   runs in bash on a machine with the `stellar` profile (after `aws sso login --profile stellar`,
   if it is an SSO one), and passes a key over a pipe or in one command's environment, never in
   its arguments, which `ps` shows to every user of the machine. First these, set once per shell.
   They hold no key, and a step run without them stops:

   ```bash
   SECRET_ID=sorobanscan-hub/production/x402-token
   SERVER=   # the server as you reach it with ssh: its address, or your ~/.ssh/config alias
   # true only for {"current": K} or {"current": K, "previous": K}, K being standard padded
   # base64 of 32 bytes: the rule the backend starts by (apps/portal/src/config.ts). The type
   # comes first, so a value of another shape is refused before jq could quote it in an error.
   KEYS_OK='def ok: type == "string" and test("^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$");
     type == "object" and (keys - ["current", "previous"] == []) and (.current | ok)
     and (if has("previous") then .previous | ok else true end)'
   ```

   Then the secret, checked with `KEYS_OK` before it is made, as every later put is:

   ```bash
   (
     set -euo pipefail
     NEW=$(openssl rand -base64 32) || { echo "stopped: openssl failed; nothing was made" >&2; exit 1; }
     JSON=$(NEW="$NEW" jq -nc '{current: env.NEW}' \
       | jq -ce "if ($KEYS_OK) then . else error(\"refused\") end" 2>/dev/null) ||
       { echo "stopped: the new secret is not as it must be; nothing was made" >&2; exit 1; }
     printf %s "$JSON" | aws secretsmanager create-secret --profile stellar --region eu-central-1 \
       --name "$SECRET_ID" --secret-string file:///dev/stdin
   )
   ```

   It prints the secret's `ARN`, `Name` and `VersionId`. The copy, and each step of Changing the
   token's secret below, also needs SSH to the server.

   The copy reads the secret as stored, checks it with `KEYS_OK`, and writes it into the server's
   credential through a pipe, never a file or the screen. Then it compares a SHA-256 of what is
   stored with one of the server's copy, each computed on its own side, and prints the copy's
   field names. A stored secret that fails `KEYS_OK` is not written. Nothing here prints a key or
   any part of one; a copy that stops says why, in its own words (`stopped: …`) or in those of the
   tool that failed (`aws`, `ssh`, `systemd-creds`):

   ```bash
   (
     set -euo pipefail
     : "${SERVER:?set SERVER first}"
     JSON=$(aws secretsmanager get-secret-value --profile stellar --region eu-central-1 \
         --secret-id "$SECRET_ID" --query SecretString --output text \
       | jq -ce "if ($KEYS_OK) then . else error(\"refused\") end" 2>/dev/null) ||
       { echo "stopped: the stored secret was not read, or not as it must be" >&2; exit 1; }
     printf %s "$JSON" | ssh "$SERVER" 'sudo systemd-creds encrypt --with-key=host --name=portal-hub-token-secret - /srv/x402/production/creds/portal-hub-token-secret.cred' ||
       { echo "stopped: writing the server's copy failed" >&2; exit 1; }
     here=$(printf %s "$JSON" | shasum -a 256 | cut -d' ' -f1)
     there=$(ssh "$SERVER" 'sudo systemd-creds decrypt --name=portal-hub-token-secret /srv/x402/production/creds/portal-hub-token-secret.cred - | sha256sum' | cut -d' ' -f1) ||
       { echo "stopped: the server's copy was not read back" >&2; exit 1; }
     [ "$here" = "$there" ] || { echo "stopped: the server's copy is not the stored secret" >&2; exit 1; }
     printf %s "$JSON" | jq -c keys   # ["current"]: what the server holds, never the values
   )
   ```

   It ends on `["current"]`. Before the first deploy that is all: the deploy starts the backend on
   it.

6. **Cloudflare:** Browser Integrity Check off for `x402-portal.sorobanscan.com` (Cloudflare,
   below). With it on, Cloudflare answers the hub's calls with error 1010 at its edge.
7. **The deploy key and its environment**, apart from the facilitator's, so this key starts the
   portal's deploy and no other. Made on 2026-11-17: the pair with
   `ssh-keygen -t ed25519 -N '' -C x402-deploy-portal-production -f deploy-portal-production`, its
   public half in `deploy/ansible/files/deploy-portal-production.pub`, the private half in the
   `production-portal` environment's secret `DEPLOY_SSH_KEY`, then
   `shred -u deploy-portal-production`. The environment has `production`'s reviewers with
   "Prevent self-review", no admin bypass, and deployment branches limited to
   `deploy/production`; no `DEPLOY_PORT`, as `production` has none, so the workflow uses
   port 22. Step 2's playbook puts the key in `authorized_keys`, held to `deploy-app.sh portal`. A new
   key later is the facilitator's procedure (The deploy key and the host key) with these names.
8. **The hostname,** `x402-portal.sorobanscan.com` to `http://portal:4022` on the tunnel `x402`,
   in `soroban-infrastructure`'s `cloudflare/x402.tf` (#11, applied 2026-11-18). It answers 502
   until the first deploy.
9. **A stub of `deploy-portal-production.yml` on `main`,** as the facilitator's (#126; Rollback,
   above), or **Run workflow** and `gh workflow run` don't find the workflow. `main` has none on
   2026-11-18.

### The first deploy, and the checks after a deploy

The promotion that brings the portal starts **Deploy portal production** beside the facilitator's
deploy (Deploy and rollback, below). Its image job pushes the first image, and its `deploy` job
then waits for the `production-portal` environment's approval. Approve it once steps 1 to 6 are
done, after making the GHCR package `x402-portal` public, so the server pulls without a login. If
this deploy fails there is no good image to go back to: the backend stays down, and
`portal.digest` is removed so the unit stays skipped.

After it, and after every deploy, from anywhere:

```sh
curl -s -w ' %{http_code}\n' https://x402-portal.sorobanscan.com/health
# {"ready":true} 200
curl -s -A '' -w ' %{http_code}\n' https://x402-portal.sorobanscan.com/api/hub/v1/account
# {"code":"invalid_token","message":"The token is missing or not valid."} 401
curl -s -A '' -w ' %{http_code}\n' -H 'Authorization: Bearer v1.probe.probe' \
  https://x402-portal.sorobanscan.com/api/hub/v1/account
# {"code":"invalid_token","message":"The token is missing or not valid."} 401
```

- **The two `401 invalid_token` are the backend's own answers.** It is up, and since it doesn't
  start without a well-formed secret, it holds one. The first is refused before a token is read
  and logged at `debug` only; the second has its token read and refused, and logs one
  `hub_call_refused` with `invalid_token`, which is expected. Neither says the secret is the
  hub's: only a call from the hub's x402 tab shows that.
- **`-A ''` sends no `User-Agent`,** as a server's call may not. Browser Integrity Check answers
  such a request with 1010 (0026), so these probes also show the check is off.
- **A `502`, or an error page with 1010, is not the backend's answer.** It comes from Cloudflare
  or the tunnel, and the backend never saw the request. 1010 is Browser Integrity Check
  (Cloudflare, below). A 502 is the tunnel not reaching `portal:4022`: the backend is down or not
  on the `x402-portal` network, and `systemctl status x402-portal@production` and the end of
  `portal.log` say why.
- **`{"ready":false} 503`** from `/health`: the backend runs and its database didn't answer its
  last probe, at most 2 s old (`not_ready` in `portal.log`, once in 2 s at most).

### Deploy and rollback

A push to `deploy/production` that changes what the image is built from (`apps/portal`,
`packages/api-keys`, the root `package.json`, the lockfile, `pnpm-workspace.yaml`,
`tsconfig.base.json`, `.dockerignore`, the workflow itself, the shared deploy job
`deploy-app.yml` or the shared image build `.github/actions/build-image`, Markdown aside) starts **Deploy portal production**, which builds the image and waits for the `production-portal` environment's
approval. A push that changes only the portal's app, its page (`apps/portal-web`) or its workflow
starts no facilitator deploy; one that changes `packages/api-keys` starts both. By hand: **Run
workflow** on `deploy/production` (once `main` has its stub, step 9 above), or on the server,
through the same lock:

```sh
DIGEST=   # the image to deploy: sha256: and 64 hex digits
sudo -u x402-deploy env SSH_ORIGINAL_COMMAND="$DIGEST" /srv/x402/production/deploy-app.sh portal
sudo tail -F /var/log/x402/production/portal-deploy.log
```

`deploy-app.sh` refuses anything but a digest; the key's line names the app. Two gates hold it to
the apps the playbook set up: the deploy user can write only the digest files the playbook made, and
its sudo rules start only the listed units. The deploy unit refuses an image our workflow didn't
sign (Deploy, A refused image), pulls it, restarts
`x402-portal@production` on it and waits up to 60 s for Docker to report it healthy, by the
healthcheck in `portal.compose.yaml`, which passes once the database answers. An image that isn't
is replaced by `portal.digest.good`, and the deploy fails.
The restart takes seconds: open requests get 10 s to finish, and a call from the hub in that
moment fails, so its member tries again.

- **With a facilitator deploy in the same promotion:** each waits for its own approval. When the
  promotion carries a migration the backend needs, approve the facilitator's first and the
  portal's once that has ended: the backend runs no migration.
- **Rollback by hand:** an earlier digest, from the portal's own deployments:

  ```sh
  gh api 'repos/rumblefishdev/stellar-x402/deployments?environment=production-portal&per_page=10' \
    --jq '.[] | "\(.id) \(.sha[:7]) \(.created_at)"'
  ID=   # the id of the deployment to go back to, from the list
  gh api "repos/rumblefishdev/stellar-x402/deployments/${ID:?}/statuses" --jq '.[].description' |
    grep sha256
  DIGEST=   # the digest that printed
  gh workflow run deploy-portal-production.yml --ref deploy/production -f digest="${DIGEST:?}"
  ```

  Without the stub on `main`, deploy that digest on the server instead (above). The older image
  runs on the newer schema: every migration is expand/contract (Rollback, above).

- **A change to `portal.compose.yaml` or its units:** the playbook, then
  `sudo systemctl restart x402-portal@production`. The facilitator's units read none of them, but
  they are under `deploy/`, so their promotion starts a facilitator deploy too (The playbook).

### Changing the token's secret

This backend keeps the value it read until it restarts; the hub picks up a new `current` within 5
minutes. So a new key must be in the server's copy, and the backend restarted on it, **before**
the hub can sign with it. Four steps, with the variables of step 5 above set. Each is safe to
stop after, but not part-way through step 2: if step 2 fails or is cut off, run it again before
going on. Steps 2 and 4 restart the backend, and for those few seconds the hub's calls fail and
its tab shows x402 as unavailable; at no other moment is a good token refused.

Each step builds the new JSON from the secret as stored, never from shell variables, so a step
can be run in a new shell, and checks it with `KEYS_OK` before the put. No step prints a key or
any part of one. A step that stops says why, in its own words (`stopped: …`) or in those of the
tool that failed (`aws`, `ssh`, `systemd-creds`), and one that stops before its put changes
nothing in AWS. A step run out of turn stops and says what to run instead: step 1 while a change
is under way (the stored secret has a `previous`), step 2 between steps 3 and 4 (step 4), step 3
before the backend has started on the stored secret (step 2), and step 3 once it has run (step
4). Anywhere else step 2 can be run again; it is how the server catches up with AWS.

1. **Add the new key as `previous`.** The hub keeps signing with the old one. The step stops
   when the stored secret already has a `previous`: a change is under way, and a second new key
   would replace the one step 2 may have given the backend.

   ```bash
   (
     set -euo pipefail
     STORED=$(aws secretsmanager get-secret-value --profile stellar --region eu-central-1 \
         --secret-id "$SECRET_ID" --query SecretString --output text \
       | jq -ce "if ($KEYS_OK) then . else error(\"refused\") end" 2>/dev/null) ||
       { echo "stopped: the stored secret was not read, or not as it must be" >&2; exit 1; }
     printf %s "$STORED" | jq -e 'has("previous") | not' > /dev/null || {
       echo "stopped: a change is under way (the stored secret has a previous key); finish it from step 2, or drop it with step 4" >&2
       exit 1
     }
     NEW=$(openssl rand -base64 32) || { echo "stopped: openssl failed; nothing was put" >&2; exit 1; }
     JSON=$(printf %s "$STORED" | NEW="$NEW" jq -ce '{current} + {previous: env.NEW}' 2>/dev/null \
       | jq -ce "if ($KEYS_OK) then . else error(\"refused\") end" 2>/dev/null) ||
       { echo "stopped: the new secret is not as it must be; nothing was put" >&2; exit 1; }
     printf %s "$JSON" | aws secretsmanager put-secret-value --profile stellar --region eu-central-1 \
       --secret-id "$SECRET_ID" --secret-string file:///dev/stdin --query VersionId --output text
   )
   ```

2. **Copy it to the server and restart the backend,** so it accepts both keys: the copy of step 5
   above, then the restart. It stops first, changing nothing, between steps 3 and 4, when the
   backend's copy is the stored secret with its two keys exchanged: a copy then would make step 3
   look not yet run, and a second step 3 would swap the keys back.

   ```bash
   (
     set -euo pipefail
     : "${SERVER:?set SERVER first}"
     JSON=$(aws secretsmanager get-secret-value --profile stellar --region eu-central-1 \
         --secret-id "$SECRET_ID" --query SecretString --output text \
       | jq -ce "if ($KEYS_OK) then . else error(\"refused\") end" 2>/dev/null) ||
       { echo "stopped: the stored secret was not read, or not as it must be" >&2; exit 1; }
     # After step 3 the copy the backend started on is the stored secret with its keys exchanged,
     # in the bytes step 3 compares; empty with no previous.
     SWAP=$(printf %s "$JSON" | jq -ce '{current: .previous, previous: .current}' 2>/dev/null \
       | jq -ce "if ($KEYS_OK) then . else error(\"refused\") end" 2>/dev/null) || SWAP=
     running=$(ssh "$SERVER" 'sudo sha256sum /run/x402/production/portal-hub-token-secret' 2>/dev/null \
       | cut -d' ' -f1) || running=
     [ -z "$SWAP" ] || [ "$(printf %s "$SWAP" | shasum -a 256 | cut -d' ' -f1)" != "$running" ] ||
       { echo "stopped: step 3 has run; go on to step 4, then run this step" >&2; exit 1; }
     printf %s "$JSON" | ssh "$SERVER" 'sudo systemd-creds encrypt --with-key=host --name=portal-hub-token-secret - /srv/x402/production/creds/portal-hub-token-secret.cred' ||
       { echo "stopped: writing the server's copy failed; run this step again" >&2; exit 1; }
     here=$(printf %s "$JSON" | shasum -a 256 | cut -d' ' -f1)
     there=$(ssh "$SERVER" 'sudo systemd-creds decrypt --name=portal-hub-token-secret /srv/x402/production/creds/portal-hub-token-secret.cred - | sha256sum' | cut -d' ' -f1) ||
       { echo "stopped: the server's copy was not read back; run this step again" >&2; exit 1; }
     [ "$here" = "$there" ] ||
       { echo "stopped: the server's copy is not the stored secret; run this step again" >&2; exit 1; }
     printf %s "$JSON" | jq -c keys   # ["current","previous"]: what the server holds
     ssh "$SERVER" 'sudo systemctl restart x402-portal@production' ||
       { echo "stopped: the backend was not restarted; run this step again" >&2; exit 1; }
     # The restart stopped the old process before the new one read the copy, so a 401 now is the
     # new one's. Every 2 s for up to 60 s, as a deploy waits.
     for _ in $(seq 30); do
       code=$(curl -s -o /dev/null -A '' -w '%{http_code}' -H 'Authorization: Bearer v1.probe.probe' \
         https://x402-portal.sorobanscan.com/api/hub/v1/account) || code=000
       if [ "$code" = 401 ]; then echo "restarted on it: the backend answers 401"; exit 0; fi
       sleep 2
     done
     echo "stopped: the backend doesn't answer since its restart ($code); portal.log says why" >&2
     exit 1
   )
   ```

   The subshell prints the copy's field names, never their values, restarts the backend only once
   the server's copy is the stored secret, and then calls it with a made-up token until it answers.
   A `401` says only that a backend is up; that it restarted on the copy is the subshell ending
   without `stopped:`, on `restarted on it: the backend answers 401`. A backend that doesn't come
   back leaves `startup_failed` in `portal.log` with the reason. After any `stopped:`, run the step
   again. A deploy or a reboot between the steps reads the same credential again.

3. **Swap them: the new key becomes `current`.** Within 5 minutes the hub signs with it, and the
   backend accepts it as `previous` since step 2. With no `previous` in the stored secret the step
   stops: there is nothing to swap. Before the swap it compares a SHA-256 of the stored secret
   with one of the copy the running backend started on,
   `/run/x402/production/portal-hub-token-secret`, which `x402-creds` decrypts from the
   credential at each start, so a step 2 cut off before its restart doesn't pass. It puts nothing
   unless the two are the same: the backend would not accept the key the hub is about to sign
   with. When they differ it says which step to run: step 4 when the backend's copy is the stored
   secret with its two keys exchanged, as this step leaves them, and step 2 otherwise. Nothing
   changes on the server.

   ```bash
   (
     set -euo pipefail
     : "${SERVER:?set SERVER first}"
     STORED=$(aws secretsmanager get-secret-value --profile stellar --region eu-central-1 \
         --secret-id "$SECRET_ID" --query SecretString --output text \
       | jq -ce "if ($KEYS_OK) then . else error(\"refused\") end" 2>/dev/null) ||
       { echo "stopped: the stored secret was not read, or not as it must be" >&2; exit 1; }
     # The swap, checked as every put is, in the bytes step 2 copies.
     JSON=$(printf %s "$STORED" \
       | jq -ce '{current: .previous, previous: .current}' 2>/dev/null \
       | jq -ce "if ($KEYS_OK) then . else error(\"refused\") end" 2>/dev/null) ||
       { echo "stopped: the stored secret has no previous to swap in" >&2; exit 1; }
     here=$(printf %s "$STORED" | shasum -a 256 | cut -d' ' -f1)
     swapped=$(printf %s "$JSON" | shasum -a 256 | cut -d' ' -f1)
     there=$(ssh "$SERVER" 'sudo sha256sum /run/x402/production/portal-hub-token-secret' | cut -d' ' -f1) ||
       { echo "stopped: the backend's copy was not read; is x402-portal@production running?" >&2; exit 1; }
     if [ "$here" != "$there" ]; then
       if [ "$swapped" = "$there" ]; then
         echo "stopped: step 3 has already run; go on to step 4" >&2
       else
         echo "stopped: the server doesn't hold the stored secret; run step 2, then step 3" >&2
       fi
       exit 1
     fi
     printf %s "$JSON" | aws secretsmanager put-secret-value --profile stellar --region eu-central-1 \
       --secret-id "$SECRET_ID" --secret-string file:///dev/stdin --query VersionId --output text
   )
   ```

4. **After at least 10 minutes, drop the old key,** then run step 2's commands again, so the
   backend no longer accepts it; its check then prints `["current"]`. The hub's cache is 5
   minutes, and a read that started just before step 3 can land after it, so 5 leaves no margin.
   While the hub still signs with the old key, dropping it here refuses every hub call. Run before
   step 3, it drops the new key instead, which abandons the change; run step 2's commands after it
   all the same.

   ```bash
   (
     set -euo pipefail
     JSON=$(aws secretsmanager get-secret-value --profile stellar --region eu-central-1 \
         --secret-id "$SECRET_ID" --query SecretString --output text \
       | jq -ce '{current}' 2>/dev/null \
       | jq -ce "if ($KEYS_OK) then . else error(\"refused\") end" 2>/dev/null) ||
       { echo "stopped: the stored secret was not read, or not as it must be" >&2; exit 1; }
     printf %s "$JSON" | aws secretsmanager put-secret-value --profile stellar --region eu-central-1 \
       --secret-id "$SECRET_ID" --secret-string file:///dev/stdin --query VersionId --output text
   )
   ```

`put-secret-value` replaces the whole JSON, and each put prints the new version's id. Never
`echo` a key. If a step goes wrong, this backend refuses the hub's tokens. The hub's x402 tab
shows each refusal as a `502` (the hub turns a `401` or `403` from a product into one), and
`portal.log` has a `hub_call_refused` with `invalid_token` for each call. The hub's calls come
from a few addresses, and a token that doesn't verify counts against its address: past 30 such
calls in a minute from one, the backend answers `429 rate_limited` instead, with one
`hub_strangers_limited` a window and no `hub_call_refused` (`apps/portal/src/app.ts`), and the
tab says "Too many requests for your account". So a burst of 429s on the tab, with
`hub_call_refused` lines just before them, right after a change of the secret is the same fault.
Put back the previous version, then run step 2's commands so the server holds it too:

```bash
aws secretsmanager list-secret-version-ids --profile stellar --region eu-central-1 \
    --secret-id "$SECRET_ID" \
    --query 'Versions[].[VersionId, join(`,`, VersionStages), CreatedDate]' \
    --output text
PREV_ID=   # the version on the line with AWSPREVIOUS, the good one
BAD_ID=    # the version on the line with AWSCURRENT, the bad one
aws secretsmanager update-secret-version-stage --profile stellar --region eu-central-1 \
    --secret-id "$SECRET_ID" --version-stage AWSCURRENT \
    --move-to-version-id "${PREV_ID:?}" --remove-from-version-id "${BAD_ID:?}"
```

**Skipping steps 1 and 2** (writing `{current: NEW, previous: OLD}` and copying it afterwards)
leaves a window, from the hub's next read to the restart, in which the backend refuses every hub
call.

### Its other secrets

- **The key encryption key** opens the sealed copies in `api_key_copies`, which let the hub show
  an account its key again. It has no backup and no rotation yet. Lost or replaced, every key
  still works, but none can be shown: `account` answers `showable: false`, so the tab offers no
  Show, `reveal` answers `409 key_not_viewable`, and the backend logs `hub_key_copy_unreadable`.
  A seller who has lost the key revokes it and waits for the next calendar month (UTC) for a new
  one (0106 decision 24). With a database dump it gives every active key the portal issued; a
  dump alone gives none. If both leaked, stop the backend, revoke every key the portal issued and
  delete the copies, as `postgres`; each of those accounts then waits for the next calendar month
  for a new key:

  ```sh
  sudo systemctl stop x402-portal@production
  cd /srv/x402/testnet
  sudo FACILITATOR_IMAGE=unused docker compose exec -T postgres-testnet \
    psql -U postgres -d x402 -v ON_ERROR_STOP=1 <<'SQL'
  BEGIN;
  UPDATE api_keys SET state = 'revoked', revoked_at = (extract(epoch FROM now()) * 1000)::bigint
    WHERE owner LIKE 'discord:%' AND state = 'active';
  DELETE FROM api_key_copies;
  COMMIT;
  SQL
  ```

  Then replace the key, a new credential over the old one, and start the backend again:

  ```sh
  openssl rand -base64 32 | tr -d '\n' |
    sudo systemd-creds encrypt --with-key=host --name=portal-key-encryption-key - \
      /srv/x402/production/creds/portal-key-encryption-key.cred
  sudo systemctl start x402-portal@production
  ```

- **The database password:** with the role (step 3 above).

### Logs

One JSON object per line in `/var/log/x402/production/portal.log`, shipped as `portal` in
`/x402/production/app`. A call is named by its token's `jti` and `act`, a key by its `key_id`,
the first 12 hex digits of its SHA-256; never a key, a token, a secret or a Discord id. No alarm
reads them yet: what watches the backend is the uptime probe on its `/health` (Monitoring, below).

| Event                                                           | Level | Means, and what to do                                                                                                                                                                          |
| --------------------------------------------------------------- | ----- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `startup_failed`                                                | error | the process exits: `problems` names each bad setting, never its value, or `error` says the database is out of reach or lacks a table. **Act**                                                  |
| `hub_call_failed`, `pool_error`, `not_ready`                    | error | the database failed (`502 key_unavailable`, or `issue`'s `outcome: failed`), or something else in a call (`500 internal`). **Act** on a run of them                                            |
| `hub_usage_unavailable`                                         | error | the plan or the count couldn't be read, and `account` answers `usage: null` (the key is still answered): the role lacks the 0107 grant (**run the role's step again**), or the database failed |
| `hub_key_copy_unreadable`                                       | error | a copy exists and doesn't open: the wrong `KEY_ENCRYPTION_KEY`, or a damaged row. **Act**                                                                                                      |
| `shutdown_failed`                                               | error | a stop didn't end cleanly, and the process exited 1                                                                                                                                            |
| `hub_call_refused` with `invalid_token`                         | warn  | **expected from strangers**. Only a run of them while the hub's x402 tab fails means the two sides disagree: the secret changed on one side only, or the two clocks more than 5 s apart        |
| `hub_call_refused` with `action_not_allowed`                    | warn  | the hub doesn't send one: a hub bug, or a captured token replayed. Look                                                                                                                        |
| `hub_strangers_limited`                                         | warn  | one address (an IPv6 /56) is over 30 calls a minute with tokens that don't verify; once per window. Right after a change of the secret, the hub's own calls (Changing the token's secret)      |
| `hub_key_issued`, `hub_key_revealed`, `hub_key_revoked`         | info  | the key events, with `jti`, `act` and `key_id`                                                                                                                                                 |
| `hub_issue_refused`, `hub_reveal_refused`, `hub_revoke_refused` | info  | what a call came to, its `outcome` (`has_key`, `capped`, `too_young`, `no_key`, …): the account's state, not a fault                                                                           |
| `hub_account_answered`                                          | info  | the `state` `account` gave                                                                                                                                                                     |
| `listening`                                                     | info  | started, with its port                                                                                                                                                                         |

A call with no bearer at all is logged at `debug` only, which the backend doesn't write (its
`LOG_LEVEL` is `info`). `startup_failed` repeats: the unit restarts the process after 5 s, up to 5
starts in 300 s, then stays `failed`. Everything but the strangers' refusals:

```sh
sudo grep -E '"level":"(error|warn)"' /var/log/x402/production/portal.log |
  grep -v '"reason":"invalid_token"' | tail -n 20
```

### Cloudflare

The hub's backend calls `https://x402-portal.sorobanscan.com` through Cloudflare, and so does a
developer's local hub tried on production's backend. HTTPS ends at Cloudflare (ADR 0011), so it
sees each answer, `reveal`'s key included. Rules on this hostname must let those calls through:

- **Browser Integrity Check off** for the hostname, as for the facilitator's: it answers a
  request whose headers don't look like a browser's with error 1010, and only a server calls this
  one (0106 decision 32). A rule beside `x402_facilitator_no_bic` in `soroban-infrastructure`'s
  `cloudflare/x402.tf`, by pull request there, not by hand, so Terraform's state keeps agreeing.
  That file's comment says the portal's clients are browsers: no longer so. Not applied on
  2026-11-18.
- **No challenge, and Bot Fight Mode off** (it is off on the zone, 0026): the hub's backend can't
  answer one, and a challenge page isn't the contract's JSON.
- **No rate limit by address that counts the hub as one caller.** Every member's call comes from
  the hub's few addresses. The backend limits 60 calls a minute by account, and 30 by address for
  calls whose token doesn't verify, reading the address from `CF-Connecting-IP`
  (`CLIENT_IP=cloudflare`) and counting an IPv6 one by its /56: the container publishes no port,
  so only the tunnel reaches it. A rate rule on this hostname must exempt `/api/hub/*` or sit
  above the hub's peak.
- **The `Authorization` header reaches the backend unchanged:** it carries the token.

### A key, end to end

A member presses "Get API Key" in the hub's x402 tab:

1. The hub sends the browser through Discord again and checks the account: a member of Stellar
   Developers who has cleared Membership Screening, and old enough. Then its backend signs a token
   for `issue`, `sub` `discord:<id>`, `aud` `x402`, and calls
   `POST https://x402-portal.sorobanscan.com/api/hub/v1/key/issue`.
2. This backend checks the token's MAC under `current` or `previous` and its claims and time, its
   `act` against the route, and the account's limit. Then the account's age, from its Discord id
   (`MIN_ACCOUNT_AGE_MINUTES`, 5), and its keys: an active one is `has_key`, a revoke this month
   `capped`. Otherwise it makes a key, its SHA-256 and the sealed copy, writes both in one
   transaction, logs `hub_key_issued` with the `jti` and `key_id`, and answers
   `{"outcome":"issued"}`.
3. The hub logs the same `jti` with `discord:<id>`, and the browser lands on
   `/api/dashboard/x402?issue=issued`.

Show is a call with a `reveal` token: the copy is opened and the key answered (`hub_key_revealed`).
Regenerate is one with a `revoke` token: the key is marked revoked and its copy deleted in one
transaction (`hub_key_revoked`), and the facilitator refuses it from its next request
(0105); no new key until the next calendar month (UTC). The `jti` ties one call across both logs:
the hub's names the account, this one the key. The account of a `key_id`:

```sh
KEY_ID=   # the 12 hex digits from the log line
cd /srv/x402/testnet
sudo FACILITATOR_IMAGE=unused docker compose exec -T postgres-testnet psql -U postgres -d x402 \
  -c "SELECT owner, state, revoked_at FROM api_keys WHERE key_hash LIKE '${KEY_ID:?}%'"
```

Trying it touches real keys: a revoke holds back a new key until the next calendar month, so try
revoke last, or with a second Discord account.

### Monitoring

An uptime probe in AWS, `x402-production-portal-uptime-probe`, reads
`https://x402-portal.sorobanscan.com/health` through Cloudflare every minute and publishes
`portal_ready` (1 for a 200 with `{"ready":true}`) to `x402-watch`; its alarm is `portal-uptime`
(7 minutes in a row, a missing point counted as down), in the group `portalUptime`. A second probe,
`x402-production-hub-uptime-probe`, reads the hub's `https://sorobanscan.com/api/hub/me` through
the explorer's CloudFront, the whole path a member's browser takes, and publishes `hub_ready` (1
for a 200 with `{"authenticated":false}`); its alarm is `hub-uptime`, in `hubUptime`. Both come
with the Uptime stack (`infra/`, 0106 decision 21); what each alarm means and what to do is in
[monitoring, Uptime](monitoring.md#uptime).

Both groups are off when the probes are first deployed, since an alarm made before its probe has
data pages at once:

- **`portalUptime`**, once the portal's probe has published for a few minutes: from `infra/`,
  `make deploy-production-uptime`, then `make check-series GROUP=portalUptime` until it passes,
  then `"portalUptime": true` in `infra/envs/production.json`, `make deploy-production-alarms` and
  `make fire-test` (infra/README.md, Alarm groups).
- **`hubUptime`**, once the hub's backend is routed in the explorer's distribution (the hub's
  runbook, step 4) and the probe reads 1: until then the distribution answers `/api/hub/me` with
  a `302` to `/api/`, which the probe reads as down. The same steps, with `GROUP=hubUptime`; first
  check the probe's last lines say `"ready":1` (`/aws/lambda/x402-production-hub-uptime-probe`).

The hub's own alarms, on its Lambda's `Throttles` and `Url5xxCount`, are being added in its repo
(`rumblefishdev/sorobanscan-api-portal`), publishing to this repo's `x402-production-alarms` topic,
so they reach `#stellar-x402-bot` beside these. Later, not built: a watchdog for this backend,
metric filters with alarms on its log lines (`startup_failed`, `hub_call_failed`,
`hub_key_copy_unreadable`), and an alarm on the hub's Lambda nearing its concurrency
(`ConcurrentExecutions`), which `Throttles` sees only once it is reached.

### What this backend lacks

- A watchdog: Docker marks a hung backend `unhealthy` and nothing restarts it; the probe above
  sees it, and a person restarts it. Its logs ship (`portal` in `app`), and no metric filter or
  alarm reads them yet.
- The page's own publish, `aws s3 sync` to the explorer's bucket, and the page's Basic Auth
  (0106 decisions 1 and 6): both are the explorer's distribution's.
- A gate on the backend's hostname: there is none, on purpose. Every route but `/health` needs
  the hub's token (0106 decisions 22 and 33).

## The router

The one public address in front of every network's facilitator (ADR 0016, `apps/router`). It reads
the network a `/verify` or `/settle` names and forwards the request, once and unchanged, to that
network's facilitator, and a `/links/challenge` or `/links/proof` to the network its body's
`network` names; `/discovery/*` goes to the network the query names or the default one (testnet);
`/health` and `/supported` answer for every network. It holds no key and no database, and it never
retries.

It is `x402-router@production`, one container in a Compose project of its own,
`x402-router-production` (`router.compose.yaml`). The tunnel reaches `router:4021` on the network
`x402-entry`, which no facilitator joins; the router reaches each facilitator on a network of that
facilitator's own (`x402-router-testnet`, later `x402-router-pubnet`), by its alias there
(`facilitator-testnet`, later `facilitator-pubnet`). The playbook makes these networks. No network
holds two facilitators, and none holds a facilitator with the router's public side. The router
listens only on its name on `x402-entry`, `router-entry` (`LISTEN_HOST`), and on none of the
networks it shares with a facilitator, so inside its container it answers on that name and not on
127.0.0.1. One network's facilitator can't call another's, directly or through the router. It has its own image, deploy
key, workflow and digest files, and the portal's deploy scripts and job (`deploy-app.sh router`,
`x402-app-deploy router`, `deploy-app.yml`), so a router deploy restarts no facilitator, and no facilitator deploy restarts it.

```sh
systemctl status x402-router@production
sudo /usr/local/libexec/x402/x402-app-compose router production exec -T router \
  node -e "fetch('http://router-entry:4021/health').then((r) => r.text()).then(console.log)"
sudo tail -F /var/log/x402/production/router.log
```

`/health` is 200 when the default network's facilitator is ready and 503 otherwise; its body
holds that network's own fields on top (`ready`, `commit`, …) and each network's answer under
`networks`, where the uptime probe reads it. `/supported` gives a network that doesn't answer its
last answer, but it is a 503 for both until each has answered once since the router's start. So a
network joins the router's table only once its facilitator is ready. Don't restart the router while
one is down: it forgets the answers, and no new seller process starts on either network until that
facilitator is back. Its watchdog, a crash or a server reboot can restart it too; then bring the
silent facilitator back first. `router.log` has one JSON line per failure: `forward_failed` (a
facilitator didn't answer: the seller got a 502), `supported_unavailable`, `router_error`; never a
body.

### Before its first deploy

1. **Before the promotion that brings the router merges:** the `production-router` environment,
   as `production-portal` (the same reviewers, "Prevent self-review", no admin bypass,
   `deploy/production` only), and the deploy key, as the portal's (The portal's
   backend, step 7), with these names: `ssh-keygen -t ed25519 -N '' -C
x402-deploy-router-production -f deploy-router-production`, the public half committed as
   `deploy/ansible/files/deploy-router-production.pub`, the private half in the environment's
   secret `DEPLOY_SSH_KEY`, then `shred -u deploy-router-production`. And a stub of
   `deploy-router-production.yml` on `main`, as the portal's, or **Run workflow** doesn't find it.
   The promotion starts **Deploy router production** at once, since it adds that workflow's own
   file: with the environment in place its `deploy` job waits for approval; without it GitHub
   creates the environment with no rule, and the job runs unapproved and fails on the missing key.
2. **The playbook**, from that promotion's commit (The playbook). It creates the networks
   `x402-router-testnet`, `x402-entry` and `x402-metrics-testnet`, restarts the metrics agent,
   which joins the last, installs the compose file and the units, adds the router's sudo rule and
   its deploy key, held to `deploy-app.sh router`, enables `x402-router@production`, which its
   condition skips until the first deploy, and restarts the CloudWatch agent, whose config gained
   two files. Until step 3 the agent's scrape of the facilitator fails, by its new name:
   `target-down`, then `facilitator-silent`, fire and resolve with step 3.
3. **A testnet facilitator deploy** (Deploy, above), at once: the promotion's **Deploy production**
   run, which waits for approval. Approve it only now, after the playbook: approved before, it
   deploys with the old compose file and this step is still to do. It recreates the facilitator
   on the networks `x402-router-testnet` and `x402-metrics-testnet`, as `facilitator-testnet` on
   both. Until then the router can't reach it: its deploy still succeeds, but its `/health`
   answers 503 and `/supported` 503. Then `up{job="facilitator"} == 1` on the VM again (The
   metrics agent).
4. **The tunnel joins `x402-entry`,** without a restart, so no request is cut:

   ```sh
   sudo docker network connect x402-entry x402-tunnel-production-cloudflared-1
   sudo docker network inspect x402-entry --format '{{range .Containers}}{{.Name}} {{end}}'
   # x402-tunnel-production-cloudflared-1, and the router's container once it is deployed
   ```

   The tunnel's compose file names both networks, so its next restart joins them by itself. When
   this promotion lands in the same window as testnet's move (Moving testnet to
   /srv/x402/testnet), the tunnel's start at T+11 already joins both, and this step is only its
   second line, as a check; add **Deploy router production** to the runs that window leaves
   waiting.

### The first deploy, and the switch

The promotion that brought the router started **Deploy router production**, and its `deploy` job
waits (Before its first deploy, step 1). Its image job pushed the first image; set the GHCR
package `x402-router` to public, then approve the `deploy` job, after steps 2 to 4: before the
playbook the router's key isn't on the server, and the deploy fails. The
deploy waits up to 60 s for Docker to report the router healthy, by its compose file's healthcheck,
which takes any answer on `/health`, 200 or 503: a 503 is the default network's facilitator not
ready, which a router deploy neither causes nor fixes, and the
check below shows. If it fails there is no good image to go back to: the router stays down, and
nothing sends it traffic yet.

Then, on the server, the router answers as the facilitator does:

```sh
sudo /usr/local/libexec/x402/x402-app-compose router production exec -T router \
  node -e "fetch('http://router-entry:4021/supported').then((r) => r.text()).then(console.log)"
# kinds of both networks, signers under "stellar:testnet" and "stellar:pubnet"
sudo docker network inspect x402-entry --format '{{range .Containers}}{{.Name}} {{end}}'
# both: x402-tunnel-production-cloudflared-1 and x402-router-production-router-1
```

The second is the gate for the switch: the first shows the router reaches the facilitator, not
that the tunnel reaches the router. With the tunnel missing from `x402-entry` (Before its first
deploy, step 4), the switch sends every request to a name the tunnel can't resolve.

**The switch** is the tunnel's route for `x402-facilitator.sorobanscan.com`, from
`http://facilitator:4021` to `http://router:4021`, in `soroban-infrastructure`'s
`cloudflare/x402.tf`, applied with Terraform. It takes effect within seconds and restarts
nothing; requests in flight on the old route finish there. After it, from anywhere:

```sh
curl -s -w ' %{http_code}\n' https://x402-facilitator.sorobanscan.com/health
# {"ready":true,…,"network":"stellar:testnet","networks":{…}} 200
curl -s https://x402-facilitator.sorobanscan.com/supported
```

A `networks` key in the `/health` body says the router answered. **Back** is the same line set to
`http://facilitator:4021` again, only while the tunnel was on testnet's `edge` network. Since task
0191's playbook it isn't, and that route answers 502: the way back is the router's previous image
(Deploy and rollback, below).

### Deploy and rollback

As the portal's (The portal's backend, Deploy and rollback), with `deploy-app.sh router`,
`router-deploy.log`, the `production-router` environment and `deploy-router-production.yml`. A
push that changes only `apps/router` or its workflow starts no facilitator deploy, and only such a
push starts a router deploy: a dependency bump in the repo restarts no router. A lockfile-only
update of its dependencies, or a change to `.github/actions/build-image` alone, reaches it with its
next change, or by **Run workflow**. The restart
gives requests in flight up to 125 s to finish, so a settle waiting for its ledger gets its
answer. In that time a new `/settle` on a connection the tunnel already holds gets the router's
503 `shutting_down`, the other routes are still served there, and a new connection gets a 502 from
the tunnel, on every network.

After a deploy from GitHub, a rollback by digest included, the workflow's `payment` job settles one
payment on testnet through the public address. It marks no digest: **Deploy pubnet** reads the
facilitator's mark alone. It needs `E2E_API_KEY` as the facilitator's does (Deploy, above). A failed
payment makes the run red and leaves the router on the new image. If testnet or friendbot was down,
re-run the job: it pays through whatever router runs then. If the router is broken, deploy the last
good digest.

**With a facilitator deploy in the same promotion:** each waits for its own approval. Approve the
second once the first's run has ended, its payment included: nothing holds one back for the other,
and a restart of either can fail the other's payment. Then re-run the failed `payment` job once
both deploys have ended; until the facilitator's passes, its digest has no mark and **Deploy
pubnet** refuses it.

**After a router deploy on the server,** which makes no payment, or when the payment failed, show
that it forwards: the deploy waits only for an answer on
`/health`, which a router that forwards nothing still gives, and no alarm reads `/verify` or
`/settle`. A request with no API key is enough: a facilitator refuses it with a 401, and a
router that can't forward answers 502 itself. To the facilitator's public address, as the checks
after the switch (The first deploy, and the switch):

```sh
curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'content-type: application/json' \
  -d '{"paymentRequirements":{"network":"stellar:testnet"}}' "$FACILITATOR_URL/verify"
# 401: testnet's facilitator answered through the router. 502: the router doesn't forward; deploy
# the last good digest (above)
```

Before the switch the public address doesn't reach the router yet: send the same request inside
the router's container, to the address its `/supported` check uses, for the same 401.

## The metrics agent

`x402-metrics.service` runs `/srv/x402/metrics`: Prometheus in agent mode and node_exporter (ADR
0011, "Metrics"). The agent scrapes node_exporter and itself every 15 s and sends the samples to
the monitoring VM, `https://metrics.sorobanscan.com/api/v1/write`, with a client certificate from
the ClickHouse project's CA. Its write-ahead log, the volume `x402-metrics-wal`, holds the samples
while the VM can't be reached. node_exporter's textfile collector reads the host probe's files in
`/var/lib/x402/textfile`: `host-probe.prom`, the gauges of its last run, replaced whole each
minute, so its age is the probe's; and one file per counter (`watchdog_restarts_total.prom`,
`facilitator_failures_total.prom`), a total for each network, and for the router a watchdog total
with no network. An event appends a line to `events.log` beside them, and every run writes the
totals from its lines, so a new event shows within a minute and every file's age is the probe's. The agent scrapes each
network's facilitator too, by its name on `x402-metrics-testnet` or `x402-metrics-pubnet`, the
agent's network to that facilitator alone (`deploy/metrics/prometheus.yml`):
`METRICS_PORT` in each network's `compose.yaml` sets the port, and unset, the facilitator
serves no `/metrics` (0139). `METRICS_HOST` sets the address of `/metrics` and `LISTEN_HOST`
the routes'; each unset is every interface (0175, 0191). ClickHouse's own endpoint is on, but listens on
127.0.0.1 inside `app-clickhouse-1` (the explorer's
`crates/db-clickhouse/config.d/prometheus.xml`), so the agent can't reach it yet: only
`docker exec` or a scraper in that container's network namespace can. The VM lets only the CNs in
`metrics_writer_cns` write (soroban-infrastructure, `monitoring/`).

**The certificate,** as the CloudWatch agent's: the key was made on the server on 2026-11-18 as
`/srv/x402/metrics/creds/metrics-agent-key.2026-11-18.cred` (`metrics-agent-key.cred` links to
it), with `--name=metrics-agent-key`, and its CSR (`CN=x402-metrics-agent-production`,
`CA:FALSE`, `digitalSignature`, `clientAuth`) was signed by the CA for 365 days. The certificate
is `deploy/ansible/files/metrics-agent-production.crt`; the playbook checks it and that it is the
key's before it copies it. Issued by `soroban-internal-ca-2026`, serial
`03869E42EE8A16EB9F0060AABC2C0811`, valid until 2027-11-18 14:24:12 UTC. Renewal follows the
CloudWatch agent's, with these names, except its last step: the playbook restarts the agent when
it copies the new certificate, so there is no `systemctl start` to run.

**The admin step,** as `deploy` with sudo, after the playbook run from that merge:

```sh
sudo systemctl start x402-metrics
tail -n 20 /var/log/x402/metrics/agent.log   # no "remote_write" errors
cd /srv/x402/metrics && sudo docker compose exec -T agent \
  wget -qO- localhost:9090/metrics | grep prometheus_remote_storage_samples_total
```

On the VM, in Prometheus (`ssh -L 9090:localhost:9090 monitoring`), each of these answers for
`ch-prod-01`: `up{job="node"} == 1`, `up{job="facilitator"} == 1`,
`node_textfile_scrape_error == 0`, and `time() - node_textfile_mtime_seconds < 120` for all three
of the probe's files.

**The facilitator needs the agent's network to it.** `x402-metrics-testnet` is external to
testnet's project and to the agent's: the playbook creates it, so the facilitator can't start on a
server where the playbook never ran, or after a `docker network rm` of it.
`x402@testnet` then fails at once with `network x402-metrics-testnet declared as external, but could
not be found` in `/var/log/x402/testnet/facilitator.err.log`, five times, and stays `failed`
(`StartLimitBurst`): creating the network later doesn't bring it back. The fix:

```sh
sudo docker network create --internal --subnet 172.31.200.144/28 x402-metrics-testnet   # the playbook's task
sudo systemctl restart x402-metrics
sudo systemctl reset-failed x402@testnet && sudo systemctl start x402@testnet
```

The router and the metrics agent need mainnet's two networks the same way, `x402-router-pubnet` and
`x402-metrics-pubnet`, also while mainnet is off. Never `docker network prune` here: it removes a
network no container is on, as `x402-router-pubnet` is until the router's next restart, and that
restart then fails. The playbook makes a missing one again.

## pgBackRest

Backups of `postgres-testnet` leave the server with pgBackRest, from our own image (ADR 0011,
amended 2026-11-30). Postgres copies each finished WAL segment (about one a minute) into
`/var/lib/x402/wal/testnet`; `x402-wal-testnet@testnet.path` starts the push whenever a
segment waits, which sends them oldest first to the repository on the Storage Box, deletes each
after its push and touches `/var/lib/x402/last-ok/wal-push`. `x402-backup-testnet@testnet.timer`
takes a full backup at 02:30 UTC and touches `/var/lib/x402/last-ok/pgbackrest-backup`; 14 days of
backups and their WAL are kept. Both run `pgbackrest-testnet`, a one-off container of the image
below, as 5432, with `deploy/testnet/pgbackrest.conf`. Their output is in
`journalctl -u x402-wal-testnet@testnet` and `-u x402-backup-testnet@testnet`.

pgBackRest's own commands, with the units' credentials and settings (the units decrypt them;
after a reboot, start one unit first or run the `x402-creds` line):

```sh
cd /srv/x402/testnet
sudo /usr/local/libexec/x402/x402-creds testnet storage-box-ssh-key:5432 pgbackrest-cipher.conf:5432
sudo FACILITATOR_IMAGE=unused FACILITATOR_ADDRESS_TESTNET=unused CHANNELS_TESTNET=unused \
  OPENBAO_KEY_TESTNET=unused OPENBAO_KEY_VERSION_TESTNET=unused \
  docker compose run --rm --no-deps pgbackrest-testnet --stanza=testnet info
```

A failed push is retried once a minute while segments wait; Postgres keeps every segment it
couldn't copy in `pg_wal` and the folder keeps every one not yet pushed, so an outage costs disk,
not data: 16 MiB a minute (the lease closes a segment each minute), about 23 GB a day, on a disk
the ClickHouse project shares. The disk alarm fires at 80%; before the disk fills, fix the push.
`ALTER SYSTEM` can't stop the copies: `archive_command` is set with `-c` on Postgres's command
line, which overrides it until a restart. Never delete segments from the folder: one that was
never pushed leaves a gap no point-in-time restore can cross.

The backup retries twice, 20 minutes apart, like OpenBao's snapshot job (clear it with
`systemctl reset-failed` before a start by hand). After a long outage its last segment waits
behind the backlog, and a few hundred waiting segments take longer than `archive-timeout`
(5 minutes): that night's backup fails until the push has caught up, and a retry usually passes.

To stop the push, stop `x402-wal-testnet@testnet.path` before removing the marker
`/var/lib/x402/pgbackrest-stanza.testnet`: with the path unit running and the marker gone, each
start is skipped at once and the path unit stops at its trigger limit.

Postgres and pgBackRest run as 5432 (`x402-pg` on the host), not the images' 999, which is the
server's `pcp`. `x402-db-testnet@`'s start gives the data volume to 5432 when it finds it
otherwise (`x402-pg-owner`), so the first start after this change, and a new volume's first,
need no step by hand.

### First run

Once, in this order. Postgres stops for its restart (step 3), and `/settle` fails while it is down.
Run on 2026-12-02 with the tenth deploy (task 0026, history); the steps stay for a new server.
There the `backups` group is already on, so expect `wal-failing` between steps 3 and 5 and
`backup-age` until step 6.

1. **The credentials.** pgBackRest has a Storage Box sub-account of its own, so its key reaches
   neither OpenBao's snapshots (`data/openbao`) nor `data/.ssh`, which holds the read-only
   account's keys (OpenBao snapshots, the table of sub-accounts). Whoever holds the box's main
   account makes it: home `/x402/data/pgbackrest`, SSH on, External reachability off (Hetzner's
   network only), the public half below in its `authorized_keys`. It is `u595862-sub4` (made
   2026-12-02), named in `pgbackrest.conf`, with the box's host keys pinned under that name. The
   repository is `repo` in its home, apart from the account's `.ssh`: `repo1-path=/home/repo`,
   since pgBackRest takes only a path that starts with `/`; `u595862-sub3` reaches it by the
   relative path `pgbackrest/repo`.

   The key, in a root shell on the server, with the new account's name for `SUB`:

   ```sh
   umask 077; t=$(mktemp -d /run/x402-keygen.XXXXXX)
   ssh-keygen -q -t ed25519 -N '' -C "x402-pgbackrest@ch-prod-01 (SUB)" -f "$t/key"
   systemd-creds encrypt --with-key=host --name=storage-box-ssh-key "$t/key" /srv/x402/testnet/creds/storage-box-ssh-key.cred
   cat "$t/key.pub"; shred -u "$t/key"; rm -rf "$t"
   ```

   The passphrase, from the admin's machine at the root of this repo: made in this subshell's
   memory, then only in the credential (as the config file pgBackRest includes) and in the backup
   secret's `pgbackrest_cipher_pass`, with nothing else in the secret changing. Without it no
   backup can be read.

   ```sh
   (
   set -eu
   export AWS_PROFILE=soroban-admin AWS_REGION=eu-central-1
   id=x402/production/openbao-backup
   pass=$(openssl rand -base64 48 | tr -d '\n')
   cur=$(aws secretsmanager get-secret-value --secret-id $id --query SecretString --output text)
   [ "$(printf %s "$cur" | jq -r '.pgbackrest_cipher_pass // empty')" = "" ] || { echo "already set"; exit 1; }
   new=$(printf %s "$cur" | p=$pass jq -c '.pgbackrest_cipher_pass = env.p | .updated = (now | todate)')
   strip='del(.pgbackrest_cipher_pass, .updated)'
   [ "$(printf %s "$cur" | jq -S "$strip")" = "$(printf %s "$new" | jq -S "$strip")" ] || { echo "other fields changed"; exit 1; }
   printf '[global]\nrepo1-cipher-pass=%s\n' "$pass" | ssh SERVER \
     'umask 077; sudo systemd-creds encrypt --with-key=host --name=pgbackrest-cipher.conf - /srv/x402/testnet/creds/pgbackrest-cipher.conf.cred'
   printf %s "$new" | aws secretsmanager put-secret-value --secret-id $id --secret-string file:///dev/stdin --query VersionId --output text
   )
   ```

   **On a new server** the secret already holds `pgbackrest_cipher_pass` and the block above
   stops with "already set": the credential comes from the secret instead, again never on a disk:

   ```sh
   AWS_PROFILE=soroban-admin AWS_REGION=eu-central-1 aws secretsmanager get-secret-value \
     --secret-id x402/production/openbao-backup --query SecretString --output text |
     jq -r '"[global]\nrepo1-cipher-pass=" + .pgbackrest_cipher_pass' | ssh SERVER \
     'umask 077; sudo systemd-creds encrypt --with-key=host --name=pgbackrest-cipher.conf - /srv/x402/testnet/creds/pgbackrest-cipher.conf.cred'
   ```

2. **The playbook** from the reviewed commit (Provisioning): the `x402-pg` user, the WAL folders,
   `pgbackrest.conf`, the scripts and the units, the path unit and the timer enabled, not started.
   Nothing restarts.

3. **The restart,** which turns `archive_mode` on and gives the data to 5432. The chown of a
   volume that holds data runs here for the first time (the tests fake it, and the CI check and
   the rig start from new volumes), so rehearse it first on a copy, with `x402-pg-owner`'s own
   `find` and `chown`, and start Postgres on the copy with the image `compose.yaml` pins. Run the
   lines one at a time: a copy that fails would leave the start below on an empty volume, and a
   line that fails needs the last one, the cleanup, before a new try. The socket gets a tmpfs of
   5432's, as in production: the image's `/var/run/postgresql` is 999's, and Postgres as 5432
   couldn't make its lock file there.

   ```sh
   v=x402-production-postgres-testnet
   img=$(grep -o 'pgvector/pgvector:[^ ]*@sha256:[0-9a-f]*' /srv/x402/testnet/compose.yaml); echo "$img"
   sudo docker volume create $v-rehearsal
   sudo docker run --rm --user 0 --entrypoint sh -v $v:/from:ro -v $v-rehearsal:/to $img \
     -c 'cp -a /from/. /to/ && find /to -mindepth 1 -exec chown -h 5432:5432 {} + && chown 5432:5432 /to'
   sudo docker run -d --name x402-pg-rehearsal --network none --user 5432:5432 \
     --tmpfs /var/run/postgresql:uid=5432,gid=5432,mode=0700 -v $v-rehearsal:/var/lib/postgresql $img
   until sudo docker exec x402-pg-rehearsal pg_isready -q -U postgres; do sleep 2; done; sudo docker logs x402-pg-rehearsal 2>&1 | tail -3
   sudo docker exec x402-pg-rehearsal psql -U postgres -d x402 -Atc "select count(*) from pg_tables where schemaname = 'public'"   # 15 on 2026-12-02
   sudo docker rm -f x402-pg-rehearsal && sudo docker volume rm $v-rehearsal
   ```

   The copy is of a running database, so Postgres recovers it first; what this looks for is a
   start refused for permissions. Then the restart, the window of "A change under `deploy/`"
   (step 3), each line once the one before has ended without an error:

   ```sh
   sudo systemctl stop x402@testnet
   sudo systemctl restart x402-db-testnet@testnet
   sudo systemctl start x402@testnet
   sudo grep x402-pg-owner /var/log/x402/testnet/postgres-testnet.log   # … chowning it to 5432:5432
   ```

   Segments start to wait in `/var/lib/x402/wal/testnet`, about one a minute, until step 5.

4. **The repository.** Check the account first: logged in with its key, `pwd` answers `/home`,
   its home lists only `.ssh`, and `/` can't be read. Then, with the `info` command above in place
   of `info`:

   ```sh
   … pgbackrest-testnet --stanza=testnet stanza-create
   ```

   `check` waits for a segment it switches to reach the repository, which only the push sends, so
   it comes after step 5. A host key or path error stops `stanza-create`, and
   so does a box without the SFTP extension `fsync@openssh.com`, which pgBackRest syncs each file
   with (`FileSyncError`, code 52; Hetzner's docs don't say; our box takes it, 2026-12-02). On a
   box without it, the segments only wait in the folder.

5. **The push and the timer,** after the marker their conditions wait for:

   ```sh
   sudo touch /var/lib/x402/pgbackrest-stanza.testnet
   sudo systemctl start x402-wal-testnet@testnet.path x402-backup-testnet@testnet.timer
   systemctl is-active x402-wal-testnet@testnet   # wait for inactive: the first push ended
   sudo ls /var/lib/x402/wal/testnet; ls -l /var/lib/x402/last-ok/wal-push   # empty; touched
   … pgbackrest-testnet --stanza=testnet check
   ```

   The first push sends every segment that waited since step 3 in one run (35 on 2026-12-02),
   then one a minute. `check` switches to a new segment and passes once the push has sent it.

6. **The first backup,** by hand, then `info` lists it and `verify` passes:

   ```sh
   sudo systemctl start x402-backup-testnet@testnet
   … pgbackrest-testnet --stanza=testnet info
   … pgbackrest-testnet --stanza=testnet verify
   ```

`verify` exits 0 even when it finds errors: read its output, which lists nothing between
`verify command begin` and `verify command end` when every file it holds is sound (task 0169 will
check it weekly; until then, read it by hand). It doesn't see a WAL segment that is gone: step 5
of the restore drill (below) looks for those. Done when `check` and `verify` pass, the folder stays near
empty, `wal-push` stays fresh, and the next night's timer adds a backup.

### A restore

The Postgres image has no pgBackRest, so the restored Postgres can't run pgBackRest's own
`restore_command`: pgBackRest restores the files and fetches the WAL into a folder, and Postgres
copies from there. `deploy/test/live/pgbackrest/run.sh` does exactly this on a machine of its own.

Into testnet's own volume, which replaces the database: the facilitator and the portal are
down from step 1 to step 6, and anything after the last pushed segment is lost.

1. Stop them, Postgres, the push and the timer, and check that Postgres is down before step 2
   empties its volume:

   ```sh
   sudo systemctl stop x402@testnet x402-portal@production x402-db-testnet@testnet \
     x402-wal-testnet@testnet.path x402-backup-testnet@testnet.timer
   systemctl is-active x402-db-testnet@testnet   # inactive
   ```

2. Keep the old data until the restore is checked, then empty the volume (any small image will
   do; the pgBackRest one is on the server):

   ```sh
   v=x402-production-postgres-testnet
   docker volume create $v-old
   docker run --rm --user 0 --entrypoint sh -v $v:/from -v $v-old:/to IMAGE -c 'cp -a /from/. /to/ && rm -rf /from/*'
   sudo /usr/local/libexec/x402/x402-pg-owner $v   # the empty volume to 5432
   ```

3. Pick the backup (`info`: its label and its `wal start`) and restore it, the volume mounted at
   `/restore`:

   ```sh
   … run --rm --no-deps -v x402-production-postgres-testnet:/restore pgbackrest-testnet \
     --stanza=testnet --set=LABEL --pg1-path=/restore/18/docker restore \
     "--recovery-option=restore_command=cp /wal-restore/%f %p"
   ```

4. The WAL from the backup's `wal start` onward, not all 14 days of it (about 1,400 segments a
   day, 16 MiB each), with `archive-get` into a volume the restored Postgres mounts at
   `/wal-restore` (the loop is in `run.sh`; start it at that segment).
5. Start Postgres on the volume with that folder mounted and wait: it replays the WAL until the
   folder runs out, then opens. Stop it.
6. Check the data, then start Postgres's unit, the facilitator, the portal, the push and the
   timer. Remove `$v-old` once the restored database has served for a while.

**Steps 4 and 5 have no commands here for the live volume.** The drill below has them for a copy:
it gives the `/wal-restore` mount on the command line. A restore into the live volume, or on a new
server (which sub-account's key, which path), gets its steps in 0038.

The restored database keeps the role password it had at the backup: the entrypoint skips its init
on a volume that holds data. If `postgres-password.testnet` changed since, set it again
(`ALTER ROLE postgres PASSWORD …` over the socket) before the facilitator starts.

### The database's restore drill

It restores a network's backup into a copy on the server and compares the copy's rows with the
live database's. Run it on testnet first, then on mainnet: both before the first seller's key on
mainnet, then every quarter, and after a new Postgres image, a new pgBackRest that needs it (Its
image, below) or a new passphrase. Not during a deploy or around 02:30 UTC, the timer's backup.

The live database keeps running, and the drill only reads it. The copy has volumes of its own, no
network and no port, and archives no WAL. Everything the drill makes is named `x402-drill-…`.

Use one `bash` shell on the server for all six steps, and paste one block at a time, with its `{`
and `}`: without them `sudo` swallows the lines pasted after it. **If a step fails or the shell is
lost, go to step 6,** then start again from step 1.

1. **The network and the space:**

   ```sh
   {
   n=testnet   # then pubnet
   dc() { sudo /usr/local/libexec/x402/x402-compose $n "$@"; }
   live() { dc exec -T postgres-$n psql -U postgres -d x402 -XAtq -v ON_ERROR_STOP=1; }
   copy() { sudo docker exec -i x402-drill-postgres psql -U postgres -d x402 -XAtq -v ON_ERROR_STOP=1; }
   sudo docker ps -aq --filter name=x402-drill-; sudo docker volume ls -q --filter name=x402-drill-   # nothing
   live <<< "SELECT pg_size_pretty(pg_database_size('x402'))"
   df -h "$(sudo docker info --format '{{.DockerRootDir}}')"
   }
   ```

   The copy takes the database's size and up to about 1 GB more. The disk must stay under 80%,
   where its alarm fires.

2. **A fresh backup, then the live rows.** After a fresh backup there are only a few WAL segments
   to fetch; after last night's, up to 23 GB. Each row is saved as its table's name and a hash, so
   no key or payment is printed. The first line is the read's position in the WAL, where step 3
   stops the copy. `check` comes last: it waits until the WAL up to there is in the repository.

   ```sh
   {
   sudo systemctl start x402-backup-$n@$n && echo "backup ok"   # backup ok
   d=$(umask 077; mktemp -d /tmp/x402-drill-rows.XXXXXX)
   rows="BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
   SELECT pg_current_wal_insert_lsn();
   SELECT 'tables', tablename FROM pg_tables WHERE schemaname = 'public';
   SELECT format('SELECT %L, md5(t::text) FROM public.%I t', tablename, tablename)
     FROM pg_tables WHERE schemaname = 'public' \gexec
   COMMIT;"
   live <<< "$rows" > "$d/live" && lsn=$(head -n 1 "$d/live") && echo "$lsn"   # such as 0/5000028
   dc run --rm --no-deps pgbackrest-$n --stanza=$n check   # … check command end: completed successfully
   }
   ```

3. **The restore** into two new volumes: the files, then the WAL from the backup's first segment
   on. Its container mounts the live volume too, read-only, and writes only to the new ones.

   ```sh
   {
   for v in x402-drill-postgres x402-drill-wal; do
     sudo docker volume create $v && sudo /usr/local/libexec/x402/x402-pg-owner $v   # … chowning it to 5432:5432
   done
   time dc run --rm --no-deps --name x402-drill-restore -v x402-drill-postgres:/restore -v x402-drill-wal:/wal-restore \
     -e PGBACKREST_STANZA=$n -e PGBACKREST_PG1_PATH=/restore/18/docker --entrypoint sh pgbackrest-$n -c '
     set -eu
     pgbackrest restore --type=lsn --target="$1" --target-exclusive --target-action=promote \
       "--recovery-option=restore_command=cp /wal-restore/%f %p"
     first=$(sed -n "s/^START WAL LOCATION:.*(file \([0-9A-F]*\))/\1/p" /restore/18/docker/backup_label)
     id=$(pgbackrest repo-ls "archive/$PGBACKREST_STANZA" | sort -t- -k2n | tail -n 1)   # the current cluster
     for f in $(pgbackrest repo-ls --recurse "archive/$PGBACKREST_STANZA/$id" | grep -oE "[0-9A-F]{24}-" | tr -d - | sort -u | sed -n "/$first/,\$p"); do
       pgbackrest archive-get "$f" "/wal-restore/$f"
     done
     echo "WAL segments: $(ls /wal-restore | wc -l)"' sh "$lsn"
   }
   ```

   It prints `restore backup set` with today's label, and ends with `WAL segments:` and a number
   above 0. `real` is how long it took.

4. **The copy starts** and replays that WAL up to step 2's position:

   ```sh
   {
   img=$(grep -o 'pgvector/pgvector:[^ ]*@sha256:[0-9a-f]*' /srv/x402/$n/compose.yaml)
   sudo docker run -d --name x402-drill-postgres --network none --user 5432:5432 --memory 1g \
     --tmpfs /var/run/postgresql:uid=5432,gid=5432,mode=0700 \
     -v x402-drill-postgres:/var/lib/postgresql -v x402-drill-wal:/wal-restore:ro \
     "$img" postgres -c archive_mode=off
   time for i in $(seq 60); do [ "$(copy <<< 'SELECT pg_is_in_recovery()' 2> /dev/null)" = f ] && break; sleep 2; done
   sudo docker logs x402-drill-postgres 2>&1 | grep 'recovery stopping\|recovery ended\|ready to accept connections'
   }
   ```

   It prints `recovery stopping before WAL location (LSN)` with step 2's position or one just after
   it, then `ready to accept connections`. If WAL is missing on the way, the copy doesn't start:
   `FATAL: recovery ended before configured recovery target was reached`.

5. **The comparison,** then the rest of the repository:

   ```sh
   {
   copy <<< "$rows" > "$d/copy"
   sed 1d "$d/copy" | cut -d'|' -f1 | sort | uniq -c   # the rows per table; an empty one has no line
   diff <(sed 1d "$d/live" | sort) <(sed 1d "$d/copy" | sort) && echo "every row is the same"
   copy <<< "SELECT to_timestamp(s.created_at / 1000), s.state, h.hash
     FROM settlements s JOIN settlement_hashes h USING (key) ORDER BY s.created_at DESC LIMIT 3"   # payments, at least one
   dc run --rm --no-deps -e PGBACKREST_STANZA=$n --entrypoint bash pgbackrest-$n -c '
     first=$(pgbackrest info | sed -n "/db (current)/,/db (prior)/s/.*wal start.stop: \([0-9A-F]*\).*/\1/p" | head -n 1)
     id=$(pgbackrest repo-ls "archive/$PGBACKREST_STANZA" | sort -t- -k2n | tail -n 1)
     last=$((16#${first:8:8} * 256 + 16#${first:16:8} - 1))   # 256 segments in each log file
     for f in $(pgbackrest repo-ls --recurse "archive/$PGBACKREST_STANZA/$id" | grep -oE "[0-9A-F]{24}-" | tr -d - | sort -u); do
       [[ $f < $first ]] && continue
       i=$((16#${f:8:8} * 256 + 16#${f:16:8}))
       [ $i -le $((last + 1)) ] || { echo "MISSING: $((i - last - 1)) before $f"; gap=1; }
       last=$i
     done
     [ -n "$f" ] && [ -z "$gap" ] && echo "no WAL missing from $first to $f"'
   }
   ```

   ```sh
   dc run --rm --no-deps pgbackrest-$n --stanza=$n verify   # nothing between command begin and command end
   ```

   - **Every table must be the same,** `leases` and `rate_limits` too: the copy stops where the live
     rows were read, so later traffic can't differ. A `diff` line is a table and a row's hash, `<`
     only live, `>` only in the copy. A row written in the very instant of the read can show up:
     do step 6 and run the drill again. If it differs again, keep the copy and find out why.
   - **`no WAL missing`** covers every backup kept, from the oldest one on. After `MISSING`, a
     restore from a backup before the gap can't get past it: find out why.
   - **`verify`** checks the files that are there, never that one is gone. It can take long.

   Then, on the admin's machine, that the backup secret holds the server's passphrase: without the
   server, only the secret's opens the backups. Once for both networks:

   ```sh
   (
   set -euo pipefail
   here=$(AWS_PROFILE=soroban-admin aws secretsmanager get-secret-value --region eu-central-1 \
     --secret-id x402/production/openbao-backup --query SecretString --output text |
     jq -er '.pgbackrest_cipher_pass | select(. != "")' | shasum -a 256) || { echo "stopped: no passphrase in the secret"; exit 1; }
   for n in testnet pubnet; do
     there=$(ssh SERVER "sudo systemd-creds decrypt --name=pgbackrest-cipher.conf /srv/x402/$n/creds/pgbackrest-cipher.conf.cred - |
       sed -n 's/^repo1-cipher-pass=//p' | sha256sum") || { echo "stopped: ssh failed"; exit 1; }
     [ "$here" = "$there" ] && echo "$n: the same passphrase" || echo "$n: NOT the secret's passphrase"
   done
   )
   ```

6. **Removal,** from any point, in any shell. It names only the drill's own objects. Docker's
   "No such container" is normal for one that was never made or is already gone:

   ```sh
   {
   sudo docker rm -f x402-drill-restore x402-drill-postgres
   sudo docker volume rm -f x402-drill-postgres x402-drill-wal
   rm -rf /tmp/x402-drill-rows.*
   sudo docker ps -aq --filter name=x402-drill-; sudo docker volume ls -q --filter name=x402-drill-   # nothing
   }
   ```

Record the result in the task that ran it: the date, the network, the backup's label, how long
steps 3 and 4 took, and step 5's results.

### A new cluster

A new `initdb` (a lost or recreated volume) has a new system id, which the repository refuses:
the push fails with `[103]`, the backup with `[051]`, `check` with `[028]`. A Stellar testnet
reset doesn't cause one: it changes the network, not our database. Before Postgres first starts
on the new volume:

1. Stop the path unit and the timer, and empty the WAL folder: a segment of the old cluster left
   there fails every push with `[044]`, and when the new cluster reaches the same name,
   `archive_command`'s `cmp` refuses its segment and WAL piles up in `pg_wal`.
2. Start Postgres, then `… pgbackrest-testnet --stanza=testnet stanza-upgrade`, which accepts a
   new system id as well as a new major version.
3. Start the path unit and the timer, and take a full backup by hand (First run, step 6).

### Its image

`deploy/pgbackrest/Dockerfile`: `debian:trixie-slim` and the PostgreSQL project's package, both
pinned, running as `postgres` (5432:5432), the owner of Postgres's files once task 0026 moves
them off 999, the server's `pcp` (ADR 0011). CI builds and checks it on
every pull request (`deploy/scripts/check-pgbackrest-image.sh`: the version, the uid, a writable
log directory). `.github/workflows/pgbackrest-image.yml` builds, checks and pushes it to
`ghcr.io/rumblefishdev/x402-pgbackrest`, tagged with the commit, on a push to `develop` that
changes it, and by hand. It deploys nothing: its job summary prints the digest, and a reviewed
change pins that digest in `deploy/testnet/compose.yaml`.

- After the first push: the GHCR package `x402-pgbackrest` made public, so the server pulls
  without a login.
- A new pgBackRest: read its release notes (a change to the repository format or to
  `archive-push` needs a restore drill after it), list the package versions with
  `curl -fsSL https://apt.postgresql.org/pub/repos/apt/dists/trixie-pgdg/main/binary-amd64/Packages.gz | gunzip | grep -A1 '^Package: pgbackrest$'`,
  set `PGBACKREST_VERSION`, merge, and pin the new digest. A rebuild with the old version fails
  once PGDG drops it from the repository (it keeps about three versions): every pull request's
  `pgbackrest-image` CI job then fails, whatever the pull request changes, and the bump is due.
- PGDG's apt key is `deploy/pgbackrest/pgdg.asc`, kept in the repo. A new one: download it,
  check its fingerprint (`gpg --show-keys`) against the PostgreSQL wiki's, and replace the file.
- A new base image: Dependabot opens a pull request to `develop` each week Debian has republished
  `debian:trixie-slim` (`.github/dependabot.yml`), which carries Debian's security fixes. Merge
  it, then pin the digest the image workflow prints, as above. By hand:
  `docker buildx imagetools inspect debian:trixie-slim` for the digest.

## Moving testnet to /srv/x402/testnet (task 0126)

Done on 2026-12-14, from the promotion `5f91cd9e`. Its one-off steps are no longer in the playbook
(the guard, the removal of the old files, the disabling of the old instances), so T+6 and a rollback
use that commit's playbook, never a later one: a later run would enable the `@testnet` instances
beside re-enabled `@production` ones, and both would start at the next boot.

Once, on the server that ran testnet's units as `@production` in `/srv/x402/production`. After it,
testnet's compose file, deploy script, pgBackRest config, `.env`, digests and credentials live in
`/srv/x402/testnet`, its units run as `@testnet`, and its log files are under
`/var/log/x402/testnet`. The shared unit stays in `/srv/x402/production`: the portal, the tunnel
(now its own project, `tunnel.compose.yaml`) and the CloudWatch agent's key and certificate. The
Compose project, its networks and its data volume keep their `production` names: Docker can't
rename a volume, and renaming the rest would lengthen this break; task 0172 renames them, one at a
time, and the log groups and other AWS names with them.

`/settle` and the portal are down from T+0 until the tunnel is back, about T+14 when the drain and
Postgres take their whole stop limits (200 s and 150 s). Each step names its rollback; nothing moves, everything is copied,
so until the cleanup the old files are still where the old units read them.

**Before.**

1. Post the window in the team's channel. The alarms below fire and resolve on their own: nothing
   here silences them, as in the drills' stop windows (monitoring.md, Drills).
2. Freeze `deploy/production`: no merge into it and no run of **Deploy production** or **Deploy
   portal production** until the end, beyond the promotion that carries this change. Leave the
   runs that promotion starts waiting for approval: run now, **Deploy production** would deploy
   through the old directory, and a portal deploy would start the portal mid-move. T+14 approves
   them. Agree who approves: the `production` and `production-portal` environments refuse the
   approval of whoever pushed the promotion, so the operator who pushed it needs a second reviewer at T+14, and no
   other reviewer approves before then.
3. A fresh backup, and a push that works:

   ```sh
   sudo systemctl start x402-backup-testnet@production   # waits until the backup ends
   echo $(( $(date +%s) - $(stat -c %Y /var/lib/x402/last-ok/wal-push) ))   # under 120
   ```

4. Copy, never move, testnet's files into the new directory. The credentials keep their dated
   versions and the symlinks to the active ones (`cp -a`); they decrypt anywhere, since
   `systemd-creds` binds a credential to its name and the host key, not its path:

   ```sh
   sudo install -d -o x402 -g x402 -m 0755 /srv/x402/testnet
   sudo install -d -o root -g root -m 0700 /srv/x402/testnet/creds
   sudo cp -p /srv/x402/production/.env /srv/x402/testnet/
   sudo sh -c 'cd /srv/x402/production/creds && cp -a database-url.testnet* rpc-urls.testnet* \
     approle-role-id.testnet* approle-secret-id.testnet* postgres-password.testnet* \
     storage-box-ssh-key* pgbackrest-cipher.conf* /srv/x402/testnet/creds/'
   sudo ls -la /srv/x402/production/creds /srv/x402/testnet/creds   # the same names, sizes, links
   # No link with an absolute target: it would still point into the old directory, and break at
   # the first restart after the cleanup. Prints nothing.
   sudo find /srv/x402/testnet/creds -type l -lname '/*'
   # Each one decrypts from the new directory, the two that only a WAL push reads too. Prints nothing.
   for n in database-url.testnet rpc-urls.testnet approle-role-id.testnet approle-secret-id.testnet \
     postgres-password.testnet storage-box-ssh-key pgbackrest-cipher.conf; do
     sudo systemd-creds decrypt --name="$n" "/srv/x402/testnet/creds/$n.cred" - >/dev/null || echo "failed: $n"
   done
   ```

   The digests are copied at T+0, once nothing can change them.

   OpenBao's two files too: the playbook puts mainnet's listener in them (Mainnet's unit), T+11
   starts it on them, and no commit of `deploy/production` has testnet moved and the old ones:

   ```sh
   sudo sh -c 'cd /srv/x402/openbao && cp -p compose.yaml compose.yaml.before && cp -p config.hcl config.hcl.before'
   ```

   Rollback: `sudo rm -r /srv/x402/testnet`. Nothing else changed.

**T+0, stop testnet's units,** each line once the one before has ended:

```sh
sudo systemctl stop x402-watchdog@production.timer
sudo systemctl stop x402-portal@production
sudo systemctl stop x402@production   # the drain, up to 200 s
sudo systemctl stop x402-wal-testnet@production.path x402-backup-testnet@production.timer
sudo systemctl stop x402-db-testnet@production   # up to 150 s
sudo systemctl stop x402-tunnel@production
sudo cp -p /srv/x402/production/digest /srv/x402/production/digest.good /srv/x402/testnet/
ls -l /srv/x402/testnet/digest /srv/x402/testnet/digest.good   # both there: the playbook doesn't check them
```

The digests are copied here and not in Before: a deploy approved between the two would leave the
copies naming an older image than the one that migrated the database.

The portal stops too: no one reaches it while the tunnel is down, and its old unit wants testnet's
database as `x402-db-testnet@production`, so a restart of it would start that again.

Rollback: start them again in the other order: `x402-db-testnet@production`, `x402@production`,
`x402-tunnel@production`, `x402-portal@production`, then the path, the backup timer and the
watchdog timer.

**T+5, remove the stopped containers.** First, nothing uses the data volume:

```sh
sudo docker ps --filter volume=x402-production-postgres-testnet   # the header line only
# A `pgbackrest-testnet` container here is a WAL push still running: wait for it to end.
# `docker rm` refusing a running container means one of T+0's units still runs: go back to T+0.
sudo docker rm x402-production-facilitator-1 x402-production-postgres-testnet-1 \
  x402-production-cloudflared-1
```

They hold no state: the data is on the external volume. A stopped container keeps its old secret
mounts, which point into `/run/x402/production`, and the tunnel's now belongs to another project,
so the new units start new ones. The search model's container stays, and `x402@testnet`'s `up`
makes it again: the promotion also changes the image name it starts from, to testnet's label. Until
the model has loaded, search answers by words alone. Rollback: none needed; the old units make
their containers again.

If the server rebooted between T+0 and T+6, the old units started again at boot: repeat T+0 and
T+5 before the playbook.

**T+6, the playbook** from the promotion's commit on `deploy/production`, `5f91cd9e` (The playbook).
It stops at its first task, changing nothing, while `x402@production` or
`x402-db-testnet@production` still runs or before testnet's `.env` is copied: then finish T+0 or the
copy and run it again. It copies testnet's files into `/srv/x402/testnet` and the tunnel's compose
file into `/srv/x402/production`, removes `compose.yaml`, `deploy.sh` and `pgbackrest.conf` from
`/srv/x402/production`, points the deploy key and its sudo rule at `x402-deploy@testnet`, disables
the `@production` instances of testnet's units, enables the `@testnet` ones, starts
`x402-watchdog@testnet.timer` (it does nothing while `x402@testnet` is down), and restarts the
CloudWatch agent on its new file paths.

The same run brings testnet's RPC URL list as a file (The RPC URL list): the facilitator started at
T+11 reads the list beside its compose file and decrypts no RPC credential. The copied
`rpc-urls.testnet*.cred` files stay in testnet's `creds` directory: they map the fingerprints
logged before, and a rollback to the old layout reads them again.

**T+11, start the new units,** each line once the one before has ended:

```sh
# OpenBao, on the config with mainnet's listener: here, since `/settle` is down anyway, and before
# the facilitator, whose start signs once, so its `signer` ok below shows that OpenBao signs.
sudo systemctl restart x402-openbao
sudo sh -c 'cd /srv/x402/openbao && docker compose exec -T openbao bao status'   # Sealed false, a few seconds after the start
sudo sh -c 'cd /srv/x402/openbao && docker compose exec -T openbao test -S /run/openbao/pubnet/bao.sock' && echo ok
sudo systemctl start x402-db-testnet@testnet   # up to 60 s, until Postgres accepts connections
sudo systemctl start x402@testnet
# ready, listed and signer ok within 120 s: repeat until it says so
sudo /usr/local/libexec/x402/x402-compose testnet exec -T facilitator \
  node -e "fetch('http://'+process.env.LISTEN_HOST+':4021/health').then((r) => r.text()).then(console.log)"
sudo systemctl start x402-tunnel@production
sudo systemctl start x402-portal@production   # its new unit names testnet's database
sudo systemctl start x402-wal-testnet@testnet.path x402-backup-testnet@testnet.timer \
  x402-watchdog@testnet.timer
```

If OpenBao doesn't start or stays sealed, put its old files back and go on: testnet needs nothing
of the new ones, and mainnet's listener waits for another day. Put back its unit of that time too:
today's waits for mainnet's socket, which the old files don't make. The next playbook run would copy the
new ones back, for OpenBao to start on at its next restart: before it, take the listener and its
volume out of `deploy/openbao/` by pull request.

```sh
sudo sh -c 'cd /srv/x402/openbao && cp -p compose.yaml.before compose.yaml && cp -p config.hcl.before config.hcl'
sudo systemctl reset-failed x402-openbao; sudo systemctl restart x402-openbao
```

**T+14, check it.**

```sh
curl -s https://x402-facilitator.sorobanscan.com/health   # ready, listed, signer ok
curl -s https://x402-portal.sorobanscan.com/health        # {"ready":true}
systemctl list-units 'x402*'   # no @production instance of testnet's units, every @testnet one active
sudo /usr/local/libexec/x402/x402-host-probe   # no warning on stderr
sudo ls /var/lib/x402/wal/testnet; ls -l /var/lib/x402/last-ok/wal-push   # empty within minutes; fresh
sudo tail -n 3 /var/log/x402/testnet/facilitator.log   # the new file grows
sudo docker inspect --format '{{ index .Config.Labels "com.docker.compose.project.working_dir" }}' \
  x402-production-facilitator-1   # /srv/x402/testnet
sudo docker inspect --format '{{ range .Mounts }}{{ println .Source }}{{ end }}' \
  x402-production-postgres-testnet-1 | grep /run/x402/   # each under /run/x402/testnet
```

If either of the last two is wrong, the units reused the old containers: stop `x402@testnet` and
`x402-db-testnet@testnet`, then repeat T+5's `docker rm` and T+11's starts.

Then approve the promotion's waiting **Deploy production** run, and its **Deploy portal
production** run if it started one. The deploy key's forced command is now
`/srv/x402/testnet/deploy.sh`, so the run deploys the promoted image through the new directory
and the deploy user's new sudo rule, and GitHub records the deployment. It restarts the
facilitator, a drain of seconds while `/settle` is idle:

```sh
sudo grep -c 'command="/srv/x402/testnet/deploy.sh"' /var/lib/x402-deploy/.ssh/authorized_keys   # 1
sudo tail -n 3 /var/log/x402/testnet/deploy.log   # once the run ends: deployed sha256:…
```

Only if the run can't be approved (it was rejected, or it waited past GitHub's 30 days), deploy
the running image by hand through the forced command's script instead, the same check of the
sudo rule and the directory; the promoted image then waits for a **Deploy production** run started
by hand on `deploy/production`:

```sh
sudo -u x402-deploy env SSH_ORIGINAL_COMMAND="$(sudo cat /srv/x402/testnet/digest.good)" \
  /srv/x402/testnet/deploy.sh
sudo tail -n 3 /var/log/x402/testnet/deploy.log   # deployed sha256:…
```

Expected alarms, each resolved once its series is back: `uptime` (about 7 minutes after T+0),
`target-down` for the facilitator's target, `facilitator-silent` (10 minutes), `wal-stale` (no
push for 10 minutes), `portal-uptime` while its group is on, and `search-words-only` or
`search-model-down` while the search model loads again. Any other alarm is not the move's.

**Rollback after the playbook ran.** The old commit's playbook puts the old layout back, but the
old units read testnet's `.env`, digests and credentials in `/srv/x402/production` as they were
at the copy in Before; a deploy or a new credential since then is only in `/srv/x402/testnet`. So
first stop the new units and copy those back, the credentials with their dated versions and
links. Once the cleanup ran, this copy-back is the only rollback: the old files are gone.

If the public address already goes to the router (The router, The switch), first set its route back
to `http://facilitator:4021` and check it: the old tunnel can't reach the router, so every public
request would fail. Since task 0191 the tunnel isn't on testnet's `edge` network, so first join it:
`sudo docker network connect x402-production-edge x402-tunnel-production-cloudflared-1`.

```sh
curl -s https://x402-facilitator.sorobanscan.com/health   # `ready`, and no `networks` key: the facilitator answers
```

Then, on the server:

```sh
sudo systemctl stop x402-portal@production   # first: its restart would start the database again
sudo systemctl disable --now x402-watchdog@testnet.timer x402-wal-testnet@testnet.path \
  x402-backup-testnet@testnet.timer x402@testnet x402-db-testnet@testnet
sudo systemctl stop x402-tunnel@production
sudo docker ps --filter volume=x402-production-postgres-testnet   # the header line only, as in T+5
sudo docker rm x402-production-facilitator-1 x402-production-postgres-testnet-1 \
  x402-tunnel-production-cloudflared-1
sudo cp -p /srv/x402/testnet/.env /srv/x402/testnet/digest /srv/x402/testnet/digest.good \
  /srv/x402/production/
sudo sh -c 'cd /srv/x402/testnet/creds && cp -a ./* /srv/x402/production/creds/'
```

Then the playbook from `deploy/production`'s commit before the promotion
(`git switch --detach 56c3b77a`, the rest as in The playbook): it copies the old files back,
re-enables the `@production` instances and the old agent config. Start them as in T+0's rollback.
To move again after this rollback, run the whole section from T+0 with `5f91cd9e`'s playbook: a
later one no longer stops while the old units run, nor disables them.

**Cleanup, a day later,** once testnet ran a night's backup from the new directory (`backup-age`
OK): testnet's leftovers in the shared unit's directories.

```sh
sudo rm /srv/x402/openbao/compose.yaml.before /srv/x402/openbao/config.hcl.before
sudo rm /srv/x402/production/.env /srv/x402/production/digest /srv/x402/production/digest.good \
  /srv/x402/production/digest.next
# Labels a deploy put on images under the old directory's name, if one ran before the move: no
# deploy lists them again, and they would keep their images on the disk.
sudo docker image ls --format '{{.Repository}}:{{.Tag}}' x402-facilitator-production |
  xargs -r sudo docker image rm
# An image a deploy before the move kept has no label of testnet's, so no deploy removes it. Of the
# facilitator's images, remove each whose digest is in neither of testnet's digest files.
sudo docker image ls --digests ghcr.io/rumblefishdev/x402-facilitator
cat /srv/x402/testnet/digest /srv/x402/testnet/digest.good
sudo docker image rm ghcr.io/rumblefishdev/x402-facilitator@sha256:…   # once for each such digest
sudo sh -c 'cd /srv/x402/production/creds && rm database-url.testnet* rpc-urls.testnet* \
  approle-role-id.testnet* approle-secret-id.testnet* postgres-password.testnet* \
  storage-box-ssh-key* pgbackrest-cipher.conf*'
sudo sh -c 'cd /run/x402/production && rm -f database-url.testnet rpc-urls.testnet \
  approle-role-id.testnet approle-secret-id.testnet postgres-password.testnet \
  storage-box-ssh-key pgbackrest-cipher.conf deploying migrating'
sudo ls -la /srv/x402/production /srv/x402/production/creds /run/x402/production   # the shared unit's only
```

The old log files in `/var/log/x402/production` stop growing; the rotation empties them within 30
days, after which `facilitator.log`, `facilitator.err.log`, `postgres-testnet.log`, `deploy.log`,
their rotations and the `emf/` symlink there can go. So can `/var/log/x402/testnet/emf`: the CloudWatch agent
no longer reads it, since the facilitator's metrics go to Prometheus (0139).

## Mainnet's unit

Mainnet's facilitator (ADR 0016): a unit of its own beside testnet's, with nothing of testnet's
but the backups' repository. `deploy/pubnet/compose.yaml` is Compose project `x402-pubnet` in
`/srv/x402/pubnet`: the facilitator, the search model, `migrate-pubnet`, `postgres-pubnet` and
`pgbackrest-pubnet`, on its own networks (`x402-pubnet-edge`, `-db`, `-search`) and on its own
two to the router, as `facilitator-pubnet`, and the metrics agent, as `facilitator-pubnet-metrics`
(`x402-router-pubnet`, `x402-metrics-pubnet`); it shares no network with testnet's facilitator. Its database is
`x402-pubnet-postgres-pubnet`, its OpenBao socket `/run/openbao/pubnet/bao.sock` in
`x402-openbao-pubnet`, its credentials in `/srv/x402/pubnet/creds`. Its units are `x402@pubnet`,
`x402-db-pubnet@pubnet`, `x402-deploy@pubnet`, `x402-watchdog@pubnet.timer`,
`x402-wal-pubnet@pubnet.path` and `x402-backup-pubnet@pubnet.timer`. `x402@pubnet` is skipped until
a deploy writes `digest`; the last two until their marker exists (Opening mainnet, step 4).

Its backups go to testnet's repository on the Storage Box under the stanza `pubnet`, with the same
key and passphrase. Its stamps are in `/var/lib/x402/last-ok/pubnet/`, so they never make
testnet's look fresh.

Its RPC URL list is guarded against a hand edit as testnet's (The RPC URL list).

Its signals and alarms are testnet's, each under `network="stellar:pubnet"`
([monitoring](monitoring.md)). One reads testnet alone: the sellers probe, until
task 0196 adds mainnet's sellers to it. Still to come with task 0171: a deploy from GitHub. **Deploy pubnet** refuses in its first job until the
`production-pubnet` environment has its reviewers.

Its `/srv/x402/pubnet/.env` has no defaults: its facilitator doesn't start while one of these is
empty.

```sh
FACILITATOR_ADDRESS_PUBNET=  # its OpenBao key's account (G…)
CHANNELS_PUBNET=             # its channels, never testnet's
OPENBAO_KEY_PUBNET=stellar-pubnet
OPENBAO_KEY_VERSION_PUBNET=1
```

### Testnet's commands, for mainnet

Write `pubnet` for `testnet` and `PUBNET` for `TESTNET` in a procedure's units, paths, services and
variables: The RPC URL list, A refused image, Long migrations, The watchdog, pgBackRest, its drill
and a restore, and [monitoring](monitoring.md)'s steps. A test holds mainnet's files to testnet's
under that rule (`deploy/test/parity.test.ts`). What the rule doesn't give:

| For                           | Testnet                                                        | Mainnet                                                       |
| ----------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------- |
| the Compose project           | `x402-production`                                              | `x402-pubnet`                                                 |
| the database's volume         | `x402-production-postgres-testnet`                             | `x402-pubnet-postgres-pubnet`                                 |
| the backups' and WAL's stamps | `/var/lib/x402/last-ok/`                                       | `/var/lib/x402/last-ok/pubnet/`                               |
| Horizon                       | `https://horizon-testnet.stellar.org`                          | `https://horizon.stellar.org`                                 |
| the SDK's passphrase          | `Networks.TESTNET`                                             | `Networks.PUBLIC`                                             |
| the fee account's XLM         | friendbot                                                      | Topping up the fee account, Mainnet                           |
| a deploy or a rollback        | **Deploy production**                                          | by hand (below), until **Deploy pubnet** works                |
| a restore's first stop        | also stops `x402-portal@production`, which reads this database | leaves the portal alone, until it moves to mainnet's database |

Use the volume's name as the table has it: Docker makes an empty volume for a name that doesn't exist.
A restore into the live database has no commands for its steps 4 and 5 on either network.
`-e rpc_urls_override=true` replaces the hand edits of both networks' RPC lists at once, so compare
both with the repo's first.

**A restart or a deploy stops mainnet's payments while it runs,** so do it on testnet first where that
is possible. After it, from anywhere:

```sh
curl -s https://x402-facilitator.sorobanscan.com/health | jq -c '.networks["stellar:pubnet"]'
# {"ready":true,"signer":"ok","listed":true,"commit":"…"}
```

**A deploy or a rollback by hand.** A rollback takes an earlier digest from the log; a new image takes
one that settled a payment on testnet (Opening mainnet, step 6, has that check). The server refuses a
digest our workflow didn't sign (Deploy, A refused image), and an image older than mainnet's first
deploy refuses to serve mainnet.

```sh
sudo grep 'deployed sha256:' /var/log/x402/pubnet/deploy.log | tail -n 5   # the last one runs now
sudo -u x402-deploy env SSH_ORIGINAL_COMMAND=sha256:… /srv/x402/pubnet/deploy.sh && echo deployed
```

### Opening mainnet

Once, in this order. Steps 1 to 6 put mainnet's database and facilitator on the server, with no
route to them. Step 7 funds it. Steps 8 and 9 let one payment through, with our own key. They need
only step 7's fee account; step 7's alarms and the rest of its channels come after them, before the
first seller's key (tasks 0191 and 0195). Before step 1: the rehearsal (below) passes, and testnet runs
the image of the promotion that brought this section. Steps 3 and 4 go in one sitting: a reboot
between them starts the database with no push of its WAL.

1. **The playbook** (The playbook), from the promotion that brought this section. Then mainnet's
   socket must answer; if it doesn't, OpenBao still runs the config without it and needs
   `sudo systemctl restart x402-openbao`, a few seconds in which testnet's `/settle` can't sign:

   ```sh
   cd /srv/x402/openbao && sudo docker compose exec openbao ls /run/openbao/pubnet   # bao.sock
   sudo docker compose exec openbao bao status   # Sealed false
   ```

2. **Its key, policy and AppRole:** a new root token first (OpenBao, A new root token), since
   init's is revoked; then, in that same shell, OpenBao, step 4, with `n=pubnet` and without its
   `sudo -i`, `read` and `secrets enable` lines, and step 5's revoke. The two AppRole credentials
   land in `/srv/x402/pubnet/creds`. The public key gives the fee account's address. Then an OpenBao
   snapshot, so the key is off the server before it holds any XLM:
   `sudo systemctl start x402-openbao-snapshot.service`, checked as in
   [OpenBao snapshots](#openbao-snapshots).

3. **Its other credentials.** Its own database password, and testnet's two for the backups:

   ```sh
   sudo -i
   umask 077; cd /srv/x402/pubnet/creds
   pw=$(openssl rand -hex 24)
   printf %s "$pw" | systemd-creds encrypt --with-key=host --name=postgres-password.pubnet - \
     postgres-password.pubnet.cred
   printf 'postgres://postgres:%s@postgres-pubnet:5432/x402' "$pw" |
     systemd-creds encrypt --with-key=host --name=database-url.pubnet - database-url.pubnet.cred
   unset pw
   cp -L /srv/x402/testnet/creds/storage-box-ssh-key.cred /srv/x402/testnet/creds/pgbackrest-cipher.conf.cred .
   exit
   ```

4. **Its database and backups,** before its first deploy, so no segment waits for long: without the
   push about 23 GB a day gather on the shared disk.

   ```sh
   sudo ls -A /var/lib/x402/wal/pubnet   # empty, or segments the push sends later
   sudo systemctl start x402-db-pubnet@pubnet
   cd /srv/x402/pubnet
   sudo /usr/local/libexec/x402/x402-creds pubnet storage-box-ssh-key:5432 pgbackrest-cipher.conf:5432
   pgb() { sudo FACILITATOR_IMAGE=unused FACILITATOR_ADDRESS_PUBNET=unused CHANNELS_PUBNET=unused \
     OPENBAO_KEY_PUBNET=unused OPENBAO_KEY_VERSION_PUBNET=unused \
     docker compose run --rm --no-deps pgbackrest-pubnet --stanza=pubnet "$@"; }
   pgb stanza-create
   sudo touch /var/lib/x402/pgbackrest-stanza.pubnet
   sudo systemctl start x402-wal-pubnet@pubnet.path x402-backup-pubnet@pubnet.timer
   pgb check
   sudo systemctl start x402-backup-pubnet@pubnet
   pgb info   # one full backup
   ```

5. **Its channels.** The facilitator starts only with channels that exist on mainnet. One is enough
   for steps 1 to 6; step 7 adds the rest. From
   `packages/signer-pool` on the admin's machine, each channel takes 1.5 XLM from the funding
   wallet:

   ```sh
   read -rs FUNDER_SECRET && export FUNDER_SECRET   # paste, Enter
   NETWORK=pubnet RPC_URL=https://mainnet.sorobanrpc.com pnpm exec tsx scripts/create-channels.ts ADDRESS 1
   unset FUNDER_SECRET
   ```

   Then `/srv/x402/pubnet/.env` (above), with step 2's address and these channels.

6. **Its first deploy,** with testnet's digest. `digest.good` says that the image started, not that a
   payment settled through it, and a deploy by hand skips that check. So first read the digest on
   the server:

   ```sh
   sudo cat /srv/x402/testnet/digest.good
   ```

   Then, on the admin's machine, read testnet's latest marks; go on only if that digest is among
   them:

   ```sh
   gh api 'repos/rumblefishdev/stellar-x402/deployments?environment=production&per_page=5' --jq '.[].id' |
     while read -r id; do
       gh api "repos/rumblefishdev/stellar-x402/deployments/$id/statuses" --jq '.[].description'
     done | grep 'paid on testnet'
   ```

   Then on the server, with that digest. Once the server checks signatures, it refuses one **Deploy
   production** didn't sign (Deploy, A refused image):

   ```sh
   sudo -u x402-deploy env SSH_ORIGINAL_COMMAND=sha256:… /srv/x402/pubnet/deploy.sh && echo deployed
   sudo tail -n 20 /var/log/x402/pubnet/deploy.log
   ```

   It ends only once the facilitator is ready, listed and signing. Every RPC URL must answer at a
   start: one that is down fails it.

7. **Its fee account, its alarms and the rest of its channels,** in this order. XLM to the fee
   account (Topping up the fee account, Mainnet): ADR 0013 starts with 100 XLM, and `/settle`
   refuses every payment once less than 5 XLM is left to spend.

   **Its alarms** only then: without the account `x402-balance-stale` fires, and so do
   `watch-errors` and mainnet's `watch-silent`, until it exists.

   1. The promotion that lists mainnet, merged, and the playbook's `--check` from it.
   2. The new rule file on the monitoring VM, by its pin in `soroban-infrastructure`
      ([infra/README.md](../infra/README.md#alarm-groups)). The rules before it read both networks
      as one: once mainnet's series arrive, a healthy mainnet would hide testnet's stopped
      facilitator, its WAL and its backups.
   3. The playbook, within 10 minutes: until mainnet's series arrive, `x402-facilitator-silent`
      counts it as missing, and then fires.
   4. Infra's Watch and Uptime stacks. Once `make check-series GROUP=watch` and `GROUP=uptime` find
      mainnet's series, 15 minutes later at most, its Alarms stack and its delivery test
      ([infra/README.md](../infra/README.md#commands)). Messages to expect:
      - for testnet, `uptime`, `uptime-flapping` and `uptime-flapping-testnet`, once: the Uptime
        stack starts new series, and an alarm counts the minutes without one as down. The first two
        go away with the Alarms stack, so they send no OK;
      - for mainnet, `uptime-pubnet` and `uptime-flapping-pubnet`, on until step 8: the router
        doesn't list mainnet yet. This is their test too. The second goes back to OK about 20
        minutes after the first.

   **The rest of its channels:** step 5's command again for 19 more, 20 with the first (ADR 0013's
   ~30 XLM of reserves). Add them to
   `CHANNELS_PUBNET` in `/srv/x402/pubnet/.env`, beside the first, and restart, a drain:

   ```sh
   sudo systemctl restart x402@pubnet
   ```

8. **The router,** only now, with the fee account funded: with mainnet in its table and no
   facilitator to answer, `/supported` is a 503 for testnet too. Its deploy interrupts both
   networks for the length of its restart. Deploy the router that has `stellar:pubnet` in its table (The router,
   Deploy and rollback). `/supported` on the public address then lists both networks, and
   once step 7's alarms run, `x402-production-uptime-pubnet` is OK.

9. **The first API key and payment.** Mainnet's `/verify` and `/settle` take only a key of its own
   registry, where the portal issues none yet:

   ```sh
   sudo /usr/local/libexec/x402/x402-compose pubnet exec -T facilitator node dist/keys.js issue NAME
   ```

   It prints the key once. Then one small `exact` payment, checked on chain.

### A deploy from GitHub

Not set up yet (task 0171):

1. **Its deploy key and environment,** as the portal's (The portal's backend, step 7), with these
   names: `deploy-pubnet` for the pair, `deploy/ansible/files/deploy-pubnet.pub` (then the
   playbook again), the environment `production-pubnet` with `production`'s reviewers.
2. **A stub of `deploy-pubnet.yml` on `main`,** as the facilitator's, or **Run workflow** doesn't
   find it.
3. The `refuse` job leaves `deploy-pubnet.yml`, and the deploy's `needs` becomes `paid`: without it
   mainnet would take an image no testnet payment settled through. Only once testnet requires an
   API key and `E2E_API_KEY` is set: until then the payment skips the key's check and its account's
   budget, which every mainnet payment passes.

### The rehearsal

`deploy/scripts/check-pubnet-unit.sh` runs mainnet's unit beside testnet's on any machine with
Docker, never on the server (ADR 0016): OpenBao from its own compose file and config, each
network's database, Transit key, AppRole, fee account and channels (friendbot), each facilitator
from its own compose file, mainnet's on testnet's values, and the router. The units publish no
port, as on the server; a container of the check's own takes the payments in. It checks that:

- each facilitator is ready, listed and signing;
- the router's container reaches both facilitators, and neither facilitator's container reaches
  the other or the router on any of their addresses;
- a payment settles through the router and one through mainnet's unit, each fee paid by its own
  key's account;
- with testnet's facilitator stopped, the router's `/health` is 503 and mainnet's unit still
  settles; with mainnet's stopped, the router still settles.

It ends on `ok` and removes every container, volume, network and secret it made, or names what it
couldn't remove and fails. It keeps the two images it built, `x402-facilitator:check` and
`x402-router:check`. Run it before a change to either unit is promoted, and before mainnet
is switched on.

Not covered: the units and the deploy on a real systemd (`deploy/test` runs their scripts with
fakes), the playbook, the server's Docker, Cloudflare, mainnet itself and its RPC URL list (both
units read testnet's).

## Not here yet

- Key rotation as an on-chain signer change, mainnet's fee float top-ups (0036, 0047). A restore
  on the server itself has no steps yet (the drill above restores into a copy); after one,
  restart the facilitator: a token newer
  than the snapshot answers 403 until its hour ends, and a 403 doesn't make the signer log in again.
- The key theft transaction (ADR 0013): no tool signs it and it has never run (0099).
- A leaked token or secret ID, OpenBao upgrades and what `/settle` does meanwhile, and the weekly
  review after the mainnet deploy (0026, ADR 0013).
- A TPM for the credentials (ADR 0013's first upgrade). Checked on 2026-11-03: the firmware
  exposes none, with no ACPI `TPM2` or `TCPA` table, no SMBIOS type 43 and no `/dev/tpm*` (ASRock
  Rack B450D4U-V1L, BIOS L2.12, Ryzen 9 3900). Read again on 2026-12-14: the server can most
  likely have one, but turning it on probably means rebuilding the server the explorer shares.
  Mainnet starts without it (0100).
- The database's upgrade policy.
- The agent's config under `cwagent`: the agent hands its `etc/` to `cwagent` at every start and
  its root wrapper translates it at the next one, so a compromised `cwagent` could make the agent
  root. A drop-in that restores a root-owned config first comes before mainnet (0038).
- Restoring the service on another machine, RPC failover, the incident process; mainnet (0038).
- The facilitator's own recovery after a testnet reset as one tested drill (0026; the sellers'
  part is in After a testnet reset).
