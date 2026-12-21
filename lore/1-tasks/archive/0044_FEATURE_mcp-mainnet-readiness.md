---
id: "0044"
title: "Prepare the MCP server for mainnet: assets, networks, catalog guard"
type: FEATURE
status: completed
milestone: 3
owner: karolkow
related_adr: []
related_tasks: ["0037", "0042", "0043", "0068", "0092", "0102", "0126", "0171", "0179", "0183"]
tags: [mcp, dev-tools, mainnet, security, priority-medium, effort-large]
links: []
history:
  - date: "2026-10-14"
    status: backlog
    who: karolkow
    note: >
      Spawned from 0037 (W352): what the testnet prototype leaves out on purpose (scope) and what
      must hold before real money (security), collected in its review.
  - date: "2026-11-03"
    status: backlog
    who: karolkow
    note: >
      An architecture review narrowed a rewrite of the paid round trip to this first step.
  - date: "2026-11-25"
    status: backlog
    who: akot
    note: >
      0102 proposes to do the first step itself, in the SDK the paid round trip moves to; noted
      under "First step". Waiting for karolkow's word in PR #246.
  - date: "2026-11-27"
    status: backlog
    who: bstruzyk
    note: >
      Noted from 0068 under "Payee allowlist": the listing check holds a seller to its listing,
      not to a payee anyone vouched for, so the allowlist is still needed.
  - date: "2026-12-02"
    status: backlog
    who: karolkow
    note: >
      Starts after 0126: the mainnet catalog exists only once the facilitator serves mainnet, and
      the paid call on mainnet, from Claude Desktop as 0042 ran it on testnet, finds its seller
      there. Two claims below corrected against develop.
  - date: "2026-12-14"
    status: backlog
    who: karolkow
    note: >
      Starts after 0171, not 0126: 0126 ends with mainnet switched off, and 0171 switches it on, so
      the mainnet catalog exists only then. Moved to milestone 3 with it. What 0043,
      0179 and upstream cover or changed is marked below. The SDK buyer's check of what it signs
      is its own task, 0183, and starts now.
  - date: "2026-12-17"
    status: active
    who: karolkow
    note: >
      Started: 0171 switched mainnet on. The code builds on 0183's PR #386, where the buyer names
      its network and RPC URL.
  - date: "2026-12-21"
    status: completed
    who: karolkow
    note: >
      PR #405 merged: the server pays USDC on mainnet, and two mainnet payments of 0.002 USDC
      settled. The remaining items were decided without new code; the threat model has the MCP
      server's section and the README says what a listing doesn't protect from.
---

# Prepare the MCP server for mainnet: assets, networks, catalog guard

## Summary

0037 builds the MCP server as a testnet prototype: one network, one asset. Before it pays with
real money it needs the scope the prototype leaves out and a guard on the catalog. Each item below
is decided with the owner (options and a recommendation) before it is built.

## Done so far

- **Networks, the RPC URL and the tool descriptions**, for mainnet USDC. `STELLAR_X402_NETWORK` is
  required and has no default, so whoever sets the server up says whether it spends real money. It is
  one network per server and no tool changes it: an agent reads text sellers wrote, so a network it
  names can come from a seller. For both networks the server is added twice.
  `STELLAR_X402_RPC_URL` is required on mainnet with a key and feeds the payment and `check_payment`.
- **Several assets, limits across assets and `pay_with` are not built.** On 2026-12-18 our mainnet
  catalog held 1,553 listings with one offer each, 1,552 of them in USDC, so the server pays in USDC
  only for now.

## Must hold before real money

- **Catalog guard: not built** (decided 2026-12-21). The person who sets the server up names the
  catalog, never the agent or a seller, so any address is allowed, also `http` or a private one. The
  catalog's answer is capped at 4 MiB (0145) and has the time limit.
- **Entries the client can't call (from 0053): shown unmarked** (decided 2026-12-21). A call to one is
  refused as `unsafe_url` before anything is signed. Since 0054 our catalog lists only `http(s)` URLs
  with a public host, so this is about other operators' catalogs. The README says to set
  `STELLAR_X402_ALLOW_INSECURE_LOCAL=1` only with a catalog the user runs; mainnet refuses it.
- **Threat model entry (from the 0053 review): written**, as "MCP server that pays" in
  `docs/threat-model.md`: a steered agent, a listed URL inside the buyer's network, a catalog that
  lies, a stolen key.

## From the comparison with other servers (lore/3-wiki/mcp/x402-mcp-server-comparison.md)

- **Idempotency and "do not resubmit":** agentpay-mcp keeps a settlement history and an
  idempotency key, so a retried call cannot pay twice. **Covered by 0043:** `check_payment` asks
  the chain what became of a payment, and one stays valid for at most 66 ledgers; 0043 decided
  against a payment journal.
- **A daily limit enforced on chain** by a smart wallet, which a compromised server process cannot
  exceed (agentpay-mcp; its contract enforcement not yet confirmed). **Put off** until upstream
  accepts such payments (decided 2026-12-21).
  Measured 2026-11-09 on testnet: our facilitator refuses a payment from an OpenZeppelin smart account
  with the spending-limit policy, also one under the limit. Its verify runs upstream `@x402/stellar`,
  which rejects any simulation event that is not a `transfer`, while the spec forbids only other
  balance changes (x402-foundation/x402#3352, #3764; fix in PR #3399, open). The upstream client
  we use cannot sign for a contract-account payer either; from 2.34.0 it can (#3158, PR #3860
  merged 2026-12-07). Such a payment
  simulated at 467,344 stroops of fee, above our `MAX_FEE_STROOPS` default of 250,000. A plain contract
  account without a policy settled. On pubnet no spending-limit policy ran in the 7 days to 2026-11-09.
- **A cap on `STELLAR_X402_TIMEOUT_MS`: not built** (decided 2026-12-21). Any value is accepted, also
  one past the MCP client's 60 s; the default is 30 s, and the README says what a longer one risks.

## First step: drop `wrapFetchWithPayment`

`pay.ts` detects paying by sniffing a header and failures by matching upstream's error prefixes, both
because `wrapFetchWithPayment` runs the round trip. Run the public `x402HTTPClient` calls in order
instead (upstream's `examples/typescript/clients/custom/index.ts:46-82`, a17c668), ~3 h, `[refactor]`,
on the money path. The `pay.test.ts` tests go through a fake seller and never mock the wrapper.

- Goes: `paymentSent`, the header sniff, the prefix regex. Of three ordering fixes, it would have
  prevented one (be5d836). No ordering fix since 2026-10-15, so nothing here is breaking today.
- Stays: `x402Client`'s hooks and `refusal`, `paid`, `signingError`, because
  `selectPaymentRequirements` is private. `preview.ts` stays stricter by design.
- **Done in 0102's PR 2** (akot, 2026-11-25): `packages/sdk/src/buyer/fetch.ts` runs these calls,
  MCP pays through it, and `pay.test.ts` passes unchanged. The 402 bodies are read within
  upstream's `readLimitedText` bound, and `@x402/fetch` is no longer a dependency.
- Lost from the wrapper, none in use: the `onPaymentRequired` hook, the recovery retry and the
  "Payment already attempted" guard (the SDK refuses a caller's payment header before counting
  anything, from #248's review). The `Access-Control-Expose-Headers` request line stays.

## Out of scope

- **Key storage** (decided 2026-12-21). The secret key stays in `STELLAR_X402_SECRET_KEY`, set in
  the MCP client's config, as most MCP servers and x402 buyers take theirs. Keeping that config
  safe on the user's computer is the user's job. The server's job is that it never writes the key
  out (no log, error or tool answer carries it), signs only the transfer it chose (0183), and holds
  the per-call and daily limits. A key file, the OS keychain and an external signer were weighed: a
  file or the keychain guards only against another account on the same computer, and the agent
  must pay on its own, without a signer outside it.
- **Payee allowlist** (decided 2026-12-21). The server pays any `payTo` the seller's 402 names,
  within the per-call and daily limits, so the most a wrong payee can take in a day is the daily
  budget. With a listing passed, `call_paid_http` refuses a `payTo` other than the listing's
  (`payto_changed`, 0068). That holds a seller to what it listed; it doesn't vouch for the seller
  (ADR 0008).

## Acceptance Criteria

- [x] Each item above has an owner decision recorded here, and the chosen ones are built
- [x] A paid call on mainnet with a small amount: 0.002 USDC on 2026-12-18 and again on 2026-12-21,
      both successful on chain. The transaction hashes are kept outside the repo (decided
      2026-12-21), because they name the project's wallet

## Implementation Notes

- PR #386 (0183): the SDK's buyer signs only the transfer it chose, and names its network and RPC.
- PR #405: `STELLAR_X402_NETWORK` and `STELLAR_X402_RPC_URL`, USDC on mainnet, the RPC's network checked
  at start, `check_payment` on the same network, and the tool texts. Its testnet e2e passed 31 of 31.
- Closing, docs only: the threat model's section and four README corrections. One was stale: it said
  the catalog's answer has no size limit.

## Design Decisions

### From Plan

1. **One network per server, required, with no default.** A tool argument could come from a seller's
   text; the person who sets the server up says whether it spends real money.
2. **USDC only.** 1,552 of the 1,553 mainnet listings on 2026-12-18 were in USDC.
3. **The key stays in the environment variable; there is no payee allowlist** ("Out of scope").

### Emerged

4. **Three rules are stricter on mainnet:** the RPC URL is required, it must be `https`, and
   `STELLAR_X402_ALLOW_INSECURE_LOCAL` is refused. Stellar runs no public mainnet RPC to default to.
5. **No ceiling on the limits.** The user sets both, on mainnet as on testnet.
6. **No idempotency key.** The tool text, `check_payment` and the daily budget guard a second payment.
7. **The server doesn't ask the user before it pays.** That is the MCP client's part.
