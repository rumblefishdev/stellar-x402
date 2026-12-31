// The monitoring VM's rules against the alarm rows they come from (lore 0139 step 6).
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { byName } from "@stellar-x402/metrics-catalog";
import { expect, test } from "vitest";
import { INFRA_ROOT } from "../src/lib/names.js";
import { buildRules, ruleFile } from "../src/lib/rules.js";
import { allOn, everyRow, production, synth } from "./fixtures.js";

const checksOf = (c = allOn()) => {
  const { rules, skipped } = buildRules(c);
  const branches = rules.flatMap((r) =>
    [...r.expr.matchAll(/"check", "([a-z0-9-]+)"/g)].map((m) => m[1]!),
  );
  return {
    rules,
    skipped,
    made: new Set([...rules.flatMap((r) => r.labels.check ?? []), ...branches]),
  };
};

test("the committed rule file is what `make rules` writes", () => {
  const committed = readFileSync(
    join(INFRA_ROOT, "../deploy/metrics/rules/x402-production.yml"),
    "utf8",
  );
  expect(committed).toBe(ruleFile(production()));
});

test("every CloudWatch alarm makes a rule or says why not", () => {
  const { made, skipped } = checksOf();
  const why = new Set(skipped.map((s) => s.check));
  const rows = everyRow(allOn()).stack.alarms.records.map((r) =>
    r.alarmName.replace(/^x402-production-/, "").replace(/-(testnet|pubnet)(?=-|$)/, ""),
  );
  expect(rows.length).toBeGreaterThan(40);
  expect(rows.filter((row) => !made.has(row) && !why.has(row))).toEqual([]);
});

test("CloudWatch keeps exactly the rows that make no rule and stay, so no check is both (0139)", () => {
  // Karol's point 1 on #211: the split lives in rules.ts alone, and the switch turns off exactly
  // what moved.
  const { made, skipped } = checksOf();
  const stays = new Set(skipped.filter((s) => s.to === "cloudwatch").map((s) => s.check));
  const kept = synth(allOn()).x.alarms.alarms.records.map((r) =>
    r.alarmName.replace(/^x402-production-/, "").replace(/-(testnet|pubnet)(?=-|$)/, ""),
  );
  expect(new Set(kept)).toEqual(stays);
  expect(kept.filter((check) => made.has(check))).toEqual([]);
});

test("a row a server rule replaces names a rule that is made (0139)", () => {
  // Oskar's review of #242: the CloudWatch row is gone after the switch, so a dropped or misspelt
  // replacement would leave its check with nothing.
  const { rules, skipped } = checksOf();
  const replaced = skipped.filter((s) => s.to === "replaced");
  expect(replaced.map((s) => s.why).sort()).toEqual([
    "x402-facilitator-silent",
    "x402-gauge-stale",
    "x402-textfile-stale",
  ]);
  for (const s of replaced) expect(rules.map((r) => r.alert)).toContain(s.why);
});

test("every check a rule sends has its runbook section in docs/monitoring.md (0139)", () => {
  // Each description ends "Runbook: docs/monitoring.md, <check>" (Oskar's review of #242). The
  // groups on in production: a group's sections come with the change that turns it on (0026 for
  // backups and snapshots, 0089 for channelHeld), and this fails until they do.
  const doc = readFileSync(join(INFRA_ROOT, "../docs/monitoring.md"), "utf8");
  const sections = new Set([...doc.matchAll(/^### ([a-z0-9-]+)$/gm)].map((m) => m[1]!));
  const named = buildRules(production()).rules.flatMap((r) => [
    ...r.annotations.description.matchAll(/Runbook: docs\/monitoring\.md, ([a-z0-9-]+)\./g),
  ]);
  expect(named.length).toBeGreaterThan(30);
  expect([...new Set(named.map((m) => m[1]!))].filter((c) => !sections.has(c))).toEqual([]);
});

test("pubnet adds alert instances, not rules", () => {
  const one = { ...allOn(), networks: ["stellar:testnet" as const] };
  const two = buildRules(allOn()).rules;
  expect(two.map((r) => r.alert)).toEqual(buildRules(one).rules.map((r) => r.alert));
  // Only an absent() names a network: it can't tell one network's from another's otherwise.
  for (const r of two)
    for (const m of r.expr.matchAll(/network="[^"]+"/g))
      expect(r.expr.slice(0, m.index)).toMatch(/absent\([a-z_]+\{[^}]*$/);
  // A text takes the network from the alert, in units and paths too.
  for (const r of two) expect(r.annotations.description).not.toMatch(/testnet|pubnet/);
});

test("facilitator-silent expects every network we serve", () => {
  const silent = buildRules(allOn()).rules.find((r) => r.alert === "x402-facilitator-silent")!;
  expect(silent.expr).toBe(
    ["stellar:testnet", "stellar:pubnet"]
      .map((n) => `absent(facilitator_started_timestamp_seconds{project="x402",network="${n}"})`)
      .join(" or "),
  );
});

const HOST_PROBE = readFileSync(join(INFRA_ROOT, "../deploy/libexec/x402-host-probe"), "utf8");

/** The series collection labels with `network`: the facilitator's, and what the probe has per network. */
function perNetwork(metric: string): boolean {
  if (metric === "facilitator_started_timestamp_seconds") return true;
  const loop = HOST_PROBE.match(/^for network in \$X402_NETWORKS; do\n([^]*?)^done$/m)![1]!;
  const probed = [
    ...[...loop.matchAll(/^ +emit (\w+)/gm)].map((m) => m[1]),
    ...[...HOST_PROBE.matchAll(/'(\w+)\{network=/g)].map((m) => m[1]),
  ];
  const name = metric.replace(/_last_read_timestamp_seconds$/, "");
  return probed.includes(metric) || byName(name)?.namespace === "x402-facilitator";
}

/** The calls open around position `at` of an expression: `["label_replace", "sum by (network)"]`. */
function callsAround(expr: string, at: number): string[] {
  const open: string[] = [];
  for (let i = 0; i < at; i++) {
    if (expr[i] === "(") open.push(expr.slice(0, i).match(/(\w+ by \([^()]*\)|\w*) ?$/)![1]!);
    if (expr[i] === ")") open.pop();
  }
  return open;
}

test("no rule reads two networks as one, so a healthy one can't hide the other (0171)", () => {
  // Holds before mainnet joins the lists below: a sum, a maximum or a join over both networks, or an
  // absence of either, is quiet while one of them is healthy.
  const read = new Set<string>();
  for (const r of buildRules(allOn()).rules)
    for (const m of r.expr.matchAll(/\b([a-z_]+)\{[^}]*\}/g)) {
      if (!perNetwork(m[1]!)) continue;
      read.add(m[1]!);
      const where = `${r.alert}: ${m[1]}`;
      for (const call of callsAround(r.expr, m.index)) {
        if (/^(sum|min|max)\b/.test(call)) expect(call, where).toMatch(/ by \(network\b/);
        if (/^absent/.test(call)) expect(m[0], where).toContain('network="');
      }
      expect(r.expr, where).not.toContain(" on() ");
    }
  for (const metric of ["search_model_up", "wal_push_age_seconds", "watchdog_restarts_total"])
    expect(read).toContain(metric);
});

test("the host probe, the agent's scrape and the rules know the same networks (0171)", () => {
  // One that joins a single list is half watched: scraped with no rule that expects it, or expected
  // with no probe to see its backups.
  const probed = HOST_PROBE.match(/X402_NETWORKS:=([a-z ]+)\}/)![1]!.split(" ");
  const scrape = readFileSync(join(INFRA_ROOT, "../deploy/metrics/prometheus.yml"), "utf8");
  const scraped = [
    ...scrape.matchAll(/- targets: \[facilitator-.*\]\n +labels: \{ network: "(.+)" \}/g),
  ].map((m) => m[1]);
  // Every facilitator's target sets the label, or its series would join another network's.
  expect(scraped).toHaveLength([...scrape.matchAll(/^ +- targets: .*facilitator-/gm)].length);
  const { networks } = production();
  expect(probed.map((n) => `stellar:${n}`).sort()).toEqual([...networks].sort());
  expect(scraped.sort()).toEqual([...networks].sort());
});

test("every Event row is a branch of one rule, and the rule sets no check of its own", () => {
  const { rules } = checksOf();
  const events = rules.filter((r) => r.labels.shape === "event");
  // The second is a server rule of its own: a gauge that turned to 1, which no Event row reads.
  expect(events.map((r) => r.alert)).toEqual(["x402-event", "x402-reboot-required"]);
  expect(events[0]!.labels.check).toBeUndefined();
  for (const check of ["http-500", "store-outage", "breaker-opened-pay-to", "facilitator-failed"])
    expect(events[0]!.expr).toContain(`"check", "${check}"`);
  expect(events[0]!.annotations.description).toContain('eq $labels.check "http-500"');
});

test("an Event also fires on a facilitator counter above 0 in a process started in its window", () => {
  // Karol's point 4 on #211; event-restart-and-pool-health.test.yml shows when.
  const expr = checksOf().rules.find((r) => r.alert === "x402-event")!.expr;
  const branch = (check: string) =>
    expr.split("label_replace(label_replace(").find((b) => b.includes(`"check", "${check}"`))!;
  for (const check of ["history-gone", "signer-failures", "http-500"])
    expect(branch(check), check).toContain("facilitator_started_timestamp_seconds");
  // The host probe's counters keep their totals across restarts, and a count since the start
  // isn't pool-health's 5 in one period.
  for (const check of ["watchdog-restart", "facilitator-failed", "pool-health"])
    expect(branch(check), check).not.toContain("facilitator_started_timestamp_seconds");
});

test("no rule says CloudWatch's no-data behaviour or names its silences", () => {
  // A rule resolves once its series goes stale (Karol's point 2 on #211), and probe-silent and
  // telemetry-silent are textfile-stale and server-silent here.
  for (const r of buildRules(allOn()).rules)
    for (const cw of ["Keeps its state", "probe-silent", "telemetry-silent"])
      expect(r.annotations.description, r.alert).not.toContain(cw);
});

test("the checks that would page on mainnet are critical, every other one a warning", () => {
  const severity = new Map<string, string>();
  for (const r of buildRules(allOn()).rules) {
    if (r.labels.check) severity.set(r.labels.check, r.labels.severity ?? "none");
    for (const m of r.expr.matchAll(
      /label_replace\(label_replace\(.*?, "check", "([a-z0-9-]+)", "", ""\), "severity", "([a-z]+)", "", ""\)/g,
    ))
      severity.set(m[1]!, m[2]!);
  }
  // 0139 decision 1: ADR 0011's money alerts, then 0138's D1 and D2 defaults.
  const critical = [
    "pending",
    "breaker-opened-payer",
    "breaker-opened-pay-to",
    "breaker-opened-asset",
    "budget-nearing",
    "sweeps-stopped",
    "landed-after-expired",
    "commit-unmatched",
    "facilitator-silent",
    "gauge-stale",
  ];
  expect(
    [...severity]
      .filter(([, s]) => s === "critical")
      .map(([c]) => c)
      .sort(),
  ).toEqual([...critical].sort());
  expect([...severity.values()].every((s) => s === "critical" || s === "warning")).toBe(true);
  // The Event rule sets neither: its label would override every branch's.
  const event = buildRules(allOn()).rules.find((r) => r.alert === "x402-event")!;
  expect(event.labels.severity).toBeUndefined();
  // Every branch that sets `check` sets `severity` too (Karol's re-review of #211): a branch that
  // lost it would match neither the regex above nor be counted here.
  const branches = [...event.expr.matchAll(/"check", "([a-z0-9-]+)"/g)].map((m) => m[1]!);
  expect(branches.length).toBeGreaterThan(0);
  expect([...event.expr.matchAll(/"severity", "/g)]).toHaveLength(branches.length);
  expect(branches.filter((c) => !severity.has(c))).toEqual([]);
});

test("every selector is x402's, and so is every alert", () => {
  for (const r of buildRules(allOn()).rules) {
    for (const m of r.expr.matchAll(/\b([a-z_]+)\{([^}]*)\}/g))
      expect(m[2], `${r.alert}: ${m[1]}`).toContain('project="x402"');
    // An aggregation drops the series' label, so the rule sets it for the VM's routes.
    expect(r.labels.project, r.alert).toBe("x402");
  }
});
