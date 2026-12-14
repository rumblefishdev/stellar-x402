---
title: "What the first round learned (2026-10-13 to 10-15)"
type: research
status: mature
spawns: []
tags: [mcp, settlement, ledger-time]
links: []
history:
  - date: "2026-10-15"
    status: mature
    who: karolkow
    note: "Written in the task README when it was parked (W475 A)."
  - date: "2026-12-07"
    status: mature
    who: bstruzyk
    note: "Moved out of the README unchanged, when the task came back."
---

# What the first round learned (2026-10-13 to 10-15)

Kept as written when the task was parked, so it need not be measured again. Two references have
moved since: the 300 s cap is in the SDK (`packages/sdk/src/buyer/call.ts:115`), and the
facilitator's 4-ledger minimum is a setting (`apps/facilitator/src/config.ts:241`).

- **Settlement delay on mainnet** (read-only, 2026-10-15): the main Stellar seller in the Bazaar
  catalog (560 of 585 Stellar offers, all asking 300 s), 279 settlements July–October; the
  signing ledger recovered per settlement from its expiry and the network's ledger time.
  Signing → settlement: median 12 s, p90 18 s, p95 23 s, p99 65 s, max 183 s. Settled within
  15 s 68.1%, 20 s 93.5%, 30 s 97.1%, 45 s 97.8%; 4 of 279 took over 60 s (61, 65, 180, 183 s).
- **Ledger time** (Horizon): 5.0 s this month on testnet and mainnet; on mainnet in the last
  year a mean of 5.6–5.8 s, single ledgers up to 12 s (a 300-page random sample), the slowest
  6 ledgers in a row 44 s.
- **The MCP client gives up after 60 s** (TypeScript SDK default; Claude Desktop reportedly
  cannot change it; Claude Code honours `MCP_TOOL_TIMEOUT`).
- **Upstream signs a shorter expiry if asked:** `@x402/core` passes the same offer to the scheme
  and into `accepted`, so a wrapped scheme can sign shorter while the seller sees its own terms;
  upstream verify rejects only an expiry that is too far. Our facilitator refuses fewer than 4
  ledgers left (`apps/facilitator`, `MIN_VALIDITY_LEDGERS`).
- **A used nonce is final:** Soroban refuses it a second time (`Error(Auth, ExistingValue)`); the
  entry stays readable until the later of the expiry and the minimum temporary TTL (720 ledgers on
  testnet, 17,280 on mainnet).

Shapes considered:

| Shape | For | Against |
| --- | --- | --- |
| Short authorization: expire before the call ends (PR #42, closed) | certainty within one call | ~3% of payments expire (30 s); sellers whose work outlasts ~30 s can never be paid; rests on guessed ledger and RPC times; clashes with our facilitator's 4-ledger minimum |
| 300 s and a `check_payment` tool reading the nonce (W461 C) | ~100% settle; no clock arithmetic; the agent checks when told | a second call; an agent that ignores the advice may pay twice (bounded by the limits) |
| The buyer cancels by consuming its own nonce first | certainty in ~3–5 s (testnet: works both ways) | rejected: costs the buyer XLM and a transaction per uncertain payment |

Decided while it ran, still valid: the chain decides a sent payment's outcome, not the seller's
word (W444 A, W446 A); a seller-reported hash is checked against our nonce (W435 A); no payment
journal (W447 A); no budget guards against a refusing seller (W448 A). Upstream ideas (a
request-bound nonce, receipts with a response hash, `auth-capture` for Stellar) are not part of
this task (W450).
