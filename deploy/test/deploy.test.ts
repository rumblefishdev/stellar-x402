// x402-deploy run under sh with fakes first on PATH (docker, systemctl, sleep) and a fake
// libexec (x402-creds, x402-compose). Several facilitators share one server and one image
// repository, each network in its own directory under X402_SRV (ADR 0016): a deploy in one
// directory must keep the images every directory still names, and remove only the rest.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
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
const digest = (c: string) => `sha256:${c.repeat(64)}`;

describe("x402-deploy removes only images no directory names", () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-deploy-"));
  const fakes = join(dir, "bin");
  const libexec = join(dir, "libexec");
  const log = join(dir, "calls.log");
  const D_NEW = digest("b");
  const D_GOOD = digest("a");
  const D_P = digest("c");
  const D_PG = digest("d");
  const D_OLD = digest("0");

  const fake = (where: string, name: string, body: string) => {
    writeFileSync(join(where, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(where, name), 0o755);
  };

  beforeAll(() => {
    mkdirSync(fakes);
    mkdirSync(libexec);
    // `image ls` prints FAKE_IMAGES; `container inspect` finds no leftover migration container.
    fake(
      fakes,
      "docker",
      `echo "docker $*" >> "$FAKE_LOG"
case "$1" in
  image) [ "$2" = ls ] && printf '%s\\n' $FAKE_IMAGES; exit 0 ;;
  container) exit 1 ;;
esac
exit 0`,
    );
    fake(fakes, "systemctl", `echo "systemctl $*" >> "$FAKE_LOG"`);
    fake(fakes, "sleep", ":");
    fake(libexec, "x402-creds", `echo "x402-creds $*" >> "$FAKE_LOG"`);
    fake(libexec, "x402-compose", `echo "x402-compose $*" >> "$FAKE_LOG"`);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  beforeEach(() => {
    rmSync(join(dir, "srv"), { recursive: true, force: true });
    rmSync(join(dir, "run"), { recursive: true, force: true });
    rmSync(log, { force: true });
    for (const env of ["production", "pubnet"]) {
      mkdirSync(join(dir, "srv", env), { recursive: true });
      mkdirSync(join(dir, "run", env), { recursive: true });
    }
  });

  const put = (env: string, file: string, d: string) =>
    writeFileSync(join(dir, "srv", env, file), `${d}\n`);
  const removed = () =>
    (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [])
      .filter((c) => c.startsWith("docker image rm"))
      .join("\n");
  const deployProduction = () => {
    put("production", "digest.next", D_NEW);
    put("production", "digest", D_GOOD);
    put("production", "digest.good", D_GOOD);
    put("pubnet", "digest", D_P);
    put("pubnet", "digest.good", D_PG);
    const r = spawnSync("sh", [join(DEPLOY, "libexec/x402-deploy"), "production"], {
      encoding: "utf8",
      env: {
        PATH: `${fakes}:${process.env["PATH"]}`,
        X402_SRV: join(dir, "srv"),
        X402_RUN: join(dir, "run"),
        X402_LIBEXEC: libexec,
        FAKE_LOG: log,
        FAKE_IMAGES: [D_OLD, D_GOOD, D_NEW, D_P, D_PG].join(" "),
      },
    });
    expect(r.status, r.stderr).toBe(0);
    return removed();
  };

  test("another network's running image and its rollback target stay", () => {
    const rm = deployProduction();
    expect(rm).not.toContain(D_P);
    expect(rm).not.toContain(D_PG);
  });

  test("an image no directory names is removed", () => {
    expect(deployProduction()).toContain(`docker image rm ${IMAGE}@${D_OLD}`);
  });

  test("this deploy's new image and its previous good one stay", () => {
    const rm = deployProduction();
    expect(rm).not.toContain(D_NEW);
    expect(rm).not.toContain(D_GOOD);
  });
});
