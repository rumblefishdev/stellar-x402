import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const REPO = join(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(join(REPO, path), "utf8");
const TESTNETS = read(".github/workflows/deploy-production.yml");
const MAINNETS = read(".github/workflows/deploy-pubnet.yml");
// main keeps stubs of the deploy workflows (portal.test.ts); these are the real ones' tests.
const STUBS = [TESTNETS, MAINNETS].some((w) => w.includes("Run this from deploy/production"));

const A = `sha256:${"a".repeat(64)}`;
const B = `sha256:${"b".repeat(64)}`;

/** A step's script, as written in the workflow. */
const script = (workflow: string, step: string) =>
  workflow.split(`- name: ${step}\n`)[1]!.match(/^ +run: \|\n((?: {10}.*\n)+)/m)![1]!;

/** Runs a script as GitHub does, with a `gh` that answers from each deployment's statuses. */
function run(body: string, digest: string, deployments: [id: number, descriptions: string[]][]) {
  const dir = mkdtempSync(join(tmpdir(), "x402-testnet-payment-"));
  const statuses = deployments.map(
    ([id, descriptions]) =>
      `*/${id}/statuses*) body='${JSON.stringify(descriptions.map((description) => ({ description })))}' ;;`,
  );
  const ids = JSON.stringify(deployments.map(([id]) => ({ id })));
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh
case "$*" in
${statuses.join("\n")}
*environment=production'&'*) body='${ids}' ;;
*) echo "unexpected: $*" >&2; exit 1 ;;
esac
for filter; do :; done
printf '%s' "$body" | jq -r "$filter"
`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  const output = join(dir, "output");
  writeFileSync(output, "");
  const result = spawnSync("bash", ["-e", "-c", body], {
    encoding: "utf8",
    env: {
      PATH: `${dir}:${process.env.PATH}`,
      DIGEST: digest,
      GITHUB_REPOSITORY: "o/r",
      GITHUB_OUTPUT: output,
    },
  });
  return { status: result.status, text: result.stdout, output: readFileSync(output, "utf8") };
}

describe.skipIf(STUBS)("the testnet payment after a deploy", () => {
  test("runs a test that exists: with no match vitest skips them all and passes", () => {
    const name = TESTNETS.match(/test:testnet payments\.e2e -t "(.*)"\n/)?.[1];
    expect(name).toBeDefined();
    expect(read("e2e/test/payments.e2e.test.ts")).toContain(`it("${name}`);
  });

  const check = STUBS ? "" : script(TESTNETS, "Check that testnet still runs this image");

  test("goes on for the image testnet's latest finished deploy recorded", () => {
    // The newest deployment still waits for its approval and has no digest.
    const { status, output } = run(check, A, [
      [3, [""]],
      [2, [A, ""]],
      [1, [B]],
    ]);
    expect(status).toBe(0);
    expect(output).toBe("deployment=2\n");
  });

  test("refuses once a newer image is deployed", () => {
    const { status, text } = run(check, A, [
      [2, [`${B} paid on testnet`, B]],
      [1, [A]],
    ]);
    expect(status).toBe(1);
    expect(text).toContain(`testnet's latest deploy is ${B}, not ${A}`);
  });
});

describe.skipIf(STUBS)("mainnet's deploy", () => {
  const check = STUBS ? "" : script(MAINNETS, "Refuse a digest no testnet payment settled through");
  const deployments: [number, string[]][] = [
    [2, [A]],
    [1, [`${B} paid on testnet`, B]],
  ];

  test("takes a digest a testnet payment settled through, also an older one", () => {
    expect(run(check, B, deployments).status).toBe(0);
  });

  test("refuses one that was deployed on testnet and not paid through", () => {
    const { status, text } = run(check, A, deployments);
    expect(status).toBe(1);
    expect(text).toContain(`no testnet payment settled through ${A}`);
  });

  test("looks for the mark the payment job writes", () => {
    const mark = "$DIGEST paid on testnet";
    expect(TESTNETS).toContain(`description="${mark}"`);
    expect(MAINNETS).toContain(`grep -Fxq "${mark}"`);
  });
});
