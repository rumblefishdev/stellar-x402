---
id: "0099"
title: "Give the key theft transaction a tool and a testnet rehearsal before mainnet"
type: FEATURE
status: active
owner: okarcz
milestone: 2
related_adr: ["0013"]
related_tasks: ["0026", "0036", "0038", "0048"]
tags: [signer, keys, security, mainnet, priority-medium, effort-medium, platform]
links: []
history:
  - date: "2026-11-02"
    status: backlog
    who: stkrolikiewicz
    note: "Spawned from 0026: karczuRF's review of #104, which dropped the transaction's only rehearsal."
  - date: "2026-12-15"
    status: active
    who: okarcz
    note: "Started."
---

# Give the key theft transaction a tool and a testnet rehearsal before mainnet

## Summary

ADR 0013's answer to a stolen facilitator key is one transaction, signed by the old key, that moves
the fee account and every channel to a new Transit key. Nothing can sign it yet and it has never
run. Build the tool and rehearse it on testnet, so its first run isn't a real incident on mainnet.
A thief holds the same key, so that run is a race. This has to land before mainnet (0038), and
after 0048, whose decision can change the transaction.

## Context

- #104 dropped testnet's move to the OpenBao key, since nothing ran on another key (0036 decision
  15). That move was the same transaction, so it was also the only rehearsal.
- The procedure is in ADR 0013's "Rotation and break-in runbook": a new Transit key, then one
  transaction signed by the old key that creates the new key's account, moves each channel's
  signer and merges the old fee account into the new one. The service stops for it.
- 0036 decision 15: "The OpenBao key signs nothing but settlements, so no tool signs other
  transactions through it." This tool is the exception, and it needs writing down.
- `packages/signer-pool/src/setup.ts` only creates channels, and a Transit signature exists only in
  the facilitator's adapter (#102).
- If 0048 brings back a cold recovery signer, the old key may no longer be what signs this.

## Implementation

- Agree the exception in 0036 decision 15 with Payments, who own the key policy (ADR 0013).
- Decide how the tool reaches Transit. The network's AppRole lives in the facilitator's credentials
  and allows signing with its key: reuse it, or use a root token regenerated from the recovery key.
- The tool builds the transaction and signs it with the old key through Transit.
  - A `set_options` changes one signer, so a channel takes two operations, and a transaction holds
    100. With the account creation and the merge, one transaction moves 49 channels at most. Check
    this against the channel count, or change ADR 0013's "one transaction".
- Moving the facilitator to the new key: its policy, AppRole, address and `key_version`.
- Rehearse on testnet with the service stopped, time it, and write the steps into
  `docs/runbook.md`.

## Decisions

Decided by okarcz on 2026-12-15, before any code.

1. **The builder lives in `packages/signer-pool`, the signing in a CLI of the facilitator.** A pure
   `buildMoveKeyTx`, next to `buildCreateChannelsTx`, with unit tests; a thin CLI in
   `apps/facilitator` signs it through the OpenBao adapter and runs on the server, where the socket
   is.
2. **A root token signs with the old key.** Generated from the recovery key, short-lived and
   revoked after the move. Creating the new key needs one anyway, and the facilitator's AppRole
   secret may be what leaked.
3. **The new key has a new name** (`stellar-<network>-2`), with its own policy, AppRole and secret.
   A leaked AppRole secret of the old key can't sign with it. The switch changes `OPENBAO_KEY` and
   `FACILITATOR_ADDRESS`; `OPENBAO_KEY_VERSION` stays 1.
4. **The theft alarm fires on the move.** The runbook says to expect it and to check its history
   for any other signature. The alarm gets no exception a thief could use.
5. **0036 decision 15 names the move as its only exception.** Payments (okarcz) agrees.
6. **Order in a theft:** root token, revoke the old AppRole's secret IDs, create the new key, the
   move, the new key's policy and AppRole, restart the facilitator on it.
7. **The CLI checks before it sends:** each channel's signers and the fee account on chain, one
   transaction, and it stops if there are more than 49 channel accounts.
8. **And after:** `checkChannel` passes for the new key, and a transaction signed by the old key is
   refused.
9. **Operations in order:** create the new key's account, swap each channel's signer, merge the old
   fee account last, since the merge deletes it.
10. **A channel's swap removes the old key, then adds the new one.** A channel holds exactly 1.5 XLM
    (`setup.ts`), so adding first needs 2.0 XLM and fails with `LOW_RESERVE`. Removing first relies
    on signatures being checked before any operation applies. **Confirmed by a testnet spike
    (2026-12-15, fresh accounts, local keys):** create, remove-then-add on 2 channels and the merge,
    signed by the old key only, succeeded (fee 600 stroops); each channel was left with the new key
    as its only signer and the fee account was merged. Add-then-remove on a 1.5 XLM channel failed
    with `op_low_reserve`. The fallback mode also passed: an account drained to 1.001 XLM refused
    the create (`op_underfunded`); an outside wallet created the new account, and the move sourced
    from it, signed by both keys (swaps and merge), succeeded (fee 500). After both moves, the old
    key's signature for a channel counted for nothing (`tx_bad_auth_extra`).
11. **The builder takes loaded data and calls no network.** The CLI loads the accounts, runs the
    checks and picks the mode.
12. **Two modes, picked from the chain** (the thief may have drained the fee account to its reserve
    or merged it away, and then the create, the merge and so the whole move fail):
    - **intact:** the fee account exists and can pay the starting balance and the fee above its
      reserve. One transaction from the old fee account: create, swaps, merge.
    - **fallback:** otherwise. The outside wallet that tops up the float (0036 decision 15) creates
      the new key's account first; the move is sourced from the new account and signed by both
      keys: the swaps, and the merge only if the old fee account still exists. ADR 0013's "one
      transaction" becomes "or two when the fee account is drained or gone".
13. **A channel the thief already took** (the old key isn't its only signer, or it's gone) is
    reported as lost and left out, so it doesn't fail the rest.
14. **The rehearsal runs both modes,** the fallback one with the fee account drained first.
15. **The CLI runs in the facilitator image** (`node dist/move-key.js` in a one-off container, as
    `keys` and `seed` do), where the OpenBao socket and the network's env already are. Nothing is
    installed on the host during a race.
16. **The channel list is `CHANNELS` from the network's env,** the list the facilitator uses. No
    Horizon.
17. **A dry run first, then `--send`.** By default the CLI loads, checks, picks the mode and prints
    the plan and the fee; only `--send` signs and submits.
18. **One sign-and-verify function for both.** The Transit call and the address check move out of
    `openBaoSigner` into a function that takes the token (`transitSignature`). The facilitator
    keeps its AppRole login and gains no root-token mode; the CLI passes the root token, once per
    key that signs. Rejected: a token option on `openBaoSigner` (a full-power token mode in the
    settlement signer), and a second signing path in the CLI (no address check unless copied).
19. **The root token reaches the CLI on stdin,** never in the container's env (`docker inspect`) or
    on disk, and is revoked after the move.
20. **A thief with root on the server** can stop OpenBao or delete the key, so the move can't run
    there. The runbook then restores the newest snapshot on the admin's machine, as the restore
    drill does, makes a root token there, runs the CLI against that OpenBao and destroys it after.
21. **Lost channels are replaced, not waited for.** The facilitator needs only the new key's
    account, channels signed by the new key and its config, so the runbook replaces lost channels
    with `create-channels.ts` (runbook step 6), funded by the outside wallet, updates `CHANNELS`
    and restarts. The old key isn't needed for that; the move only saves what is still ours.
22. **In fallback mode the CLI prints the create and waits.** It shows the new key's address and the
    amount; the operator sends it from the outside wallet in that wallet's own app, and the CLI
    goes on once the account exists on chain. The wallet's secret never reaches a server the thief
    may own. The amount is the float's refill (100 XLM, ADR 0013), so the facilitator can restart
    without a second top-up.

## Decisions (Implementation checkpoint)

Decided by okarcz on 2026-12-16, before any code.

23. **Order: the builder, then the refactor, then the CLI.** The pure builder rests on the spike and
    fixes what the CLI must load; `transitSignature` comes out of `openBaoSigner` next, checked by
    the signer's existing tests; the CLI joins both last.
24. **One builder for both modes.** `buildMoveKeyTx` takes the mode, the source, the old and new
    keys, the channels to move and whether the old fee account still exists, and returns the
    transaction with the keys that must sign it (the old one, or both in fallback mode), so the
    CLI signs exactly what the builder says.
25. **Unit tests cover the builder, the refactor and the CLI's plan.** The builder: operation
    order, signers per mode, no merge when the old fee account is gone, more than 49 channels
    refused. `transitSignature`: the address check and its errors. The CLI: the mode it picks,
    lost channels and the checks before and after, against a fake RPC and a fake Transit. The
    chain itself is the rehearsal's.
26. **Two PRs.** The first holds the code with its unit tests, a commit per piece. The second holds
    the testnet rehearsal of both modes, its timings, the runbook's steps, ADR 0013's wording and
    0036 decision 15's exception.

## Decisions (the CLI, step 3)

Decided by okarcz on 2026-12-17, before any code.

27. **A pure plan and a thin runner.** `planMove` takes the loaded accounts, the keys and the env
    and returns the mode, the channels to move, the lost ones, the failed checks and the builder's
    arguments, from plain data. A runner with injected ports (RPC, Transit, stdin, sleep) loads,
    prints, waits and sends; a few runner tests use fakes, the rules are the plan's tests.
28. **The mode reads the balance and the signers.** Intact only if the fee account exists, its
    balance above its reserve pays the create and the fee, and the old key alone still meets its
    high threshold (a thief may add a signer without draining). Otherwise fallback, with the merge
    only if the old key can still sign it. A channel is lost if it is missing or the old key isn't
    its only signer with enough weight.
29. **The fallback wait polls every ledger, with no timeout.** The CLI reads the new account about
    every 5 seconds, prints a line every 30 and goes on once it exists with at least the refill.
    Ctrl-C is safe there: nothing is signed yet.
30. **The check after reads the chain.** Each moved channel passes `checkChannel` for the new key,
    the old fee account is gone and the new one has only the new key, so the old key can authorize
    nothing. The old key signs nothing else (decision 15's one exception); decision 8's "a
    transaction signed by the old key is refused" is checked this way, and by hand in the
    rehearsal.

## Decisions (Stan's review of #395)

Decided by okarcz on 2026-12-18, on Stan's review of #395 (at `2cd590ed`). Each point was checked
against the code first.

31. **A merge the chain would refuse is left out, and intact mode still moves the channels.**
    `accountMerge` fails for an account with a trustline, offer or data entry (signers don't
    count), one that sponsors entries, `AUTH_IMMUTABLE`, or a sequence at the next ledger's
    starting sequence, and the old key alone can cause each. One failed operation fails the whole
    transaction, so a thief's trustline stopped every channel's swap, on every rerun. The plan
    reads the four from the old fee account and the latest ledger, and plans no merge when one
    applies, in intact and in fallback mode; the output says why, and what the old fee account
    holds stays there, where the stolen key could take it anyway. This narrows decisions 9 and 28
    ("intact always merges"). Rejected: fallback when the merge can't apply (it waits for the
    outside wallet, and the old XLM is lost either way).
32. **A swap sets the channel's thresholds back to 0** in the operation that adds the new key. A
    thief who raised a channel's thresholds and the old key's weight left the new key, at weight
    1, below them: the channel's 1.5 XLM locked for good. The old key's signature, checked before
    any operation applies (decision 10), covers the change. Rejected: counting such a channel as
    lost.
33. **After the send, the CLI never says "nothing moved" unless it knows.** It prints the hash
    before sending; a send that throws says the transaction may have reached the network, with
    its hash. It reads the result through RPC errors, and judges the time bound by the RPC's
    latest ledger close time (`cannotLand`, as the pool does), not the local clock; past the bound
    plus 10 minutes on the local clock without an answer, it says it can't tell. A failed read in
    the check after says the move landed and not to run it again. A rerun after a move that
    landed says so, instead of "nothing to move: no channel and no fee account".
34. **A failed transaction names its first failing operation,** e.g. `txFailed: operation 5
    accountMergeHasSubEntries` (Stan's nit).
35. **An old fee account at the largest sequence number moves in fallback mode** (Stan's
    re-review, at `ee3ad50e`). The old key alone can bump the sequence to `INT64_MAX`, and such an
    account sources no transaction, since one takes its sequence plus one: the plan stayed intact
    (decision 31 only left the merge out), and every rerun failed with no channel moved. Fallback
    sources the move from the new account; the merge stays out, as `mergeBlocker` still refuses
    the sequence. Any lower sequence still sources a transaction, so it stays intact. This narrows
    decision 28's intact mode, and doesn't undo decision 31's rejection, which was about a merge
    that can't apply, not a source that can't sign.

## Decisions (the rehearsal, PR 2)

Decided by okarcz on 2026-12-21, before the rehearsal.

36. **The rehearsal runs on the real testnet facilitator,** its OpenBao, fee account and channel
    accounts, with the facilitator stopped. It tests the incident's own steps (root token, one-off
    container, socket, restart), not only the transaction, which the spike already proved.
    Testnet is down for each move, and its key changes for good.
37. **Intact first, then fallback:** `stellar-testnet` moves to `stellar-testnet-2` in intact
    mode; then `stellar-testnet-2`'s fee account is drained and it moves to `stellar-testnet-3` in
    fallback mode. Testnet ends on `stellar-testnet-3`.
38. **The CLI reaches the server in a deploy of its own for the rehearsal:** develop at `b1714506`
    (2026-12-21, which holds #395) promoted to `deploy/production` through the usual pipeline, not
    a one-off image. The rehearsal waits for it, and this PR merges only after it, so what the
    rehearsal ran is what develop held. (Changed by okarcz on 2026-12-21 from "the team's next
    release": `deploy/production` was 182 commits behind. The commit to wait for is decision 54's
    since 2026-12-23.)
39. **The rehearsal times the whole outage, with laps:** from stopping the facilitator to `/settle`
    working on the new key, split into the root token, the new key, the dry run, `--send`, the new
    key's policy and AppRole, and the restart. One timing per mode.
40. **A `test/live` script drains the fee account** before the fallback move: one payment of
    everything above the reserve to the outside wallet, on testnet only. Decision 5's one exception
    gains a note: this drain, for the rehearsal only, on testnet only. (How it signs: decision 45.)
41. **The drain runs on the admin's machine, against a restored snapshot.** A snapshot is taken
    after the intact move, so it holds `stellar-testnet-2`; the restore drill brings it up locally,
    a root token comes from it, the script runs there with `tsx`, and the restored OpenBao is
    destroyed after. Nothing ships in an image. The local copy of `stellar-testnet-2` is worthless
    once the fallback move retires that key, so `stellar-testnet-3` is created on the server after
    the snapshot, and the copy never holds it. This also rehearses decision 20's path. The restore
    is the thief's side, so decision 39's laps leave it out. Rejected: the script in `src/` (a
    drain tool in every image, mainnet's too), and a bundle mounted into a container on the server
    (build and mount steps for this script alone).
42. **The drain leaves exactly the reserve:** everything above it, less the payment's own fee, as
    a thief would.
43. **`move-key`'s dry run confirms fallback mode** after the drain: it prints the mode it picks
    from the chain before anything is signed. The drain script doesn't check it.
44. **The drain prints first and sends with `--send`:** by default the source, the amount, the
    destination and the fee; only `--send` signs through Transit and submits (as decision 17).
45. **The drain script never reaches OpenBao; the operator signs with `bao`.** The restored
    OpenBao's socket is a tmpfs Docker volume the host can't open, so the script prints the
    payment's hash and the `bao write transit/sign/...` line for it; the operator runs it with the
    drill's `bao()` and pastes the signature back. The script checks it against the fee account's
    address (`Keypair.verify`) before it submits. The root token stays in the drill's shell.
    Rejected: the script in a Node container that mounts the socket, signing through
    `transitSignature` with the token on stdin (Linux-only `node_modules`, the socket's group).

## Decisions (the runbook, PR 2)

Decided by okarcz on 2026-12-21, before the draft.

46. **The move comes first in "Lost access to the facilitator's accounts", and the abandon path
    stays.** When the old key still signs, here or from a restored snapshot (decision 20), the
    move; when it is gone for good (OpenBao's data lost and the restore failed), the abandon path
    as it is now. Step 2's table picks the path.
47. **The steps are drafted before the rehearsal,** with the durations left open, and the
    rehearsal follows the draft line by line: a wrong step is fixed when it shows.
48. **The rehearsal's record goes in the task's notes:** 0099 becomes a directory (README.md and
    `notes/`), and the runbook gets the durations and the lessons inline, as earlier drills did.
49. **0036 decision 15's row names the exceptions:** the key move (decision 5) and the rehearsal's
    drain (decisions 40-45), edited in the archived task, as acceptance criterion 1 asks.

50. **A server that doesn't stay moves on the clean server, from the snapshot** (found while
    drafting: step 2's table sends every real theft there, and `move-key` needs the old key and
    the new one in one OpenBao). The clean server's OpenBao starts from the newest snapshot, which
    holds the old key; path A runs there (A2 widened by decision 53), so the new key is born in an
    OpenBao only we read; the old key is deleted from it after. No CLI change. The move waits for the clean
    server, so the thief has longer: fallback mode and replacing lost channel accounts bound the
    loss. This replaces decision 20's restore on the admin's machine for the move (the drain
    still runs there, decision 41). Rejected: a quick move on this server and a second one from
    the clean server (two outages, and the first new key in an OpenBao we don't trust), and
    splitting step 2's row by whether the thief had root (a judgment under stress that, wrong,
    hands over the new key too).
51. **The drain script takes `--signer` for the old key's refusal** (decision 30's check by hand):
    it checks the pasted signature against `--signer` instead of `--from`, so a transaction from
    a moved channel account, signed by the old key through `bao`, can be sent and seen refused
    (`tx_bad_auth`). Rejected: the stellar CLI and `bao` by hand (error-prone), and the chain read
    alone (nothing refused on chain; acceptance criterion 3 would need rewording).

## Decisions (before the rehearsal)

Decided by okarcz on 2026-12-23, while rebasing #414 onto develop after #329.

52. **Cutting off the old key touches only its own AppRole.** The runbook's A2 and B1 used
    `revoke-prefix auth/approle/login`, which revokes every AppRole's tokens. Mainnet has shared
    this OpenBao since 0171, and its facilitator keeps a refused token until 5 minutes before it
    expires (0036 decision 19), so its settlements would have failed for up to 55 minutes. Now the
    role's secret IDs are destroyed, then the tokens that hold its policy are found by accessor and
    revoked, and A2 checks that mainnet's token survived. The second move cuts off
    `x402-testnet-2`; A2 named `x402-testnet` for both. Rejected: `revoke-prefix` and a restart of
    `x402@pubnet` (each run stops mainnet's payments).
53. **On a clean server after a theft, every AppRole is cut off,** before anything but OpenBao
    starts, and mainnet's and the snapshots' get new credentials: they were on the server that was
    broken into. Not rehearsed. Rejected: decision 52's step there too (mainnet's credentials would
    rest on step 2's general "every secret rotated").
54. **The rehearsal waits for a promotion with the SDK 17 `move-key`.** Decision 38's gate was met
    on 2026-12-23 (`d8486f38`), but #329 then moved `move-key` to stellar-sdk 17, so the server's
    copy is no longer what develop holds. Rejected: rehearsing the SDK 16 version, with or without
    a dry run of the new one after the promotion (a dry run doesn't sign or send).

The rehearsal's plan and record: [notes/G-rehearsal-plan.md](notes/G-rehearsal-plan.md).

## Acceptance Criteria

- [ ] Given 0036 decision 15, when the tool lands, then the decision names this exception and Payments agreed to it
- [ ] Given a testnet fee account and its channels, when the tool runs, then the new key's account holds the fee account's balance and the new key is each channel's only signer (`checkChannel` passes)
- [ ] Given that move, when the facilitator restarts on the new key, then `/settle` works, and a transaction signed by the old key is refused
- [ ] Given a rehearsal, when it ends, then `docs/runbook.md` has its steps and its duration, and ADR 0013's description matches what ran
