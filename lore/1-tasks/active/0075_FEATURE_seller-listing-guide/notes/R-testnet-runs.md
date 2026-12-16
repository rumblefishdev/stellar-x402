---
title: "Testnet runs of the seller guide"
type: research
status: developing
spawns: []
tags: [testnet, bazaar]
links: []
history:
  - date: 2026-12-16
    status: developing
    who: bstruzyk
    note: "Moved out of the task's README when the task became a directory (review of PR #392)."
---

# Testnet runs of the seller guide

## Self-payment (criterion 3)

`examples/http-api/test/live/self-payment.ts`: pays a route not yet listed once from its own
`payTo`, reads the catalog for 90 s, and, when it wasn't listed, pays once more from a second
account after the route's minute. Writes `results/self-payment-testnet.json` beside it
(`self-payment.json` until the review of PR #392).

Run 2026-12-16 08:54 UTC, on `https://played-dam-its-distributor.trycloudflare.com/weather`, `payTo`
`GBRV7T3JQKRPYXW43VXZE636YNSBWKADJ2UBX7VMBZDPCMT5QEPXRMN5`, 0.001 USDC: settled in
`f4e49b3fdd910379a8cdc8ba99a66572330d986b1953366d604551f5f153bd98` (ledger 6277526, sent and paid
for by the facilitator's channel account `GBIR3BDR…`); Horizon's effects debit and credit `payTo`
the same 0.001 USDC, so its balance didn't move; listed at 08:54:45, a second after the transaction.
The recorded `listed_after_ms` (188) counts from after the script's Horizon reads, not from the
payment; since PR #392's review the script counts from the payment. The second account wasn't
needed. The guide now has the seller pay itself.

## Timed run (criteria 1 and 4)

The seller part followed from the start, on testnet, with the clock running. Who runs it and how
well they know the project is written down with the result. Until 2026-12-16 the criterion asked
for a developer new to the project; it now asks for a developer (README, Design Decisions, 4).

Rules: start from a clean folder and no testnet account; read only `seller.md` and what it
links; note each step's time and every place it stopped or misled. The clock stops when
`GET /discovery/resources?payTo=` lists the route.

Run 2026-12-16 by bstruzyk, who knows the project and wrote the guide. The criterion then asked for
someone new to the project, and the owner took this run for it (Design Decisions, 3). Wall time from
"start" to the runner reporting the route listed, the guide's fixes and the runner's questions
included (the clock was marked paused 25 s in, but the work went on). Each step ends when the runner
reported it in the session; the catalog listed the route at 09:54:45 CET, 18:13 in.

| Step                                                     | Minutes | Stopped or misled by                                                                                                |
| -------------------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------- |
| What you need and 1. `payTo` can be paid (09:36:32–)     | 9:14    | no key generation before Friendbot; `curl -sf` hid its 400; no `stellar` CLI and no key named `seller` (both fixed) |
| 2. Route with the `bazaar` extension (clone, build, run) | 3:21    | code shown with no word on running the example (fixed)                                                              |
| 3. Unpaid `402` checked through the tunnel               | 2:35    |                                                                                                                     |
| 4. One payment from `payTo` to itself (faucet, script)   | 3:19    |                                                                                                                     |
| 5. Route found in the Bazaar (–09:56:35)                 | 1:34    |                                                                                                                     |
| **Total**                                                | 20:03   | under the hour                                                                                                      |

The runner had a fresh clone of the branch, the example behind `cloudflared`, and the self-payment
script in step 4 (`results/self-payment-testnet.json`), not the guide's `pay.ts`. The guide's steps
2–5 grew after the run (c0d1c7e7) and again in the review of PR #392, so this run doesn't show that
the guide as it stands works: criteria 1 and 4 stay open (README).
