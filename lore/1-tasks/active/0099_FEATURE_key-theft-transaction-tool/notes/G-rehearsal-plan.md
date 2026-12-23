---
title: "The testnet rehearsal of the key move: plan and record"
type: generation
status: seed
spawned_from: README.md
spawns: []
tags: [rehearsal, testnet, keys]
links: []
history:
  - date: 2026-12-21
    status: seed
    who: okarcz
    note: "Drafted before the rehearsal (decision 47); filled in as it runs."
---

# The testnet rehearsal of the key move

The plan the rehearsal follows, and its record once it runs (decisions 36-49). The incident's own
steps are `docs/runbook.md` → "Lost access to the facilitator's accounts", path A (the move):
this note adds only what a rehearsal needs on top, and where the runbook was wrong, the runbook
is fixed (decision 47).

## Before it

- **The SDK 17 `move-key` is in the server's image** (decision 54): a promotion of develop that
  holds #329, deployed to testnet. Check that `/health`'s commit has it:
  `git show COMMIT:apps/facilitator/src/move-key/plan.ts | grep thresholds.toBytes` prints a line.
- **`UPTO_VERIFY` is off on testnet,** and stays off until run 2 ends: a new fee account leaves
  facilitator-delegated `upto` payments in flight unpaid (0015 slice 4 decision 9).
- **A testnet API key,** for A9's paid request: testnet's `/verify` and `/settle` refuse one without
  a key.
- **No deploy during a run:** the team holds promotions, since a deploy restarts `x402@testnet`.
- **The outside wallet** has about 250 XLM on testnet (Friendbot): 100 for the fallback create,
  the rest for replacing a lost channel account if one shows.
- **The time is announced** to the team: testnet's facilitator is down for each move.
- **The current state is written down:** `OPENBAO_KEY_TESTNET`, `FACILITATOR_ADDRESS_TESTNET`,
  `CHANNELS_TESTNET`, and the fee account's balance.

## Run 1: intact mode, `stellar-testnet` → `stellar-testnet-2`

1. Runbook steps 1-2, then path A, A1-A10, with `NEW=stellar-testnet-2` and `cut=x402-testnet`. A
   lap per step (below). A2 must say `mainnet untouched` (decision 52); if not, find out why in the audit log
   before A3.
2. The dry run (A4) must say `intact`.
3. After A5, before A9 revokes the root token: the old key's signature is refused (decisions 30,
   51). `drain-fee-account.ts --from <a moved channel account> --to <outside wallet> --signer <old
   key's address> --key <old key's name> --send`; run the `bao` line it prints in the server's root
   shell and paste the signature. The chain must answer `tx_bad_auth` (or `tx_bad_auth_extra`),
   and nothing moves.
4. An OpenBao snapshot right after the run: `sudo systemctl start x402-openbao-snapshot.service`.
   It holds `stellar-testnet-2` for run 2's drain (decision 41).

## Between the runs: the drain (decisions 40-45)

The drain stands in for the thief, so its time isn't a lap (decision 41).

1. The restore drill (`docs/runbook.md` → "The restore drill", steps 1-7) on the admin's machine:
   a restored OpenBao from the snapshot of run 1, and a root token in the drill's shell. Its step 8
   compares against `FACILITATOR_ADDRESS_TESTNET`, which is now `stellar-testnet-2`'s address.
2. The dry run, from the root of this repo:
   `cd apps/facilitator && npx tsx test/live/drain-fee-account.ts --from <-2's address> --to <outside wallet>`.
3. The same with `--send`. In the drill's shell, the `bao write … transit/sign/stellar-testnet-2 …`
   line it prints; the signature pasted back.
4. The drill's step 10: the restored OpenBao and its directory removed.
5. On the server, `move-key`'s dry run (runbook A4, with the facilitator stopped) must say
   `fallback` (decision 43). `stellar-testnet-3` doesn't exist yet when the snapshot was taken, so
   the local copy never held it.

## Run 2: fallback mode, `stellar-testnet-2` → `stellar-testnet-3`

1. Runbook steps 1-2 and path A again, with `NEW=stellar-testnet-3` and `cut=x402-testnet-2`; in A5
   the outside wallet sends 100 XLM to the new address from its own app, and the CLI goes on once
   the account exists.
2. The old fee account holds only its reserve, so the merge either brings it in or, if the chain
   would refuse it, stays out (decision 31): either is a pass; write down which.
3. The old key's refusal again, as in run 1, with `stellar-testnet-2` as the old key.

## Laps (decision 39)

From step 1 (stop) to A9 (the first settlement). Minutes, rounded.

| Lap                                       | Run 1 (intact) | Run 2 (fallback) |
| ----------------------------------------- | -------------- | ---------------- |
| 1-2 stop, decide the path                 |                |                  |
| A1 root token                             |                |                  |
| A2 old AppRole cut off                    |                |                  |
| A3 new key                                |                |                  |
| A4 dry run                                |                |                  |
| A5 `--send` (fallback: with the create)   |                |                  |
| A6 new policy and AppRole                 |                |                  |
| A7 lost channel accounts replaced         |                |                  |
| A8 `.env`                                 |                |                  |
| A9 start, signer and the first settlement |                |                  |
| **Total, step 1 to A9**                   |                |                  |

## Record

Filled in as it runs: the date, each transaction's hash, the mode the dry run printed, the lost
channel accounts, what the runbook got wrong and how it was fixed.
