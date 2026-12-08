// Runs the real x402-pg-owner and x402-pgbackrest-push with fakes (task 0026, ADR 0011): the owner
// fix chowns a volume that isn't 5432's, files first and its top directory last, and leaves a
// 5432-owned one alone; the push touches the wal-push stamp only after a run that sent segments,
// and passes on any failure, "nothing waited" included, so its unit waits a minute before the
// path unit tries again. The container's script runs here against a folder of the test's, with a
// fake pgbackrest; with the real one it runs in run.sh, by hand.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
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
    const r = run("x402-pg-owner", ["x402-production-postgres-testnet"], {
      FAKE_OWNER: "5432:5432",
    });
    expect(r.status).toBe(0);
    expect(calls()).toEqual([
      "docker volume inspect --format {{ .Mountpoint }} x402-production-postgres-testnet",
    ]);
    expect(r.stdout).toBe("");
  });

  test.each(["999:999", "0:0"])("chowns a volume that is %s's, files first, top last", (owner) => {
    const r = run("x402-pg-owner", ["x402-production-postgres-testnet"], { FAKE_OWNER: owner });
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
      const r = run("x402-pg-owner", ["x402-production-postgres-testnet"], {
        FAKE_OWNER: "999:999",
      });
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

  // The path unit started it because a name matched: nothing to push means something it can't
  // send is there, and a success would start it again at once (Karol's review of PR 2).
  test("leaves the stamp alone and fails when nothing waited", () => {
    expect(push(3).status).toBe(3);
    expect(existsSync(stamp)).toBe(false);
  });

  test.each([1, 82, 125])("passes a failure (%i) on and leaves the stamp alone", (exit) => {
    expect(push(exit).status).toBe(exit);
    expect(existsSync(stamp)).toBe(false);
  });
});

// The script the container runs, on a folder of the test's in place of /pgbackrest-wal and with a
// fake pgbackrest that logs what it was asked to push (Karol's review of PR 2: a stray name, a
// directory and an unreadable folder).
describe("x402-pgbackrest-push, inside the container", () => {
  const wal = join(dir, "wal");
  const bin = join(dir, "container-bin");
  // X402_COMPOSE: runs the `-c` script with sh, the folder's path swapped for the test's.
  const compose = join(dir, "compose-sh");
  beforeAll(() => {
    mkdirSync(bin);
    writeFileSync(
      join(bin, "pgbackrest"),
      `#!/bin/sh\necho "pgbackrest $*" >> "$FAKE_LOG"\nexit "\${FAKE_PUSH_EXIT:-0}"\n`,
    );
    chmodSync(join(bin, "pgbackrest"), 0o755);
    writeFileSync(
      compose,
      [
        "#!/bin/sh",
        'while [ "$1" != -c ]; do shift; done',
        'script=$(printf %s "$2" | sed "s#/pgbackrest-wal#$FAKE_WAL#g")',
        "shift 2",
        'PATH="$FAKE_BIN:$PATH" exec sh -c "$script" "$@"',
        "",
      ].join("\n"),
    );
    chmodSync(compose, 0o755);
  });
  beforeEach(() => {
    rmSync(wal, { recursive: true, force: true });
    mkdirSync(wal);
    rmSync(join(stamps, "wal-push"), { force: true });
  });
  const push = (env: Record<string, string> = {}) =>
    run("x402-pgbackrest-push", ["testnet"], {
      X402_COMPOSE: compose,
      X402_LAST_OK: stamps,
      FAKE_WAL: wal,
      FAKE_BIN: bin,
      ...env,
    });
  const pushed = () =>
    calls().map((c) => c.replace(`pgbackrest --stanza=testnet archive-push ${wal}/`, ""));

  test("pushes the waiting segments in name order, deletes each, and touches the stamp", () => {
    for (const f of ["000000010000000000000002", "000000010000000000000001", "00000002.history"])
      writeFileSync(join(wal, f), "x");
    const r = push();
    expect(r.status).toBe(0);
    expect(pushed()).toEqual([
      "000000010000000000000001",
      "000000010000000000000002",
      "00000002.history",
    ]);
    expect(readdirSync(wal)).toEqual([]);
    expect(existsSync(join(stamps, "wal-push"))).toBe(true);
  });

  test("leaves a dot-named copy, a stray name and directories in the folder, unpushed", () => {
    writeFileSync(join(wal, "000000010000000000000001"), "x");
    writeFileSync(join(wal, ".000000010000000000000002"), "x");
    writeFileSync(join(wal, "foo"), "x");
    mkdirSync(join(wal, "lost+found"));
    mkdirSync(join(wal, "0000000A"));
    expect(push().status).toBe(0);
    expect(pushed()).toEqual(["000000010000000000000001"]);
    expect(readdirSync(wal).sort()).toEqual([
      ".000000010000000000000002",
      "0000000A",
      "foo",
      "lost+found",
    ]);
  });

  test("fails with 3 when only names it doesn't push wait", () => {
    mkdirSync(join(wal, "0000000A"));
    expect(push().status).toBe(3);
    expect(existsSync(join(stamps, "wal-push"))).toBe(false);
  });

  test("keeps a segment whose push failed, and the ones after it", () => {
    for (const f of ["000000010000000000000001", "000000010000000000000002"])
      writeFileSync(join(wal, f), "x");
    const r = push({ FAKE_PUSH_EXIT: "82" });
    expect(r.status).toBe(82);
    expect(readdirSync(wal).sort()).toEqual([
      "000000010000000000000001",
      "000000010000000000000002",
    ]);
    expect(existsSync(join(stamps, "wal-push"))).toBe(false);
  });

  // Root reads a mode-000 folder anyway, so the case can't be made as root.
  test.skipIf(process.getuid?.() === 0)("fails, not 3, on a folder it can't read", () => {
    writeFileSync(join(wal, "000000010000000000000001"), "x");
    chmodSync(wal, 0o000);
    try {
      const r = push();
      expect(r.status).not.toBe(0);
      expect(r.status).not.toBe(3);
      expect(calls()).toEqual([]);
    } finally {
      chmodSync(wal, 0o755);
    }
  });
});
