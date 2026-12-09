---
title: "A payer's nonce around its auth entry's expiry, on testnet"
type: research
status: mature
spawns: []
tags: [nonce, ledger, rpc, testnet]
links:
  - ../../../../../packages/sdk/test/live/nonce-after-expiry.ts
  - ../../../../../packages/sdk/test/live/results/nonce-after-expiry-testnet.json
history:
  - date: "2026-12-07"
    status: mature
    who: bstruzyk
    note: "One run on testnet, the test the task's plan names first."
  - date: "2026-12-08"
    status: mature
    who: bstruzyk
    note: "Second run, with checkPayment asked at each read."
  - date: "2026-12-09"
    status: mature
    who: bstruzyk
    note: "The second run's read at B's expiry ledger set against decision 26."
---

# A payer's nonce around its auth entry's expiry, on testnet

## Conclusion

The reads the check needs work as the task assumed. A sent payment's nonce entry is there from the
ledger it landed in, past its expiry, for 720 ledgers (~1 h on testnet). An unsent payment's nonce
never appears, and once its expiry ledger has closed the chain refuses it. The ledger that wrote
the entry leads to the payment's transaction. On testnet the nonce entry's life, not the RPC's
history, limits how long a payment can be checked.

## Method

`packages/sdk/test/live/nonce-after-expiry.ts`, run 2026-12-07 against
`soroban-testnet.stellar.org` (2:34 min). Fresh friendbot accounts, testnet XLM, `exact` payments
signed with upstream's client (`@x402/stellar` 2.31) for `maxTimeoutSeconds: 60`. Payment A is sent
by a third account, as a facilitator would; payment B is signed and never sent. Both nonce entries
are read at fixed points; B is sent once its expiry ledger has closed; A's transaction is looked up
from its nonce entry alone. Results with every hash:
`packages/sdk/test/live/results/nonce-after-expiry-testnet.json`, which holds the latest run
(the second one, below); the first run's numbers are in the table.

## Results

| | A (sent) | B (never sent) |
| --- | --- | --- |
| Signed at ledger, expiry | 6126738, 6126750 (12 ledgers for 60 s) | 6126738, 6126750 |
| Landed | ledger 6126740, `ee4921…db49` | — |
| Nonce entry after A landed | present, written in 6126740, live until 6127459 | absent |
| At the expiry ledger (6126750) | present, same | absent |
| One ledger after (6126751) | present, same | absent |
| Sent after its expiry ledger closed | — | refused in simulation: `Error(Auth, InvalidInput)` |
| Thirteen ledgers after (6126763) | present, same | absent |

- **The entry lives 720 ledgers from the ledger that wrote it**, 6126740 + 719 = 6127459, not to the
  expiry: the network's minimum temporary TTL is longer than any 300 s window. On mainnet that
  minimum is 17,280 ledgers (~24 h), not measured here.
- **Hash from the nonce:** `lastModifiedLedgerSeq` 6126740, then `getTransactions` from that ledger:
  16 transactions in it, A's among them. A check still has to choose among them: the transaction
  whose operation carries this payer's auth entry with this nonce.
- **RPC history:** `getHealth` reports a retention window of 120,960 ledgers (~7 days, oldest
  ledger 6005804). On testnet the nonce entry is gone long before the transaction is.
- **Signed window:** 12 ledgers for 60 s at 5 s per ledger, so no skew in this run. Decision 2 of
  the task (check the ledgers signed before sending) stays: the skew depends on the ledger time
  upstream reads.
- **A late send is refused as `InvalidInput`, not `ExistingValue`:** an expired signature and a used
  nonce fail with different errors, so the two can be told apart.

## Second run: checkPayment (2026-12-08)

The same script, with `checkPayment` asked about both payments at each read. A landed in ledger
6138447 (`e49272…d16f`, 11 transactions in that ledger); B expired in 6138457.

| Read (latest ledger) | A | B |
| --- | --- | --- |
| after A landed (6138447) | `settled`, A's hash | `pending`, 66 s |
| B's expiry ledger (6138457) | `settled`, A's hash | `pending`, 6 s (now `not_settled`, below) |
| one after (6138458) | `settled`, A's hash | `not_settled` |
| after B was sent and refused (6138458) | `settled`, A's hash | `not_settled` |
| thirteen after (6138470) | `settled`, A's hash | `not_settled` |

This run predates the task's decision 26 (review, 2026-12-08): the code it ran answered `pending`
while `latest <= expiry`. Today's `checkPayment` reads `not_settled` from `latest == expiry`,
since the entries are read as of a ledger that has closed without the payment; at B's expiry
ledger it would answer `not_settled`. The rest of the table is the same either way.

The real RPC's shapes hold: the state-archival setting reads as one `configSetting` entry beside
the nonce key, and `getTransactions` from the entry's ledger finds the third party's transaction.
The rest of the first run's findings repeat.

## Not covered

- A payment landing in its expiry ledger itself (`latest == expiration`): B was sent only after
  that ledger closed.
- The read after the entry's TTL ran out (~1 h on testnet): there A and B both read absent, which is
  why the check needs the signing ledger to refuse a verdict then.
- Mainnet, and an RPC other than the public testnet one.
- One run only.
