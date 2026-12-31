// Runs the real x402-host-probe under /bin/sh with fakes first on PATH (docker, date) and a real
// unix-socket server playing OpenBao, then checks every line against the metric catalog (lore 0027
// spine AD-4, AD-5) and each scenario's value against the alarms' thresholds (AD-6, decision 10).
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { byName, CATALOG, EMF_LINE_PREFIX, seriesDims } from "@stellar-x402/metrics-catalog";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const PROBE = fileURLToPath(new URL("../libexec/x402-host-probe", import.meta.url));
const NO_AGE = 1_000_000_000;
const DAY = 86_400;
/** What the probe's run writes: every x402-host gauge but the agent's two. */
const AGENT = new Set(["mem_used_percent", "disk_used_percent"]);
const PROBE_NAMES = CATALOG.filter(
  (m) => m.namespace === "x402-host" && m.kind === "gauge" && !AGENT.has(m.name),
).map((m) => m.name);

const dir = mkdtempSync(join(tmpdir(), "x402-probe-"));
const fakes = join(dir, "bin");
const stamps = join(dir, "last-ok");
const walRoot = join(dir, "wal");
const cert = join(dir, "agent.crt");
// The metrics agent's, with another end date, so each labelled sample is checked against its file.
const metricsCert = join(dir, "metrics-agent.crt");
const credentials = join(dir, "credentials");
// A unix socket path holds at most 108 bytes; relative to the cwd keeps it short anywhere.
const socket = relative(process.cwd(), join(dir, "bao.sock"));
// Docker's data root, as `docker info` reports it: the probe finds testnet's socket under it.
const dockerRoot = relative(process.cwd(), join(dir, "docker"));
const rootSocket = join(dockerRoot, "volumes/x402-openbao-testnet/_data/bao.sock");
let health = 200;
const servers: Server[] = [];
let certEnd: number;

const script = (name: string, body: string) => {
  writeFileSync(join(fakes, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(fakes, name), 0o755);
};
// Ubuntu's folder of kernel scripts, with these in it.
const kernelScripts = (...names: string[]) => {
  const folder = mkdtempSync(join(dir, "kernel-scripts-"));
  for (const name of names) writeFileSync(join(folder, name), "");
  return folder;
};
const listen = (path: string) =>
  new Promise<void>((ok) => {
    const s = createServer((_, res) => res.writeHead(health).end());
    servers.push(s);
    s.listen(path, ok);
  });

beforeAll(async () => {
  mkdirSync(fakes);
  mkdirSync(stamps);
  for (const n of ["testnet", "pubnet"]) mkdirSync(join(walRoot, n), { recursive: true });
  mkdirSync(join(dir, "docker/volumes/x402-openbao-testnet/_data"), { recursive: true });
  script(
    "docker",
    `case $1 in
  info) [ -n "\${FAKE_DOCKER_ROOT:-}" ] && echo "$FAKE_DOCKER_ROOT" && exit 0; exit 1 ;;
  ps) case "$*" in *"service=\${FAKE_PG_SERVICE:-postgres-testnet} "*) echo "\${FAKE_PG_ID:-}" ;; esac; exit 0 ;;
  exec) [ -n "\${FAKE_PSQL:-}" ] && echo "$FAKE_PSQL"; exit "\${FAKE_PSQL_EXIT:-0}" ;;
esac
exit 1`,
  );
  const realDate = execFileSync("sh", ["-c", "command -v date"]).toString().trim();
  script(
    "date",
    `[ "$*" = "+%s%3N" ] && [ -n "\${FAKE_NOW_MS:-}" ] && { echo "$FAKE_NOW_MS"; exit 0; }
exec ${realDate} "$@"`,
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      "/dev/null",
      "-days",
      "365",
      "-subj",
      "/CN=x402-cloudwatch-agent-test",
      "-out",
      cert,
    ],
    { stdio: "ignore" },
  );
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-nodes",
      "-keyout",
      "/dev/null",
      "-days",
      "200",
      "-subj",
      "/CN=x402-metrics-agent-test",
      "-out",
      metricsCert,
    ],
    { stdio: "ignore" },
  );
  const end = execFileSync("openssl", ["x509", "-noout", "-enddate", "-in", cert]).toString();
  certEnd = Math.floor(Date.parse(end.replace("notAfter=", "")) / 1000);
  writeFileSync(credentials, "[AmazonCloudWatchAgent]\naws_access_key_id = x\n");
  await listen(socket);
  await listen(rootSocket);
});
afterAll(async () => {
  await Promise.all(servers.map((s) => new Promise((ok) => s.close(ok))));
  rmSync(dir, { recursive: true, force: true });
});

interface Run {
  values: Record<string, number>;
  /** node_exporter's textfiles after the run, by file name. */
  textfiles: Record<string, string>;
  lines: string[];
  objects: Record<string, unknown>[];
  stdout: string;
  stderr: string;
  status: number | null;
}
// Async: the fake OpenBao answers on this process's event loop, which spawnSync would block.
async function probe(
  env: Record<string, string> = {},
  args: string[] = [],
  textfileDir = mkdtempSync(join(dir, "textfile-")),
): Promise<Run> {
  const out = join(dir, `emf-${Math.random().toString(36).slice(2)}.log`);
  writeFileSync(out, "");
  const child = spawn("sh", [PROBE, ...args], {
    env: {
      PATH: `${fakes}:${process.env["PATH"]}`,
      X402_HOST_EMF: out,
      X402_NETWORKS: "testnet", // one network's values; the test of both names both
      X402_OPENBAO_SOCKET: socket,
      X402_STAMPS: stamps,
      X402_WAL: walRoot,
      X402_CERT: cert,
      X402_CREDENTIALS: credentials,
      X402_TEXTFILE: textfileDir,
      X402_METRICS_CERT: metricsCert,
      X402_REBOOT_REQUIRED: join(dir, "no-reboot-required"),
      X402_KERNEL_SCRIPTS: kernelScripts("unattended-upgrades", "update-notifier"),
      FAKE_PG_ID: "pg",
      FAKE_PSQL: "0",
      ...env,
    },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (b) => (stdout += b));
  child.stderr.on("data", (b) => (stderr += b));
  const status = await new Promise<number | null>((ok) => child.on("close", ok));
  const lines = readFileSync(out, "utf8").split("\n").filter(Boolean);
  const objects = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
  const values: Record<string, number> = {};
  for (const o of objects) {
    const name = metricOf(o).Name;
    values[name] = o[name] as number;
  }
  let textfiles: Record<string, string> = {};
  try {
    textfiles = Object.fromEntries(
      readdirSync(textfileDir).map((f) => [f, readFileSync(join(textfileDir, f), "utf8")]),
    );
  } catch {
    /* a run whose directory doesn't exist */
  }
  return { values, textfiles, lines, objects, stdout, stderr, status };
}
type Aws = {
  Timestamp: number;
  CloudWatchMetrics: {
    Namespace: string;
    Dimensions: string[][];
    Metrics: { Name: string; Unit: string }[];
  }[];
};
const awsOf = (o: Record<string, unknown>) => o["_aws"] as Aws;
const metricOf = (o: Record<string, unknown>) => awsOf(o).CloudWatchMetrics[0]!.Metrics[0]!;
const at = (s: number) => ({ FAKE_NOW_MS: String(s * 1000) });
const touched = (path: string, mtime: number) => utimesSync(path, mtime, mtime);

describe.skipIf(process.platform !== "linux")("x402-host-probe", () => {
  describe("every line is a catalog series", () => {
    test.each([
      ["a healthy run", {}, []],
      [
        "a run where every check fails",
        {
          X402_OPENBAO_SOCKET: "missing.sock",
          FAKE_PG_ID: "",
          X402_CERT: "/missing",
          X402_CREDENTIALS: "/missing",
        },
        [],
      ],
      ["the watchdog's count", {}, ["count", "watchdog_restarts_total", "testnet"]],
      [
        "a failed end of x402@",
        { SERVICE_RESULT: "exit-code", EXIT_STATUS: "137" },
        ["stopped", "testnet"],
      ],
    ])("%s", async (_, env, args) => {
      const { objects, lines } = await probe(env, args as string[]);
      expect(lines.length).toBeGreaterThan(0);
      for (const [i, o] of objects.entries()) {
        expect(lines[i]!.startsWith(EMF_LINE_PREFIX)).toBe(true);
        const aws = awsOf(o);
        expect(Object.keys(aws)).toEqual(["Timestamp", "CloudWatchMetrics"]);
        expect(Number.isInteger(aws.Timestamp)).toBe(true);
        expect(aws.CloudWatchMetrics).toHaveLength(1);
        const [d] = aws.CloudWatchMetrics;
        expect(d!.Metrics).toHaveLength(1);
        const m = metricOf(o);
        const def = byName(m.Name);
        expect(def, m.Name).toBeDefined();
        expect(d!.Namespace).toBe(def!.namespace);
        expect(m.Unit).toBe(def!.unit);
        for (const set of d!.Dimensions)
          expect(
            seriesDims(def!.name as never, Object.fromEntries(set.map((k) => [k, String(o[k])]))),
          ).toEqual({ ok: true, namespace: "x402-host" });
        expect(Number.isInteger(o[m.Name])).toBe(true);
      }
    });

    test("a run writes each probe metric once, one timestamp, the heartbeat last", async () => {
      const { lines, values, objects, stdout } = await probe();
      expect(Object.keys(values).sort()).toEqual([...PROBE_NAMES].sort());
      expect(lines).toHaveLength(PROBE_NAMES.length);
      expect(new Set(objects.map((o) => awsOf(o).Timestamp)).size).toBe(1);
      expect(lines.at(-1)).toContain('"host_probe_heartbeat":1');
      expect(stdout).toBe("");
    });
  });

  describe("each check", () => {
    test.each([
      ["unsealed", 200, 1],
      ["sealed", 503, 0],
      ["not initialised", 501, 0],
    ])("openbao_up when %s", async (_, code, up) => {
      health = code;
      try {
        expect((await probe()).values["openbao_up"]).toBe(up);
      } finally {
        health = 200;
      }
    });
    test("openbao_up with no socket", async () => {
      expect((await probe({ X402_OPENBAO_SOCKET: "missing.sock" })).values["openbao_up"]).toBe(0);
    });
    test("openbao_up finds testnet's socket under Docker's data root", async () => {
      const env = { X402_OPENBAO_SOCKET: "", FAKE_DOCKER_ROOT: dockerRoot };
      expect((await probe(env)).values["openbao_up"]).toBe(1);
      const r = await probe({ X402_OPENBAO_SOCKET: "", FAKE_DOCKER_ROOT: "" });
      expect(r.values["openbao_up"]).toBe(0);
      expect(r.stderr).toMatch(/docker info/);
    });

    /** Testnet's WAL folder holding `n` segments and the given other files, made for one run. */
    const walFolder = (n: number, others: string[] = []) => {
      const d = join(mkdtempSync(join(dir, "wal-")), "testnet");
      mkdirSync(d);
      for (let i = 1; i <= n; i++) writeFileSync(join(d, String(i).padStart(24, "0")), "");
      for (const f of others) writeFileSync(join(d, f), "");
      return d;
    };
    test.each([
      ["empty", 0, [], 0],
      ["at the limit", 10, [], 0],
      ["over the limit", 11, [], 1],
      ["with copies in progress, which don't count", 10, [".000000010000000000000011", ".x"], 0],
    ])("wal_failing when the folder is %s", async (_, n, others, failing) => {
      const r = await probe({ X402_WAL: dirname(walFolder(n, others as string[])) });
      expect(r.values["wal_failing"]).toBe(failing);
      if (failing) expect(r.stderr).toMatch(/wal: 11 segments wait in .*, over 10/);
    });
    test("wal_failing when the folder is missing or not a folder: never read as empty", async () => {
      const file = mkdtempSync(join(dir, "wal-"));
      writeFileSync(join(file, "testnet"), "");
      for (const path of [join(dir, "no-wal"), file]) {
        const r = await probe({ X402_WAL: path });
        expect(r.values["wal_failing"]).toBe(1);
        expect(r.stderr).toMatch(/wal: can't list/);
      }
    });
    test("wal_failing counts files only, not a folder inside", async () => {
      const d = walFolder(10);
      mkdirSync(join(d, "000000010000000000000099"));
      expect((await probe({ X402_WAL: dirname(d) })).values["wal_failing"]).toBe(0);
    });
    test("wal_failing follows a symlinked folder", async () => {
      const root = mkdtempSync(join(dir, "wal-link-"));
      symlinkSync(walFolder(11), join(root, "testnet"));
      expect((await probe({ X402_WAL: root })).values["wal_failing"]).toBe(1);
    });
    // Root lists any folder: the probe runs as root on the server, so this is about a later change.
    test.skipIf(process.getuid?.() === 0)("wal_failing when the folder can't be read", async () => {
      const d = walFolder(1);
      chmodSync(d, 0o000);
      try {
        const r = await probe({ X402_WAL: dirname(d) });
        expect(r.values["wal_failing"]).toBe(1);
        expect(r.stderr).toMatch(/wal: can't list/);
      } finally {
        chmodSync(d, 0o700);
      }
    });

    test("wal_push_age_seconds from the push's stamp", async () => {
      const now = 2_000_000_000;
      writeFileSync(join(stamps, "wal-push"), "");
      touched(join(stamps, "wal-push"), now - 120);
      expect((await probe(at(now))).values["wal_push_age_seconds"]).toBe(120);
      const r = await probe({ ...at(now), X402_STAMPS: join(dir, "none") });
      expect(r.values["wal_push_age_seconds"]).toBe(NO_AGE);
      expect(r.stderr).toMatch(/wal-push: no stamp/);
    });

    test.each([
      ["copying", { FAKE_PSQL: "0" }, 0],
      ["never copied or copy failing (the SQL's answer)", { FAKE_PSQL: "1" }, 1],
      ["no Postgres running", { FAKE_PG_ID: "" }, 1],
      ["psql failing", { FAKE_PSQL: "", FAKE_PSQL_EXIT: "2" }, 1],
      ["an answer it can't read", { FAKE_PSQL: "0 42" }, 1],
    ])("wal_copy_failing when %s", async (_, env, failing) => {
      expect((await probe(env)).values["wal_copy_failing"]).toBe(failing);
    });

    test("backup and snapshot ages from their stamps", async () => {
      const now = 2_000_000_000;
      writeFileSync(join(stamps, "pgbackrest-backup"), "");
      writeFileSync(join(stamps, "openbao-snapshot"), "");
      touched(join(stamps, "pgbackrest-backup"), now - 3600);
      touched(join(stamps, "openbao-snapshot"), now - 27 * 3600);
      let v = (await probe(at(now))).values;
      expect([v["backup_age_seconds"], v["snapshot_age_seconds"]]).toEqual([3600, 27 * 3600]);
      touched(join(stamps, "pgbackrest-backup"), now + 60); // a clock step back reads as fresh
      expect((await probe(at(now))).values["backup_age_seconds"]).toBe(0);
      v = (await probe({ ...at(now), X402_STAMPS: join(dir, "none") })).values;
      expect([v["backup_age_seconds"], v["snapshot_age_seconds"]]).toEqual([NO_AGE, NO_AGE]);
    });

    test.each([
      ["100 days left", 100 * DAY + 1, 100],
      ["29 days and a bit", 30 * DAY - 1, 29],
      ["expired an hour ago", -3600, -1],
      ["expired a day and a half ago", -1.5 * DAY, -2],
    ])("certificate_days_left with %s", async (_, left, days) => {
      expect((await probe(at(certEnd - left))).values["certificate_days_left"]).toBe(days);
    });
    test.each([
      ["missing", "/missing"],
      ["not a certificate", PROBE],
    ])("certificate %s", async (_, path) => {
      expect((await probe({ X402_CERT: path })).values["certificate_days_left"]).toBe(-1);
    });

    test("reboot_required while Ubuntu's file is there, and not once it is gone", async () => {
      const file = join(dir, "reboot-required");
      writeFileSync(file, "*** System restart required ***\n");
      const waiting = await probe({ X402_REBOOT_REQUIRED: file });
      expect(waiting.values["reboot_required"]).toBe(1);
      rmSync(file);
      const rebooted = await probe({ X402_REBOOT_REQUIRED: file });
      expect(rebooted.values["reboot_required"]).toBe(0);
    });
    test.each([
      ["unattended-upgrades' script alone", ["unattended-upgrades"], 0],
      ["update-notifier's script alone", ["update-notifier"], 0],
      ["neither script, so nothing would make the file", ["zz-update-grub"], 1],
    ])("reboot_required with %s", async (_, scripts, value) => {
      const run = await probe({ X402_KERNEL_SCRIPTS: kernelScripts(...scripts) });
      expect(run.values["reboot_required"]).toBe(value);
    });

    test("credentials_age_seconds from the credentials file", async () => {
      const now = 2_000_000_000;
      touched(credentials, now - 1800);
      expect((await probe(at(now))).values["credentials_age_seconds"]).toBe(1800);
      const missing = await probe({ ...at(now), X402_CREDENTIALS: join(dir, "none") });
      expect(missing.values["credentials_age_seconds"]).toBe(NO_AGE);
      const empty = join(dir, "empty-credentials");
      writeFileSync(empty, "");
      touched(empty, now - 10);
      const r = await probe({ ...at(now), X402_CREDENTIALS: empty });
      expect(r.values["credentials_age_seconds"]).toBe(NO_AGE);
    });
  });

  describe("stopped, x402@'s ExecStopPost", () => {
    test("writes nothing when the unit ended in success", async () => {
      const r = await probe({ SERVICE_RESULT: "success", EXIT_STATUS: "0" }, [
        "stopped",
        "testnet",
      ]);
      expect([r.status, r.lines]).toEqual([0, []]);
    });
    test("counts any other end once, with how it ended as log fields", async () => {
      const r = await probe(
        { SERVICE_RESULT: "exit-code", EXIT_CODE: "killed", EXIT_STATUS: "KILL" },
        ["stopped", "testnet"],
      );
      expect(r.status).toBe(0);
      expect(r.values).toEqual({ facilitator_failures_total: 1 });
      expect(r.objects[0]).toMatchObject({
        result: "exit-code",
        exit_code: "killed",
        exit_status: "KILL",
      });
      expect(awsOf(r.objects[0]!).CloudWatchMetrics[0]!.Dimensions).toEqual([[]]);
    });
    // systemd 255 sets neither when no main process ran: a failed ExecStartPre, a start timeout.
    test("counts a failed start with neither EXIT_ variable set", async () => {
      const r = await probe({ SERVICE_RESULT: "exit-code" }, ["stopped", "testnet"]);
      expect(r.values).toEqual({ facilitator_failures_total: 1 });
      expect(r.objects[0]).toMatchObject({ exit_code: "", exit_status: "" });
    });
    test("keeps a value it can't vouch for out of the line", async () => {
      const r = await probe({ SERVICE_RESULT: 'exit-code"}', EXIT_STATUS: "1\n2" }, [
        "stopped",
        "testnet",
      ]);
      expect(r.values).toEqual({ facilitator_failures_total: 1 });
      expect(r.objects[0]).toMatchObject({ result: "", exit_status: "" });
    });
    test("refuses to run outside systemd", async () => {
      const r = await probe({}, ["stopped", "testnet"]);
      expect([r.status, r.lines]).toEqual([2, []]);
    });
  });

  describe("node_exporter's textfiles", () => {
    /** A textfile's samples, keyed by `name{labels}`. */
    const samples = (text: string) =>
      Object.fromEntries(
        text
          .split("\n")
          .filter((l) => l && !l.startsWith("#"))
          .map((l) => [l.slice(0, l.lastIndexOf(" ")), Number(l.slice(l.lastIndexOf(" ") + 1))]),
      );

    /** The gauges a run writes for each network; the others are the server's own. */
    const PER_NETWORK = new Set([
      "openbao_up",
      "wal_failing",
      "wal_push_age_seconds",
      "wal_copy_failing",
      "backup_age_seconds",
    ]);
    const testnets = (name: string) => `${name}{network="stellar:testnet"}`;

    test("with both networks, each reads its own socket, database, folder and stamps", async () => {
      const now = 2_000_000_000;
      const own = mkdtempSync(join(dir, "stamps-"));
      mkdirSync(join(own, "pubnet"));
      for (const [path, age] of [
        ["wal-push", 10],
        ["pgbackrest-backup", 20],
        ["pubnet/wal-push", 1000],
        ["pubnet/pgbackrest-backup", 2000],
      ] as const) {
        writeFileSync(join(own, path), "");
        touched(join(own, path), now - age);
      }
      const root = mkdtempSync(join(dir, "wal-both-"));
      mkdirSync(join(root, "testnet")); // mainnet's is missing
      const networks = {
        ...at(now),
        X402_NETWORKS: "testnet pubnet",
        X402_STAMPS: own,
        X402_WAL: root,
        X402_OPENBAO_SOCKET: "",
        FAKE_DOCKER_ROOT: dockerRoot, // testnet's socket alone is there
      };
      const r = await probe(networks);
      const s = samples(r.textfiles["host-probe.prom"]!);
      const both = (name: string) => [s[testnets(name)], s[`${name}{network="stellar:pubnet"}`]];
      expect(both("wal_push_age_seconds")).toEqual([10, 1000]);
      expect(both("backup_age_seconds")).toEqual([20, 2000]);
      expect(both("wal_failing")).toEqual([0, 1]);
      expect(both("openbao_up")).toEqual([1, 0]);
      expect(both("wal_copy_failing")).toEqual([0, 1]); // testnet's database alone runs
      const pubnets = await probe({ ...networks, FAKE_PG_SERVICE: "postgres-pubnet" });
      const p = samples(pubnets.textfiles["host-probe.prom"]!);
      expect(p['wal_copy_failing{network="stellar:pubnet"}']).toBe(0);
      const logged = r.objects.filter((o) => metricOf(o).Name === "backup_age_seconds");
      expect(logged.map((o) => o["network"])).toEqual(["stellar:testnet", "stellar:pubnet"]);
    });

    test("a counter's file keeps the networks and the router apart", async () => {
      const t = mkdtempSync(join(dir, "textfile-"));
      await probe({ SERVICE_RESULT: "exit-code" }, ["stopped", "pubnet"], t);
      await probe({}, ["count", "watchdog_restarts_total", "router"], t);
      const r = await probe({}, [], t);
      expect(samples(r.textfiles["facilitator_failures_total.prom"]!)).toEqual({
        'facilitator_failures_total{network="stellar:testnet"}': 0,
        'facilitator_failures_total{network="stellar:pubnet"}': 1,
      });
      expect(samples(r.textfiles["watchdog_restarts_total.prom"]!)).toEqual({
        'watchdog_restarts_total{network="stellar:testnet"}': 0,
        'watchdog_restarts_total{network="stellar:pubnet"}': 0,
        watchdog_restarts_total: 1,
      });
    });

    test("counts every one of several ends at once, as a dockerd crash makes them", async () => {
      const t = mkdtempSync(join(dir, "textfile-"));
      const ends = ["testnet", "pubnet", "testnet", "pubnet", "testnet", "pubnet"];
      await Promise.all(ends.map((n) => probe({ SERVICE_RESULT: "exit-code" }, ["stopped", n], t)));
      const r = await probe({}, [], t);
      expect(samples(r.textfiles["facilitator_failures_total.prom"]!)).toEqual({
        'facilitator_failures_total{network="stellar:testnet"}': 3,
        'facilitator_failures_total{network="stellar:pubnet"}': 3,
      });
    });

    test("a run writes its gauges with the EMF values, each certificate by name", async () => {
      const r = await probe();
      expect(Object.keys(r.textfiles).sort()).toEqual([
        "events.log",
        "facilitator_failures_total.prom",
        "host-probe.prom",
        "watchdog_restarts_total.prom",
      ]);
      const s = samples(r.textfiles["host-probe.prom"]!);
      for (const name of PROBE_NAMES.filter((n) => n !== "certificate_days_left"))
        expect(s[PER_NETWORK.has(name) ? testnets(name) : name], name).toBe(r.values[name]);
      const days = r.values["certificate_days_left"];
      expect(s['certificate_days_left{certificate="cloudwatch-agent"}']).toBe(days);
      // 365 against 200 days, made a moment apart: each sample read its own file.
      const gap = days! - s['certificate_days_left{certificate="metrics-agent"}']!;
      expect(gap === 164 || gap === 165, `gap ${gap}`).toBe(true);
      expect(s["certificate_days_left"]).toBeUndefined();
    });

    test("each counter starts at 0 and keeps its total across runs", async () => {
      const t = mkdtempSync(join(dir, "textfile-"));
      const total = (r: Run, name: string) => samples(r.textfiles[`${name}.prom`]!)[testnets(name)];
      let r = await probe({}, [], t);
      expect([total(r, "watchdog_restarts_total"), total(r, "facilitator_failures_total")]).toEqual(
        [0, 0],
      );
      expect(r.textfiles["watchdog_restarts_total.prom"]).toMatch(
        /^# TYPE watchdog_restarts_total counter\n/,
      );
      await probe({}, ["count", "watchdog_restarts_total", "testnet"], t);
      await probe({}, ["count", "watchdog_restarts_total", "testnet"], t);
      await probe({ SERVICE_RESULT: "exit-code" }, ["stopped", "testnet"], t);
      r = await probe({}, [], t);
      expect([total(r, "watchdog_restarts_total"), total(r, "facilitator_failures_total")]).toEqual(
        [2, 1],
      );
      // A clean stop counts nothing.
      r = await probe({ SERVICE_RESULT: "success" }, ["stopped", "testnet"], t);
      expect(total(r, "facilitator_failures_total")).toBe(1);
      expect(Object.keys(r.textfiles).filter((f) => f.startsWith("."))).toEqual([]); // no temporary left
    });

    test("rewrites every counter file on each run, keeping its total", async () => {
      // ADR 0011's age rule reads every textfile: an event-only file would go stale.
      const t = mkdtempSync(join(dir, "textfile-"));
      await probe({}, [], t);
      await probe({}, ["count", "watchdog_restarts_total", "testnet"], t);
      const file = join(t, "watchdog_restarts_total.prom");
      utimesSync(file, 1_000, 1_000);
      const r = await probe({}, [], t);
      expect(statSync(file).mtimeMs).toBeGreaterThan(1_000_000);
      expect(
        samples(r.textfiles["watchdog_restarts_total.prom"]!)[testnets("watchdog_restarts_total")],
      ).toBe(1);
    });

    test("takes over from a file that held one total for every network", async () => {
      const t = mkdtempSync(join(dir, "textfile-"));
      const old = "# TYPE facilitator_failures_total counter\nfacilitator_failures_total 3\n";
      writeFileSync(join(t, "facilitator_failures_total.prom"), old);
      const r = await probe({}, [], t);
      expect(samples(r.textfiles["facilitator_failures_total.prom"]!)).toEqual({
        'facilitator_failures_total{network="stellar:testnet"}': 0,
        'facilitator_failures_total{network="stellar:pubnet"}': 0,
      });
    });

    test("an events file it can't read fails the run and leaves the counters' files to go stale", async () => {
      const t = mkdtempSync(join(dir, "textfile-"));
      mkdirSync(join(t, "events.log"));
      const r = await probe({}, [], t);
      expect(r.status).toBe(1);
      expect(readdirSync(t).sort()).toEqual(["events.log", "host-probe.prom"]);
      expect(r.stderr).toMatch(/can't count facilitator_failures_total/);
    });

    test("a directory it can't write fails the run, and the EMF lines still go out", async () => {
      const r = await probe({}, [], join(dir, "no-such-dir"));
      expect(r.status).toBe(1);
      expect(r.lines).toHaveLength(PROBE_NAMES.length);
      expect(r.stderr).toMatch(/can't write host-probe\.prom/);
    });
  });

  describe("robustness", () => {
    test("a check that fails leaves the others and says why on stderr", async () => {
      const r = await probe({ FAKE_PSQL: "", FAKE_PSQL_EXIT: "1" });
      expect(r.status).toBe(0);
      expect(r.values["openbao_up"]).toBe(1);
      expect(r.values["host_probe_heartbeat"]).toBe(1);
      expect(r.stderr).toMatch(/wal: psql in pg failed/);
    });
    test("an output it can't append to fails the run", async () => {
      const r = await probe({ X402_HOST_EMF: join(dir, "no-dir", "x.log") });
      expect(r.status).toBe(1);
    });
    test("count takes only a host counter", async () => {
      expect((await probe({}, ["count", "openbao_up", "testnet"])).status).toBe(2);
      const unknown = await probe({}, ["count", "nope_total", "testnet"]);
      expect([unknown.status, unknown.lines]).toEqual([2, []]);
      const nobody = await probe({}, ["count", "watchdog_restarts_total"]);
      expect([nobody.status, nobody.lines]).toEqual([2, []]);
      const ok = await probe({}, ["count", "facilitator_failures_total", "testnet"]);
      expect(ok.values).toEqual({ facilitator_failures_total: 1 });
    });
    test("an unknown mode writes nothing", async () => {
      const r = await probe({}, ["nope"]);
      expect([r.status, r.lines]).toEqual([2, []]);
    });
  });
});
