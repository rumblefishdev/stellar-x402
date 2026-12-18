---
id: "0044"
title: "Prepare the MCP server for mainnet: assets, networks, payee allowlist, key storage"
type: FEATURE
status: active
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
---

# Prepare the MCP server for mainnet: assets, networks, payee allowlist, key storage

## Summary

0037 builds the MCP server as a testnet prototype: one network, one asset. Before it pays with
real money it needs the scope the prototype leaves out and three security guards. Each item below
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

## Scope the prototype leaves out

- **Several assets.** The CLI hard-codes testnet USDC (`apps/mcp-local/src/config.ts`); mainnet
  USDC has another contract, and sellers accept others (EURC, XLM).
- **Networks.** Only `stellar:testnet` is registered and the signer is bound to it; mainnet needs a
  configured network and passphrase. `list_resources` lists the network it pays on unless the agent names
  another (`PAY_NETWORK`, task 0155), so the setting replaces that constant too. `search_resources`
  does the same since 0179's part 4 (#361).
- **RPC URL.** `@x402/stellar` 2.31 requires an RPC URL for mainnet (`getRpcUrl` throws without
  one; testnet has a default), and the SDK's buyer refuses a mainnet config without an
  `rpcUrl` (0183). The CLI has no setting for it. One setting must feed both the payment
  (`createPayingFetch`'s `rpcUrl`) and `check_payment` (`checkPayment`'s `rpc`).
- **Choosing how to pay (W349 A).** Today the library pays the first offer our filter leaves. Add
  an optional `call_paid_http(…, pay_with: {network, asset})` the agent picks from `get_resource`;
  without it, pay the cheapest allowed offer. Limits apply either way.
- **Limits across assets.** Limits are per asset in atomic units; with several assets there is no
  single "at most 10 USD a day". Decide: per-asset limits, or one limit in a reference currency.
- **Tool descriptions:** `call_paid_http` says "on Stellar testnet"; the other two name the network
  the server pays on.

## Must hold before real money

- **Payee allowlist.** Today the agent may pay any `payTo` a catalog or a prompt brings
  (x402-bridge has `MCP_BRIDGE_ALLOWED_PAYTO`). Optional allowlist of payees and/or hosts.
  Since 0068, `call_paid_http` refuses a live `payTo` other than the listing's the agent passed
  (`payto_changed`). That holds a seller to what it listed, not to a payee anyone vouched for: a
  listing can still name any account (ADR 0008), and a call without a listing is held to nothing.
- **Key storage.** The secret key sits in plain text in the MCP client's config file. Options: the
  OS keychain, an external signer, a hardware wallet.
- **Catalog guard.** The catalog request has a time limit but no address guard (0037, "the catalog
  is trusted as the operator's choice"); a public catalog needs one. Its size is capped: upstream's
  discovery client reads at most 4 MiB (0145).
- **Entries the client can't call (from 0053).** Our catalog now lists `http://`, loopback, private
  and `mcp://tool/<name>` resource URLs as sellers send them. `list_resources` shows them and
  `checkUrl` then refuses them as `unsafe_url`. With `STELLAR_X402_ALLOW_INSECURE_LOCAL=1`, an
  agent pointed at a public catalog would call a `localhost` entry on its own machine. Filter or
  mark them in `list_resources`, and say in the README that the flag is for a local catalog only.
  Since 0054 our catalog lists only `http(s)` URLs with a public host on every network (unless
  a local run sets `CATALOG_LIST_LOCAL`), so this is about other operators' catalogs; the rule
  (`isPublicResourceUrl` in `packages/bazaar/src/url.ts`) could be exported for the filter.
- **Threat model entry (from the 0053 review).** `docs/threat-model.md` plans "SSRF in Bazaar
  metadata" but has no catalog entry, and 0053 left the SSRF check on resource URLs to whoever
  fetches them. Write it with the catalog guard: the catalog request, then each listed URL.

## From the comparison with other servers (lore/3-wiki/mcp/x402-mcp-server-comparison.md)

- **Idempotency and "do not resubmit":** agentpay-mcp keeps a settlement history and an
  idempotency key, so a retried call cannot pay twice. **Covered by 0043:** `check_payment` asks
  the chain what became of a payment, and one stays valid for at most 66 ledgers; 0043 decided
  against a payment journal.
- **A daily limit enforced on chain** by a smart wallet, which a compromised server process cannot
  exceed (agentpay-mcp; its contract enforcement not yet confirmed).
  Measured 2026-11-09 on testnet: our facilitator refuses a payment from an OpenZeppelin smart account
  with the spending-limit policy, also one under the limit. Its verify runs upstream `@x402/stellar`,
  which rejects any simulation event that is not a `transfer`, while the spec forbids only other
  balance changes (x402-foundation/x402#3352, #3764; fix in PR #3399, open). The upstream client
  we use cannot sign for a contract-account payer either; from 2.34.0 it can (#3158, PR #3860
  merged 2026-12-07). Such a payment
  simulated at 467,344 stroops of fee, above our `MAX_FEE_STROOPS` default of 250,000. A plain contract
  account without a policy settled. On pubnet no spending-limit policy ran in the 7 days to 2026-11-09.
- **A cap on `STELLAR_X402_TIMEOUT_MS`:** today any value is accepted, also one past the MCP
  client's 60 s.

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

## Acceptance Criteria

- [ ] Each item above has an owner decision recorded here, and the chosen ones are built
- [ ] A paid call on mainnet with a small amount, the transaction hash recorded
