# ADR 0016: One address, a facilitator per network behind a router

- Status: accepted (the team lead confirmed the layout on 2026-12-08)
- Date: 2026-12-04 (task 0126)
- Supersedes: the "one process for both networks" parts of ADR 0004, 0007, 0011, 0012, 0013 and
  0014, of the spine and of the threat model (task 0077); each says so where it stood

## Context

Task 0077 put testnet and mainnet in one facilitator process: one hostname, one service, the
network named in each request, and inside it a channel pool, key, RPC endpoints and database per
network. The code still serves one network per process (`NETWORK`); task 0126 was to change that.

On 2026-12-02 the team settled what the one service means:

- Sellers keep one address for both networks, `x402-facilitator.sorobanscan.com`. The seller's
  config picks the network, and `/verify` and `/settle` carry it in
  `paymentRequirements.network`. A path or a subdomain per network is out.
- Testnet stays: sellers test their selling middleware on it.
- Asked whether that can be a separate process per network, Marek answered yes: settlement must
  be per network; the API and the Bazaar may be shared.

What one process for both networks would cost (task 0126, read on develop):

- Three whole-process start checks stop the start for both networks when one network fails:
  pending migrations, the RPC passphrase, the channels (`apps/facilitator/src/main.ts`). One dead
  testnet RPC endpoint already refused a start on 2026-11-09 (`network-check.ts` refuses on any).
- A crash, the watchdog's restart of a hung process, every deploy and a key rotation cut both
  networks' submissions in flight (listed in ADR 0011's "Mainnet availability is open" until this
  ADR).
- Testnet's code paths and switches run in the process that holds mainnet's key (ADR 0013).
- `main.ts` alone reads the one `config.network` in 20 places, and each would take a network.

A process per network has none of these, but one address then needs something that reads the
body and sends the request to its network's process. Cloudflare's tunnel routes by hostname and
path only.

## Decision

- **A facilitator process per network.** The same image runs once per network, each with its
  own channel pool, key, RPC endpoints, database, deploy and lease (AD-12, AD-17). A process
  serves the one network in its `NETWORK` and answers any other `invalid_network`, as the code
  does today. Each process takes its own startup checks, so a failing network stops only itself.
- **A router on the one address.** A small Node program of its own, with a forwarding library
  (`httpxy`), between the tunnel and the facilitators.
  - It reads `paymentRequirements.network` from the body of `/verify` and `/settle` and
    forwards the request, body and headers unchanged, to that network's facilitator. It waits
    for the answer; it never redirects the client.
  - It never retries a `/settle`, and when the client leaves it aborts the forwarded request, so
    the facilitator sees the client leave as it does today. It sets no time limit of its own on
    a forwarded answer, so it never cuts a settle the facilitator still runs within its budget
    (ADR 0011).
  - It passes `CF-Connecting-IP` on unchanged, so the IP limiter keys on the client, not on the
    router (task 0023).
  - `GET /supported` asks every network on each request and merges the answers into one list,
    with each network's fee account under its own key (`stellar:testnet`, `stellar:pubnet`). For a
    network that doesn't answer it gives that network's last answer, kept in memory (amended
    2026-12-28, task 0195). The list says what a network settles, not whether it is up, which is
    `/health`'s. Until then the router kept none and answered 503: with testnet stopped, the
    explorer's API on mainnet answered 500 on its paid routes, as each new process of it reads the
    list first. The router also reads the list at its own start. Until every network has answered
    once since then, it is a 503 with `Retry-After`, never a list short of a network: a seller's
    server reads the list once and would keep a short one as the truth; an error it asks again.
  - `/links/challenge` and `/links/proof` (added 2026-12-21, task 0015 slice 5) go to the
    facilitator of the network their body's `network` names, where that network's links live
    (ADR 0018). A body naming none goes to the default network's facilitator, which refuses it;
    a network it doesn't serve gets its own 400 `invalid_network`, and a body past 64 KiB its own
    413, as for `/verify` and `/settle`.
  - `/discovery/*` with a `network` goes to that network's facilitator; without one, or with a
    network the router doesn't serve, to the default network: testnet. Making it mainnet is a
    later change of its own (task 0171).
  - `GET /health` asks every network's facilitator and answers one body: the default network's
    own fields on top, as one facilitator answers them, and each network's state under `networks`,
    where the uptime probe reads each network's `ready` (changed 2026-12-16, lore 0171); it is
    200 when the default network is ready and 503 otherwise.
  - A `/verify` or `/settle` body it can't read a network from (not JSON, compressed, naming
    none) goes unchanged to the default network's facilitator, which answers it as it answers
    any malformed request: the router has no answer of its own for it and decompresses nothing.
    It keeps at most the facilitator's body limit, 64 KiB, reads a longer body to its end and
    then answers its own 413. Only Cloudflare's upload cap and Node's `requestTimeout` (300 s)
    bound that read (task 0038). A network it doesn't serve gets its own `invalid_network`,
    shaped as a facilitator's. The router has no rate limit, so neither answer counts in one. A
    network whose facilitator is down gets a 502 at once, never a retry or another network.
  - It stops as a facilitator stops (ADR 0011): from the signal a new `/settle` gets a 503
    `shutting_down`, the settles in flight get their answers, and then it closes.
  - It refuses to start when the default network isn't in its table.
  - It holds no key and stores nothing: each network's last `/supported` answer is only in memory.
  - It answers `GET /openapi.json` itself, with `apps/router/openapi.json` from its image, to
    any origin, so the API hub's page can read it (task 0197).
- **A PostgreSQL server per network.** Each network has its own Postgres container, volume,
  pgBackRest stanza, WAL folder, backup stamps and alarms, not a second database in one server.
  Testnet's server stays as it is. Every backup and WAL signal carries its network, so a healthy
  network can't hide a stalled one.
- **One OpenBao, a socket per network,** as ADR 0013 has it, but each facilitator mounts only
  its own network's socket and AppRole. A break-in on testnet's facilitator can't sign for
  mainnet, as before task 0077.
- **A network is one unit on the server.** Mainnet gets its own directory, Compose file, units,
  Docker networks and names, by network (`pubnet`, as in `stellar:pubnet`). Testnet's units and
  directory are renamed by network too, early and in a planned break of 15 to 25 minutes, before
  other work builds on the old names; its Docker project, networks and data volume and its AWS
  names (log groups, parameters, certificate) keep `production` until a staged rename (task
  0172). The
  tunnel, the
  router and the portal are a unit of their own, shared by both networks. A CI test checks that
  no network's unit mounts another's socket, secret or volume, or reuses its subnet or name.
- **Deploy and roll back per network.** Each network has its own image digest, its own
  `digest.good` and its own run markers; a deploy of one network neither removes the other's
  images nor rolls it back. One image serves both: each network puts a label of its own on an
  image it uses (`x402-facilitator-<its directory's name>:<the digest's 64 hex>`) and starts from
  that label. A deploy removes only its own network's labels, each with the name its image was
  pulled under, and Docker deletes an image once no label is left on it. So no deploy reads
  another network's files.
- **Mainnet opens in two steps.** Task 0126 put its directory, compose file, units, OpenBao socket
  and deploy on the server, switched off. Task 0171 gives it what its first start needs: its RPC
  URL list, pgBackRest under a stanza of its own, its WAL push and daily backup, and its units
  enabled; its key, AppRole and credentials are made on the server (the runbook's Opening
  mainnet). Its signals and alarms come before the router sends it payments. The router serves testnet's live traffic
  from 0126 on and knows testnet alone until mainnet's facilitator is ready: until then a mainnet
  request gets its own `invalid_network`.
- **Mainnet's unit is rehearsed off the server.** `deploy/scripts/check-pubnet-unit.sh` runs
  mainnet's unit from the repo's own files beside testnet's on any machine with Docker, mainnet's
  on testnet's values with a key, fee account and channels of its own (never live testnet's: each
  process holds its lease in its own database, so two could send from one channel), behind the
  router, and stops each network once to show the other keeps settling. Run again in 0171 before
  mainnet starts. The server's units, playbook and deploy are covered by their tests with fakes,
  not by the rehearsal.
- **No Docker network holds two facilitators, and none holds a facilitator with the router's
  public side.** The router reaches each facilitator on a network of that facilitator's own
  (`x402-router-testnet`, `x402-router-pubnet`), the metrics agent likewise
  (`x402-metrics-testnet`, `x402-metrics-pubnet`), and the tunnel reaches the router on
  `x402-entry`, which no facilitator joins, and the router listens on that network alone: it
  shares a network with each facilitator and would otherwise answer it there. Before task 0191 a facilitator listened on every network it joined, and it
  trusts the client address the router passes on (`CF-Connecting-IP`), so on a shared network a
  break-in on testnet's facilitator could call mainnet's past the router, as any client. The
  router dials `facilitator-testnet` and `facilitator-pubnet`, and the metrics agent
  `facilitator-testnet-metrics` and `facilitator-pubnet-metrics`: each facilitator's name on one
  of its own two networks, at the fixed address where its listener alone answers (task 0191). A CI test checks all of it.
- **Each network's catalog holds only its own listings,** as task 0155 decided; `pnpm seed` lists
  only its network's offers from task 0126 on. No separate Bazaar program.

## Rationale

- **Settlement per network is what was asked,** and a process is the boundary that holds it
  through crashes, hangs, deploys, rotations and bugs. The 0077 layout kept the network apart
  only inside one process.
- **The same code as today.** A process per network is what the code already does, so the work
  is deploy and a router, not a refactor of the code to a set of networks.
- **One address keeps the seller's view simple,** and the router is the smallest piece that
  gives it: it reads one field and forwards, and answers `/supported` and its own health.
- **`signers` by network id:** a facilitator lists its fee account under `stellar:*`. Merged under
  that one key, both networks' accounts would be one list, and a reader couldn't tell which
  account pays on which network.
- **A PostgreSQL server per network** keeps task 0126's criterion that one network's database
  down doesn't stop the other's settles. Measured on a laptop with PostgreSQL 18 and the real
  migrations (2026-12-03): with two databases in one server, a crash of a testnet backend dropped
  mainnet's open connections (new ones worked after 0.14–0.16 s, 8 runs), a planned restart
  stopped both for 0.6–1.4 s, and a testnet flood put mainnet's slowest 1% of queries at 58–177 ms
  (the server held to one CPU) against 8–34 ms with two servers, where mainnet saw no dropped
  connection and no restart. A restore of one network
  alone is also simpler with its own server: PostgreSQL's point-in-time recovery is per server.
- **One unit per network on the server** follows from a process per network: the `production`
  environment held one process for every network, and with a process per network that dimension
  is left over. A Compose file that names both networks fails every command on it, a stop of
  testnet's database included, when one mainnet value is missing (`${X:?}` is checked for the
  whole file).

## Alternatives considered

- **One process for both networks, a network picked per request** (task 0077): one deployable
  less, but every whole-process failure above reaches both networks, and testnet's code runs
  beside mainnet's key. Replaced by this ADR.
- **One process that holds a failing network** (starts the other alone): keeps one process, but
  a crash, a hang and every deploy still reach both. Rejected.
- **A path or a subdomain per network:** no router, but sellers need a second address. Ruled out
  on 2026-12-02.
- **The mainnet facilitator as the entrance,** forwarding testnet's requests: no extra program,
  but mainnet's process then carries testnet's traffic and its deploys move testnet. Rejected.
- **A redirect (307) to the network's own path:** the router holds no settle, but every seller's
  client must follow a redirect with its body and key. `@x402/core`'s fetch does; other clients
  were not checked, and one that doesn't would lose payments. Rejected.
- **The router in nginx with njs, Envoy or Caddy:** a second language or tool for the operator;
  njs reads JSON to a depth of 32 (we accept 256), Envoy cuts routes at 15 s by default, and
  Caddy has no body matcher. Rejected.
- **One PostgreSQL server with a database per network,** as the explorer keeps its testnet in its
  shared ClickHouse: about a third of the work, but measured above, it ties both networks'
  restarts, crashes and point-in-time recovery together. Rejected.
- **One database, a schema per network:** weaker still; testnet's role could take the advisory
  lock of mainnet's migration. Rejected.
- **Both networks' services in one Compose file, or one Compose file used as a template for
  both:** the first lets one network's missing value stop the other; the second needs testnet's
  live names changed and its database recreated under them. Rejected.

## Consequences

- **The router is on the money path.** A bug in it can lose a settle's answer: the facilitator
  marks a success before it answers, so an answer lost on the way back means paid but not
  served, as a dropped connection does today. Its tests cover a closed client, a reset, a large
  and a compressed body, and an unknown network.
- **Deploy scripts take a network first** (task 0126): before it, a deploy named testnet's
  migration service and database URL.
- **Alarms and the host probe must carry the network:** today's backup and WAL alarms take the
  minimum over all series, so a healthy testnet would hide a stalled mainnet.
- **More to run:** a second facilitator and Postgres: 1.5 GiB more of memory limits on a server
  with 125 GiB (ADR 0011's limits), and the router its own limit. Mainnet's compose file starts a
  search model of its own, 0.75 GiB more. Both are decided with their deploys.
- **Cost:** about 65 hours (task 0126's estimate), in eight planned pull requests that review
  split into about fifteen.
- **ADR 0004, 0007, 0011, 0012, 0013 and 0014, the spine and the threat model** say where this
  replaces them.

## References

- Task 0126 (the plan and the pull requests), task 0171 (switching mainnet on), task 0077 (the
  layout this replaces)
- [ADR 0011](0011-facilitator-hosting.md): the server, the tunnel and the deploy
- [ADR 0012](0012-facilitator-state-store.md): the PostgreSQL store
- [ADR 0013](0013-facilitator-key-custody.md): OpenBao and the sockets
- [PostgreSQL: continuous archiving](https://www.postgresql.org/docs/current/continuous-archiving.html): point-in-time
  recovery restores a whole server
- [Compose interpolation](https://docs.docker.com/reference/compose-file/interpolation/): `${VAR:?}`
