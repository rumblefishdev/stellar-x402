---
id: "0177"
title: "Read accounts in the upto e2e harness without turning an RPC failure into a missing account"
type: BUG
status: backlog
milestone: 3
related_adr: []
related_tasks: ["0015", "0058", "0051", "0004"]
tags: [upto, tests, e2e, priority-low, effort-small, payments]
links: []
history:
  - date: "2026-12-07"
    status: backlog
    who: okarcz
    note: >
      Split from 0015, which took it in from 0058 on 2026-12-03. It doesn't depend on the upto spec
      upstream (#3781), so it doesn't need to wait for 0015.
---

# Read accounts in the upto e2e harness without turning an RPC failure into a missing account

## Summary

The UptoProxy e2e harness treats any failed account read as "the account doesn't exist". During
an RPC outage it then asks friendbot to fund an account that already exists, and the error the
run reports hides the real cause. Read accounts the way the signer pool does since 0051: only a
missing ledger entry means a missing account, and any other failure is an error.

## Context

- Found in 0058 for the harness, after 0051 fixed the same fault in the signer pool. 0058 was
  folded into 0015 on 2026-12-03; it is split out again because it needs nothing from 0015.
- Neither the e2e suite nor `testnet-smoke.ts` runs in CI, so it shows up only on a manual run.

## Implementation

- `contracts/upto-proxy/e2e/src/chain.ts`: `accountExists` catches every error from
  `server.getAccountEntry` and returns `false`, so `fundIfMissing` calls friendbot during an
  outage. Use `readAccountEntry` from `@stellar-x402/signer-pool`: `undefined` means missing, a
  thrown error propagates.
- `chain.ts`, `upto.ts` (`TransactionBuilder(await server.getAccount(...))`) and `world.ts`
  (`funder: await server.getAccount(...)`) call `server.getAccount`, which reports any RPC failure
  as "Account not found". Build the source account from `readAccountEntry`'s entry (its sequence
  number) instead, and fail with a clear message when the entry is really missing.
- `xlmBalance` reads through `getAccountEntry` too; move it onto the same helper.

## Acceptance Criteria

- [ ] No call in `contracts/upto-proxy/e2e/src/` uses `server.getAccount` or catches every error
      from an account read
- [ ] A unit test with a stubbed RPC shows: no entry → missing (friendbot called); an RPC error →
      the error is thrown and friendbot isn't called
- [ ] The e2e suite still passes on testnet (run by hand)
