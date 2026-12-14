---
id: "0116"
title: "Full end-to-end suite of the project, with positive and negative paths"
type: FEATURE
status: completed
owner: bstruzyk
milestone: 2
related_adr: ["0009"]
related_tasks: ["0015", "0182", "0029", "0041", "0042", "0043", "0046", "0058"]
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
  - date: "2026-12-14"
    status: completed
    who: bstruzyk
    note: >
      Closed after PR #357 merged (approved; karczuRF's 12 review points fixed). `e2e/`
      (@stellar-x402/e2e): 4 areas, 32 cases, 32/32 on testnet in 202 s against the deployed
      facilitator; CI green. Four live scripts' outside cases taken over, none removed. The upto
      area is deferred to 0182, after 0015, so the first criterion stays open there.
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

- Decide which of today's pieces the suite takes over, and which stay as they are: decided, see
  "Scripts and the suite" below (decision 7).
- Positive and negative paths for each area, against the deployed testnet facilitator.

The suite is the package `e2e/` (`@stellar-x402/e2e`), run with `pnpm e2e`. Friendbot funds the
accounts, but for the MCP area and the USDC trustline case, which pay with the USDC buyer in
`.env.e2e-testnet`.
`E2E_FACILITATOR_URL` points it elsewhere (default: the deployed testnet facilitator); the MCP
area is then skipped, since the deployed seller settles through the deployed facilitator.

| Area | Positive | Negative |
|------|----------|----------|
| Service | `/supported` lists `exact` on testnet, `/health` is ready | unknown route 404, malformed `/verify` body 400, pubnet body without a key 401 |
| Payments (`exact`) | a signed payment verifies, settles, and moves the amount on the ledger; two concurrent `/settle` of one payment send one transaction; a made-up API key on testnet stops nothing, at `/verify` and `/settle` | wrong amount, wrong recipient, a `payTo` merged away after signing, a payment settled twice, its payload under other terms, `/verify` of a settled payment, a front-run landed first, a USDC `payTo` whose trustline is removed, then merged away |
| Catalog | `/discovery/resources` pages and filters, `/discovery/search` ranks by meaning and pages on its cursor | malformed or misspelled parameters, a blank query, a malformed cursor, a cursor from another ranking: 400 |
| MCP | the MCP server lists and searches the deployed catalog, reads a seller's terms, pays a deployed seller through the deployed facilitator | over the per-call limit, a seller asking more than its listing, a plain-HTTP URL: refused, nothing paid |
| `upto` | 0182, after 0015 | 0182, after 0015 |

## Scripts and the suite

The suite tests what runs at the public URL, as a client sees it. A script stays apart when it
(A) builds the facilitator itself and changes its insides (`main()` in process, another config, a
stubbed RPC or `sendTransaction`), (B) tests something other than the facilitator, (C) is a
measurement, probe or fixture recorder rather than pass or fail, or (D) has a shape of its own
already settled. No script is removed: the suite takes over the cases it can run from outside.

| Script | Taken into the suite | Stays in the script, and why |
|--------|----------------------|------------------------------|
| `apps/facilitator/test/live/settle-smoke.ts` | the same payload with other terms, two concurrent `/settle` of one payment, `/verify` of a settled payment | RPC failover and fee-account thresholds (A) |
| `apps/facilitator/test/live/api-key-smoke.ts` | a made-up key on testnet stops nothing, at `/verify` and `/settle` | a registered and a revoked key need the registry and the operator's script (A) |
| `apps/facilitator/test/live/nonce-consumed-elsewhere.ts` | a front-run landed before `/verify` | the on-chain race needs a wrapped `sendTransaction` (A) |
| `apps/facilitator/test/live/payto-trustline-missing.ts` | a USDC `payTo` whose trustline is removed after signing, then merged away | the clients' own checks before signing are the SDK's (B) |
| `apps/facilitator/test/live/verify-smoke.ts` | its valid payment, already covered | the channel check needs a config of its own (A) |
| `apps/facilitator/test/live/pay-to-balance-missing.ts` | — | needs `MAX_FEE_STROOPS=100000`; the deployed ceiling doesn't refuse (A) |
| `apps/facilitator/test/live/catalog-smoke.ts` | — | the seller must be reachable by the facilitator, so both run locally (A) |
| `apps/facilitator/test/live/spend-matrix.ts`, `front-run-probe.ts` | — | hostile tokens, breakers under their own config; a probe (A, C) |
| `apps/facilitator/test/live/token-matrix.ts` | — | test token contracts and issuer keys, batches across channels (A) |
| `apps/facilitator/test/live/search-eval.ts` | — | measures nDCG on an empty catalog (C) |
| `packages/signer-pool/test/live/*` | — | the submitter library, `upto` through the proxy, a fixture recorder (B, C) |
| `packages/sdk/test/live/*` | — | the SDK's chain reads, no facilitator (B) |
| `examples/pay-per-request/test/live` | — | 0041's evidence that the example buyer works (B) |
| `apps/mcp-local/e2e` | — | fake sellers, the secret leak, budgets, its own facilitator (A, D); the suite covers only the deployed path |
| `contracts/upto-proxy/e2e` | — | the contract itself (B); the suite's `upto` area follows 0015 |
| `conformance/` | — | the unmodified official x402 suite (ADR 0009) (D) |
| `apps/portal/test/live`, `deploy/test/live/*` | — | the portal, pgBackRest and the `payTo` restore script, no facilitator (B) |

## Acceptance Criteria

- [ ] Each area of the project has a positive and a negative end-to-end path against the deployed testnet facilitator (every area but `upto`; `upto` deferred to 0182, after 0015; the task closed with this open, by the owner's choice, 2026-12-14)
- [x] Today's end-to-end and live scripts are either part of the suite or have a stated reason to stay apart

## Design Decisions

### From Plan

1. **The suite is written on Vitest** (the owner, 2026-12-11): a package with a
   `"test:testnet": "vitest run"` script and `*.e2e.test.ts` files, the shape
   `apps/mcp-local/e2e` and `contracts/upto-proxy/e2e` already have. Not the shape of
   `apps/facilitator/test/live`, where each script is run with `tsx`, gathers a `checks` object
   and sets `process.exitCode`. Vitest names each positive and negative path as its own case and
   reports which one failed, and the suite runs by hand like the other e2e packages, outside
   `pnpm test`.

7. **Which scripts the suite takes over** (the owner, 2026-12-11): none is removed; the suite
   takes four scripts' cases that run against the deployed facilitator, and every other script
   stays with its reason, in "Scripts and the suite".

### Emerged

2. **The suite lives at the repo root, `e2e/`**: it covers every area, so it belongs to no one
   app. `pnpm e2e` runs it; it stays out of `pnpm test` and of turbo's `test`.
3. **No keys outside the MCP area and the USDC trustline case, friendbot only** (MCP: 6): each
   run funds fresh payer and `payTo` accounts and pays in testnet XLM, which needs no trustline
   and whose fees the facilitator sponsors. The USDC trustline case (decision 7) needs a payer
   holding USDC, which friendbot doesn't give, so it signs with the `.env.e2e-testnet` buyer of
   decision 6. A refusal is also sent to `/settle`, and the payer's balance must not move.
4. **A `payTo` merged away is refused as `simulation_failed`, not `payto_trustline_missing`**: on
   2026-12-11 the deployed facilitator answered so. `trustline.ts` names only the SAC's
   missing-trustline error (#13), and XLM to an account that doesn't exist fails with another.
   The test expects what the facilitator answers; the refusal holds and moves nothing. The
   USDC case taken from `payto-trustline-missing.ts` (decision 7) shows the facilitator's own
   `payto_trustline_missing`.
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
8. **What the reviews of the suite changed, and why** (2026-12-14):
   - Payments are signed for 300 s (60 ledgers), not a seller's usual 60 s (12 ledgers): the
     facilitator wants 4 ledgers left at `/verify` (`MIN_VALIDITY_LEDGERS`), and a test may land
     a transaction and wait for Horizon twice before it, so on slow ledgers 60 s answers
     `signature_expiration_too_soon` instead of the refusal under test.
   - A balance check waits until Horizon has the ledger after the one the RPC is on
     (`horizonCaughtUp`): the facilitator confirms through the RPC, may use its other RPC a ledger
     ahead, and Horizon lags both, so "nothing moved" read at once could miss a payment that
     landed. It costs about 5 s a check; a run takes about 200 s.
   - The MCP area is skipped when `E2E_FACILITATOR_URL` names another facilitator: the deployed
     seller settles through the deployed one whatever the variable says.
   - Two reads of the changing catalog that must agree (the paging test's pages, `list_resources`
     against `/discovery/resources`) are read again, up to 3 times, when they don't.
   - karczuRF's review of PR #357: the made-up key is sent to `/settle` too, and the payment
     settles; the USDC `payTo` is also merged away (only USDC names the trustline after a merge,
     decision 4); a cursor from another ranking is refused as well as a malformed one; the
     concurrent settle checks `payTo`'s gain, and the MCP payment the seller's credit, read from
     the transaction's Horizon effects because others pay the deployed seller too; `/verify` of a
     settled payment pins `nonce_consumed_elsewhere`; `/health`'s `commit` is checked against the
     deployed facilitator only (`GIT_COMMIT` is unset on a local run).

## Implementation Notes

- `e2e/` (`@stellar-x402/e2e`): `src/` (facilitator calls, testnet accounts and Horizon reads,
  payment signing, the USDC buyer, the MCP client) and four `test/*.e2e.test.ts`: service 7,
  payments 9, catalog 8, MCP 8 cases. Run with `pnpm e2e`; no `test` script, so CI doesn't run it.
- Last run: 32/32 in 202 s on testnet (2026-12-14), at the commit PR #357 merged.
- `CLAUDE.md`'s Tests section names the e2e packages as the exception to `test/live/`.
- No existing test was changed. The lockfile moved `@modelcontextprotocol/sdk`'s `express` from
  5.2.1 to 5.3.0 for every package using the SDK (noted in PR #357).

## Issues Encountered

- **Horizon lags the RPC**: balance reads right after a settle or a refusal could miss a payment;
  fixed by `horizonCaughtUp` (decision 8). Not a facilitator bug.
- **60 s signing windows refused on slow ledgers** (`signature_expiration_too_soon`): signed for
  300 s instead (decision 8).
- **The CI gate needs Postgres**: `pnpm test` fails in the facilitator package with ECONNREFUSED
  on port 15432 when Docker is down; `docker compose up -d` fixes it. Unrelated to this task.

## Future Work

- The `upto` area, once the deployed facilitator settles `upto` (0015): 0182.
