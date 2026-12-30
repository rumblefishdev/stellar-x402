// CI tests the Postgres, the OpenBao and the metrics agent's Prometheus that the server runs (task
// 0215). Dependabot raises only the compose file, so its pull request stays red until someone raises
// ci.yml too: green would mean that the old version was tested.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const image = (file: string, name: string) =>
  readFileSync(join(REPO, file), "utf8").match(
    new RegExp(`^ *image: (${name}:.*@sha256:[0-9a-f]{64})$`, "m"),
  )?.[1];

test.each([
  ["pgvector/pgvector", "deploy/testnet/compose.yaml"],
  ["openbao/openbao", "deploy/openbao/compose.yaml"],
])("CI tests on the %s image that %s runs", (name, compose) => {
  expect(image(compose, name)).toBeDefined();
  expect(image(".github/workflows/ci.yml", name)).toBe(image(compose, name));
});

// Only the step that checks the agent's config: the steps that check the rules follow the monitoring
// VM's version.
test("CI checks the metrics agent's config with the Prometheus that reads it", () => {
  const agents = image("deploy/metrics/compose.yaml", "prom/prometheus");
  expect(agents).toBeDefined();
  const ci = readFileSync(join(REPO, ".github/workflows/ci.yml"), "utf8");
  expect(ci).toMatch(new RegExp(`^ *${agents}\\n *check config `, "m"));
});
