---
title: "How sorobanscan keeps its Soroban RPC endpoints"
type: research
status: mature
spawns: []
tags: [rpc, mainnet, sorobanscan]
links: []
history:
  - date: "2026-12-07"
    status: mature
    who: okarcz
    note: "okarcz checked the sorobanscan explorer repo's RPC setup, for 0117's choice and mainnet list."
---

# How sorobanscan keeps its Soroban RPC endpoints

okarcz checked the repo of our Soroban block explorer (sorobanscan) on 2026-12-07. This note covers
only what that repo has committed: an env override outside the repo could point somewhere else.

## What it does

- **Every endpoint is a free public one.** The repo has no API keys and no paid plans.
- **The list is committed, in order, per environment.** The code has no default. The only source is
  `sorobanRpcUrls` in `infra/envs/<env>.json`. The API and the enrichment worker get it as the
  `SOROBAN_RPC_URLS` env var (comma-separated). They try the endpoints in order and move to the next
  on a failure.
- **Mainnet** (`infra/envs/production.json`):
  1. `https://mainnet.sorobanrpc.com`
  2. `https://soroban-rpc.mainnet.stellar.gateway.fm/`
  3. `https://rpc.ankr.com/stellar_soroban`
  4. `https://stellar.api.onfinality.io/public`
- **Testnet** (`infra/envs/testnet.json`):
  1. `https://soroban-testnet.stellar.org`
  2. `https://soroban-rpc.testnet.stellar.gateway.fm`
  3. `https://rpc.ankr.com/stellar_testnet_soroban`
- **What it uses RPC for:** enrichment only: account sponsors, WASM code, and simulated NFT
  `tokenURI`/`name` calls. Ingestion doesn't use RPC: mainnet ledgers come from the project's own
  Galexie, testnet ledgers from SDF's public data lake.
- **Backfill CLIs take one endpoint by hand:** `backfill-runner` with `--soroban-rpc-url` or
  `SOROBAN_RPC_URL`, and `backfill-enrichment-runner` with `SOROBAN_RPC_URLS`.
- **Other free public services it calls:** `horizon.stellar.org` (only the protocol-watch Lambda),
  `history.stellar.org` (backfill snapshots), and the IPFS gateways `ipfs.filebase.io` and
  `gateway.pinata.cloud`.

## What it means for 0117

- **It is option 2 without a key.** sorobanscan keeps its URL list in the repo, ordered per network,
  so every change to it goes through a pull request. With no keyed URL, it needs no placeholder and
  no secret. A team project already works this way.
- **A mainnet list from public endpoints alone is possible,** and then the facilitator's mainnet
  list needs no secret either, like testnet's. That weakens the context line "mainnet will likely use
  a keyed provider": a key is needed only if the team chooses a paid provider.
- **Its mainnet order fits our own measurement:** 0049 measured mainnet with sorobanrpc.com first at
  0% hedged reads and Ankr first at 3.4% (2026-11-09).
- **The load is different.** sorobanscan calls RPC for enrichment, where a slow or refused call
  delays a field. The facilitator calls it on the payment path (`/verify` and `/settle`), where a
  public endpoint's rate limit or outage delays or fails a payment. Free public endpoints publish
  no rate limits or service levels (Stellar's providers page lists none), so whether they are
  enough for mainnet payments is a separate question from where the list is kept.
- **Gateway.fm's mainnet hostname:** sorobanscan uses `soroban-rpc.mainnet.stellar.gateway.fm`, the
  same as Stellar's page and our notes. gateway.fm's own docs now name
  `rpc.mainnet.stellar.gateway.fm` (task file, key placement check).
