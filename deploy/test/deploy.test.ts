// x402-deploy and x402-compose run under sh with fakes first on PATH (docker, systemctl,
// sleep, date) and a libexec of fakes (x402-creds, x402-compose) and the real x402-verify-image,
// whose cosign is the fake docker's `run`. Both networks pull from one
// image repository into one Docker, each from its own directory under X402_SRV (ADR 0016).
// Each network marks the images it uses with labels in a name of its own,
// x402-facilitator-<env>:<hex>, and touches only those: Docker deletes an image once no
// label is left on it, so a deploy never has to know what the other network runs.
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

const DEPLOY = fileURLToPath(new URL("..", import.meta.url));
const IMAGE = "ghcr.io/rumblefishdev/x402-facilitator";
const LABEL = "x402-facilitator-testnet";
const hex = (c: string) => c.repeat(64);
const digest = (c: string) => `sha256:${hex(c)}`;

const D_NEW = digest("b");
const D_GOOD = digest("a");
const D_OLD = digest("0");
const D_OLDER = digest("1");
const D_P = digest("c");
const D_PG = digest("d");

const dir = mkdtempSync(join(tmpdir(), "x402-deploy-"));
const fakes = join(dir, "bin");
const libexec = join(dir, "libexec");
const log = join(dir, "calls.log");
const clock = join(dir, "clock");

const fake = (where: string, name: string, body: string) => {
  writeFileSync(join(where, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(where, name), 0o755);
};

beforeAll(() => {
  mkdirSync(fakes);
  mkdirSync(libexec);
  // Each docker call is logged with the FACILITATOR_IMAGE it saw, after a tab.
  // `image ls` prints FAKE_TAGS, one tag per line; `image inspect` fails unless FAKE_LABELLED=1;
  // `image rm` exits FAKE_RM_EXIT; `run`, cosign's check of an image, exits FAKE_VERIFY_EXIT;
  // `container inspect` finds no leftover migration container.
  fake(
    fakes,
    "docker",
    `printf 'docker %s\\tFACILITATOR_IMAGE=%s\\n' "$*" "$FACILITATOR_IMAGE" >> "$FAKE_LOG"
case "$1 $2" in
  "image ls") printf '%s\\n' $FAKE_TAGS; exit 0 ;;
  "image inspect") [ "$FAKE_LABELLED" = 1 ] && exit 0; exit 1 ;;
  "image rm") exit "\${FAKE_RM_EXIT:-0}" ;;
  "run --rm") exit "\${FAKE_VERIFY_EXIT:-0}" ;;
  "container inspect") exit 1 ;;
esac
exit 0`,
  );
  fake(
    fakes,
    "systemctl",
    `echo "systemctl $*" >> "$FAKE_LOG"; [ "$1" != restart ] || exit "\${FAKE_RESTART_EXIT:-0}"`,
  );
  fake(fakes, "sleep", ":");
  // A clock that jumps 200 s per call, so a start that never gets ready gives up at once.
  fake(
    fakes,
    "date",
    `n=$(cat "$FAKE_CLOCK" 2>/dev/null || echo 1000000000); n=$((n + 200)); echo $n > "$FAKE_CLOCK"; echo $n`,
  );
  copyFileSync(join(DEPLOY, "libexec/x402-verify-image"), join(libexec, "x402-verify-image"));
  fake(libexec, "x402-creds", `echo "x402-creds $*" >> "$FAKE_LOG"`);
  fake(
    libexec,
    "x402-compose",
    `echo "x402-compose $*" >> "$FAKE_LOG"; exit "\${FAKE_COMPOSE_EXIT:-0}"`,
  );
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  rmSync(join(dir, "srv"), { recursive: true, force: true });
  rmSync(join(dir, "run"), { recursive: true, force: true });
  rmSync(log, { force: true });
  rmSync(clock, { force: true });
  mkdirSync(join(dir, "srv", "testnet"), { recursive: true });
  mkdirSync(join(dir, "run", "testnet"), { recursive: true });
});

const put = (env: string, file: string, d: string) =>
  writeFileSync(join(dir, "srv", env, file), `${d}\n`);
const read = (env: string, file: string) =>
  readFileSync(join(dir, "srv", env, file), "utf8").trim();
const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
// The docker arguments alone, without the logged FACILITATOR_IMAGE.
const dockerCalls = () =>
  calls()
    .filter((c) => c.startsWith("docker "))
    .map((c) => c.split("\t")[0]!);
const removed = () => dockerCalls().filter((c) => c.startsWith("docker image rm"));
const run = (script: string, args: string[], extra: Record<string, string> = {}) =>
  spawnSync("sh", [join(DEPLOY, "libexec", script), ...args], {
    encoding: "utf8",
    env: {
      PATH: `${fakes}:${process.env["PATH"]}`,
      X402_SRV: join(dir, "srv"),
      X402_RUN: join(dir, "run"),
      X402_LIBEXEC: libexec,
      FAKE_LOG: log,
      FAKE_CLOCK: clock,
      ...extra,
    },
  });
const retire = (d: string) => `docker image rm ${IMAGE}@${d} ${LABEL}:${d.slice(7)}`;

describe("x402-deploy keeps its images under its own network's labels", () => {
  // testnet runs good and is given new; its labels also hold two older images.
  const deployTestnet = (extra: Record<string, string> = {}) => {
    put("testnet", "digest.next", D_NEW);
    put("testnet", "digest", D_GOOD);
    put("testnet", "digest.good", D_GOOD);
    return run("x402-deploy", ["testnet"], {
      FAKE_TAGS: [D_OLD, D_GOOD, D_NEW, D_OLDER].map((d) => d.slice(7)).join(" "),
      ...extra,
    });
  };

  test("a deploy labels the pulled image in its own network's name, after the pull and before the migration", () => {
    const r = deployTestnet();
    expect(r.status, r.stderr).toBe(0);
    const docker = dockerCalls();
    const pull = docker.indexOf(`docker pull --quiet ${IMAGE}@${D_NEW}`);
    const tag = docker.indexOf(`docker tag ${IMAGE}@${D_NEW} ${LABEL}:${hex("b")}`);
    const migrate = docker.findIndex((c) => c.startsWith("docker compose run"));
    expect(pull).toBeGreaterThanOrEqual(0);
    expect(tag).toBeGreaterThan(pull);
    expect(migrate).toBeGreaterThan(tag);
  });

  test("the migration runs from the new image's label, not from its pulled name", () => {
    const r = deployTestnet();
    expect(r.status, r.stderr).toBe(0);
    const migrate = calls().find((c) => c.startsWith("docker compose run"));
    expect(migrate).toContain("migrate-testnet");
    expect(migrate).toContain(`\tFACILITATOR_IMAGE=${LABEL}:${hex("b")}`);
  });

  test("after a good start the deploy retires its other labels, each with its pulled name in one call", () => {
    const r = deployTestnet();
    expect(r.status, r.stderr).toBe(0);
    expect(removed()).toContain(retire(D_OLD));
    expect(removed()).toContain(retire(D_OLDER));
  });

  test("the new image's label and the previous good one's stay", () => {
    const r = deployTestnet();
    expect(r.status, r.stderr).toBe(0);
    expect(removed().join("\n")).not.toContain(hex("b"));
    expect(removed().join("\n")).not.toContain(hex("a"));
  });

  test("the deploy never lists the shared repository, and removes nothing but what it retires", () => {
    const r = deployTestnet();
    expect(r.status, r.stderr).toBe(0);
    const listings = dockerCalls().filter((c) => c.startsWith("docker image ls"));
    expect(listings.length).toBeGreaterThan(0);
    for (const ls of listings) expect(ls).not.toContain(IMAGE);
    expect(removed().sort()).toEqual([retire(D_OLD), retire(D_OLDER)].sort());
  });

  // The other network's files may belong to another user or not exist yet: a testnet deploy
  // must not depend on them, nor hand their images to docker.
  test.skipIf(process.getuid?.() === 0)(
    "the deploy succeeds without reading another network's unreadable directory",
    () => {
      mkdirSync(join(dir, "srv", "pubnet"));
      put("pubnet", "digest", D_P);
      put("pubnet", "digest.good", D_PG);
      chmodSync(join(dir, "srv", "pubnet", "digest"), 0o000);
      chmodSync(join(dir, "srv", "pubnet", "digest.good"), 0o000);
      const r = deployTestnet();
      expect(r.status, r.stderr).toBe(0);
      for (const c of dockerCalls()) {
        expect(c).not.toContain("pubnet");
        expect(c).not.toContain(hex("c"));
        expect(c).not.toContain(hex("d"));
      }
    },
  );

  test("the deploy succeeds when another network's directory has no digests", () => {
    mkdirSync(join(dir, "srv", "pubnet"));
    const r = deployTestnet();
    expect(r.status, r.stderr).toBe(0);
    for (const c of dockerCalls()) expect(c).not.toContain("pubnet");
  });

  test("an image Docker refuses to remove does not fail the deploy", () => {
    const r = deployTestnet({ FAKE_RM_EXIT: "1" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`deployed ${D_NEW}`);
    expect(read("testnet", "digest.good")).toBe(D_NEW);
  });

  test("a first deploy, with no good image yet, keeps only the new label", () => {
    put("testnet", "digest.next", D_NEW);
    const r = run("x402-deploy", ["testnet"], {
      FAKE_TAGS: [D_OLD, D_NEW].map((d) => d.slice(7)).join(" "),
    });
    expect(r.status, r.stderr).toBe(0);
    expect(removed()).toEqual([retire(D_OLD)]);
  });

  test("a start that never gets ready rolls back to the good image and removes nothing", () => {
    const r = deployTestnet({ FAKE_COMPOSE_EXIT: "1" });
    expect(r.status).toBe(1);
    expect(read("testnet", "digest")).toBe(D_GOOD);
    expect(removed()).toEqual([]);
  });
});

describe("x402-compose starts Compose from the running image's label", () => {
  const compose = (labelled: boolean) => {
    put("testnet", "digest", D_GOOD);
    return run("x402-compose", ["testnet", "ps"], { FAKE_LABELLED: labelled ? "1" : "0" });
  };

  test("Compose gets the label of the image in digest", () => {
    const r = compose(true);
    expect(r.status, r.stderr).toBe(0);
    const started = calls().find((c) => c.startsWith("docker compose"));
    expect(started).toContain(`\tFACILITATOR_IMAGE=${LABEL}:${hex("a")}`);
  });

  // An image deployed before labels existed has none: it gets one from its pulled name first.
  test("an unlabelled image is labelled from its pulled name before Compose starts", () => {
    const r = compose(false);
    expect(r.status, r.stderr).toBe(0);
    const docker = dockerCalls();
    const tag = docker.indexOf(`docker tag ${IMAGE}@${D_GOOD} ${LABEL}:${hex("a")}`);
    expect(tag).toBeGreaterThanOrEqual(0);
    expect(docker.findIndex((c) => c.startsWith("docker compose"))).toBeGreaterThan(tag);
  });

  test("an image that already has its label is not tagged again", () => {
    const r = compose(true);
    expect(r.status, r.stderr).toBe(0);
    expect(dockerCalls().filter((c) => c.startsWith("docker tag"))).toEqual([]);
  });
});

describe("x402-deploy runs only an image our workflow signed", () => {
  const files = () =>
    ["digest", "digest.good"].map((file) =>
      existsSync(join(dir, "srv", "testnet", file)) ? read("testnet", file) : undefined,
    );
  const checks = () => dockerCalls().filter((c) => c.startsWith("docker run"));
  const pulls = () => dockerCalls().filter((c) => c.startsWith("docker pull"));
  const systemctl = () => calls().filter((c) => c.startsWith("systemctl"));
  /** The unit's ExecStopPost, after a deploy that ended with this result. */
  const stopped = (result: string) =>
    run("x402-deploy", ["testnet", "stopped"], { SERVICE_RESULT: result });

  test("it checks the new image before it pulls it", () => {
    put("testnet", "digest.next", D_NEW);
    expect(run("x402-deploy", ["testnet"]).status).toBe(0);
    const docker = dockerCalls();
    expect(checks()).toHaveLength(1);
    expect(checks()[0]).toContain(` verify `);
    expect(checks()[0]!.endsWith(` ${IMAGE}@${D_NEW}`)).toBe(true);
    expect(docker.indexOf(checks()[0]!)).toBeLessThan(docker.indexOf(pulls()[0]!));
  });

  test("a refused image is never pulled, and what runs stays, after the unit's end too", () => {
    put("testnet", "digest.next", D_NEW);
    put("testnet", "digest", D_GOOD);
    put("testnet", "digest.good", D_GOOD);
    const r = run("x402-deploy", ["testnet"], { FAKE_VERIFY_EXIT: "10" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`refused ${IMAGE}@${D_NEW}`);
    expect(stopped("exit-code").status).toBe(0);
    expect(pulls()).toEqual([]);
    expect(systemctl()).toEqual([]);
    expect(files()).toEqual([D_GOOD, D_GOOD]);
  });

  test("a refused first deploy starts nothing and leaves no digest", () => {
    put("testnet", "digest.next", D_NEW);
    expect(run("x402-deploy", ["testnet"], { FAKE_VERIFY_EXIT: "10" }).status).toBe(1);
    expect(stopped("exit-code").status).toBe(0);
    expect(pulls()).toEqual([]);
    // x402@ has never run: it is skipped until a deploy writes `digest`.
    expect(systemctl()).toEqual(["systemctl stop x402@testnet"]);
    expect(files()).toEqual([undefined, undefined]);
  });

  test("going back to digest.good neither checks nor pulls it", () => {
    put("testnet", "digest.next", D_NEW);
    put("testnet", "digest", D_GOOD);
    put("testnet", "digest.good", D_GOOD);
    expect(run("x402-deploy", ["testnet"], { FAKE_COMPOSE_EXIT: "1" }).status).toBe(1);
    expect(files()).toEqual([D_GOOD, D_GOOD]);
    expect([...checks(), ...pulls()].join("\n")).not.toContain(D_GOOD);
  });

  test("nor does a deploy that was cut, once its unit ends", () => {
    put("testnet", "digest", D_NEW);
    put("testnet", "digest.good", D_GOOD);
    expect(stopped("timeout").status).toBe(0);
    expect(files()).toEqual([D_GOOD, D_GOOD]);
    expect(dockerCalls()).toEqual([]);
  });
});

describe("a first deploy that fails leaves nothing a reboot would start", () => {
  const has = (file: string) => existsSync(join(dir, "srv", "testnet", file));
  const stops = () => calls().filter((c) => /^systemctl stop (--\S+ )*x402@testnet$/.test(c));

  test.each<Record<string, string>>([{ FAKE_COMPOSE_EXIT: "1" }, { FAKE_RESTART_EXIT: "1" }])(
    "with %o",
    (failure) => {
      put("testnet", "digest.next", D_NEW);
      expect(run("x402-deploy", ["testnet"], failure).status).toBe(1);
      expect([has("digest"), has("digest.good")]).toEqual([false, false]);
      expect(stops()).toHaveLength(1);
    },
  );

  // The deploy's ExecStopPost, after it was stopped by hand or by its unit's time cap.
  const stopped = (result: string) =>
    run("x402-deploy", ["testnet", "stopped"], { SERVICE_RESULT: result });

  test("stopped with no digest.good", () => {
    put("testnet", "digest", D_NEW);
    stopped("timeout");
    expect(has("digest")).toBe(false);
    expect(stops()).toEqual(["systemctl stop x402@testnet"]);
  });

  // x402@'s ExecStop goes through x402-compose, which reads `digest`.
  test.each([
    ["failed", ["testnet"], { FAKE_COMPOSE_EXIT: "1" }],
    ["stopped", ["testnet", "stopped"], { SERVICE_RESULT: "timeout" }],
  ])("a %s one still has its digest while x402@ stops", (_, args, env) => {
    put("testnet", "digest", D_NEW);
    put("testnet", "digest.next", D_NEW);
    const digest = join(dir, "srv", "testnet", "digest");
    fake(fakes, "systemctl", `case $1 in stop) cat '${digest}' >> "$FAKE_LOG" ;; esac`);
    run("x402-deploy", args, env);
    expect(calls()).toContain(D_NEW);
    expect(has("digest")).toBe(false);
  });

  test("the deploy's unit outwaits the facilitator's drain, so `digest` is removed after it", () => {
    const cap = (name: string) =>
      Number(
        readFileSync(join(DEPLOY, `systemd/${name}`), "utf8").match(/^TimeoutStopSec=(\d+)$/m)?.[1],
      );
    expect(cap("x402-deploy@.service")).toBeGreaterThan(cap("x402@.service"));
  });

  test("stopped with a digest.good goes back to it, and doesn't stop x402@", () => {
    put("testnet", "digest", D_NEW);
    put("testnet", "digest.good", D_GOOD);
    stopped("timeout");
    expect(read("testnet", "digest")).toBe(D_GOOD);
    expect(stops()).toEqual([]);
  });

  test("after a success changes nothing", () => {
    put("testnet", "digest", D_NEW);
    stopped("success");
    expect(read("testnet", "digest")).toBe(D_NEW);
    expect(stops()).toEqual([]);
  });

  test("x402@ is skipped while neither digest file exists", () => {
    const unit = readFileSync(join(DEPLOY, "systemd/x402@.service"), "utf8");
    expect(unit).toContain("ConditionPathExists=|/srv/x402/%i/digest\n");
    expect(unit).toContain("ConditionPathExists=|/srv/x402/%i/digest.good\n");
  });
});

test("deploy.sh writes the digest and starts its own directory's network's deploy", () => {
  // flock isn't on every test machine; the lock is the server's.
  fake(fakes, "flock", ":");
  fake(fakes, "sudo", `echo "sudo $*" >> "$FAKE_LOG"`);
  const script = join(dir, "srv", "pubnet", "deploy.sh");
  mkdirSync(join(dir, "srv", "pubnet"));
  copyFileSync(join(DEPLOY, "pubnet/deploy.sh"), script);
  const r = spawnSync("sh", [script], {
    encoding: "utf8",
    env: {
      PATH: `${fakes}:${process.env["PATH"]}`,
      FAKE_LOG: log,
      SSH_ORIGINAL_COMMAND: D_NEW,
    },
  });
  expect([r.status, r.stderr]).toEqual([0, ""]);
  expect(read("pubnet", "digest.next")).toBe(D_NEW);
  expect(calls()).toEqual(["sudo systemctl start x402-deploy@pubnet"]);
});
