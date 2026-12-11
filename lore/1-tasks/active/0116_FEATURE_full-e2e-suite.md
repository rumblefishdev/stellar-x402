---
id: "0116"
title: "Full end-to-end suite of the project, with positive and negative paths"
type: FEATURE
status: active
owner: bstruzyk
milestone: 2
related_adr: ["0009"]
related_tasks: ["0015", "0029", "0041", "0042", "0043", "0046", "0058"]
tags: [tests, e2e, priority-medium, effort-large, dev-tools]
links: []
history:
  - date: "2026-11-06"
    status: backlog
    who: karolkow
    note: "Created from 0029: an end-to-end suite of the whole project, which also brings today's end-to-end and live scripts together."
  - date: "2026-12-09"
    status: active
    who: bstruzyk
    note: "Started."
---

# Full end-to-end suite of the project, with positive and negative paths

## Summary

One end-to-end suite covers every area of the project against a deployed facilitator: payments,
refusals, the catalog, MCP and `upto`. The official x402 suite (0029) checks one good payment per
scenario and no refusal, so it can't stand in for this.

## Context

- Today's end-to-end and live pieces, each run by hand and each in its own shape:
  - `apps/facilitator/test/live`: verify and settle smokes, token and spend matrices, front-run
    probe, catalog and API key smokes, nonce consumed elsewhere, a `payTo` with no trustline
    (`payto-trustline-missing.ts`) or no balance (`pay-to-balance-missing.ts`), and the Bazaar
    search evaluation (`search-eval.ts`, 0135).
  - `apps/mcp-local/e2e`: the MCP server's tools against a real seller and testnet.
  - `packages/signer-pool/test/live`: the channel pool's testnet smoke and XDR fixture recorder.
  - `packages/sdk/test/live`: a payer's nonce around its expiry and the trustline check (0043).
  - `contracts/upto-proxy/e2e`: the `upto` contract on testnet (0058).
  - `examples/pay-per-request/test/live`: the pay-per-request buyer and its evidence run (0041).
  - `apps/portal/test/live/hand-run.sh`: the portal's hand run against the API hub.
  - `deploy/test/live`: restoring a seller's `payTo` after a testnet reset (0042) and the
    pgBackRest WAL archive (0026).
  - The gate in `conformance/`, against the facilitator in `GATE_FACILITATOR_URL` (0029).
- The facilitator's live scripts and the MCP e2e start their own facilitator: the live scripts
  build it from `src/main.js`, the MCP e2e spawns `facilitator/dist/server.js`. The MCP e2e's
  refusals come from a fake seller.
- Only `examples/pay-per-request` goes through the deployed service: it reads the catalog from
  the public URL and checks the seller's refusals (403, unknown transaction) cost nothing. No
  script sends the facilitator's own refusals (`/verify`, `/settle`) through the public URL. The
  deployed testnet facilitator is `https://x402-facilitator.sorobanscan.com` (`docs/runbook.md`).
- `upto` can't be tested against the deployed facilitator yet: `/supported` doesn't list it
  until its `/settle` exists (`apps/facilitator/src/http/supported.ts`), which is 0015. Until
  then the `upto` area's paths wait on 0015, or test the contract directly as
  `contracts/upto-proxy/e2e` does.
- Related: 0015 (upto `/settle`), 0029 (the official suite, done), 0041 (two example
  integrations), 0042 (MCP in Claude Desktop), 0043 (`checkPayment` and `check_payment`), 0046
  (the MCP e2e tidy), 0058 (the upto e2e harness).

## Implementation

- Decide which of today's pieces the suite takes over, and which stay as they are.
- Positive and negative paths for each area, against the deployed testnet facilitator.

The suite is the package `e2e/` (`@stellar-x402/e2e`), run with `pnpm e2e`. Friendbot funds the
accounts of every area but MCP, which pays with the USDC buyer in `.env.e2e-testnet`.
`E2E_FACILITATOR_URL` points it elsewhere (default: the deployed testnet facilitator).

| Area | Positive | Negative |
|------|----------|----------|
| Service | `/supported` lists `exact` on testnet, `/health` is ready | unknown route 404, malformed `/verify` body 400, pubnet body without a key 401 |
| Payments (`exact`) | a signed payment verifies, settles, and moves the amount on the ledger | wrong amount, wrong recipient, a `payTo` merged away after signing, a payment settled twice |
| Catalog | `/discovery/resources` pages and filters, `/discovery/search` ranks by meaning and pages on its cursor | malformed or misspelled parameters, a blank query, a foreign cursor: 400 |
| MCP | the MCP server lists and searches the deployed catalog, reads a seller's terms, pays a deployed seller through the deployed facilitator | over the per-call limit, a seller asking more than its listing, a plain-HTTP URL: refused, nothing paid |
| `upto` | waits on 0015 | waits on 0015 |

## Acceptance Criteria

- [ ] Each area of the project has a positive and a negative end-to-end path against the deployed testnet facilitator
- [ ] Today's end-to-end and live scripts are either part of the suite or have a stated reason to stay apart

## Design Decisions

### From Plan

1. **The suite is written on Vitest** (the owner, 2026-12-11): a package with a
   `"test:testnet": "vitest run"` script and `*.e2e.test.ts` files, the shape
   `apps/mcp-local/e2e` and `contracts/upto-proxy/e2e` already have. Not the shape of
   `apps/facilitator/test/live`, where each script is run with `tsx`, gathers a `checks` object
   and sets `process.exitCode`. Vitest names each positive and negative path as its own case and
   reports which one failed, and the suite runs by hand like the other e2e packages, outside
   `pnpm test`.

### Emerged

2. **The suite lives at the repo root, `e2e/`**: it covers every area, so it belongs to no one
   app. `pnpm e2e` runs it; it stays out of `pnpm test` and of turbo's `test`.
3. **No keys outside the MCP area, friendbot only** (MCP: 6): each run funds fresh payer and
   `payTo` accounts and pays in testnet XLM, which needs no trustline and whose fees the
   facilitator sponsors. A refusal is also sent to `/settle`, and the payer's balance must not
   move.
4. **A `payTo` merged away is refused as `simulation_failed`, not `payto_trustline_missing`**: on
   2026-12-11 the deployed facilitator answered so. `trustline.ts` names only the SAC's
   missing-trustline error (#13), and XLM to an account that doesn't exist fails with another.
   The test expects what the facilitator answers; the refusal holds and moves nothing.
5. **The catalog area only reads**: the deployed catalog changes as sellers settle, so the checks
   hold for any catalog with a listing, not for given listings. A settlement becoming a listing
   isn't checked: a listing's `lastUpdated` changes only when its content does
   (`cataloger.ts`), so paying a seller already listed shows nothing, and a new listing needs a
   seller the deployed facilitator can reach.
6. **The MCP area pays with the e2e buyer's USDC**: every deployed seller asks for testnet USDC,
   which friendbot doesn't give, so it reads `E2E_BUYER_PUBLIC` and `E2E_BUYER_SECRET` from
   `.env.e2e-testnet`, as `apps/mcp-local/e2e` does. A run pays 0.001 USDC to
   `prices-api.sorobanscan.com`. Each paying server gets a fresh state directory, so a run never
   counts against a real `~/.stellar-x402-mcp` budget. That the deployed facilitator settled it is
   read from the transaction's fee account, its signer in `/supported`.
