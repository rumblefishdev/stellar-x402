# ADR 0011: Host the facilitator on the company Hetzner server

- Status: accepted; key custody superseded by [ADR 0013](0013-facilitator-key-custody.md), one
  process for both networks by [ADR 0016](0016-a-facilitator-per-network.md)
- Date: 2026-10-09, amended 2026-10-15 (task 0009: the `/settle` budget is 30 s, below the
  seller's own 90 s timeout), 2026-10-16 (task 0009: the checks are inside the budget; RPC
  endpoints are logged as `RPC_URLS[i]`) and 2026-10-20 (task 0009: `RPC_URLS[i]#<fingerprint>`
  and the fingerprint's limit; how far a repeat runs past the budget), 2026-10-21 (task 0009:
  bare RPC hosts in error messages), 2026-10-27 (task 0019: reconciliation runs in every
  process, independent of the lease; `/health` reports `listed` beside `ready`, and the deploy
  waits for both), 2026-10-28 (task 0076: one hostname and one facilitator service for both
  networks), 2026-11-02 (task 0027: the agent reads a file the unit writes, a Lambda probe
  replaces Route 53, and 0027 builds the logging role), 2026-11-03 (task 0027, from the PR
  #111 review: every unit's output ships, the loss the log path accepts, the uptime alarm from
  the first good deploy, the disk alarm to our channel, and certificate renewal in 0027) and
  2026-11-04 (task 0027 decisions 18 and 20: metric lines kept 30 days, no CPU metric) and
  2026-11-05 (task 0027 decision 4 amended: every metric in the catalog is billed) and
  2026-11-09 (task 0027 decision 73: OpenBao's audit log disk at 90%, the server's disk at 80%)
  and 2026-11-17 (task 0138: metrics and alerts move to Prometheus and Alertmanager on
  a separate Hetzner Cloud VM; CloudWatch keeps the logs and the off-server checks) and
  2026-11-18 (task 0106: an API key crosses Cloudflare in plain text, in a pubnet request and
  in the portal backend's answer to `reveal`) and 2026-11-19 (task 0134: a search-model
  container, 512 MiB, joins the totals) and 2026-11-20 (task 0106: the log files also rotate
  daily and none is kept past 30 days, the hub's privacy policy) and 2026-11-24 (task 0120: the
  search-model container runs from the facilitator's image, limited to 768 MiB, and the totals
  rise by 256 MiB) and 2026-11-25 (task 0139: the switch went out as three deploys about 8
  minutes apart, not one change; Grafana is at monitoring.sorobanscan.com behind Cloudflare
  Access, for every @rumblefish.pl address) and 2026-11-30 (task 0026: pgBackRest runs from our
  own image as a one-off container beside Postgres, and the WAL alarms watch its push; both
  run as uid 5432, since 999 is the server's `pcp`) and 2026-12-08 (task 0117: the RPC URL list
  moves into the repo as a plain list per network, and only an RPC provider's API key stays a
  credential) and 2026-12-15 (task 0171: each alarm judges one network alone) and 2026-12-17
  (task 0112: a URL in an app line keeps its host only)
- Revised: 2026-10-13. ECS Fargate became the company Hetzner server (task 0039); the first
  version is in git history and task 0014. 2026-10-21: the key moved to OpenBao (ADR 0013), and
  deploys, reboots, backups, alarms and downtime were worked out in the PR #24 review.
  2026-10-22: pgBackRest for Postgres, migrations before the old facilitator stops, mainnet
  promoted by a recorded digest, and the Hetzner Cloud VM weighed on its coupling (third round);
  the facilitator is reached through Cloudflare Tunnel on `sorobanscan.com` instead of the
  server's Caddy. 2026-10-23: the third round's last threads (units restart with Docker, the
  deploy lock, `digest.good`, the units' timeouts, secret file owners, encryption at rest), and
  an Ansible playbook that provisions x402's parts of the server. Round four: Compose's exit
  code, a crash loop at startup, the tunnel token's owner, and the VM left open for mainnet.
  2026-10-27: a long migration runs in the deploy as an online one, under the deploy unit's
  60-minute cap (task 0067).
  2026-10-28: one facilitator for both networks in one `production` environment, with a database
  per network (task 0077); the per-network layout before it is in git history. 2026-12-04: a
  facilitator and a database server per network behind a router on the one hostname,
  [ADR 0016](0016-a-facilitator-per-network.md) (task 0126). 2026-12-15: the bid is fixed, so the
  worst-case table has no fee-stats rows (task 0010); and mainnet takes only an image a testnet
  payment settled through, with no staging environment, `production`'s reviewers for mainnet's
  environment, and Cloudflare's Free plan; and a deploy of a facilitator, the router or the portal
  takes only an image our workflow signed (task 0171).

## Context

`apps/facilitator` is the only deployable service (AD-1): one Node 22 process per network, the
one in `NETWORK`, with that network's channel pool, which holds `/verify`, `/settle`, `/supported`
and `/discovery/resources`. The Tranche 1 gate needs it at a public HTTPS testnet URL (AD-15,
ADR 0009); mainnet follows in a later tranche, in a process of its own behind the same hostname
([ADR 0016](0016-a-facilitator-per-network.md)), with a 99% uptime target.

The host must:

- **keep the process running.** The pool does background work between requests, so no
  scale-to-zero and no idle CPU throttling;
- **stop the old process before the new one starts.** One process owns a channel set through a
  store lease, so deploys can't overlap (AD-17);
- **give 180 s after SIGTERM** (`stop_grace_period`). The process drains in-flight submissions
  for at most 150 s, leaving the rest for its store writes and the lease release. Since 0073 a
  sent one can stay valid until the payer's auth expires (`MAX_VALIDITY_LEDGERS`: 66 ledgers by default, about 5.5 minutes; at most 120, about 10 minutes). The pool waits for it until that bound's estimated time at 6 s a ledger plus
  `confirmGraceSeconds` 30, about 426 s by default and 750 s at 120, so it can outlast the drain. One still open at 150 s is finished by
  the next process's reconciliation, and until it lands or expires the next process's sends on
  its channel may fail with `txBadSeq` and rebuild, for minutes rather than about 60 s. Accepted
  for testnet, not for pubnet, so the next process holds such a channel back (0090): from the
  moment it takes the lease until reconciliation marks that transaction landed or dead, or the
  network is past its bound by the `NOT_FOUND` margin, and sends on the other channels meanwhile.
  That check runs inside the lease acquire, within a third of the TTL; a primary RPC that hangs
  then fails the first acquire and `/settle` answers 503 for one more interval until the fallback
  RPC takes over. Accepted: it recovers by itself;
- **keep the facilitator key out of the image, the logs and the facilitator's process** (AD-12);
- **offer a durable store** for the PostgreSQL schema of ADR 0012.

The company already runs a Hetzner dedicated server for its production ClickHouse:

- x86_64, with plenty of free CPU, RAM and disk, and ClickHouse held to a memory limit in its
  container;
- Docker Compose, and Caddy already terminates HTTPS for ClickHouse's mutual-TLS endpoint, in the
  same compose project as ClickHouse.

Our containers are limited to 2.625 GiB of RAM with OpenBao and the search model while production
serves testnet; mainnet's facilitator and database add 1.5 GiB, its own search model 0.75 GiB
more, and the router its own limit (ADR 0016); on testnet they need about 2 GB of disk, WAL
included.
The company bought `sorobanscan.com` for sorobanscan and the Stellar Prices API and moves it, as
a whole zone, to Cloudflare on the Free plan.

## Decision

### Platform and containers

- **Docker Compose on the company Hetzner server, in one environment, `production`,** which
  serves testnet now and mainnet later. [ADR 0016](0016-a-facilitator-per-network.md) makes a
  network the unit on the server.
  - Our files live in `/srv/x402`, outside the ClickHouse project's directory, which that
    project's deploy overwrites, and are owned by our own Linux user, `x402`.
  - Each network has its own directory, `/srv/x402/<network>/` (`/srv/x402/testnet/`,
    `/srv/x402/pubnet/`), with its compose file, deploy script, `digest` file and encrypted
    credentials, and is its own Compose project, separate from ClickHouse's `app` project.
    Mainnet's is `x402-pubnet`; testnet's keeps the name `x402-production` until task 0172.
    `/srv/x402/production/` holds the unit both networks share: the tunnel, the router, the
    portal and the CloudWatch agent's key and certificate. OpenBao has `/srv/x402/openbao/` and
    its own project, `x402-openbao`. Testnet moved out of `/srv/x402/production/` in task 0126:
    the runbook's "Moving testnet to /srv/x402/testnet (task 0126)".
  - Nothing else is there apart from the data volumes.
- **Per environment, a tunnel connector and a router; per network, a facilitator, a database
  and a migration service** (ADR 0016):
  - `facilitator`, memory limit 512 MiB and one CPU; mainnet's channel pool may need more
    (0038);
  - `cloudflared`, Cloudflare's tunnel connector pinned by digest, memory limit 128 MiB. It has a
    unit of its own (below), so a deploy never restarts it and it keeps forwarding while the
    facilitator drains;
  - `postgres-<network>` (today `postgres-testnet`), PostgreSQL 18 pinned by digest, memory limit
    1 GiB, data on a volume on the server's RAID. It has a unit of its own (below), so a
    facilitator deploy never restarts it;
  - `migrate-<network>`, a one-off service of the facilitator image that runs that network's
    migrations, with its healthcheck disabled and a 512 MiB limit, left out of the totals since
    it runs only during a deploy. It is in the `migrate` profile, so `docker compose up` never
    starts it.
- **One OpenBao container for both networks** (ADR 0013), pinned by digest, memory limit 256 MiB
  and half a CPU.
  - Each network keeps its own listener socket in its own volume, and its own key and policy.
    Each network's facilitator mounts only its own network's socket, as an external volume from
    OpenBao's project ([ADR 0016](0016-a-facilitator-per-network.md)).
- **A search-model container** (ADR 0014), memory limit 768 MiB and one CPU: the embedding model
  used by `/discovery/search`, run from the facilitator's image with a command of its own. Its
  peak was measured at 456–484 MiB on macOS arm64, and at 221 MiB in its Linux arm64 container
  under 100 long texts at once (2026-11-25); amd64 follows the first deploy. The facilitator
  starts it but never waits for it: without the model, search ranks by words alone.
- **The limits add up to 2.375 GiB for production with testnet's database and the search model,**
  2.625 GiB with OpenBao; mainnet's facilitator, database and search model add 2.25 GiB (ADR
  0016). They are ceilings; testnet uses less. On
  2026-11-19 the server had 125 GiB of RAM, every container's limit together came to about
  110 GiB, and ours used 181 MiB.
- **Testnet and mainnet share OpenBao, the router and the tunnel,** never a facilitator process,
  a database, a key or a channel set (AD-12, [ADR 0016](0016-a-facilitator-per-network.md)).
- **No container publishes a port on the host,** and each network's unit has three Docker networks
  of its own, all part of its compose project (testnet's keep `production` in their names until
  task 0172), beside those the playbook makes for the router, the metrics agent, the tunnel and the portal
  (ADR 0016).
  - `x402-<environment>-edge`: the facilitator's way to the internet, to its RPC URLs. pgBackRest
    is on it too, for the Storage Box;
  - `x402-<environment>-db`: `internal: true`, the facilitator, Postgres and the migration
    services only, and on testnet's the portal, with no route out. Only the facilitator and a network's migration
    service hold that network's database password. With a unit per network (ADR 0016), each
    network has its own database network, so a facilitator or migration service reaches only
    its own network's Postgres;
  - `x402-<environment>-search`: `internal: true`, the facilitator and the search model only
    (ADR 0014), so the model reaches no database and nothing outside.
  - The facilitator never joins the ClickHouse project's `app` network, so it can't reach
    ClickHouse. OpenBao is reached over unix sockets (ADR 0013), not a network.
  - The playbook makes the tunnel's networks, so it starts whether or not any facilitator has (task
    0191): `x402-tunnel`, its route out, with nothing else on it; `x402-entry`, to the router; and
    `x402-portal`, to the portal. The last two are internal and hold only the tunnel and the one
    service, so the portal has no route out and can't reach the router.
  - Each network has a fixed /28 from `172.31.200.0/24`, set in the compose file or the playbook, since the
    server's Docker address pool is taken whole by that `app` network. A second pool in
    `daemon.json` would also work, but it changes Docker for every project on the server, for the
    sake of the x402 networks alone.
- **systemd restarts a facilitator that crashes, not Docker.** Its unit runs Compose in the
  foreground with `--exit-code-from <service>`, since a plain `docker compose up` exits 0
  whatever the container's code, and with `Restart=on-failure`, so the unit ends with the
  container's code and systemd starts it again after `RestartSec` 5 s. A start limit of 5 in
  300 s (`StartLimitBurst`, `StartLimitIntervalSec`) stops a crash loop in `failed`, which the
  alarms see. The containers have no restart policy, so nothing starts at boot except
  through the units (below). Neither acts on `unhealthy`, so a hung one needs a watcher:
  - a systemd timer on the host runs every 30 s and restarts the environment's `facilitator`
    container when it is `unhealthy`, with a 10 s stop timeout, since a hung process can't drain
    anyway. It finds the container by its Compose project and service labels and skips one-off
    containers;
  - it acts only while the environment's unit (`x402@<environment>.service`, below) is
    `active`. While a deploy, a reboot or an operator stops or starts the unit, it skips the
    pass, so it never restarts a facilitator that is draining;
  - it runs on the host, so no container gets the Docker socket.
- **The healthcheck is set on the facilitator service in the compose file,** not in the image. It
  is a Node one-liner (`node:22-slim` has no curl): it calls `/health` with a 5 s timeout, after
  a 30 s `start_period`, and three failures in a row make the container `unhealthy`. The
  migration service disables it, since `docker compose run` would inherit it.

### Deploys, liveness and readiness

- **Stop-before-start:** a deploy restarts the environment's facilitator unit, which stops the old
  container and only then starts the new one. Postgres keeps running, and the migrations have
  already run (Store).
  - Docker sends SIGTERM and waits `stop_grace_period` before SIGKILL.
  - The lease, not the ordering, guarantees one owner (AD-17). A process that finds the lease
    taken waits for it and never exits for lack of it.
- **`GET /health` is liveness only.** It answers 200 while the HTTP server is up and checks nothing
  else: not the lease, the RPC or the store. Its body reports `ready` and `listed`. The container
  healthcheck calls it every 10 s.
- **Ready to settle** (`ready`) means the process holds the lease outside a shutdown and not
  every RPC endpoint is frozen (0049). Until then, `/settle` answers 503 at once instead of
  hanging. The schema isn't part of it: a process starts only once every migration it knows is
  applied (0026), and a schema behind the code stops the start, as a wrong RPC or channel does,
  so a deploy that hasn't migrated gets no `ready` and rolls back. Each network's process has one
  lease, and `ready` is that lease ([ADR 0016](0016-a-facilitator-per-network.md)).
  - A process without the lease keeps trying to take it.
  - A process whose lease renewal fails stops new submissions until it holds the lease again.
  - A process that froze past its TTL while another took the lease sends nothing new once it
    wakes: the store refuses its hash under the replaced fencing token (task 0071). The
    exception is an envelope stored and checked before the freeze: it can still go out, and
    resend until its bound, under its one hash.
- **AD-16 reconciliation doesn't depend on the lease** (0019 decisions 27 and 37). It starts once
  the server listens and sweeps every 10 s beside `/settle`, in every process. It only reads the
  chain, and every write is a compare-and-set on the record's version, so a process waiting for
  the lease, for example after a crash, already finishes payments that landed.
- **`listed`** turns true once a sweep has listed the non-final records and stays true (0019
  decision 36). Listing is one query, so it comes fast even with a big backlog. An image whose
  sweeps can't list never turns it true.
- **The deploy's last step waits up to 120 s for `ready: true` and `listed: true`.** Without
  them, the deploy rolls back to the previous digest and fails the run (below). The uptime
  probe reads `ready` from then on, and a sweep counter has an alarm (0027).

### Timing

One request or one stop must never outlast the layer in front of it:

| Setting                               | Value              | Why                                                                |
| ------------------------------------- | ------------------ | ------------------------------------------------------------------ |
| Seller's facilitator client           | 90 s               | `@x402/core`'s `HTTPFacilitatorClient`; started before the request |
| `/settle` response budget             | 30 s, at most 80 s | well below the seller's 90 s, so our answer reaches it             |
| `/settle` checks                      | see below          | inside the budget: past it, `…_timeout` and nothing is claimed     |
| Repeat wait (`SETTLE_TIMEOUT_MS`)     | 20 s, ≤ the budget | and never past the repeat's own budget                             |
| `stop_grace_period`                   | 180 s              | the 150 s drain plus 30 s for the store and the lease (0073)       |
| Cloudflare's response limit           | 125 s              | above the 80 s cap; past it Cloudflare answers 524                 |
| Node `keepAliveTimeout`               | 125 s              | above `cloudflared`'s idle keep-alive (90 s), or it sees 502s      |
| Container healthcheck                 | 10 s               | liveness only                                                      |
| `LEASE_TTL_MS`                        | 30 s               | after a crash, a new process waits at most this long               |
| Wait for `ready`, `listed`, `signer`  | 120 s              | past it, the deploy rolls back to the previous digest              |
| Unit `TimeoutStopSec`                 | 200 s              | above `stop_grace_period`, so a reboot waits for the drain         |
| Unit `TimeoutStartSec`                | 60 s               | covers `ExecStartPre` only: credentials and the digest, no pull    |
| Postgres `stop_grace_period`          | 120 s              | a clean shutdown; the Compose default is 10 s                      |
| `x402-db-<network>@` `TimeoutStopSec` | 150 s              | above Postgres's 120 s, so a reboot doesn't kill it                |

- **Past the budget,** `/settle` answers `settlement_pending` with the hash if one was signed,
  and nothing new is signed after it. If nothing was signed, the record ends and the answer is
  `settle_exact_stellar_timeout`: the client repeats the same payment while `extra.retryable`
  says so, and signs a new one only after (0073). 30 s fits 97 % of the
  settlements measured in task 0043. Every store and hook call is bounded by what is left of it,
  plus the store's 1 s grace for each of the last store calls: a repeat's last poll read, its end
  of the record and its success mark, so up to the poll interval plus 3 s past the budget (3.46 s
  measured past a 1 s budget). Still below the seller's 90 s at the 80 s cap.
- **The checks run inside the budget.** They are upstream verify plus the AD-22 ledger read,
  which `FallbackRpc` bounds at 10 s per RPC URL. Their worst case:

  | `RPC_URLS`             | Upstream verify  | Ledger read  | Worst check            |
  | ---------------------- | ---------------- | ------------ | ---------------------- |
  | before 0045            | 10 s (first URL) | 10 s per URL | 20 s (1 URL), 30 s (2) |
  | 0045, 2 URLs           | 21 s             | 20 s         | 41 s                   |
  | 0045, 3 URLs (its cap) | 31 s             | 30 s         | 61 s                   |

  Upstream verify after 0045 is 10 s per URL plus 1 s. A failed simulation of a payload with the payer's auth entry adds the
  trustline lookup, at most 3 s, on the shared client (0078). Past the budget the answer is `…_timeout` before the claim, so the same
  payment may be sent again; a valid payment can still get it when the first URLs hang and the
  last one answers late. These worst cases need hung RPC URLs, not slow ones.

- **"Nothing sent → `rejected`" reopens.** The resource is usually served before `/settle`.
  After a failure before anything was signed (no channel, the budget, the RPCs down, a restart,
  a deploy or a lost lease), the record ends, but the payer's auth entry can still land. Since task 0073 the
  identical payload reopens the record while that auth entry is valid, so whoever holds the
  payment (the seller's resource server, or the client) repeats it as it is and it settles once;
  the answer says so with `extra.retryable`. A refusal by the simulation, the fee or a spend
  limit still ends the payment: those need a new one, once the first can't land, and the answer
  says from which ledger (task 0082). During the deploy that brings this in, the previous release still answers these
  reasons as "sign a new payment", without `extra`, until it stops. That answer stays true: rows
  from before `0007_settlement_reopened`, and rows that release inserts after the migration ran,
  get `reopened` -1 and never reopen, so a payer who did sign again can't have the old payment
  land beside it through `/settle` (0073 decision 25). A rollback to a release before 0073 runs on
  the newer schema (its inserts get -1 too) but takes the promise back: it answers a repeat from
  the record, as "sign a new payment", without reopening it. Deploying this release again after
  that is an accepted gap: a record it claimed keeps `reopened` 0 through the rollback, so such a
  payment reopens, and it can land beside a newly signed one if both deploys fit inside the auth's
  life (0073 decision 28).
- **The budget covers the wait for a channel.** The pool's own bounds (until the payer's auth expiry ledger, then 30 s; 60 s + 30 s
  for a call without a ledger bound) start only
  once a channel is acquired, so the `/settle` handler passes the pool a deadline (0009).
- **On SIGTERM the facilitator stops taking `/settle` itself** (503), refuses at once every call
  not yet signed and sent, lets only sent ones finish, and drains (0025). `cloudflared` has no
  deregistration step, so it keeps forwarding until the container is gone and answers 502 while
  it is down.

### Image and deploy workflow

- **`apps/facilitator/Dockerfile`**, multi-stage:
  - the build stage installs with pnpm, builds the workspace and runs `pnpm deploy --prod`. That
    needs `injectWorkspacePackages: true` in `pnpm-workspace.yaml` (pnpm 10 and later; checked
    with 11.5.2: workspace packages stay symlinked in dev, and the deploy output gets its own
    lockfile);
  - `pnpm deploy` copies the whole package directory, so `apps/facilitator/package.json` gets
    `"files": ["dist"]` and the repo a `.dockerignore` that excludes `.env*`;
  - the runtime stage is `node:22-slim` pinned by digest, `linux/amd64`, runs as `node`, with a
    read-only root filesystem and `CMD ["node", "dist/server.js"]`. Node is PID 1 and handles
    SIGTERM itself (`src/server.ts`).
- **Images go to GitHub Container Registry,** tagged with the git SHA. The workflow builds on
  every deploy, only from `deploy/production`, and deploys the digest its own build reports: a
  tag can be overwritten by any workflow that may write packages, so it is never read back. The
  image is public, so the server needs no registry credential.
- **A deploy takes only an image our workflow signed** (decided 2026-12-15, task 0171): each
  facilitator's, the router's and the portal's. The images our compose files pin by digest, such as
  `x402-pgbackrest`, aren't checked. The image job signs its digest with cosign and no key:
  Sigstore certifies the workflow file and branch. Just
  before the pull the deploy unit compares them with the workflow that builds that image, so a
  stolen deploy key and a deploy by hand are refused too, which a check in GitHub wouldn't do. No
  signature, or no answer from GHCR or Sigstore within 120 s, fails the deploy and changes nothing
  that runs. Two costs are accepted: nothing new is deployed while Sigstore is down, and an image
  from before the check can't be deployed again. Going back to `digest.good` by itself needs
  neither the check nor the network. cosign runs from its image, pinned by digest, so the server
  needs no package, token or secret for it.
- **Production deploys the image built from `deploy/production`.** A
  successful deploy records its digest and SHA as a GitHub Deployment in the `production`
  environment, for rollback and the record. Each network deploys and rolls back on its own
  ([ADR 0016](0016-a-facilitator-per-network.md)); every network runs the same image.
  After each testnet deploy of a new image one payment settles through it and marks the digest, and mainnet's
  workflow takes only a marked digest (decided 2026-12-15, task 0171). The mark covers one `exact`
  payment in XLM, not USDC, `upto` or mainnet's own settings. A staging environment ahead
  of production was rejected: a third set of containers and channels to keep.
- **GitHub Actions deploys over SSH:**
  - GitHub-hosted runners reach the server's SSH port, which the server's setup already opens to
    the internet, with key-only logins and fail2ban. There is no allowlist, since GitHub's address
    ranges change, and the workflow pins the server's host key in `known_hosts`. A self-hosted
    runner on the server would run workflow code next to ClickHouse and is rejected; a tunnel is
    a mainnet option (0038).
  - It logs in as a deploy user with one key per network, and each key's `authorized_keys`
    entry fixes its network: `command="/srv/x402/testnet/deploy.sh",restrict`. The script
    reads only an image digest from `SSH_ORIGINAL_COMMAND` and refuses anything but `sha256:` and
    64 hex digits.
  - The deploy user isn't in the `docker` group. It may write each deploy's own `digest.next`
    and run, through `sudo`, only the start of each deploy's unit: a network's
    (`systemctl start x402-deploy@<network>`), the portal's and the router's. One user serves
    every deploy, and the forced command keeps each key to its own; a user per network is
    0038's question.
  - **The deploy itself is a unit, `x402-deploy@<environment>.service`** (a oneshot, as root), so a
    cancelled job or a dropped runner can't cut it between stopping the old facilitator and
    starting the new one. `deploy.sh` checks the digest, then, holding a `flock` on `digest.next`,
    writes it and starts the unit. `systemctl start` waits for the unit, so the job still gets
    the result, and a second deploy waits for the lock instead of joining the running job with
    another digest. The unit takes no lock of its own, which would deadlock, and a deploy by
    hand goes through `deploy.sh` too (runbook).
  - The deploy unit decrypts the environment's credentials with the script `x402@`'s
    `ExecStartPre` uses, since the migrations need the database passwords before `x402@` has ever
    run (the first deploy). It checks the new image's signature (above), pulls the
    image and runs each network's migration service from it while the old facilitator still serves
    (ADR 0012). A failed migration fails the deploy and
    leaves the old facilitator serving; nothing needs rolling back. Then it moves the new digest
    into `digest`, restarts `x402@<environment>` and waits up to 120 s for `ready: true` and
    `listed: true`, read with `docker exec` and the healthcheck's Node one-liner, so the check
    depends on neither the tunnel nor DNS.
  - Only after both does it write the digest to `digest.good` and remove this network's labels
    (ADR 0016) other than this image's and the previous good one's, each with the name its image
    was pulled under, since the disk is shared. If the restart fails or
    either doesn't come, it puts `digest.good` back into `digest`, restarts again and fails.
  - The first deploy has no `digest.good`, so it fails into the alarms. The script
    then stops the unit and removes `digest`, and with neither file `x402@` is skipped, at a boot
    too (0126). When `ready` fails because of a dependency on a later deploy, the previous image
    does no better: the deploy fails and the facilitator stays down. With the RPCs down it never even listens: since 0020, `main()`
    checks the RPC networks and the channels before it starts the HTTP server and exits with
    `startup_failed`, so the unit crash-loops until its start limit leaves it `failed`.
    `/health` then doesn't answer at all, and the uptime probe counts that as down (0027).
  - Migrating before the stop and that rollback are both safe: a failed transactional migration
    leaves the schema as it was, a failed online one leaves the steps it finished, which the next
    deploy continues from (ADR 0012), and expand/contract keeps the older image working on a
    schema that did move forward. If a lock wait runs out of retries, the deploy fails before
    anything was stopped.
  - **`x402@<environment>.service` owns the facilitator.** Its `ExecStartPre` decrypts the
    environment's credentials (below) and, unless a deploy is running (a marker in
    `/run/x402/<environment>/`, which a reboot clears), puts `digest.good` into `digest`, so a
    reboot during a deploy starts the last image that was ready. It neither pulls nor migrates:
    `ExecStart` runs Compose in the foreground for the facilitator and the search model it
    depends on (ADR 0014), from the image the deploy pulled, with `Restart=on-failure`, and `ExecStop` stops it, which gives it
    its `stop_grace_period`. It wants and runs after `x402-openbao.service`, though it starts
    without OpenBao (ADR 0013).
  - **`x402-tunnel@<environment>.service` owns `cloudflared`.** It decrypts the tunnel token
    itself, as OpenBao's unit does, and is enabled at boot. `x402@` runs after it, so at a reboot
    the tunnel stops last and answers reach the clients while the facilitator drains.
  - **`x402-db-<network>@<network>.service` owns that network's Postgres** (`x402-db-testnet@testnet`,
    `x402-db-pubnet@pubnet`: a template per network, its instance the network's directory, as in
    every unit of that network). It decrypts its own credentials with the same script, since it
    starts first at boot, and its `TimeoutStopSec` of 150 s is above Postgres's 120 s grace. Each
    network's facilitator unit, `x402@<network>`, wants its own network's database and runs after
    it (`Wants=` and `After=`, not `Requires=`), so at a reboot the facilitator drains while its
    database is still up, and stopping, upgrading or failing to start a database never stops or
    restarts a facilitator. Nothing of one network's units names the other's, so only that
    network stops settling (ADR 0016). Testnet's are enabled at boot; mainnet's from task 0171.
  - **Every unit that runs a container is `PartOf=docker.service`, runs after it, and runs
    Compose the same way** (`--exit-code-from`, `Restart=on-failure`, the start limit). A
    Docker restart, such as a `docker-ce` upgrade, first stops them through their own
    `ExecStop`, so the facilitator drains with its full grace instead of `dockerd`'s 15 s, and
    starts them again afterwards.
  - **Ubuntu's automatic updates restart none of our units** (task 0213). After an upgrade,
    `needrestart` restarts the services that still use an old library (Docker is not among them),
    one `systemctl` job per unit in name order, so Postgres and OpenBao stopped before the
    facilitator: `After=` orders only units whose jobs exist together, as at a reboot. The playbook's
    `/etc/needrestart/conf.d/x402.conf` takes `x402*` out, so the library reaches the units'
    `docker compose` processes at their next restart. `Requires=` on the database would only
    order its stop: each such update would still stop payments.
  - Production deploys on a push to `deploy/production` unless only `lore/**`, `docs/**`,
    Markdown files or the files of a unit with a deploy of its own changed (`paths-ignore`), or by
    hand. A deploy is a pull request from `develop` to
    `deploy/production`. `develop` stays open for direct pushes such as lore status changes.
  - The SSH key is a secret of the `production` GitHub environment, which carries the rules the
    OIDC trust policy used to: deployment branches limited to `deploy/production`, which is
    protected: a pull request with an approving review given after its last push by someone
    other than whoever made it, and no bypass, admins included. The
    workflow runs as it is on that branch, so a change to it is reviewed too.
    - A job outside those rules never gets the key.
    - Mainnet's environment, `production-pubnet`, gets `production`'s reviewers and rules: one
      approval, never of one's own deploy, and no bypass for admins (decided 2026-12-15).
    - All four of us are repo admins, and an admin can switch the protection off. It stops
      unreviewed and accidental changes, not a deliberate admin, whose change stays in the
      repo's audit log.
  - One deploy runs at a time per environment: a `concurrency` group with
    `cancel-in-progress: false`, so a newer push waits instead of cancelling a deploy in progress.
  - Every action is pinned to a commit SHA, and the workflow sets `permissions: {}` and grants
    only what each job needs.
  - Who may edit the environments is open (0038).
- **Rollback** redeploys an earlier signed digest through the same workflow; a failed deploy
  rolls back by itself (above).
- **An Ansible playbook in `deploy/ansible/` provisions the server's x402 parts:** the `x402`
  user, `/srv/x402/<environment>/`, the systemd units and timers, the compose files,
  `deploy.sh`, the deploy user's `sudo` rules and `authorized_keys`, one line of each per deploy,
  `cloudflared`, and the pgBackRest and CloudWatch agent config. An admin runs it, as the
  explorer's own playbook is run, from a reviewed commit on `deploy/production`; never from
  `develop`, which takes unreviewed pushes (0091). It touches only x402's parts, never the server's
  base setup (firewall, `daemon.json`, users), which the ClickHouse project owns. Whoever runs
  the playbook, and from which commit, is the real boundary around production.
- **Per-merge deploys stay a digest over SSH** (above), and CI never runs the playbook. Ansible
  needs a full shell and, through `become`, effectively root on the production ClickHouse
  server, which `sudo` rules can't narrow; the forced command lets the CI key pass only a
  digest.

### Network and URL

- **Cloudflare is the DNS and the edge, through Cloudflare Tunnel.** One hostname,
  `x402-facilitator.sorobanscan.com`, serves both networks
  (decided with Marek at the 2026-10-26 daily; `soroban-infrastructure`'s
  `cloudflare/x402.tf`, 12cec25, routes it). It is one label under the zone, since the Free
  plan's certificate covers only one level of subdomain. Behind it, ADR 0016's router will send
  each request to its network's facilitator ([ADR 0016](0016-a-facilitator-per-network.md)).
  - The client names the network in the request (`network` in the payment requirements:
    `stellar:testnet` or `stellar:pubnet`), and the facilitator settles through that network's
    channel pool, key and RPC endpoints, in that network's own process. The hostname is the
    `production` environment's.
  - Both networks are served: the router sends each payment to its network's facilitator (task
    0171).
  - One tunnel, `x402`. Its `cloudflared` opens outbound connections to Cloudflare (port 7844, UDP
    for QUIC and TCP) and forwards the hostname to the router (`http://router:4021`, ADR 0016; a
    line in `cloudflare/x402.tf`), switched from testnet's facilitator on 2026-12-14; anything else
    gets 404. The server opens no port for it. The compose file keeps `PORT` at 4021; changing it
    means changing `cloudflare/x402.tf` too.
  - HTTPS ends at Cloudflare, so Cloudflare sees the requests and their answers in plain text.
    They carry signed payments, never a signing key; a `/verify` or `/settle` also
    carries its seller's API key (0105), and the portal's backend, behind the same tunnel, answers
    the hub's `reveal` with one (0106).
  - The tunnel, its routing and the DNS record are Terraform in the `soroban-infrastructure`
    repo's `cloudflare/`, beside the `sorobanscan.com` zone, so routing changes are reviewed
    there. Task 0062 sets up the zone and the tunnel, the facilitator's prerequisite.
  - The tunnel token lives only in Cloudflare and that repo's Terraform state. An operator
    fetches it (the dashboard, the API or `terraform output`) into an encrypted systemd
    credential (runbook), also when the server is restored elsewhere. Anyone with it can run a
    second connector and receive part of the traffic, so the runbook covers rotating it and
    checking the tunnel's connector count.
  - Bot Fight Mode, Browser Integrity Check and "I'm Under Attack" stay off on the zone: they
    apply zone-wide and would challenge sellers' server-to-server requests and the uptime
    check.
  - Caddy and the ClickHouse project's repo are not involved.
- **The client IP is `CF-Connecting-IP`** (AD-11), which Cloudflare sets on every request and the
  router passes on. No client reaches a facilitator's port, so none can forge it, and
  `X-Forwarded-For` is ignored (0023). A facilitator's routes listen only on its fixed address on
  the router's network (`LISTEN_HOST`), and `/metrics` only on its address on the metrics agent's
  (`METRICS_HOST`), so only the router reaches the routes. Its other networks (the database's, the
  search model's, the route out) and what shares them (the portal, the search model, pgBackRest)
  reach neither port (task 0191). Linux takes a packet for that address on any of the container's
  interfaces, so this holds because none of those services can build its own packets or routes:
  each drops every capability (`cap_drop: [ALL]`). Never another network's facilitator, and never the network where
  the tunnel reaches the router (ADR 0016).
- **Edge rate limiting:** the Free plan allows one rate-limit rule per zone, shared with
  sorobanscan and the Prices API, so the in-app limits (AD-11, AD-18) carry the load. Mainnet
  revisits this (0038).

### Keys, secrets and access

- **The facilitator key lives in OpenBao Transit on this server,** as ADR 0013 decides (task
  0047). The facilitator signs through it behind the pool's `TransactionSigner`, so the raw key
  never reaches the facilitator's process, the image or the logs. The signer is 0036; the OpenBao
  container, its unseal, snapshots and restore drill are part of 0026.
- **The server reaches AWS only for logs and metrics, through IAM Roles Anywhere.**
  - A certificate on the server gets short-lived credentials, and no long-lived AWS keys are
    stored there.
  - The trust anchor is the ClickHouse project's existing client-certificate CA, so there is no
    CA of our own to run or pay for. The role's trust policy accepts only our server
    certificate's CN, which isn't on the ClickHouse site's allowlist, so the certificate opens
    nothing else. It is valid for a year and renewed by hand with 0027's runbook steps; 0027
    alarms 30 days before it expires. That project tells us when it rotates its CA, since our trust anchor
    changes with it. Anyone with that CA's key can issue our CN, which is accepted at a logging
    role's stakes.
  - The role may only write the facilitator's log groups and metrics, only from the server's IP.
    It can't sign or read secrets, the OpenBao backup secret included.
  - There is one logging role for both networks, and only the CloudWatch agent on the host holds
    its credentials: no container and not `dockerd`. Either network's logs can be written with
    it; nothing can be signed or read. Per-network separation is for signing: each network has
    its own key and policy in OpenBao (ADR 0013), and each network's facilitator holds only its
    own socket.
  - It is the only AWS credential on the server; ADR 0013 names it as the exception to "no AWS
    credentials".
- **The facilitator service signs only through OpenBao, wherever it runs.** Its tests and local
  runs use a fake OpenBao on a unix socket, so they take the same path as a deployed network (0036).
- **Other secrets are encrypted systemd credentials,** as in ADR 0013: per network a database
  password, and per environment the tunnel token. `RPC_URLS` was one until 0117 moved its list
  into the repo (below); an RPC provider's API key, once there is one, becomes
  `rpc-keys.<network>`.
  - The files are named per network from the first deploy, so mainnet adds files and renames
    none: `database-url.<network>` for the facilitator (and `rpc-urls.<network>`, until 0117),
    `postgres-password.<network>` for each Postgres, `approle-role-id.<network>` and
    `approle-secret-id.<network>` for the signer (ADR 0013), and one `tunnel-token`.
  - `systemd-creds` keeps them encrypted on disk with the host key. Each unit decrypts the files
    its container reads, with one shared script, to `/run/x402/<environment>/` (tmpfs, mode
    0700): `x402@` the facilitator's (a database URL per network), each `x402-db-<network>@` its
    Postgres's password, `x402-tunnel@` the tunnel token, and the deploy unit what the
    migrations need. Compose mounts them as `file:`
    secrets, so they are plain only in memory. Outside swarm those are bind mounts that keep
    the host's owner and mode, so each file is written mode 0400 for the user of the container
    that reads it: `node` (uid 1000) for the facilitator's, `postgres` (uid 5432, below) for
    Postgres's password, and `nonroot` (uid 65532, checked on the pinned digest) for
    `cloudflared`'s tunnel token.
    0026 lists them per file. OpenBao's unit (`x402-openbao.service`) does the same with its
    unseal credential.
  - They stay there until a reboot, so the unit's restart after a crash and the watchdog still
    find them.
    At boot the unit writes them again before it starts anything.
  - The app reads them from files: `DATABASE_URL_FILE` and `RPC_URLS_FILE` (0026; the RPC list
    from the repo since 0117), which point at testnet's; each network's facilitator reads its own. The AppRole files come
    with the OpenBao signer (0036).
  - They never go into the image, the repo or the logs, and never into `environment:`, which
    `docker inspect` shows in plain text.
- **The RPC URL list is a file in the repo, one per network; only an API key is secret**
  (task 0117, 2026-12-08). It replaces the `rpc-urls.<network>` credential above, whose old
  versions stay on the server for the fingerprints logged before the move.
  - The list lives in `deploy/<network>/`, next to that network's `compose.yaml`, and the
    playbook copies it to the server by its own task, behind the guard below. It holds one URL per line,
    each ending with a comma, so every image reads it as `RPC_URLS`'s comma list, one from before
    the move too, and a rollback still starts. Its order is the priority, as `RPC_URLS`'s is:
    calls start at the first URL, and the probe brings them back there (AD-3). The facilitator
    reads it through `RPC_URLS_FILE`, as it read the credential, so its code and its log
    fingerprint don't change.
  - It holds public URLs only, so it needs no secret on either network. No RPC we use takes a key:
    testnet runs on SDF's and gateway.fm's public URLs, and whether mainnet pays for one is
    0038's question.
  - A change to the order or the providers goes through a pull request, which shows it in the
    diff, gets a second person's review and keeps the reason. Git history is the register of
    versions, so reading an old list needs no old `.cred` file.
  - **With the first keyed provider (0038),** a keyed URL holds a placeholder in place of its key,
    such as `https://provider.example/${RPC_KEY_1}`. The keys are one credential per network,
    `rpc-keys.<network>`, encrypted with the host key like the others, and read through one more
    `*_FILE` setting. At startup the facilitator fills each placeholder; it refuses to start when
    a placeholder has no key, and when a key is given that no placeholder uses. A provider's key
    rotation changes only that credential, with no pull request. This is built only when a keyed
    URL goes into a list. Four of the five keyed mainnet providers checked (Validation Cloud,
    Alchemy, QuickNode, Ankr) take the key in the URL's path, so a placeholder covers them
    without a header field; gateway.fm doesn't document where its key goes.
  - **The emergency path stays.** When an RPC fails at night, an operator changes the order in
    the server's copy and restarts the facilitator (runbook). Two guards keep a later playbook
    run from silently bringing the failed order back: the runbook says the pull request with
    the same change merges before the next playbook run, and the playbook stops when the
    server's list is neither the copy it made last (a stamp of its checksum) nor already the
    repo's, overwriting it only with an explicit override flag. Compared with the repo's alone,
    every list change through a pull request would stop the run too.
- **Rotating the key is an on-chain change.** AD-12 makes the facilitator key the only signer of
  every channel. Rotation means:
  1. stop the service;
  2. with the old key, create the new key's own account, make the new key the signer of every
     channel, and merge the old fee account into the new one (the pool pays from the signer's
     address, so the fee account is the key's own account);
  3. point the config at the new key;
  4. start the service.

  The runbook (0026) also covers the compromised-key case.

### Store

- **PostgreSQL in a container per network, on the same server** (0077,
  [ADR 0016](0016-a-facilitator-per-network.md)). It holds the schema and adapter rules of
  [ADR 0012](0012-facilitator-state-store.md), where the hash, lease, rate-limit and spend tables
  have no network column, and each network's facilitator opens only its own. A testnet reset wipes
  only testnet's database, and backups, restores and migrations stay
  per network.
- **Sizing:** about 2–4 KB per payment. That is under 1 GB on testnet and about 1 GB a month on
  mainnet at 10,000 payments a day. `pg_wal` stays small, since each segment leaves as it closes
  (below) and Postgres recycles it.
- **Backups leave the server with pgBackRest,** on testnet as on mainnet:
  - Postgres copies each WAL segment into a WAL folder (`archive_command`), and a `.path`
    unit runs pgBackRest's `archive-push` on each waiting segment, which compresses, encrypts and
    pushes it within seconds (amended 2026-11-30: not `archive-async`, which reads
    `pg_wal/archive_status`). `archive_timeout` stays 60 s, so a hardware fault loses about a
    minute. The lease writes WAL every few seconds, so a mostly empty 16 MB segment closes every
    minute; compressed, it costs little, and nothing piles up on the server's disk while the
    push works. While it fails, segments wait in the folder and in `pg_wal`, about 23 GB a day, and
    the WAL alarms fire long before the disk fills (amended 2026-12-01);
  - a systemd timer takes a daily backup (`pgbackrest backup`). It waits for its last WAL
    segment to reach the repository, through the push above, for up to `archive-timeout`, set to
    5 minutes instead of the default 1 (amended 2026-11-30);
  - the repository is of type `sftp`, on our own sub-account on the company's existing Hetzner
    Storage Box, the box ADR 0013 uses for OpenBao's snapshots: `pgbackrest/` beside Borg's
    `openbao/`, kept 14 days;
  - it is encrypted. Its passphrase and the Storage Box SSH key are encrypted systemd
    credentials on the server, and the passphrase is also kept in AWS Secrets Manager, in
    ADR 0013's backup secret (its field `pgbackrest_cipher_pass`, amended 2026-11-30), since the box belongs to another project and the server's only AWS
    role can't read secrets;
  - how the database reaches the box (settled in 0026, 2026-11-30): through neither a second
    network for Postgres nor pgBackRest on the host. pgBackRest 2.60.1 runs from our own image
    (`debian:trixie-slim` and the PostgreSQL project's package, built in CI, pinned by digest) as
    uid 5432, the files' owner, in a one-off Compose service our units start with
    `docker compose run --rm`, on `edge`. Postgres stays on `db`, with no route out, and never
    holds the box's key or the passphrase. The service mounts the data volume read-only, the WAL
    folder (a host directory, `/var/lib/x402/wal/testnet`, mode 0700, under a root-only
    `/var/lib/x402/wal`), and Postgres's socket, in a tmpfs volume owned by 5432, the socket
    itself mode 0700 (`unix_socket_permissions`; the image's entrypoint makes the directory 3775
    at each start, amended 2026-12-01), since `pg_hba` trusts the local socket. The passphrase reaches it as a pgBackRest config
    file, an encrypted credential mounted as a Compose secret in `/etc/pgbackrest/conf.d/`, never
    an environment variable. Ubuntu 24.04's package (2.50) predates Postgres 17 support (so 18's), and
    since 2.59.0 pgBackRest refuses to run as root;
  - Postgres and pgBackRest run as 5432:5432, not the image's 999 (amended 2026-11-30; Postgres
    moves with the change that adds pgBackRest to the server): on the server 999 is `pcp`,
    Performance Co-Pilot's account, whose network daemon could then signal Postgres, since the
    kernel lets a process signal any process whose real or saved uid equals its own real or
    effective uid. The playbook reserves 5432 with a system user and group that can't log in.
    Postgres's unit gives the data volume to 5432 at each start that finds it otherwise, so the
    restart that turns on `archive_mode` changes the existing volume's owner and a new volume's
    first start its own; the mount sets `nocopy`, since Docker otherwise copies the image's
    999-owned directory into an empty volume, owner and all, at every mount (amended 2026-11-30);
  - inside the containers the WAL folder is `/pgbackrest-wal`: pgBackRest's `backup` and `check`
    refuse an `archive_command` that doesn't name `pgbackrest`, and the name keeps their check
    that the backup's WAL reached the repository (amended 2026-11-30). The Postgres image has no
    pgBackRest, so a restore fetches the WAL with `archive-get` into a folder the restored
    Postgres copies from (runbook, pgBackRest);
  - an S3 bucket in the company AWS account is the fallback. Using it needs its own named,
    write-only role, never the logging role;
  - a restore drill, with `pgbackrest check` and `pgbackrest verify`, runs on testnet before
    mainnet, and 0038 sets mainnet's targets for downtime and data loss.
- **The migrations** run from the new image before the old facilitator stops, in the deploy unit
  (ADR 0012), so they add nothing to the deploy's downtime. Every migration is expand/contract, so
  the running image, and a rollback to an earlier one, work on the newer schema. A long one, such
  as a backfill or an index build on a big table, is an online migration and runs in the deploy
  too (task 0067):
  - the migration service's bounds are ADR 0012's;
  - it logs each step as it ends and every 50 backfill batches, and the deploy lock holds later
    deploys meanwhile. A step's start and the wait for another run's lock reach the journal only
    with task 0080, so until then a long index build, `VALIDATE` or that wait is quiet there:
    read `pg_stat_activity` before stopping a run;
  - `x402-deploy@` is a oneshot with a `TimeoutStartSec`, the cap on the whole run: cancelling the
    CI job doesn't stop the unit, so without it a stuck run, waiting up to 30 minutes for another
    run's lock and up to 30 more on each long step, would hold every later deploy, a hotfix's
    included, under the `flock`. systemd stops a run past it, the deploy fails before the old
    facilitator stops, and the next deploy continues the migration from its markers. 0026 sets
    the cap from testnet's size, 60 minutes to start (AC1 took 4 min 43 s at 1 000 000
    reservations), between two bounds:
    - above the longest single step, since a stopped backfill walks its table again and a
      stopped index build starts over, so a shorter cap never finishes them;
    - no longer than a hotfix may wait;
  - a backfill writes about 1.2 GiB of WAL per 2 million rows (a million reservations with the
    four default scopes is twice that), which pgBackRest ships as each segment closes, and the
    table grows about a third: check the disk's headroom first;
  - both networks' databases share the server's disks with the production ClickHouse, so an
    online migration runs on testnet first, outside mainnet's busy hours and away from 00:00 UTC,
    when ClickHouse writes the most. Mainnet's ceiling on
    a migration's length goes to 0038.
- **No TLS to the database.** The connection stays on the environment's `internal` Docker network on
  one host, and anyone who could read it there could read the database files. PostgreSQL uses
  `scram-sha-256` passwords, never `trust`. TLS comes back if the database ever leaves the host.
- **ClickHouse is not the store.** It is an analytics database: no enforced unique keys, no
  conditional updates and no transactions, so it can't guarantee AD-6's exactly-once claim. It may
  later hold payment analytics fed from PostgreSQL.

### Logs, metrics and alerts

- **Logs:** the 0017 `jsonLogger` stays.
  - Its JSON lines go to stdout. `x402@<environment>` runs Compose in the foreground, so it
    appends them to a file under `/var/log/x402/`, and stderr to a second one. Each of our other
    units does the same with its own container's output: Postgres, `cloudflared`, OpenBao, and the
    deploy with its migrations. The CloudWatch agent sends those files to CloudWatch Logs with the
    logging role's credentials, so `dockerd` stays untouched, an AWS outage never stops a
    container from starting, and the history outlives the host. The files, their streams and
    their rotation are in the runbook (The CloudWatch agent); a unit's journal keeps only its own
    start and stop lines.
  - The agent doesn't read Docker's `json-file` logs, which stay for `docker logs`: a `json-file`
    line wraps ours, and EMF needs `_aws` at the root (task 0027's log path spike).
  - The agent keeps EMF lines and app lines in separate log groups. During an AWS outage it holds
    app lines back and drops the oldest metric lines once 20,000 wait, which CloudWatch would have
    turned into metrics. Both use the Standard class and keep 30 days: a label that isn't a
    dimension lives only as a field in the metric line, read with Logs Insights, and the weekly
    fee review reads a week of it (0027 decision 18). Every line ships, the client IP in
    `rate_limited` too; that and the retention are looked at again before mainnet (0038). A URL in
    any field of an app line keeps only its host: a client's URL can hold an e-mail or ID number
    (task 0112).
  - The files rotate with `logrotate` on its own timer, every 10 minutes past 100 MB with 10
    kept, since they share a disk with ClickHouse, using `copytruncate`, as the units hold the
    files open. Since 2026-11-20 each also rotates daily, empty or not, and none is kept past 30
    days: the API hub's privacy policy keeps log lines up to 30 days, and by size alone a quiet
    file never rotated (task 0106). We accept two losses, tested locally
    in 0027. At each rotation, the lines the agent hadn't read yet: up to 250 ms, its poll, all
    but a few ms of them still in the rotated file. When a rotation falls inside an AWS outage,
    every app line since the agent stopped sending, about 5 s into it; those stay in the rotated
    file too, which an operator reads on the server.
  - The agent joins a line that starts with whitespace to the line before, so Compose's exit
    line would break an EMF line before it. 0027 sets it to start an event at every line, and
    tests that.
  - That EMF lines turn into metrics is checked once, at the first deploy (0027).
  - Once metrics move to Prometheus (0139), the facilitator writes no EMF lines. Their log group
    stays until its 30-day retention has run out, so the weekly fee review that spans the switch
    keeps its data, and is deleted then: its last facilitator line is from 2026-11-25, so on
    2026-12-26 at the earliest, once the host probe no longer writes there. Each field the weekly fee review or a Logs Insights
    recipe reads becomes a label,
    if its values are few and closed, or moves to the app line (0139).
  - No pino: stdout is the only transport, and the logger already writes identifiers only.
- **RPC endpoints are logged as `RPC_URLS[i]#<fingerprint>`, never by URL or host.** An RPC URL
  can carry an API key, and a host can be an account's own endpoint name (some providers put one
  in the subdomain) or an internal one. The fingerprint is the first 8 hex digits of the entry's
  SHA-256, so a line written before `RPC_URLS` changed can't be read as today's `RPC_URLS[i]`;
  `printf %s "$url" | sha256sum | cut -c1-8` matches it to a URL. The hash is unsalted: it keeps
  a long API key out of the logs, but anyone holding a log can confirm a guessed URL with few
  unknowns, such as a provider host named after the company, in seconds. We accept that: the logs
  are ours, and an HMAC would need one more secret per deployment. Upstream verify's failover
  logs its switches with these names (0045). In an error message, the logger names a URL on an
  `RPC_URLS` entry the same way and reduces any other URL to its host; an entry's bare host, as
  Node's network errors give it (`getaddrinfo ENOTFOUND <host>`), is named too. Since 0045,
  `main()` names the shared `FallbackRpc`'s endpoints the same way and logs its switches
  (`rpc_failover`). With the list in the repo (0117), `git log` on a network's list file maps any
  past fingerprint back to its URL. Once a URL holds a placeholder, its fingerprint is computed
  from the URL with the placeholder, never from the filled one, so the key stays out of the
  logs and the repo still maps the line; a URL without a key hashes the same either way.
- **Metrics:** the facilitator serves Prometheus text on `/metrics`, built from 0027's catalog
  (`packages/metrics-catalog`). The port is on the Compose network only, never on the host.
  An agent on this server (Prometheus in agent mode) scrapes it every 15 s and sends the samples
  to the monitoring VM (below) with `remote_write`, over HTTPS with a client certificate from the
  ClickHouse project's CA.
  - The connection is outbound, so no port opens on this server.
  - The agent's write-ahead log holds a few hours of samples while the VM can't be reached.
  - Every mTLS certificate has an expiry rule, as the Roles Anywhere one has an alarm: the
    agent's client certificate, Caddy's on the VM, the VM's own Roles Anywhere certificate
    (Alerts, below) and, later, the Lambdas'. Each host's probe writes each certificate's
    `notAfter` to a textfile, and a rule fires 30 days before it. An expired client certificate
    would otherwise read as "this server gone quiet" with no cause.
  - Labels stay low-cardinality: `network`, route, outcome, event name. The catalog closes every
    label's values.
  - Never payer or `payTo`: every label value is a series kept on the VM's disk.
  - Counters start at 0 for every closed label value, each gauge has a last-successful-read
    timestamp, and a liveness series is written after start, so a missing series reads as a
    fault, never as a quiet day (0139).
  - A series costs no money, only disk and memory on the VM (Monitoring stack, below).
  - The EMF adapter (0027) and the `x402-facilitator` alarms in CloudWatch go when the
    Prometheus rules go on (0139), with no period with both. On 2026-11-25 that was three deploys,
    not one change: the facilitator stopped writing EMF at 13:35 UTC, the rules went on at 13:43,
    and the alarms were deleted at 13:45, so for about 8 minutes nothing watched its metrics
    (0139 decision 4, accepted with testnet alone in production).
- **Host metrics:** node_exporter reports memory, disk and CPU, since ClickHouse shares the
  machine; its textfile collector carries the host probe's stamps (the backup, WAL and snapshot
  ages). The collector keeps reporting a file's last values when nobody writes it, so every file
  has a rule on its age, `time() - node_textfile_mtime_seconds > 300` against the probe's
  one-minute timer, and the probe keeps counter files for its one-off events. ClickHouse's own
  Prometheus endpoint is scraped too, so one view covers the shared
  server. The same agent sends them to the VM. The CloudWatch agent stays for the logs and one
  metric, the audit log disk's use, for its alarm (Alerts, below).
- **Monitoring stack:** Prometheus, Alertmanager and Grafana run on a small Hetzner Cloud VM in
  Helsinki, in another location than this server in Falkenstein, so a fault here doesn't take
  the monitoring with it.
  - A CPX12 (Regular Performance: 1 AMD vCPU, 2 GB, 40 GB NVMe, $11.59 a month in Helsinki with
    its IPv4, before VAT) holds up to about 8,000 series. Above that, a rescale, not a migration;
    0139 measures the count.
  - It runs Ubuntu 24.04, as this server does. Since it serves every project on the server, it
    is provisioned from soroban-infrastructure (`monitoring/`, private): copies of the base roles
    of the server's setup (soroban-block-explorer `infra-hetzner`: base, users, security, docker)
    and its own monitoring role. Each project keeps its metrics, rules and dashboards in its own
    repository.
  - The Hetzner Cloud firewall and `ufw` open 22 for key-only SSH and 443 to all. Caddy on 443
    takes `remote_write` from this server's agent and, later, metrics from the Lambdas, each
    with a client certificate from the ClickHouse project's CA.
  - Prometheus keeps 90 days, capped by size (`--storage.tsdb.retention.size`, 20 GB) on the
    VM's own disk.
  - Grafana shows dashboards only; its own alerting is off, so alerts take one path. Its
    datasources and dashboards are provisioned from the repo, so its database holds nothing to
    back up. It is at https://monitoring.sorobanscan.com, through a Cloudflare Tunnel whose
    cloudflared runs on the VM, behind Cloudflare Access for every @rumblefish.pl address with a
    one-time PIN. Grafana signs a person in as a Viewer from Access's signed token, so a request
    that skipped Access gets nothing; its admin signs in over SSH only. Each project's dashboards
    sit in a folder of their own, loaded from its repository at a pinned commit
    (soroban-infrastructure `monitoring/`, "Dashboards" and "Grafana through Cloudflare Access").
  - The rules are generated from the catalog, as `infra/src/lib/alarms/factory.ts` builds the
    alarms today: one per check, with `network` as a label, so pubnet adds alert instances, not
    rules. A rule judges each network alone, so a restart or a healthy network never fires or hides
    an alert of the other's, and the expected networks come from infra's `networks`: a facilitator
    that never started is missed by name (amended 2026-12-15, task 0171).
- **Alerts:** Prometheus evaluates the rules and Alertmanager posts them to the team's Slack
  channel through an incoming webhook, whose URL is a secret file.
  - Alertmanager groups by alert, cause and network, so a new cause posts while the alert already
    fires, and it posts again when the alert resolves.
  - What stays in CloudWatch runs off the server, so it works when the server doesn't:
    `x402-watch` (balance, protocol, upstream; theft and reads of the backup secret, ADR 0013),
    the uptime probe, the Roles Anywhere certificate and log-delivery alarms, OpenBao's audit log
    disk at 90% (signing stops when it fills, so it must page when the VM can't), and the
    heartbeat below. These keep SNS and Amazon Q Developer in chat applications (formerly AWS
    Chatbot) to
    the same channel.
  - **Heartbeat:** an always-firing Watchdog rule goes through Alertmanager to an SNS topic of
    its own every minute: its route has `group_interval` and `repeat_interval` of 1 minute,
    whatever the other routes repeat at. A CloudWatch alarm on that topic's
    `NumberOfMessagesPublished`, missing data breaching, fires when it stops: Prometheus,
    Alertmanager or the VM gone quiet, or the VM's AWS credential broken.
  - **The VM's AWS identity:** IAM Roles Anywhere with its own certificate from the ClickHouse
    project's CA, as this server's CloudWatch agent has, and a role that may only publish to the
    heartbeat topic and the alerts topic. A broken credential fails Alertmanager's SNS sends,
    which the failed-notification rule below posts to Slack, so it doesn't read as "monitoring
    down"; the certificate's expiry has its rule (Metrics, above).
  - **This server gone quiet:** when the agent's samples stop, a rule on the VM fires, with the
    metrics from before the outage kept for the diagnosis.
  - A rule on `alertmanager_notifications_failed_total` goes through the other receiver: a
    failing Slack webhook is posted through SNS, a failing SNS publish through Slack.
  - The conditions, from 0027; of these, the low balance, not ready to settle, theft and reads
    of the backup secret, OpenBao's audit log disk and the Roles Anywhere certificate stay in
    CloudWatch, and the rest move to Prometheus:
    - the five AD-18 conditions; the low-balance one fires below 25 XLM of spendable balance, and
      again below 10 XLM (ADR 0013);
    - not ready to settle: `/health`'s status is 200 whatever the lease says, so the uptime probe
      reads `ready` from its body (below);
    - no sweep listing the records within the alarm window: since the deploy checks `listed` only
      once, this is the net for sweeps that start failing later (0019 decision 36);
    - from ADR 0013: OpenBao sealed, down or failing to sign; theft and reads of the backup
      secret, off the server; and OpenBao's audit log disk at 90%, after the server's disk alarm at
      80% (amended 2026-11-09);
    - WAL archiving failing, read from the push, since `archive_command` only copies into the WAL
      folder and `pg_stat_archiver` can't see a push that fails (amended 2026-11-30): the last
      confirmed push older than 10 minutes (the push touches `/var/lib/x402/last-ok/wal-push`
      once pgBackRest has a segment in the repository), or more than 10 segments waiting in the
      folder, about 10 minutes behind. Together they cover a stuck archive, which fills a disk ClickHouse shares,
      and WAL that doesn't leave the server. `pg_stat_archiver` stays a metric for the copy;
    - the last `pgbackrest backup` or the last OpenBao snapshot older than 26 hours (both run
      daily). Each job touches its stamp, `/var/lib/x402/last-ok/pgbackrest-backup` or
      `openbao-snapshot`, as root and only after it succeeded, and may set its time from the
      repository; the host probe reports the stamp's age, and a missing one reads as a job that
      never ran. Stamps live on disk, so a reboot doesn't read as a missed job (0027);
    - the Roles Anywhere certificate expiring within 30 days;
    - low free disk and memory on the server. The disk alarm goes to our channel too: our Platform
      lane runs the server's base setup, and our WAL and logs are what fills the disk.
- **A deploy of the alarms is done only when a test alarm reaches Slack and a person sees it.**
  Since the move to Prometheus (0139) that takes two tests: one alert from Alertmanager and one
  alarm from CloudWatch.
- **Uptime:** a small Lambda in eu-central-1 reads `/health` on the public URL every minute and
  publishes `ready`.
  - It runs apart from the other off-server checks, so their dependencies can't stop it. A failed
    read or a missing point counts as down, so a broken probe alarms rather than going quiet.
  - The alarm fires after 7 failing minutes in a row, above the worst successful deploy
    (Consequences). A failed deploy that rolls back can take longer and should alarm; it also
    fails the workflow.
  - `/supported` answers an object fixed at startup, so its 200 can't show readiness, and `/health`
    answers 200 whatever `ready` says. The probe therefore reads the body.
  - The 99% figure is this metric: a minute counts as up only when `ready` is true.
  - `/health` answers 502 until the first deploy, so the probe may run before it, but the alarm's
    actions go on, and the 99% starts counting, at the first good deploy.
  - It's one vantage point, in the region of the other alarms: a fault between AWS and Cloudflare
    reads as downtime, and a fault in eu-central-1 takes every alarm down. A Route 53 check
    would avoid both, for about $4 a month and a us-east-1 stack, and is the way back if the
    false alarms cost more than that.

## Rationale

- **The capacity is already paid for.** The server has a lot of free RAM and disk, and our
  containers are limited to 2.625 GiB today and 4.875 GiB with mainnet's unit. Running there
  costs about €0 more, against about $60–70 a month on testnet and $150 on mainnet for ECS
  Fargate.
- **It meets both hard rules.** Compose stops the old container first, and the grace period has no
  platform cap, so 180 s covers the 150 s drain. A submission still open then is finished by the
  next process (0073).
- **The alerting design carries over:** the same logger, the same catalog and Slack. Metrics
  and alerts move to Prometheus and Alertmanager on a separate VM (task 0138): a series costs
  disk, not $0.30 a month, and an alert $0, not $0.10; pubnet adds alert instances, not about 26
  alarms and 30 series; and one view covers the server shared with ClickHouse.
- **The monitoring doesn't share this server's fate,** for $11.59 a month. A fault, a full
  disk or a reboot here is an alert from the VM, with the metrics from before it. The checks
  that must outlive both stay in AWS.
- **Docker is already on the server,** and the company already runs sorobanscan's API behind
  Cloudflare.
- **The tunnel needs nothing from the ClickHouse project:** no site block in its Caddy, no
  network created before its deploy, and no inbound port on the server.

## Alternatives considered

- **ECS Fargate in the company AWS account.** This was the first version of this ADR.
  - What it gives: managed patching and task replacement, managed PostgreSQL (RDS) with backups
    and failover, and a path to two tasks in two zones.
  - What it costs: about $60–70 a month on testnet and $150 on mainnet, and a 120 s cap on the
    drain.
  - Rejected because the company server already has the room.
  - It stays the migration path: the image, the stop-first design and CloudWatch move over
    unchanged.
- **A separate small Hetzner Cloud VM,** which would isolate the facilitator from the production
  ClickHouse server. What the shared server couples, and what a VM of our own would change:

  | On the shared server                                           | On a VM of our own                                           |
  | -------------------------------------------------------------- | ------------------------------------------------------------ |
  | one `dockerd`: restarting Docker touches ClickHouse            | our own `dockerd`                                            |
  | one disk: `pg_wal` growth and logs                             | our own disk                                                 |
  | reboots and patching are shared, and their owner is open       | we patch on our schedule                                     |
  | root on that server, for any project, can copy the OpenBao key | only the VM's root                                           |
  | testnet code runs on the production ClickHouse server          | it runs on the VM only                                       |
  | GitHub runners SSH into the production ClickHouse server       | they SSH into the VM only                                    |
  | a hardware fault waits for that server's repair                | a new VM is restored from a Hetzner Cloud backup or snapshot |
  - What it costs: about €12–20 a month on testnet (CPX12 to CPX22 after Hetzner's 2026 price
    rises, from task 0047's `notes/R-openbao-on-hetzner.md`), more with mainnet, and the VM's
    system, Docker and proxy are ours to run.
  - Not chosen for testnet: the shared server has the room, limits contain the contention, and
    the coupling above is accepted knowingly. For mainnet it stays an open question (0038),
    where the risk rows weigh most: root on that server reaching the OpenBao key, testnet code
    on the production server, and runners that SSH into it.

- **Fly.io, Render, Railway, Google Cloud Run, AWS App Runner, ECS Express Mode, Lightsail, EKS,
  Lambda.** Compared in task 0014: they overlap deploys, cap the drain too low, cost more, or run
  no long-lived process.
- **Step Functions with Lambda:** a workflow per payment, with channel state in the database.
  Rejected:
  - `signer-pool` keeps each channel's sequence number, the queue and the next prepared
    transaction in one process's memory. Moving that into the database with a lock per payment
    means rewriting it, changes AD-2, AD-16, AD-17 and AD-22, and loses pipelining (50 → 64 per
    ledger at 90 channels, ADR 0003).
  - Lambdas need RDS Proxy, and every workflow step is billed.

  It still fits side jobs, such as topping up the fee balance and rebuilding channels after a
  testnet reset.

- **Ansible from CI for every deploy.** Rejected: the CI key would need a full shell and
  effectively root on the production ClickHouse server. The playbook provisions the server, and
  a deploy stays a digest through the forced command.
- **The server's Caddy, in the ClickHouse project,** as the edge and reverse proxy, with an
  A record in Route 53 (`testnet.x402.rumblefish.dev`). This was this section until 2026-10-22.
  Rejected: our site block would live in that project's repo and deploy, a deploy there that
  recreates Caddy without it takes the facilitator offline, and the edge networks would have to
  exist before that project's deploy. The company is also moving sorobanscan to Cloudflare.
- **Cloudflare's proxy in front of that Caddy:** Cloudflare as the edge, Caddy as the reverse
  proxy behind it. It keeps the Caddy coupling, and needs an origin lock (Authenticated Origin
  Pulls in our site block), since the server's address is already public under ClickHouse's own
  name.
- **A facilitator per network,** each with its own directory, units, tunnel, hostname and deploy
  key, with mainnet promoted by a digest that ran on testnet. This was this ADR until
  2026-10-28. Replaced at the 2026-10-26 daily: one hostname and one service, the client naming
  the network in the request (tasks 0076, 0077). ADR 0016 brought back the process, directory
  and units per network, and kept the one hostname and tunnel: a router in front reads the
  network the client names.
- **A staging environment ahead of production.** Rejected on 2026-12-15 (task 0171): it costs a
  third set of containers, a second testnet channel set and its own hostname. Testnet runs each
  image first, and a payment there comes before mainnet takes it.
- **One database for both networks,** with the network in each record. Rejected: every table,
  key and query would need the network, and a testnet reset or restore would touch mainnet's
  records.
- **ClickHouse as the store.** Rejected; see Store.
- **Key custody** (AWS KMS, a key file, OpenBao and others): compared in ADR 0013 (task 0047).
- **Other ways to keep the RPC URL list** (task 0117), each weighed against the list in the repo
  above:
  - _An encrypted file in the repo_ (SOPS with age, or ansible-vault), decrypted by the playbook.
    Rejected: the diff is ciphertext, so a reviewer can't see an order change; the ciphertext
    stays public for good, and its key is one more to guard.
  - _A secret in AWS Secrets Manager that the repo names,_ fetched by the playbook into the
    `.cred`. A pattern we already use, with versions and CloudTrail. Rejected: a pull request
    shows only the secret's name, not the order.
  - _No change to how it runs, plus a register of versions_ in the runbook (date, URLs with any
    key masked, fingerprints). No new mechanism. Rejected: nothing keeps the register in step
    with the server, and a change still gets no review.
- **CloudWatch for metrics and alerts.** This was this section until 2026-11-17. Replaced
  (task 0138): every series costs $0.30 a month and every alarm $0.10, pubnet would add about 26
  alarms and 30 series, and the facilitator's share was about $21 a month at the 2026-11-13
  inventory ([measurement][cw-measurement]).
- **Cut CloudWatch only.** About $22 a month saved across the account, nearly all of it the
  explorer's and the Prices API's; x402's own part is about $1. Rejected for x402: pubnet would
  still double the facilitator's alarms, and the server shared with ClickHouse would still have
  no single view.
- **Prometheus and Alertmanager on this server.** $0, on capacity already paid. Rejected: the
  monitoring would stop with every fault, full disk and reboot of the server it watches, and the
  metrics from the outage would be lost. The explorer's ADR 0054 rejected it for the same reason
  ("partially inside the system it observes"). Moving there would only change the agent's
  `remote_write` target.
- **Grafana Cloud Free for metrics and alerts.** $0 and off the server, but 10,000 active
  series, 14 days of history, 500 alert rules, 3 people a month (Grafana's pricing page and
  docs, read 2026-11-17) and a second vendor. Rules
  generated from the catalog answer the earlier objection that its alert rules sit outside our
  config. Kept as the fallback if nobody runs the stack.

## Consequences

- **The facilitator shares a production server with ClickHouse.**
  - Memory and CPU limits on our containers, and ClickHouse's own memory limit, keep them apart.
  - Maintenance couples them: a reboot for a kernel update restarts both. Our units run after
    `docker.service`, so systemd stops them first, the facilitator before Postgres, and the
    facilitator unit's `TimeoutStopSec` of 200 s covers the drain, where `docker.service` itself
    gets 90 s. The shared `daemon.json` stays as it is. A reboot takes up to about 3 minutes
    longer, and so does a Docker restart, such as a `docker-ce` upgrade, since our units drain
    first; ClickHouse's own downtime doesn't change.
  - Patching needs an owner and a schedule, which the team decides.
- **Cloudflare and `soroban-infrastructure` are dependencies instead.**
  - The tunnel, its routing and the DNS record live in another repo, applied with a Cloudflare API
    token by that repo's operator (stkrolikiewicz for now), so renaming the facilitator's service
    or port is a pull request there.
  - Cloudflare's Free plan has no uptime SLA, and an outage there takes the facilitator off the
    internet; the uptime alarm catches it. A paid plan is a mainnet question (0038).
  - The server must allow outbound connections to Cloudflare on port 7844, UDP and TCP.
- **It is one physical machine.** A hardware fault takes the facilitator down until the server is
  repaired or the service is restored elsewhere from the off-server backups, which can take hours.
  Restoring elsewhere is a runbook step (0026) and a mainnet risk (0038).
- **The monitoring is one more host.**
  - The VM needs OS and Docker updates and its own patching schedule, from the same playbook.
  - When the VM fails, the heartbeat in CloudWatch fires. This server and the facilitator keep
    running, and the agent's write-ahead log holds a few hours of samples.
  - The VM depends on Hetzner too: a Hetzner-wide outage or a blocked account silences both.
    Then only `x402-watch`, the uptime probe and the Lambda alarms in AWS speak.
- **Operations are ours:** Docker and OS updates, PostgreSQL upgrades, backups and restore drills,
  `cloudflared` upgrades, and keeping the playbook in step with the server.
- **Deploy downtime is usually under a minute:** a quick drain when idle and a container start;
  reconciliation runs beside `/settle`, and the pull and the migrations run before the stop. At
  worst it is about 5 minutes: a 180 s drain and up to 120 s for `ready` and `listed`. The uptime alarm waits 7 failing
  minutes for that reason.
- **After a crash,** systemd restarts the container (`Restart=on-failure`). The new process
  reconciles at once and waits up to 30 s for the lease before it settles new payments. Records keep each transaction's ledger bound, so a hash
  that can't be found yet stays non-final until that bound passes (0019).
- **The OpenBao signer (0036, ADR 0013) blocks the testnet deploy (0026).**
- **ADR 0012's store moves from RDS to a container on the server.** Its schema, adapter rules and
  migrations are unchanged; managed backups and failover become ours (task 0013).
- **0026 builds:**
  - the Dockerfile, the compose files, the deploy script, and the Ansible playbook that puts
    them, the units and the deploy user on the server;
  - the systemd units: `x402@production`, `x402-db-testnet@production`,
    `x402-deploy@production`, `x402-tunnel@production`, `x402-openbao`, the restart timer and
    the backup timer;
  - the `cloudflared` container, with the tunnel token fetched from Cloudflare into a systemd
    credential. The tunnel, its routing and the DNS record come from
    `soroban-infrastructure`, after the `sorobanscan.com` zone is on Cloudflare;
  - the deploy user, its one `sudo` rule, the SSH forced command, the workflow with the pinned
    host key, and the `deploy/production` branch with its protection;
  - the OpenBao container (ADR 0013) and the secret files;
  - the backups (pgBackRest to the Storage Box);
  - `GET /health` with `ready` and `listed`, the Node keep-alive setting, and the migration bounds;
  - the config reading `DATABASE_URL` and `RPC_URLS` from files (`*_FILE`);
  - the runbook: running the playbook, deploy, rollback, key rotation, restore on another
    machine.
- **0027 builds:** log shipping through the CloudWatch agent, with the agent and its signing
  helper in the playbook; the IAM Roles Anywhere logging role and profile; the EMF adapter, the
  alarms above, the uptime probe and the Slack integration; and the runbook's certificate renewal
  steps. The holder of the ClickHouse project's CA signs the certificate from a request made on
  the server, so its key never leaves it. 0026's first deploy goes out without CloudWatch logs
  until 0027 lands.
- **0139 builds:** the Prometheus adapter; the monitoring VM, its role and its certificate; the
  agent on this server; the rules generated from the catalog; the Slack webhook, the heartbeat
  and the failed-notification rule; Grafana behind Cloudflare Access with x402's dashboard; and the switch, which turns the rules on and retires the EMF adapter and the CloudWatch
  alarms that moved, with no period of both (three deploys on 2026-11-25, above). Each rule is drilled once right after the switch, and one that fails its
  drill is fixed forward.
- **0023 keys the limiter on `CF-Connecting-IP`** as above.
- **0117 builds the RPC URL list in the repo:** a list file in each `deploy/<network>/`, the
  playbook copying it in place of the `rpc-urls.<network>` credential and stopping on a list
  edited on the server, and the runbook's steps for a change and for the emergency swap. The
  placeholders, their startup checks and `rpc-keys.<network>` wait for 0038's first keyed
  provider.
- **Cost:**
  - The server adds nothing. The monitoring VM (CPX12) costs $11.59 a month with its IPv4, before
    VAT, for every project on the server.
  - Before 0139, CloudWatch logs, metrics and alarms, with the uptime probe, come to about $21 a
    month at the 2026-11-13 inventory ([measurement][cw-measurement]). A second network
    would add about 26 alarms and 30 series.
  - After it, about $5 a month: 11 alarms on 6 series, about $3 (`balance-low` and
    `balance-critical`, `x402-watch`'s blind and findings alarms, `uptime` and
    `uptime-flapping`, the certificate, credentials, log-delivery, audit disk and heartbeat
    alarms; task 0138's signals note), and the logs. A second network adds a few `x402-watch`
    alarms.
  - Off-server backups go to the existing Storage Box and add nothing.
- **Mainnet availability is open** (0038). It needs to settle:
  - the targets for the longest downtime and the most data lost after a hardware fault;
  - two facilitator containers with separate channel sets on this server, which give deploys
    without downtime but no protection from hardware faults;
  - a second machine or a standby;
  - whether mainnet needs a paid Cloudflare plan for its uptime SLA or a rate rule of its own; it
    opens on the Free plan (decided 2026-12-15);
  - each facilitator's memory limit;
  - the 99% figure, the zone's rate limit and its analytics then cover both networks at once (the
    uptime check is per network since lore 0171);
  - what one process would cost once both networks ran in it: answered by a process per network
    ([ADR 0016](0016-a-facilitator-per-network.md)).
- **Slack is not a pager.** On mainnet, the alerts that cost money (breaker open, low balance,
  pending settlements) also need a phone or SMS route. One SNS topic can serve it for both
  paths: CloudWatch alarm actions and Alertmanager's SNS receiver.

## References

- [M1 architecture spine](../architecture/m1-spine.md): AD-1, AD-6, AD-11, AD-12, AD-15, AD-16,
  AD-17, AD-18
- [ADR 0009](0009-conformance-gate-harness.md): the gate needs the public URL
- [ADR 0012](0012-facilitator-state-store.md): the PostgreSQL store
- Task 0014 notes (`0014_RESEARCH_facilitator-hosting/notes/`): the requirements, the platform
  research and the comparison behind the first version
- Task 0039: the move to the Hetzner server
- [ADR 0013](0013-facilitator-key-custody.md): the facilitator key in OpenBao Transit
- Task 0138 notes (`0138_RESEARCH_monitoring-cost-and-grafana-decision/notes/`): the CloudWatch
  cost, the alarm inventory and the move to Prometheus
- [Prometheus storage](https://prometheus.io/docs/prometheus/latest/storage/),
  [Alertmanager configuration](https://prometheus.io/docs/alerting/latest/configuration/)
- [IAM Roles Anywhere](https://docs.aws.amazon.com/rolesanywhere/latest/userguide/introduction.html),
  [CloudWatch agent](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/Install-CloudWatch-Agent.html),
  [Compose `stop_grace_period`](https://docs.docker.com/reference/compose-file/services/#stop_grace_period)
- Task 0117 (`0117_FEATURE_rpc-url-list-in-repo/`): the options for the RPC URL list, where
  mainnet providers put their key, and the review on #311

[cw-measurement]: ../../lore/1-tasks/archive/0138_RESEARCH_monitoring-cost-and-grafana-decision/notes/R-cloudwatch-cost-measurement.md
