---
title: "AC 1: what x402's CloudWatch costs after the switch"
type: research
status: developing
spawns: []
tags: [monitoring, cloudwatch, cost, measurement]
links:
  - ../../../archive/0138_RESEARCH_monitoring-cost-and-grafana-decision/notes/R-cloudwatch-cost-measurement.md
history:
  - date: "2026-12-03"
    status: developing
    who: stkrolikiewicz
    note: "Invoice from Cost Explorer (2026-11-19 to 2026-12-02) and inventory from the CloudWatch API, both read on 2026-12-03"
---

# AC 1: what x402's CloudWatch costs after the switch

The same method as 0138's [R-cloudwatch-cost-measurement](../../../archive/0138_RESEARCH_monitoring-cost-and-grafana-decision/notes/R-cloudwatch-cost-measurement.md):
CloudWatch metrics and alarms take no cost-allocation tags, so the account's invoice cannot be
split by project. x402's figure is its inventory times the invoice's rates. The invoice only
checks that the inventory is stable.

## x402's inventory, 2026-12-03

From `list-metrics --recently-active PT3H` and `describe-alarms` in eu-central-1.

| What                 | Count                                                       | Rate          | A month   |
| -------------------- | ----------------------------------------------------------- | ------------- | --------- |
| Custom metrics       | 20 (`x402-host` 11, `x402-watch` 9–10, `x402-facilitator` 0) | $0.30         | $6.00     |
| Alarms               | 22, standard resolution, no composite                       | $0.10/metric  | $2.30     |
| **Total**            |                                                             |               | **~$8.30** |

- `x402-facilitator` has no active metric: the facilitator stopped writing EMF at the switch.
  `list-metrics` still lists 13 of its metrics; they are not billed.
- Two alarms are metric math: `telemetry-silent` reads 2 metrics, `watch-no-invocations` 1, so
  22 alarms bill as 23 alarm-metrics.
- 0138 measured ~$21.1 on 2026-11-12 (54 metrics, 49 alarms).
- The account's free tier (10 metrics, 10 alarms) is not taken off, as in 0138.

**AC 1 is not met yet: ~$8.30 against $8.**

## The account's invoice

Cost Explorer, service CloudWatch, account 750702271865, a day:

| Days            | Metrics | Alarms | API requests | Logs  | Dashboards |
| --------------- | ------- | ------ | ------------ | ----- | ---------- |
| 19–24.11        | ~$1.26  | ~$0.58 | $0           | ~$0.15 | $0.10     |
| 26–30.11        | ~$1.18  | ~$0.47 | ~$0.42       | ~$0.12 | $0.10     |

- 26–30.11 are flat, so the inventory above held for the measured days.
- The API line is `PutMetricData` at a steady ~41,500 calls a day for the whole account. It
  started costing on 2026-11-25 because the month's 1M free requests ran out, not because calls
  grew. x402's share of it is not known: the calls are not split by caller here.
- 1–2.12 show $0 for metrics and alarms (estimated): December had not been posted yet. The full
  week from 26.11 will be on the invoice a day or two later; the flat November days are not
  expected to change the figure.

## What would bring it under $8

- The probe's duplicate EMF metrics (cleanup due before 2026-12-26, ADR 0011): each metric that
  goes is $0.30, provided no `x402-watch` alarm reads it.
- `emf-parsing`, `emf-validation` and `log-volume-metrics` watch the facilitator's EMF, which is
  gone since the switch: about $0.30.
