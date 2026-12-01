---
title: "Design: 0041's sellers stay findable and payable"
type: synthesis
status: mature
spawns: [notes/G-plan.md]
tags: [mcp, monitoring, testnet-reset]
links: []
history:
  - date: 2026-11-30
    status: mature
    who: akot
    note: "Written after the change of direction: 0041's sellers, no seller on our server"
---

# Design: 0041's sellers stay findable and payable

## Goal

A reader with the README's Claude Desktop config finds a real seller in our testnet catalog and
pays it, any day. An alarm fires when that is no longer true, and one documented step brings it
back after a testnet reset.

**Goals:** the README names the catalog; one check that reads what a paying agent depends on; an
alarm in the channel we already watch; a reset recovery someone can run in five minutes.

**Not goals:** a seller on our server; a change in the sellers' repos; removing dead listings
(0069); pubnet (0044); a check that pays.

## What a payment depends on

Search returns a listing → the CLI holds the live 402 to it (`payTo`, price, asset) → the
facilitator simulates and settles a USDC transfer to `payTo`. So four things must hold: the seller
answers 402 with the terms the listing has, the catalog lists the route, the `payTo` account
exists with a USDC trustline, and the facilitator settles, which needs USDC's contract. The
settlement is covered by the alarms 0027 built. The rest is new, and the account and the contract
are what a testnet reset breaks without a trace in the 402 or the listing.

## Part 1: the README

| Approach | Verdict |
| --- | --- |
| Put our catalog's URL in the config example, with a line on what is sold there | **Chosen**: one line, and the reader still sees that the catalog is a choice |
| Keep the placeholder, name ours in prose | The config is what gets copied; a placeholder fails at the first search |
| Make ours the CLI's default when the variable is unset | Changes a required setting's behaviour and hides a trust choice the README states; not needed |

## Part 2: the check and the alarm

| Approach | Verdict |
| --- | --- |
| A new probe function in the Uptime stack, every 5 minutes, publishing `sellers_ready` (1 only when every seller passes all four checks), alarm with a missing point as down | **Chosen** |
| A section of the Watch Lambda (the off-server check) | It has Horizon and TypeScript already, but it is the fee account's security check (ADR 0013): a flaky seller would raise `watch-errors`, and its balance alarms keep their state on silence, where this one must fire |
| A systemd timer on the server | Stops with the server, and the sellers do not run there |
| A daily paid run (a canary buyer) | The only check that proves a settlement, and it would keep listings fresh for 0069; but it puts a funded key in AWS or CI, needs USDC from a faucet after every reset, and the settlement path already has alarms. Left as a question |

One function for both sellers and one metric: the alarm's message says to read the probe's log,
which names the seller and the reason. A metric per seller would add a dimension to the catalog
for two values that change with the config. The probe is plain `.mjs` like the uptime probe (no
bundle, no SDK): four `fetch` calls per seller, the fourth to RPC for USDC's contract (added
after the comparison of 2026-11-30). Its `:` matching repeats ten lines of
`apps/mcp-local/src/listing.ts`, because the Lambda's code is not bundled.

The price rule follows the CLI: the listing's amount must be at least the 402's, since the CLI
refuses a 402 above its listing (`price_raised`) and lets a lower one pass.

Known false alarm: Horizon or RPC down for 15 minutes reads as "cannot confirm the account" or
"the contract". The log says which (`horizon: status …`, `contract: …`), and with Horizon down
payments still work. Accepted: rare, and a check that skips their failures would also skip the
reset.

## Part 3: the testnet reset

| Approach | Verdict |
| --- | --- |
| A script run by hand per `payTo`, secret on stdin from Secrets Manager: Friendbot if the account is gone, `changeTrust` if the trustline is; plus a runbook section | **Chosen**: idempotent, no secret on disk or in argv, and the alarm above is what calls for it |
| The same with `stellar-cli` in bash, as `deploy-contract.sh` | Needs the CLI and an identity file holding the seller's key on the operator's disk |
| Recovery by a Lambda that holds both keys | Unattended, but two more secrets with a role around them for something that happens a few times a year |
| Leave it to the sellers' repos | The alarm lands in our channel and the reader's promise is ours; the accounts are plain testnet keys |

The script is Node (`@stellar/stellar-sdk`, already in the workspace), testnet only, and refuses a
secret whose address is not the one named on the command line. The listings need no recovery: the
catalog's database does not reset.

## Part 4: the Claude Desktop run

Run by akot on 2026-11-30 (`4375e25e…db71d`, recorded in the README), step by step from
`notes/claude-desktop-run.md`. Anthropic ships an official Linux beta through its apt repository
(Ubuntu 22.04+), so no community build is needed.

## Not doing

- No retry or self-healing in the probe: the next run is the retry.
- No flapping alarm and no per-seller alarm until one is missed in practice.
- No check of search ranking: the probe reads the list endpoint by `payTo`; ranking has 0135.
