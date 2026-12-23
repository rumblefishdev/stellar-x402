# Deploy

Testnet and mainnet run as separate deployments. They never share keys.

- `testnet.env.example` and `mainnet.env.example`: environment variables for each network.
  Copy to a `.env` file (git-ignored) and fill in, for local runs only. The deployed networks get
  their secrets from encrypted systemd credentials and sign through OpenBao (ADR 0011, ADR 0013).
- `scripts/`: operational scripts (signer funding, testnet reset recovery, contract deploy) and
  CI's check of production's Postgres. `check-production-portal.sh` is run by hand: it builds
  both images and starts the portal's backend from its compose file.
  - `deploy-contract.sh <upto-proxy|test-token|link-verifier>`: builds and deploys a contract to testnet. The
    salt is the WASM hash, so a rerun deploys nothing, changed code gets a new ID, and after a
    testnet reset the same code returns under the same ID. Every run then extends the contract
    instance and its WASM to the network's maximum TTL (about 180 days), so an unused deployment
    isn't archived; `EXTEND_TTL=0` skips that. Prints `<NAME>_WASM_HASH` and
    `<NAME>_CONTRACT_ID`.
  - **The contract ID is per deployer.** It follows from the deployer's address and the WASM
    hash, and the deployer is a local stellar-cli identity (`DEPLOYER`, default
    `x402-testnet-deployer`). Another key, or a build that differs by a byte, gives another ID.
    `UPTO_PROXY_CONTRACT_ID` in `testnet.env.example` is the deployment from task 0034
    (`CDPHI4JY…EA2X`, the 61/61 run of 2026-11-12); whether
    the team shares one deployer key is decided with the public testnet deployment (0026).
  - `restore-pay-to.mjs <G...>`: after a testnet reset, brings back a seller's `payTo` account
    and its USDC trustline (Friendbot, then `changeTrust`), with the account's key on stdin. It
    does nothing to an account that is complete, reports a trustline the issuer deauthorized,
    and refuses a key that is another account's
    ([runbook, After a testnet reset](../docs/runbook.md#after-a-testnet-reset), task 0042). Its
    logic is `pay-to.mjs`, tested in `test/pay-to.test.ts` and, against testnet, by
    `test/live/restore-pay-to.ts`.

Hosting: Docker Compose on the company Hetzner server, one facilitator and one PostgreSQL
container per network, with stop-before-start deploys and the facilitator key in OpenBao Transit
([ADR 0011](../docs/adr/0011-facilitator-hosting.md), ADR 0013). Task 0026 builds the Dockerfile,
the compose file, the deploy script and the workflow.

The portal's backend (`apps/portal`, task 0106) runs on the same server with a deploy of its own,
so neither restarts for the other: `production/portal.compose.yaml` (a Compose project of its
own, on the tunnel's network to it and testnet's database network), `production/deploy-app.sh` (its deploy key's forced
command), `libexec/x402-app-compose` and `x402-app-deploy` (with `portal`), the units
`x402-portal@` and `x402-portal-deploy@`, and the workflow **Deploy portal production**
([runbook](../docs/runbook.md#the-portals-backend)). The router (`apps/router`, ADR 0016), the
one public address of every network's facilitator, the same way: `production/router.compose.yaml`,
`production/deploy-app.sh` (with `router` in its key's line), the same two scripts, the shared
deploy job `deploy-app.yml`, the units `x402-router@` and
`x402-router-deploy@`, and the workflow **Deploy router production**
([runbook](../docs/runbook.md#the-router)).
