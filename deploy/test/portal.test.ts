// The portal backend's deploy path (task 0106 decision 5): its compose file, units, scripts,
// playbook entries and workflow against each other, and the real x402-app-deploy and
// deploy-app.sh run under sh with fakes first on PATH (docker, systemctl, sudo, sleep). What
// the path promises: the portal's key and deploy never reach the facilitator, a start that
// doesn't answer /health ends on the last good image, and a first deploy that fails leaves
// nothing a reboot would start.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { SERVER_DIR, TESTNET_DIR } from "./files.js";

const DEPLOY = fileURLToPath(new URL("..", import.meta.url));
const REPO = join(DEPLOY, "..");
const read = (path: string) => readFileSync(join(DEPLOY, path), "utf8");
const settings = (text: string, key: string) =>
  [...text.matchAll(new RegExp(`^${key}=(.*)$`, "gm"))].map((m) => m[1]!.trim());

const COMPOSE = read(`${SERVER_DIR}/portal.compose.yaml`);
const UNIT = read("systemd/x402-portal@.service");
const DEPLOY_UNIT = read("systemd/x402-portal-deploy@.service");
const SCRIPT = read("libexec/x402-app-deploy");
const WRAPPER = read("libexec/x402-app-compose");
const PLAYBOOK = read("ansible/playbook.yaml");
const workflow = (file: string) => readFileSync(join(REPO, ".github/workflows", file), "utf8");
const WORKFLOW = workflow("deploy-portal-production.yml");
const FACILITATOR_WORKFLOW = workflow("deploy-production.yml");
// main keeps a stub of each deploy workflow (#126; docs/runbook.md, the portal's setup, step 9):
// Run workflow finds it there, and a run from main fails with this message. The tests of a real
// workflow's content skip on a stub; the stub's own tests check what main needs of it.
const STUB_MESSAGE = "Run this from deploy/production";
const isStub = (text: string) => text.includes(STUB_MESSAGE);
const STUBS = isStub(WORKFLOW) || isStub(FACILITATOR_WORKFLOW);
const IMAGE = "ghcr.io/rumblefishdev/x402-portal";

describe("the portal's compose project", () => {
  const facilitators = read("testnet/compose.yaml");
  const name = (text: string) => text.match(/^name: (.*)$/m)?.[1];

  test("is its own project, on the tunnel's network to it and the registry's, neither with a route out", () => {
    expect(name(COMPOSE)).toBe(`x402-portal-${SERVER_DIR}`);
    expect(name(COMPOSE)).not.toBe(name(facilitators));
    expect(COMPOSE).toContain("    networks:\n      - portal\n      - db\n");
    expect(COMPOSE).toContain(
      "\nnetworks:\n  portal:\n    external: true\n    name: x402-portal\n" +
        "  db:\n    external: true\n    name: x402-production-db\n",
    );
    expect(PLAYBOOK).toMatch(/docker network create --internal .* x402-portal$/m);
    expect(facilitators).toContain("  db:\n    name: x402-production-db\n    internal: true\n");
  });

  test("shares no network with the router, which would take a client address from it", () => {
    const networks = (text: string) =>
      [...text.matchAll(/^ {4}name: (x402-\S+)$/gm)].map((m) => m[1]);
    const router = networks(read(`${SERVER_DIR}/router.compose.yaml`));
    expect(router).toContain("x402-entry");
    for (const network of networks(COMPOSE)) expect(router).not.toContain(network);
  });

  test("drops what the facilitator's services drop, and publishes no port", () => {
    for (const line of [
      "read_only: true",
      "cap_drop: [ALL]",
      "security_opt: [no-new-privileges:true]",
    ])
      expect(COMPOSE).toContain(`    ${line}\n`);
    expect(COMPOSE).not.toMatch(/^\s+(ports|restart|privileged|user):/m);
  });

  test("gets every secret as a file the unit decrypts for the image's user", () => {
    const listed = COMPOSE.match(/^ {4}secrets:\n((?: {6}- .*\n)+)/m)![1]!
      .trim()
      .split("\n")
      .map((l) => l.trim().replace(/^- /, ""));
    const creds = settings(UNIT, "ExecStartPre")
      .find((e) => e.includes("x402-creds"))!
      .split(" ")
      .slice(2);
    // 1000 is `node` in the image; Compose's file secrets keep the host's owner and mode.
    expect(creds.sort()).toEqual(listed.map((s) => `${s}:1000`).sort());
    expect(read("../apps/portal/Dockerfile")).toMatch(/^USER node$/m);
    for (const secret of listed) {
      expect(COMPOSE).toContain(
        `  ${secret}:\n    file: \${SECRETS_DIR:-/run/x402/${SERVER_DIR}}/${secret}\n`,
      );
      expect(COMPOSE, secret).toMatch(new RegExp(`_FILE: /run/secrets/${secret}\\n`));
    }
    // A secret's value never sits in the container's environment.
    expect(COMPOSE).not.toMatch(/^\s+(DATABASE_URL|\w*SECRET|\w*KEY):/m);
  });

  test("listens where the healthcheck and the tunnel look, and the deploy waits for that healthcheck", () => {
    expect(COMPOSE).toContain('PORT: "4022"');
    expect(COMPOSE).toContain("fetch('http://127.0.0.1:4022/health',");
    // The deploy reads Docker's own health status, so the compose file is the one health rule.
    expect(SCRIPT).toContain(`ps --format '{{.Health}}' "$app"`);
    expect(SCRIPT).not.toContain("fetch(");
    expect(COMPOSE).toContain("CLIENT_IP: cloudflare");
  });
});

describe("the portal's units", () => {
  test("x402-portal@ runs the image portal.digest names, skipped until a deploy wrote it", () => {
    expect(settings(UNIT, "ConditionPathExists")).toEqual(["/srv/x402/%i/portal.digest"]);
    expect(WRAPPER).toContain(
      `APP_IMAGE="${IMAGE.replace(/portal$/, "$app")}@$(cat "$app.digest")"`,
    );
    expect(WRAPPER).toContain('docker compose -f "$app.compose.yaml"');
    expect(settings(UNIT, "ExecStart")).toEqual([
      "/usr/local/libexec/x402/x402-app-compose portal %i up --no-log-prefix --no-color --no-deps --pull never --exit-code-from portal portal",
    ]);
    expect(settings(UNIT, "ExecStartPre")).toContain(
      "/bin/sh -c '[ -e /run/x402/%i/portal.deploying ] || cp portal.digest.good portal.digest'",
    );
    expect(settings(UNIT, "SuccessExitStatus")).toEqual(["130"]);
  });

  test("neither unit starts, stops or waits for the facilitator, or touches its digests", () => {
    for (const text of [UNIT, DEPLOY_UNIT, SCRIPT, WRAPPER, read(`${SERVER_DIR}/deploy-app.sh`)]) {
      const code = text.replace(/^\s*#.*$/gm, "");
      expect(code).not.toMatch(/x402@|x402-deploy@|x402-compose\b/);
      // The facilitator's are `digest`, `digest.good` and `digest.next`, without the prefix.
      expect(code).not.toMatch(/(^|[^.\w$])digest(\.(good|next|tmp))?(?=[\s"'])/m);
    }
  });

  test("the deploy unit runs the script, and again after any end", () => {
    expect(settings(DEPLOY_UNIT, "Type")).toEqual(["oneshot"]);
    expect(settings(DEPLOY_UNIT, "ExecStart")).toEqual([
      "/usr/local/libexec/x402/x402-app-deploy portal %i",
    ]);
    expect(settings(DEPLOY_UNIT, "ExecStopPost")).toEqual([
      "/usr/local/libexec/x402/x402-app-deploy portal %i stopped",
    ]);
    expect(settings(DEPLOY_UNIT, "TimeoutStartSec")).toHaveLength(1);
  });
});

describe("the playbook, for the portal", () => {
  const playbook = PLAYBOOK.replaceAll("{{ x402_environment }}", SERVER_DIR).replaceAll(
    "{{ x402_network }}",
    TESTNET_DIR,
  );

  test("lets the deploy user start the portal's deploy unit, and write only its digest", () => {
    expect(playbook).toContain(
      `x402-deploy ALL=(root) NOPASSWD: /usr/bin/systemctl start x402-portal-deploy@${SERVER_DIR}\n`,
    );
    expect(read(`${SERVER_DIR}/deploy-app.sh`)).toContain(
      'sudo systemctl start "x402-$app-deploy@$env"',
    );
    expect(playbook).toContain(
      `loop:\n        - "/srv/x402/${TESTNET_DIR}/digest.next"\n        - "/srv/x402/${SERVER_DIR}/portal.digest.next"\n`,
    );
  });

  test("removes the old forced command only after the key's line names deploy-app.sh", () => {
    // A server whose line still names deploy-portal.sh keeps its deploys until the line moves.
    const keys = playbook.indexOf("- name: The deploy keys, each held to its script\n");
    const removal = playbook.indexOf("- name: The portal's old forced command\n");
    expect(keys).toBeGreaterThan(-1);
    expect(removal).toBeGreaterThan(keys);
    expect(playbook).toMatch(
      new RegExp(`path: "/srv/x402/${SERVER_DIR}/deploy-portal\\.sh"\\n\\s+state: absent\\n`),
    );
  });

  test("holds the portal's key to deploy-app.sh, once the key is committed", () => {
    expect(playbook).toContain(
      `command="/srv/x402/${SERVER_DIR}/deploy-app.sh portal",restrict {{ lookup('ansible.builtin.file', portal_deploy_key_file) }}`,
    );
    expect(playbook).toContain("{% if portal_deploy_key_file is file %}");
    expect(playbook).toContain(
      `portal_deploy_key_file: "{{ playbook_dir }}/files/deploy-portal-${SERVER_DIR}.pub"`,
    );
  });

  test.skipIf(STUBS)("names the same key file as the portal's workflow", () => {
    expect(WORKFLOW).toContain(`deploy/ansible/files/deploy-portal-${SERVER_DIR}.pub`);
  });

  test("copies the compose file and the forced command, and enables the unit", () => {
    expect(playbook).toContain('- { name: portal.compose.yaml, mode: "0644" }');
    expect(playbook).toContain('- { name: deploy-app.sh, mode: "0755" }');
    expect(playbook).toContain(`name: "x402-portal@${SERVER_DIR}.service"\n        enabled: true`);
  });
});

describe("the workflows", () => {
  const facilitators = FACILITATOR_WORKFLOW;

  test.skipIf(STUBS)("build the image the server pulls, from the portal's Dockerfile", () => {
    expect(WORKFLOW).toContain("uses: ./.github/actions/build-image\n");
    expect(WORKFLOW).toContain("app: portal\n");
    expect(SCRIPT).toContain(`repo=${IMAGE.replace(/portal$/, "$app")}\n`);
  });

  test.skipIf(STUBS)(
    "a push that changes only the portal deploys the portal and not the facilitator",
    () => {
      for (const path of ["apps/portal/**"]) {
        expect(WORKFLOW).toMatch(
          new RegExp(`paths:\\n(?:.*\\n)*?\\s+- ${path.replace(/\*/g, "\\*")}\\n`),
        );
        expect(facilitators).toMatch(
          new RegExp(`paths-ignore:\\n(?:.*\\n)*?\\s+- ${path.replace(/\*/g, "\\*")}\\n`),
        );
      }
      // The registry's package is in both images.
      expect(WORKFLOW).toContain("- packages/api-keys/**\n");
      expect(facilitators).not.toContain("packages/api-keys");
    },
  );

  test.skipIf(STUBS)("the portal's has an environment, a key and a queue of its own", () => {
    // The deploy job is deploy-app.yml's for both, each called with an environment of its own.
    const deployJob = readFileSync(join(REPO, ".github/workflows/deploy-app.yml"), "utf8");
    expect(WORKFLOW).toContain("uses: ./.github/workflows/deploy-app.yml\n");
    expect(WORKFLOW).toContain("environment: production-portal\n");
    expect(deployJob).toContain("name: ${{ inputs.environment }}\n");
    expect(facilitators).toContain("uses: ./.github/workflows/deploy-app.yml\n");
    expect(facilitators).toContain("environment: production\n");
    expect(WORKFLOW).toContain("group: deploy-portal-production\n");
    expect(facilitators).toContain("group: deploy-production\n");
    // The server's host key is pinned once, in the shared job.
    expect(deployJob).toMatch(/HOST_KEY: "ssh-ed25519 \S+"\n/);
    expect(WORKFLOW + facilitators).not.toContain("HOST_KEY");
  });

  test.skipIf(STUBS)("the facilitator's outlasts a long migration and has its secrets", () => {
    // The workflow gives its token nothing, and a called job can't have more than its caller.
    expect(facilitators).toContain("permissions:\n      deployments: write\n    uses: ");
    expect(facilitators).toContain("digest: ${{ inputs.digest || needs.image.outputs.digest }}\n");
    expect(facilitators).toContain("timeout: 75\n");
    expect(facilitators).toContain("secrets: inherit\n");
  });

  test("the three images start from the same pinned base", () => {
    const base = (path: string) =>
      read(path).match(/^FROM (node:.*@sha256:[0-9a-f]{64}) AS base$/m)?.[1];
    expect(base("../apps/portal/Dockerfile")).toBeDefined();
    expect(base("../apps/portal/Dockerfile")).toBe(base("../apps/facilitator/Dockerfile"));
    expect(base("../apps/router/Dockerfile")).toBe(base("../apps/facilitator/Dockerfile"));
  });
});

// What Run workflow and `gh workflow run -f` read from main, where the file is a stub: its name
// and inputs must be the real workflow's. Checked on the real files and on the stubs alike.
describe.each([
  { file: "deploy-production.yml", name: "Deploy production", text: FACILITATOR_WORKFLOW },
  { file: "deploy-portal-production.yml", name: "Deploy portal production", text: WORKFLOW },
])("$file, real or main's stub", ({ file, name, text }) => {
  test("keeps its name and the digest input of a rollback", () => {
    expect(text).toMatch(new RegExp(`^name: ${name}$`, "m"));
    expect(text).toMatch(/^ {2}workflow_dispatch:\n {4}inputs:\n {6}digest:\n/m);
  });

  test.runIf(isStub(text))("as a stub, fails and names the ref to run it from", () => {
    expect(text).toContain(`gh workflow run ${file} --ref deploy/production`);
    expect(text).toMatch(/^\s+exit 1$/m);
  });
});

// The scripts themselves, on a directory standing in for /srv/x402 and /run/x402.
describe("x402-app-deploy, for the portal", () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-app-deploy-"));
  const fakes = join(dir, "bin");
  const srv = join(dir, "srv", SERVER_DIR);
  const run = join(dir, "run", SERVER_DIR);
  const log = join(dir, "calls.log");
  const A = `sha256:${"a".repeat(64)}`;
  const B = `sha256:${"b".repeat(64)}`;
  const OLD = `sha256:${"0".repeat(64)}`;

  const fake = (name: string, body: string) => {
    writeFileSync(join(fakes, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(fakes, name), 0o755);
  };

  beforeAll(() => {
    mkdirSync(fakes);
    // `run` is cosign's check of an image, its last argument; it exits FAKE_VERIFY_EXIT.
    // `compose … ps --format {{.Health}} portal` reports Docker's health status of the image
    // x402-app-compose named: healthy when FAKE_HEALTHY lists its digest, starting otherwise.
    fake(
      "docker",
      `if [ "$1" = compose ]; then echo "docker compose $4 image=$APP_IMAGE"; elif [ "$1" = run ]; then for image; do :; done; echo "cosign verify $image"; else echo "docker $*"; fi >> "$FAKE_LOG"
case "$1" in
  run) exit "\${FAKE_VERIFY_EXIT:-0}" ;;
  pull) exit "\${FAKE_PULL_EXIT:-0}" ;;
  image) [ "$2" = ls ] && printf '%s\\n' $FAKE_IMAGES; exit 0 ;;
  compose) case " $FAKE_HEALTHY " in *" \${APP_IMAGE#*@} "*) echo healthy ;; *) echo starting ;; esac ;;
esac`,
    );
    fake(
      "systemctl",
      `echo "systemctl $*" >> "$FAKE_LOG"; [ "$1" != restart ] || exit "\${FAKE_RESTART_EXIT:-0}"`,
    );
    fake("sudo", `echo "sudo $*" >> "$FAKE_LOG"`);
    fake("sleep", ":");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  beforeEach(() => {
    rmSync(join(dir, "srv"), { recursive: true, force: true });
    rmSync(join(dir, "run"), { recursive: true, force: true });
    rmSync(log, { force: true });
    mkdirSync(srv, { recursive: true });
  });

  const state = (file: string) =>
    existsSync(join(srv, file)) ? readFileSync(join(srv, file), "utf8").trim() : undefined;
  const put = (file: string, digest: string) => writeFileSync(join(srv, file), `${digest}\n`);
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  const deploy = (env: Record<string, string> = {}, args: string[] = []) =>
    spawnSync("sh", [join(DEPLOY, "libexec/x402-app-deploy"), "portal", SERVER_DIR, ...args], {
      encoding: "utf8",
      env: {
        PATH: `${fakes}:${process.env["PATH"]}`,
        X402_SRV: join(dir, "srv"),
        X402_RUN: join(dir, "run"),
        X402_LIBEXEC: join(DEPLOY, "libexec"),
        X402_APP_WAIT: "0",
        FAKE_LOG: log,
        FAKE_HEALTHY: "",
        FAKE_IMAGES: "",
        ...env,
      },
    });

  test("a healthy image becomes the good one, and older images go", () => {
    put("portal.digest.next", B);
    put("portal.digest", A);
    put("portal.digest.good", A);
    const r = deploy({ FAKE_HEALTHY: B, FAKE_IMAGES: `${OLD} ${A} ${B}` });
    expect([r.status, r.stdout.trim()]).toEqual([0, `deployed ${B}`]);
    expect([state("portal.digest"), state("portal.digest.good")]).toEqual([B, B]);
    expect(calls()).toEqual([
      `cosign verify ${IMAGE}@${B}`,
      `docker pull --quiet ${IMAGE}@${B}`,
      `systemctl reset-failed x402-portal@${SERVER_DIR}`,
      `systemctl restart x402-portal@${SERVER_DIR}`,
      `docker compose ps image=${IMAGE}@${B}`,
      `docker image ls --digests --format {{.Digest}} ${IMAGE}`,
      // This image and the previous good one stay.
      `docker image rm ${IMAGE}@${OLD}`,
    ]);
    // The marker is the unit's ExecStopPost's to remove.
    expect(existsSync(join(run, "portal.deploying"))).toBe(true);
  });

  test("an image that doesn't answer /health is replaced by the good one", () => {
    put("portal.digest.next", B);
    put("portal.digest", A);
    put("portal.digest.good", A);
    const r = deploy({ FAKE_HEALTHY: A });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${B} wasn't healthy within 0 s; back to ${A}`);
    expect([state("portal.digest"), state("portal.digest.good")]).toEqual([A, A]);
    expect(calls().filter((c) => c.startsWith("systemctl restart"))).toHaveLength(2);
    // Going back neither checks nor pulls the good image, so it needs no network.
    expect(calls().filter((c) => /^(cosign|docker pull)/.test(c))).toEqual([
      `cosign verify ${IMAGE}@${B}`,
      `docker pull --quiet ${IMAGE}@${B}`,
    ]);
  });

  test("a unit that doesn't start is a failed deploy too", () => {
    put("portal.digest.next", B);
    put("portal.digest", A);
    put("portal.digest.good", A);
    const r = deploy({ FAKE_HEALTHY: B, FAKE_RESTART_EXIT: "1" });
    expect(r.status).toBe(1);
    expect(state("portal.digest")).toBe(A);
    expect(r.stderr).toContain(`x402-portal@${SERVER_DIR} didn't start on ${A}`);
  });

  test("a first deploy that fails leaves no digest for a reboot to start", () => {
    put("portal.digest.next", B);
    const r = deploy();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("back to nothing, the first deploy");
    expect([state("portal.digest"), state("portal.digest.good")]).toEqual([undefined, undefined]);
    expect(calls().at(-1)).toBe(`systemctl stop x402-portal@${SERVER_DIR}`);
  });

  test("a first deploy that works needs no good image before it", () => {
    put("portal.digest.next", B);
    const r = deploy({ FAKE_HEALTHY: B, FAKE_IMAGES: B });
    expect(r.status).toBe(0);
    expect([state("portal.digest"), state("portal.digest.good")]).toEqual([B, B]);
    expect(calls().some((c) => c.startsWith("docker image rm"))).toBe(false);
  });

  test("a failed pull changes nothing and restarts nothing", () => {
    put("portal.digest.next", B);
    put("portal.digest", A);
    put("portal.digest.good", A);
    const r = deploy({ FAKE_PULL_EXIT: "1" });
    expect(r.status).not.toBe(0);
    expect([state("portal.digest"), state("portal.digest.good")]).toEqual([A, A]);
    expect(calls()).toEqual([`cosign verify ${IMAGE}@${B}`, `docker pull --quiet ${IMAGE}@${B}`]);
  });

  test.each([
    ["over a good one", A],
    ["on a first deploy", undefined],
  ])("an image our workflow didn't sign, %s, is never pulled and restarts nothing", (_, good) => {
    put("portal.digest.next", B);
    if (good) put("portal.digest", good);
    if (good) put("portal.digest.good", good);
    const r = deploy({ FAKE_VERIFY_EXIT: "10" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`refused ${IMAGE}@${B}`);
    expect(deploy({ SERVICE_RESULT: "exit-code" }, ["stopped"]).status).toBe(0);
    expect([state("portal.digest"), state("portal.digest.good")]).toEqual([good, good]);
    expect(calls()).toEqual([`cosign verify ${IMAGE}@${B}`]);
  });

  describe("after the unit ends", () => {
    const stopped = (result: string) => deploy({ SERVICE_RESULT: result }, ["stopped"]);
    beforeEach(() => {
      mkdirSync(run, { recursive: true });
      writeFileSync(join(run, "portal.deploying"), "");
    });

    test("a success removes the marker and nothing else", () => {
      put("portal.digest", B);
      put("portal.digest.good", B);
      expect(stopped("success").status).toBe(0);
      expect(existsSync(join(run, "portal.deploying"))).toBe(false);
      expect(calls()).toEqual([]);
    });

    test("a deploy cut after the digest moved goes back to the good image", () => {
      put("portal.digest", B);
      put("portal.digest.good", A);
      const r = stopped("timeout");
      expect(r.status).toBe(0);
      expect(r.stderr).toContain("the deploy ended with timeout; back to portal.digest.good");
      expect(state("portal.digest")).toBe(A);
      expect(calls().at(-1)).toBe(`systemctl restart --no-block x402-portal@${SERVER_DIR}`);
      expect(existsSync(join(run, "portal.deploying"))).toBe(false);
    });

    test("a failure the script already rolled back restarts nothing again", () => {
      put("portal.digest", A);
      put("portal.digest.good", A);
      expect(stopped("exit-code").status).toBe(0);
      expect(calls()).toEqual([]);
    });
  });

  describe("deploy-app.sh", () => {
    const forced = (command: string | undefined, app = "portal") => {
      copyFileSync(join(DEPLOY, SERVER_DIR, "deploy-app.sh"), join(srv, "deploy-app.sh"));
      return spawnSync("sh", [join(srv, "deploy-app.sh"), app], {
        encoding: "utf8",
        env: {
          PATH: `${fakes}:${process.env["PATH"]}`,
          FAKE_LOG: log,
          ...(command !== undefined && { SSH_ORIGINAL_COMMAND: command }),
        },
      });
    };

    test("writes the digest and starts the portal's deploy unit, its environment from its path", () => {
      const r = forced(B);
      expect([r.status, r.stderr]).toEqual([0, ""]);
      expect(state("portal.digest.next")).toBe(B);
      expect(state("digest.next")).toBeUndefined();
      expect(calls()).toEqual([`sudo systemctl start x402-portal-deploy@${SERVER_DIR}`]);
    });

    test.each([
      ["nothing", undefined],
      ["a tag", "latest"],
      ["a short digest", "sha256:abc"],
      ["an upper-case digest", `sha256:${"A".repeat(64)}`],
      ["a command after the digest", `${B}; systemctl start x402-deploy@${SERVER_DIR}`],
      ["a command", `systemctl start x402-deploy@${SERVER_DIR}`],
    ])("refuses %s", (_, command) => {
      const r = forced(command);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("expected an image digest");
      expect(state("portal.digest.next")).toBeUndefined();
      expect(calls()).toEqual([]);
    });

    // The key's line names the app; sudoers lets the deploy user start only the listed units.
    test("refuses a key line that names no app", () => {
      const r = forced(B, "");
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("expected the app's name");
      expect(state("portal.digest.next")).toBeUndefined();
      expect(calls()).toEqual([]);
    });
  });
});
