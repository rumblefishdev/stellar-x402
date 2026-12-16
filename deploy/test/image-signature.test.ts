// Who may build an image the server runs (task 0171): each deploy script, run under sh with a fake
// docker that refuses, asks cosign for the signature of the workflow that really builds its image,
// on the branch that workflow builds from, and the action that workflow builds with signs what it
// built. A workflow that is renamed, or builds from another branch, fails here instead of on the
// server.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { SERVER_DIR } from "./files.js";

const DEPLOY = fileURLToPath(new URL("..", import.meta.url));
const WORKFLOWS = join(DEPLOY, "../.github/workflows");
const ACTION = readFileSync(join(WORKFLOWS, "../actions/build-image/action.yml"), "utf8");
const VERIFY = readFileSync(join(DEPLOY, "libexec/x402-verify-image"), "utf8");
const workflows = readdirSync(WORKFLOWS).map((file) => ({
  file,
  text: readFileSync(join(WORKFLOWS, file), "utf8"),
}));
// main keeps stubs of the deploy workflows, which build nothing (portal.test.ts).
const STUBS = workflows.some((w) => w.text.includes("Run this from deploy/production"));

const DIGEST = `sha256:${"b".repeat(64)}`;
const APPS = [
  { app: "facilitator", env: "testnet", next: "digest.next", script: ["x402-deploy"] },
  { app: "facilitator", env: "pubnet", next: "digest.next", script: ["x402-deploy"] },
  {
    app: "router",
    env: SERVER_DIR,
    next: "router.digest.next",
    script: ["x402-app-deploy", "router"],
  },
  {
    app: "portal",
    env: SERVER_DIR,
    next: "portal.digest.next",
    script: ["x402-app-deploy", "portal"],
  },
];

/** The workflows that build and push this app's image. */
const buildersOf = (app: string) =>
  workflows.filter(
    (w) =>
      w.text.includes("uses: ./.github/actions/build-image\n") && w.text.includes(`app: ${app}\n`),
  );

const dir = mkdtempSync(join(tmpdir(), "x402-image-signature-"));
const fakes = join(dir, "bin");
const libexec = join(dir, "libexec");
const log = join(dir, "calls.log");
const fake = (name: string, body: string) => {
  writeFileSync(join(fakes, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(fakes, name), 0o755);
};
beforeAll(() => {
  mkdirSync(fakes);
  // One argument a line; cosign's exit code for an image without a signature.
  fake("docker", `printf '%s\\n' "$@" >> "$FAKE_LOG"; exit 10`);
  // The facilitator's deploy decrypts the database's URL first; the rest of libexec is real.
  cpSync(join(DEPLOY, "libexec"), libexec, { recursive: true });
  writeFileSync(join(libexec, "x402-creds"), "#!/bin/sh\n");
});
beforeEach(() => rmSync(log, { force: true }));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const sh = (script: string, args: string[]) =>
  spawnSync("sh", [join(libexec, script), ...args], {
    encoding: "utf8",
    env: {
      PATH: `${fakes}:${process.env["PATH"]}`,
      X402_SRV: join(dir, "srv"),
      X402_RUN: join(dir, "run"),
      X402_LIBEXEC: libexec,
      FAKE_LOG: log,
    },
  });
const dockerArgs = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);

describe.each(APPS)("$app's image, deployed to $env", ({ app, env, next, script }) => {
  test.skipIf(STUBS)("must carry the signature of the one workflow that builds it", () => {
    const builders = buildersOf(app);
    expect(builders).toHaveLength(1);
    const { file, text } = builders[0]!;
    const ref = text.match(/github\.ref == '(refs\/heads\/[^']+)' && !inputs\.digest/)?.[1];
    expect(ref).toBeDefined();

    mkdirSync(join(dir, "srv", env), { recursive: true });
    mkdirSync(join(dir, "run", env), { recursive: true });
    writeFileSync(join(dir, "srv", env, next), `${DIGEST}\n`);
    const r = sh(script[0]!, [...script.slice(1), env]);
    expect(r.status, r.stderr).toBe(1);
    const args = dockerArgs();
    expect(args[args.indexOf("--certificate-identity") + 1]).toBe(
      `https://github.com/rumblefishdev/stellar-x402/.github/workflows/${file}@${ref}`,
    );
    expect(args[args.indexOf("--certificate-oidc-issuer") + 1]).toBe(
      "https://token.actions.githubusercontent.com",
    );
    expect(args.at(-1)).toBe(`ghcr.io/rumblefishdev/x402-${app}@${DIGEST}`);
  });
});

describe.skipIf(STUBS).each(["facilitator", "router", "portal"])("%s's workflow", (app) => {
  const text = buildersOf(app)[0]?.text ?? "";
  const job = text.match(/^ {2}image:\n((?: {4}.*\n|\n)+)/m)?.[1] ?? "";

  test("builds and signs in its own job, which fails with the signing", () => {
    expect(job).toContain("uses: ./.github/actions/build-image\n");
    expect(job).toContain("digest: ${{ steps.build.outputs.digest }}\n");
    expect(job).not.toContain("continue-on-error");
  });

  test("can't be called from another workflow, which would sign with this one's name", () => {
    expect(text).not.toBe("");
    expect(text).not.toContain("workflow_call");
  });

  test("gives only that job the token a signature needs", () => {
    expect(job).toContain("      id-token: write\n");
    expect(text.match(/id-token: write/g)).toHaveLength(1);
  });
});

describe("the action that builds and signs", () => {
  test.skipIf(STUBS)("is the only way a deploy workflow pushes an image", () => {
    const pushers = workflows.filter((w) => /build-push-action|docker push/.test(w.text));
    // pgBackRest's image, which deploys nothing.
    expect(pushers.map((w) => w.file)).toEqual(["pgbackrest-image.yml"]);
  });

  const image = "ghcr.io/rumblefishdev/x402-${{ inputs.app }}";

  test("builds the app's image from its own Dockerfile", () => {
    expect(ACTION).toContain("file: apps/${{ inputs.app }}/Dockerfile\n");
    expect(ACTION).toContain(`tags: ${image}:\${{ github.sha }}\n`);
    expect(ACTION).toContain("push: true\n");
  });

  test("signs the digest its own build returned, or fails", () => {
    const signing = ACTION.slice(ACTION.indexOf("uses: docker/build-push-action@"));
    expect(signing).toMatch(/uses: sigstore\/cosign-installer@[0-9a-f]{40} # v/);
    expect(signing).toContain(`IMAGE: ${image}@\${{ steps.build.outputs.digest }}\n`);
    expect(signing).toContain('run: cosign sign --yes "$IMAGE"\n');
    expect(ACTION).not.toContain("continue-on-error");
  });

  test("signs with the cosign version the server checks with", () => {
    const signer = ACTION.match(/cosign-release: (v\S+)\n/)?.[1];
    expect(signer).toBeDefined();
    expect(VERIFY).toContain(`/cosign:${signer}@sha256:`);
  });
});

describe("x402-verify-image", () => {
  test("a check that doesn't end is a refusal", () => {
    // What `timeout` answers once the time is up.
    fake("timeout", "exit 124");
    const r = sh("x402-verify-image", [`ghcr.io/rumblefishdev/x402-router@${DIGEST}`, "any.yml"]);
    rmSync(join(fakes, "timeout"));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("refused ghcr.io/rumblefishdev/x402-router@");
    expect(dockerArgs()).toEqual([]);
  });

  test("a check that takes its whole time leaves the router's deploy its restarts", () => {
    const unit = readFileSync(join(DEPLOY, "systemd/x402-router-deploy@.service"), "utf8");
    const cap = Number(unit.match(/^TimeoutStartSec=(\d+)min$/m)?.[1]) * 60;
    const check =
      Number(VERIFY.match(/^limit=(\d+)$/m)?.[1]) + Number(VERIFY.match(/--kill-after=(\d+)/)?.[1]);
    // The old router's settles (125 s), the 60 s wait, and as long again to go back.
    expect(check + 2 * (125 + 60)).toBeLessThan(cap);
  });
});
