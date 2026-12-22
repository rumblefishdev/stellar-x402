import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

const REPO = join(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(join(REPO, path), "utf8");
const TESTNETS = read(".github/workflows/deploy-production.yml");
const MAINNETS = read(".github/workflows/deploy-pubnet.yml");
const ROUTERS = read(".github/workflows/deploy-router-production.yml");
// main keeps stubs of the deploy workflows (portal.test.ts); these are the real ones' tests.
const STUBS = [TESTNETS, MAINNETS, ROUTERS].some((w) =>
  w.includes("Run this from deploy/production"),
);

const A = `sha256:${"a".repeat(64)}`;
const B = `sha256:${"b".repeat(64)}`;

/** A step's script, as written in the workflow. */
const script = (workflow: string, step: string) =>
  workflow.split(`- name: ${step}\n`)[1]!.match(/^ +run: \|\n((?: {10}.*\n)+)/m)![1]!;

/** Runs a script as GitHub does, with `gh` a shell script's body. */
function run(body: string, env: Record<string, string>, gh: string) {
  const dir = mkdtempSync(join(tmpdir(), "x402-testnet-payment-"));
  writeFileSync(join(dir, "gh"), `#!/bin/sh\n${gh}\n`);
  chmodSync(join(dir, "gh"), 0o755);
  const result = spawnSync("bash", ["-e", "-c", body], {
    encoding: "utf8",
    env: { PATH: `${dir}:${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", ...env },
  });
  return { status: result.status, text: result.stdout };
}

/** A `gh` that answers from each deployment's statuses. */
function ghWith(deployments: [id: number, descriptions: string[]][]) {
  const statuses = deployments.map(
    ([id, descriptions]) =>
      `*/${id}/statuses*) body='${JSON.stringify(descriptions.map((description) => ({ description })))}' ;;`,
  );
  const ids = JSON.stringify(deployments.map(([id]) => ({ id })));
  return `case "$*" in
${statuses.join("\n")}
*environment=production'&'*) body='${ids}' ;;
*) echo "unexpected: $*" >&2; exit 1 ;;
esac
for filter; do :; done
printf '%s' "$body" | jq -r "$filter"`;
}

describe.skipIf(STUBS)("the testnet payment after a deploy", () => {
  test.each([
    ["the facilitator's", TESTNETS],
    ["the router's", ROUTERS],
  ])(
    "%s runs a test that exists: with no match vitest skips them all and passes",
    (_, workflow) => {
      const name = workflow.match(/test:testnet payments\.e2e -t "(.*)"\n/)?.[1];
      expect(name).toBeDefined();
      expect(read("e2e/test/payments.e2e.test.ts")).toContain(`it("${name}`);
    },
  );

  test.each([
    ["the facilitator's", TESTNETS],
    ["the router's", ROUTERS],
  ])("%s takes its API key from the environment only deploy/production can use", (_, workflow) => {
    const job = workflow.split("\n  payment:\n")[1];
    expect(job).toContain("    environment: testnet-payment\n");
    expect(job).toContain("E2E_API_KEY: ${{ secrets.E2E_API_KEY }}\n");
  });

  test("pays only through the commit this run built, as the image reports it", () => {
    expect(TESTNETS).toContain("build-args: GIT_COMMIT=${{ github.sha }}\n");
    expect(TESTNETS).toContain("E2E_COMMIT: ${{ github.sha }}\n");
    expect(read("e2e/test/payments.e2e.test.ts")).toContain("toBe(process.env.E2E_COMMIT)");
  });

  test("marks the digest on this commit's deployment", () => {
    const out = mkdtempSync(join(tmpdir(), "x402-testnet-payment-"));
    const calls = join(out, "calls");
    const env = { DIGEST: A, GITHUB_SHA: "abc", GITHUB_STEP_SUMMARY: join(out, "summary") };
    const mark = script(TESTNETS, "Mark the digest as paid");
    expect(run(mark, env, `echo "$*" >> "${calls}"; echo 7`).status).toBe(0);
    expect(readFileSync(calls, "utf8").trim().split("\n")).toEqual([
      "api repos/o/r/deployments?environment=production&sha=abc&per_page=1 --jq .[0].id",
      `api repos/o/r/deployments/7/statuses -f state=success -f description=${A} paid on testnet`,
    ]);
  });

  test("the router's runs after every successful deploy, a rollback's too, and marks no digest", () => {
    const job = ROUTERS.split("\n  payment:\n")[1];
    // A rollback skips the image job, and without this condition the skip reaches the payment.
    expect(job).toContain("if: ${{ !cancelled() && needs.deploy.result == 'success' }}\n");
    expect(job).not.toContain("deployments: write");
    // A router deploy doesn't change which commit the facilitator runs.
    expect(job).not.toContain("E2E_COMMIT");
  });
});

describe.skipIf(STUBS)("mainnet's deploy", () => {
  const check = STUBS ? "" : script(MAINNETS, "Refuse a digest no testnet payment settled through");
  const deployments: [number, string[]][] = [
    [2, [A]],
    [1, [`${B} paid on testnet`, B]],
  ];

  test("takes a digest a testnet payment settled through, also an older one", () => {
    expect(run(check, { DIGEST: B }, ghWith(deployments)).status).toBe(0);
  });

  test("refuses one that was deployed on testnet and not paid through", () => {
    const { status, text } = run(check, { DIGEST: A }, ghWith(deployments));
    expect(status).toBe(1);
    expect(text).toContain(`no testnet payment settled through ${A}`);
  });
});
