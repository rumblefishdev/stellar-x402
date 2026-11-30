// Runs the real x402-pg-owner and x402-pgbackrest-push with fakes (task 0026, ADR 0011): the owner
// fix chowns a volume that isn't 5432's, files first and its top directory last, and leaves a
// 5432-owned one alone; the push touches the wal-push stamp only after a run that sent segments,
// treats "nothing waited" as no failure, and passes any other failure on, so its unit waits a
// minute before the path unit tries again. The push's container side runs in run.sh, by hand.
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

const libexec = (name: string) => fileURLToPath(new URL(`../libexec/${name}`, import.meta.url));

const dir = mkdtempSync(join(tmpdir(), "x402-pgbackrest-"));
const fakes = join(dir, "bin");
const volume = join(dir, "volume");
const stamps = join(dir, "last-ok");
const log = join(dir, "calls.log");

const fake = (name: string, body: string) => {
  writeFileSync(join(fakes, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(fakes, name), 0o755);
};
const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
const run = (script: string, args: string[], env: Record<string, string> = {}) =>
  spawnSync("sh", [libexec(script), ...args], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${fakes}:${process.env.PATH}`, FAKE_LOG: log, ...env },
  });

beforeAll(() => {
  mkdirSync(fakes);
  mkdirSync(join(volume, "18", "docker"), { recursive: true });
  writeFileSync(join(volume, "18", "docker", "PG_VERSION"), "18\n");
  mkdirSync(stamps);
  // `docker volume inspect --format … NAME` answers the volume's directory.
  fake("docker", `echo "docker $*" >> "$FAKE_LOG"; echo "${volume}"`);
  // The top directory's owner, as the test sets it; chown only logs.
  fake("stat", `echo "$FAKE_OWNER"`);
  fake("chown", `echo "chown $*" >> "$FAKE_LOG"`);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => rmSync(log, { force: true }));

describe("x402-pg-owner", () => {
  test("leaves a volume that is already 5432's alone", () => {
    const r = run("x402-pg-owner", ["production", "testnet"], { FAKE_OWNER: "5432:5432" });
    expect(r.status).toBe(0);
    expect(calls()).toEqual([
      "docker volume inspect --format {{ .Mountpoint }} x402-production-postgres-testnet",
    ]);
    expect(r.stdout).toBe("");
  });

  test.each(["999:999", "0:0"])("chowns a volume that is %s's, files first, top last", (owner) => {
    const r = run("x402-pg-owner", ["production", "testnet"], { FAKE_OWNER: owner });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`is ${owner}, chowning it to 5432:5432`);
    const chowns = calls().filter((c) => c.startsWith("chown "));
    expect(chowns.at(-1)).toBe(`chown 5432:5432 ${volume}`);
    const files = chowns.slice(0, -1).join(" ");
    for (const path of ["18", "18/docker", "18/docker/PG_VERSION"])
      expect(files).toContain(`${volume}/${path}`);
    expect(files).not.toMatch(new RegExp(`${volume}( |$)`));
  });

  test("a chown that fails leaves the top directory as it was, so the next start runs it again", () => {
    fake("chown", `echo "chown $*" >> "$FAKE_LOG"; exit 1`);
    try {
      const r = run("x402-pg-owner", ["production", "testnet"], { FAKE_OWNER: "999:999" });
      expect(r.status).not.toBe(0);
      expect(calls()).not.toContain(`chown 5432:5432 ${volume}`);
    } finally {
      fake("chown", `echo "chown $*" >> "$FAKE_LOG"`);
    }
  });
});

describe("x402-pgbackrest-push", () => {
  const stamp = join(stamps, "wal-push");
  // X402_COMPOSE stands in for `docker compose`: it logs its arguments and ends as the container
  // would have.
  const compose = join(dir, "compose");
  beforeAll(() => {
    writeFileSync(compose, `#!/bin/sh\necho "compose $*" >> "$FAKE_LOG"\nexit "$FAKE_EXIT"\n`);
    chmodSync(compose, 0o755);
  });
  beforeEach(() => rmSync(stamp, { force: true }));
  const push = (exit: number) =>
    run("x402-pgbackrest-push", ["testnet"], {
      X402_COMPOSE: compose,
      X402_LAST_OK: stamps,
      FAKE_EXIT: String(exit),
    });

  test("runs one container of the network's service for the batch", () => {
    push(0);
    // One call; the container's script is one argument across several lines.
    const call = readFileSync(log, "utf8").trim();
    expect(call.match(/^compose /gm)).toHaveLength(1);
    expect(call).toMatch(/^compose run --rm --no-deps --entrypoint sh pgbackrest-testnet -c /);
    expect(call).toContain('archive-push "/pgbackrest-wal/$f"');
    expect(call).toMatch(/ sh testnet$/);
  });

  test("touches the stamp after a run that pushed", () => {
    expect(push(0).status).toBe(0);
    expect(existsSync(stamp)).toBe(true);
  });

  test("leaves the stamp alone and succeeds when nothing waited", () => {
    expect(push(3).status).toBe(0);
    expect(existsSync(stamp)).toBe(false);
  });

  test.each([1, 82, 125])("passes a failure (%i) on and leaves the stamp alone", (exit) => {
    expect(push(exit).status).toBe(exit);
    expect(existsSync(stamp)).toBe(false);
  });
});
