// The Grafana dashboards the monitoring VM loads from this repo at a pinned commit (lore 0139). A
// metric renamed in the catalog would leave a panel empty with nothing to say so.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { CATALOG } from "@stellar-x402/metrics-catalog";
import { expect, test } from "vitest";

const DIR = fileURLToPath(new URL("../metrics/dashboards", import.meta.url));
const dashboards = readdirSync(DIR).map((f) => ({
  file: f,
  json: JSON.parse(readFileSync(`${DIR}/${f}`, "utf8")) as {
    uid: string;
    panels: {
      title?: string;
      targets?: { expr: string; datasource: { uid: string } }[];
      fieldConfig?: { defaults: { thresholds?: { steps: unknown } } };
    }[];
    templating?: { list: { definition?: string }[] };
  },
}));
// Series that aren't the catalog's: node_exporter's, the agent's own, and the liveness series.
const OTHER = /^(node_|prometheus_remote_storage_|up$|facilitator_started_timestamp_seconds$)/;
const KNOWN = new Set<string>(CATALOG.map((m) => m.name));
// The server's own, with no network: OpenBao's snapshot holds both networks' keys.
const SERVER = new Set(["snapshot_age_seconds", "reboot_required"]);

test.each(dashboards)(
  "$file reads only series that exist, from the provisioned datasource",
  ({ json }) => {
    expect(json.uid).toMatch(/^x402-/);
    const targets = json.panels.flatMap((p) => p.targets ?? []);
    expect(targets.length).toBeGreaterThan(0);
    for (const t of targets) expect(t.datasource.uid).toBe("prometheus");
    // The panels' queries and the variables' (a variable's metric renamed empties its menu).
    const queries = [
      ...targets.map((t) => t.expr),
      ...(json.templating?.list ?? []).flatMap((v) => v.definition ?? []),
    ];
    for (const q of queries)
      for (const [, name] of q.matchAll(/([a-zA-Z_:][a-zA-Z0-9_:]*)\{/g))
        if (!OTHER.test(name!)) expect(KNOWN, `${name} in ${q}`).toContain(name);
  },
);

// The menu picks a network, or all: a panel that ignores it draws both networks as one.
test.each(dashboards)("$file reads each network's series through the network menu", ({ json }) => {
  const targets = json.panels.flatMap((p) => p.targets ?? []);
  for (const { expr } of targets)
    for (const [, name, labels] of expr.matchAll(/([a-zA-Z_:][a-zA-Z0-9_:]*)\{([^}]*)\}/g))
      if (KNOWN.has(name!) && !SERVER.has(name!))
        expect(labels, expr).toContain('network=~"$network"');
});

// After its one message, this light is all that says a reboot waits (x402-reboot-required).
test("the Reboot panel is red while a reboot waits, and green otherwise", () => {
  const facilitator = dashboards.find((d) => d.file === "x402-facilitator.json")!;
  const panel = facilitator.json.panels.find((p) => p.title === "Reboot")!;
  expect(panel.targets!.map((t) => t.expr)).toEqual([
    'max(reboot_required{project="x402",drill=""})',
  ]);
  expect(panel.fieldConfig!.defaults.thresholds!.steps).toEqual([
    { color: "green", value: null },
    { color: "red", value: 1 },
  ]);
});
