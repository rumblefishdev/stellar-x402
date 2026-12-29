// The units and the rotation against the files table and each other (lore 0027 server-side spine:
// AD-2, AD-8, AD-9, AD-10, AD-13): every file is rotated by exactly one glob, the probe writes
// where the agent reads, and the signing helper's unit has the settings
// whose absence would leave the agent without keys.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { byName } from "@stellar-x402/metrics-catalog";
import { describe, expect, test } from "vitest";
import { absolute, FILES, SERVER_DIR, TESTNET_DIR } from "./files.js";

const DEPLOY = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string) => readFileSync(`${DEPLOY}/${path}`, "utf8");
/** Exec lines may continue with a trailing backslash: joined, so a setting reads as one line. */
const unit = (name: string) => read(`systemd/${name}`).replace(/\\\n\s*/g, " ");
const settings = (text: string, key: string) =>
  [...text.matchAll(new RegExp(`^${key}=(.*)$`, "gm"))].map((m) => m[1]!.trim());

/** A logrotate glob as a regex: `*` stays within one path segment. */
const globRe = (glob: string) =>
  new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*")}$`);

describe("the rotation", () => {
  const conf = read("logrotate/x402-logs.conf");
  const globs = conf
    .split("\n")
    .filter((l) => l.startsWith("/"))
    .flatMap((l) => l.replace(/\s*\{\s*$/, "").split(/\s+/));

  test("rotates every file with exactly one glob", () => {
    expect(globs.length).toBeGreaterThan(0);
    for (const row of FILES) {
      const hits = globs.filter((g) => globRe(g).test(absolute(row)));
      expect(hits, row.path).toHaveLength(1);
    }
  });

  test("copies and truncates, bounded in size, count and age, its own state elsewhere", () => {
    for (const directive of [
      "copytruncate",
      "daily",
      "maxsize 100M",
      "rotate 10",
      "maxage 30",
      "compress",
      "delaycompress",
      "missingok",
      "ifempty",
    ])
      expect(conf).toMatch(new RegExp(`^\\s+${directive}$`, "m"));
    expect(conf).not.toMatch(/^\s+(create|su|postrotate)\b/m);
    // The hub's privacy policy keeps log lines up to 30 days (0106). `size` would override
    // `daily`, and maxage is read only when a file rotates: a quiet file must still rotate daily,
    // empty or not, so its old rotations go.
    expect(conf).not.toMatch(/^\s+(size|notifempty|weekly|monthly|yearly)\b/m);
    const service = unit("x402-logrotate.service");
    expect(settings(service, "ExecStart")).toEqual([
      "/usr/sbin/logrotate --state /var/lib/x402-logrotate/status /etc/x402/logrotate.conf",
    ]);
  });
});

describe("the timers", () => {
  // Off the facilitator's EMF flush at :00, and the probe off the rotation.
  test.each([
    ["x402-host-probe", "*-*-* *:*:30"],
    ["x402-logrotate", "*:00/10:20"],
    ["x402-cloudwatch-credentials", "hourly"],
    ["x402-openbao-snapshot", "*-*-* 03:15:00 UTC"],
    ["x402-backup-testnet@", "*-*-* 02:30:00 UTC"],
  ])("%s runs at %s, to the second, and its oneshot has a timeout", (name, calendar) => {
    const timer = unit(`${name}.timer`);
    expect(settings(timer, "OnCalendar")).toEqual([calendar]);
    expect(settings(timer, "AccuracySec")).toEqual(["1s"]);
    expect(settings(timer, "WantedBy")).toEqual(["timers.target"]);
    const service = unit(`${name}.service`);
    expect(settings(service, "Type")).toEqual(["oneshot"]);
    expect(settings(service, "TimeoutStartSec")).toHaveLength(1);
    // Started by the timer only, so the service has nothing to enable.
    expect(service).not.toMatch(/^\[Install\]/m);
  });

  test("the probe writes where the agent reads, and its unit doesn't redirect it", () => {
    const host = FILES.find((r) => r.stream === "host" && r.group === "metrics")!;
    expect(read("libexec/x402-host-probe")).toContain(`: "\${X402_HOST_EMF:=${absolute(host)}}"`);
    const service = unit("x402-host-probe.service");
    expect(service).not.toMatch(/^Standard(Output|Error)=/m);
    expect(settings(service, "ExecStart")).toEqual(["/usr/local/libexec/x402/x402-host-probe"]);
  });
});

describe("the signing helper's unit", () => {
  const service = unit("x402-cloudwatch-credentials.service");
  const exec = settings(service, "ExecStart")[0] ?? "";
  const flag = (name: string) => exec.match(new RegExp(`--${name} (\\S+)`))?.[1];

  test("asks once for a 12-hour session, under the agent's profile", () => {
    expect(exec).toMatch(/^\/usr\/local\/bin\/aws_signing_helper update --once /);
    expect(flag("session-duration")).toBe("43200");
    expect(flag("profile")).toBe("AmazonCloudWatchAgent");
    expect(read("cloudwatch-agent/common-config.toml")).toContain(
      'shared_credential_profile = "AmazonCloudWatchAgent"',
    );
  });

  test("writes the file the agent reads, kept between runs", () => {
    expect(settings(service, "Environment")).toContain(
      "AWS_SHARED_CREDENTIALS_FILE=/run/x402-cloudwatch/credentials",
    );
    expect(read("cloudwatch-agent/common-config.toml")).toContain(
      'shared_credential_file = "/run/x402-cloudwatch/credentials"',
    );
    expect(read("libexec/x402-host-probe")).toContain(
      ': "${X402_CREDENTIALS:=/run/x402-cloudwatch/credentials}"',
    );
    expect(settings(service, "RuntimeDirectory")).toEqual(["x402-cloudwatch"]);
    expect(settings(service, "RuntimeDirectoryMode")).toEqual(["0700"]);
    // `restart` or the default would remove the directory, and the keys, after every run.
    expect(settings(service, "RuntimeDirectoryPreserve")).toEqual(["yes"]);
    // With it, the hourly start would find the unit active and do nothing.
    expect(service).not.toMatch(/^RemainAfterExit=/m);
  });

  test("runs as cwagent, with the key only through systemd's credentials", () => {
    expect(settings(service, "User")).toEqual(["cwagent"]);
    expect(settings(service, "LoadCredentialEncrypted")).toEqual([
      "cloudwatch-agent-key:/srv/x402/production/creds/cloudwatch-agent-key.cred",
    ]);
    expect(flag("private-key")).toBe("%d/cloudwatch-agent-key");
  });

  test("the probe writes its textfiles where node_exporter reads them", () => {
    const dir = read("metrics/compose.yaml").match(
      /--collector\.textfile\.directory=\/host(\S+)/,
    )![1]!;
    expect(read("ansible/playbook.yaml")).toContain(
      `- { path: ${dir}, owner: root, mode: "0755" }`,
    );
    expect(read("libexec/x402-host-probe")).toContain(`: "\${X402_TEXTFILE:=${dir}}"`);
  });

  test("reads the metrics agent's certificate where the playbook puts it", () => {
    const dest = read("ansible/playbook.yaml").match(
      /- name: The metrics agent's certificate\n[\s\S]*?dest: (\S+)/,
    )![1]!;
    expect(read("libexec/x402-host-probe")).toContain(`: "\${X402_METRICS_CERT:=${dest}}"`);
  });

  test("reads the one certificate path the probe watches", () => {
    expect(flag("certificate")).toBe("/srv/x402/production/cloudwatch-agent.crt");
    expect(read("libexec/x402-host-probe")).toContain(`: "\${X402_CERT:=${flag("certificate")}}"`);
  });

  test("waits for the network, and retries a failed run", () => {
    expect(settings(service, "Wants")).toContain("network-online.target");
    expect(settings(service, "After")).toContain("network-online.target");
    expect(settings(service, "Restart")).toEqual(["on-failure"]);
    expect(settings(service, "RestartSec")).toEqual(["60s"]);
  });

  test("talks to the standard regional endpoint, with the ARNs from the playbook's file", () => {
    expect(flag("endpoint")).toBe("https://rolesanywhere.eu-central-1.amazonaws.com");
    expect(settings(service, "EnvironmentFile")).toEqual(["/etc/x402/cloudwatch-credentials.env"]);
    for (const [f, v] of [
      ["trust-anchor-arn", "${TRUST_ANCHOR_ARN}"],
      ["profile-arn", "${PROFILE_ARN}"],
      ["role-arn", "${ROLE_ARN}"],
    ])
      expect(flag(f!), f).toBe(v);
  });

  test("the agent waits for its first run at boot, and nothing waits for the agent", () => {
    const dropIn = unit("amazon-cloudwatch-agent.service.d/x402.conf");
    expect(settings(dropIn, "Wants")).toEqual(["x402-cloudwatch-credentials.service"]);
    expect(settings(dropIn, "After")).toEqual(["x402-cloudwatch-credentials.service"]);
    expect(dropIn).not.toMatch(/^(Environment|User|ExecStart)=/m);
    for (const file of readdirSync(`${DEPLOY}/systemd`).filter((f) => /\.(service|timer)$/.test(f)))
      for (const key of ["Requires", "Requisite", "BindsTo", "PartOf", "After", "Wants"])
        for (const value of settings(unit(file), key))
          expect(value, `${file} ${key}`).not.toMatch(/amazon-cloudwatch-agent/);
  });
});

// The dual-stack endpoints have AAAA records, and IPv6 would leave from an address the role's
// aws:SourceIp refuses (AD-8).
test("nothing under deploy/ points AWS at a dual-stack or overridden endpoint", () => {
  const files = (dir: string): string[] =>
    readdirSync(`${DEPLOY}/${dir}`, { withFileTypes: true }).flatMap((e) =>
      e.isDirectory()
        ? ["node_modules", "test"].includes(e.name)
          ? []
          : files(`${dir}${e.name}/`)
        : [`${dir}${e.name}`],
    );
  for (const file of files("")) {
    const text = read(file);
    expect(text, file).not.toMatch(/api\.aws|endpoint_override|AWS_ENDPOINT_URL/);
    expect(text, file).not.toMatch(/dualstack[^\n]*(true|=\s*1)/i);
  }
});

describe("the units' output", () => {
  const services = readdirSync(`${DEPLOY}/systemd`).filter((f) => f.endsWith(".service"));
  /** Testnet's own units run as its network's instance (0126), the others as the shared unit's. */
  const TESTNET_UNITS = ["x402@.service", "x402-db-testnet@.service", "x402-deploy@.service"];
  /** Mainnet's own, as its network's instance (ADR 0016). */
  const PUBNET_UNITS = ["x402-db-pubnet@.service"];
  /** Each unit's append: paths, with %i as the instance it runs as. */
  const instance = (file: string) =>
    TESTNET_UNITS.includes(file)
      ? TESTNET_DIR
      : PUBNET_UNITS.includes(file)
        ? "pubnet"
        : SERVER_DIR;
  const appends = (file: string) =>
    [...unit(file).matchAll(/^Standard(Output|Error)=append:(.*)$/gm)].map((m) =>
      m[2]!.trim().replaceAll("%i", instance(file)),
    );
  const writers: Record<string, string> = {
    "x402@.service": "facilitator",
    "x402-db-testnet@.service": "postgres-testnet",
    "x402-tunnel@.service": "cloudflared",
    "x402-openbao.service": "openbao",
    "x402-deploy@.service": "deploy",
    "x402-portal@.service": "portal",
    "x402-portal-deploy@.service": "portal-deploy",
    "x402-metrics.service": "metrics-agent",
  };
  /** The oneshots that start no container of their own. */
  const deploys = ["x402-deploy@.service", "x402-portal-deploy@.service"];

  test("every file a unit appends to is a row, and every unit's row has its unit", () => {
    const rows = new Set(FILES.map(absolute));
    for (const file of services)
      for (const path of appends(file)) expect(rows.has(path), `${file}: ${path}`).toBe(true);
    for (const [file, stream] of Object.entries(writers)) {
      const mine = FILES.filter((r) => r.group === "app" && r.stream === stream).map(absolute);
      expect(appends(file), file).toEqual(expect.arrayContaining(mine));
    }
  });

  test("only the facilitator splits stdout and stderr; the others write both in order", () => {
    expect(appends("x402@.service")).toEqual([
      `/var/log/x402/${TESTNET_DIR}/facilitator.log`,
      `/var/log/x402/${TESTNET_DIR}/facilitator.err.log`,
    ]);
    for (const file of Object.keys(writers).filter((f) => f !== "x402@.service")) {
      expect(appends(file), file).toHaveLength(1);
      expect(settings(unit(file), "StandardError"), file).toEqual(["inherit"]);
    }
  });

  test("every docker compose up writes raw lines", () => {
    // The metrics agent's file runs two containers: the prefix says which one wrote a line.
    const prefixed = ["x402-metrics.service"];
    for (const file of Object.keys(writers).filter(
      (f) => !deploys.includes(f) && !prefixed.includes(f),
    )) {
      const ups = settings(unit(file), "ExecStart").filter((e) => / up /.test(e));
      expect(ups, file).toHaveLength(1);
      expect(ups[0], file).toMatch(/ up --no-log-prefix --no-color /);
    }
  });

  // An Exec line that prints into a full disk fails, and with it the start (the spike).
  test("the wait loops print nothing", () => {
    for (const file of ["x402-db-testnet@.service", "x402-openbao.service"])
      for (const post of settings(unit(file), "ExecStartPost"))
        expect(post, file).toMatch(/exec -T [^;]*> \/dev\/null 2>&1;/);
  });

  test("OpenBao's unit waits for the socket of every network", () => {
    const sockets = [...read("openbao/config.hcl").matchAll(/"(\/run\/openbao\/.+\.sock)"/g)];
    expect(sockets).toHaveLength(2);
    const [wait] = settings(unit("x402-openbao.service"), "ExecStartPost");
    expect(wait).toContain(sockets.map(([, socket]) => `-S ${socket}`).join(" -a "));
  });

  test("no unit re-owns a shared directory or changes its files' mode", () => {
    for (const file of services) {
      const text = unit(file);
      expect(text, file).not.toMatch(/^(LogsDirectory|StateDirectory|UMask)=/m);
    }
  });

  test("x402@ counts every end but a success, without ever failing for it", () => {
    expect(settings(unit("x402@.service"), "ExecStopPost")).toEqual([
      "-/usr/local/libexec/x402/x402-host-probe stopped %i",
    ]);
  });

  test("x402@ takes Compose's 130 after a planned stop as a success, and nothing else", () => {
    // Without it, every deploy and drain counted facilitator_failures_total (0027's drill).
    expect(settings(unit("x402@.service"), "SuccessExitStatus")).toEqual(["130"]);
  });

  test("x402@ starts the facilitator with the search model it depends on (ADR 0014)", () => {
    // `--no-deps` would skip depends_on, and the model would never start on the server.
    expect(settings(unit("x402@.service"), "ExecStart")).toEqual([
      "/usr/local/libexec/x402/x402-compose %i up --no-log-prefix --no-color --pull never --exit-code-from facilitator facilitator",
    ]);
  });

  test("no two networks on the server share a subnet: Docker refuses the second one", () => {
    const subnets = ["testnet/compose.yaml", "metrics/compose.yaml"].flatMap((path) =>
      [...read(path).matchAll(/subnet: (\S+)/g)].map((m) => m[1]!),
    );
    expect(subnets.length).toBeGreaterThanOrEqual(4);
    expect(new Set(subnets).size).toBe(subnets.length);
  });

  test("the search model runs from the facilitator's image, capped, restarted, on its own network, never waited for (ADR 0014)", () => {
    const compose = read("testnet/compose.yaml");
    const model = compose.match(/^ {2}search-model:\n((?: {4}.*\n|\n)*)/m)?.[1] ?? "";
    expect(model).toContain("image: ${FACILITATOR_IMAGE:?set from digest by x402-compose}");
    expect(model).toContain("command: [node, /search-model/dist/main.js]");
    expect(model).toContain("restart: unless-stopped");
    expect(model).toContain("mem_limit: 768m");
    expect(model).toContain("cpus: 1");
    expect(compose).toMatch(/depends_on:\n\s+search-model:\n\s+condition: service_started/);
    expect(model).toMatch(/networks:\n\s+- search\n/);
    // Its health is checked as the facilitator's is, on its own port.
    expect(model).toContain(
      "fetch('http://127.0.0.1:8080/health',{signal:AbortSignal.timeout(5000)})",
    );
    expect(model).toMatch(/interval: 10s\n\s+timeout: 5s\n\s+start_period: 30s\n\s+retries: 3\n/);
    // The facilitator alone reaches it, over a network with no way out.
    const facilitator = compose.match(/^ {2}facilitator:\n((?: {4}.*\n|\n)*)/m)?.[1] ?? "";
    expect(facilitator).toMatch(/networks:\n(?: {6,}.*\n)* {6}search:\n/);
    expect(compose).toMatch(
      /^ {2}search:\n {4}name: x402-production-search\n {4}internal: true\n/m,
    );
    expect(read("../apps/facilitator/Dockerfile")).toContain("ENV ORT_DISABLE_TELEMETRY=1");
  });

  test("the watchdog finds the facilitator by the directory its unit runs Compose in", () => {
    // Not by the project's name, which a directory renamed by network keeps (ADR 0016).
    const watchdog = read("libexec/x402-watchdog");
    expect(watchdog).toContain('"label=com.docker.compose.project.working_dir=/srv/x402/$dir"');
    expect(watchdog).not.toContain("com.docker.compose.project=");
    expect(settings(unit("x402@.service"), "WorkingDirectory")).toEqual(["/srv/x402/%i"]);
  });

  test("every count the scripts write is a host counter of the catalog", () => {
    const calls = readdirSync(`${DEPLOY}/libexec`).flatMap((f) => [
      ...read(`libexec/${f}`).matchAll(/x402-host-probe count ([a-z0-9_]+)/g),
    ]);
    expect(calls.map((m) => m[1])).toEqual(["watchdog_restarts_total"]);
    for (const m of calls) {
      const def = byName(m[1]!);
      expect(def?.namespace, m[1]).toBe("x402-host");
      expect(def?.kind, m[1]).toBe("counter");
    }
  });

  test("every oneshot a timer starts has a timeout", () => {
    for (const timer of readdirSync(`${DEPLOY}/systemd`).filter((f) => f.endsWith(".timer"))) {
      const service = timer.replace(/\.timer$/, ".service");
      expect(settings(unit(service), "TimeoutStartSec"), service).toHaveLength(1);
    }
  });

  // Under set -e, a failed echo into a full disk ended the deploy before its rollback.
  test.each(["x402-deploy", "x402-app-deploy"])(
    "%s prints only through say, which ignores a failed write",
    (name) => {
      const script = read(`libexec/${name}`);
      expect(script).toContain(`say() { printf '%s\\n' "$*" || :; }`);
      expect(script).not.toMatch(/^\s*(echo|printf '%s\\n' "\$\w+" >&2)\b/m);
      expect(script.match(/\becho\b/g)).toBeNull();
    },
  );
});

// OpenBao's snapshot job against the probe, the playbook and ADR 0013 (task 0026).
describe("the snapshot job", () => {
  const script = read("libexec/x402-openbao-snapshot");
  const playbook = read("ansible/playbook.yaml");
  const defaultOf = (name: string) =>
    script.match(new RegExp(`: "\\$\\{${name}:=([^}]+)\\}"`))?.[1];

  test("touches the stamp the probe reads, as its last step", () => {
    expect(defaultOf("X402_STAMPS")).toBe("/var/lib/x402/last-ok");
    expect(read("libexec/x402-host-probe")).toContain(': "${X402_STAMPS:=/var/lib/x402/last-ok}"');
    expect(read("libexec/x402-host-probe")).toContain("stamp_age openbao-snapshot");
    const steps = [
      "borg create ",
      "borg prune ",
      "borg compact",
      'touch "$X402_STAMPS/openbao-snapshot"',
    ];
    const at = steps.map((s) => script.indexOf(s));
    expect(
      at.every((i) => i >= 0),
      at.join(),
    ).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
  });

  test("retries a failed run the same night, well inside the 26-hour alarm", () => {
    const service = unit("x402-openbao-snapshot.service");
    expect(settings(service, "Restart")).toEqual(["on-failure"]);
    expect(settings(service, "RestartSec")).toEqual(["20min"]);
  });

  // Without the limit a failure that lasts retried every 20 minutes all day, each try a login to
  // OpenBao and an SSH session to the shared box (0123, D2).
  test("stops after the run and two retries, until the next night's timer", () => {
    const service = unit("x402-openbao-snapshot.service");
    const inUnit = service.slice(service.indexOf("[Unit]"), service.indexOf("[Service]"));
    expect(settings(inUnit, "StartLimitIntervalSec")).toEqual(["3h"]);
    expect(settings(inUnit, "StartLimitBurst")).toEqual(["3"]);
    // The limit counts starts inside the window, from a burst's first. A window shorter than
    // three whole tries lets the first start leave it before the fourth, and the retries never
    // stop; one of a day or more refuses every next night's run after a failed one.
    const minutes = (key: string, unset?: number) => {
      const value = settings(service, key)[0];
      if (value === undefined && unset !== undefined) return unset;
      const [, n, unitOfTime] = /^(\d+)(h|min|s)$/.exec(value ?? "") ?? [];
      expect(unitOfTime, key).toBeDefined();
      return Number(n) * ({ h: 60, min: 1, s: 1 / 60 }[unitOfTime as "h" | "min" | "s"] ?? 0);
    };
    const tries = Number(settings(inUnit, "StartLimitBurst")[0]);
    // A try that reaches its timeout is stopped, which takes up to TimeoutStopSec (systemd's 90 s
    // when the unit sets none), before the wait for the next one starts.
    const wholeTry =
      minutes("TimeoutStartSec") + minutes("TimeoutStopSec", 1.5) + minutes("RestartSec");
    expect(minutes("StartLimitIntervalSec")).toBeGreaterThan(tries * wholeTry);
    expect(minutes("StartLimitIntervalSec")).toBeLessThan(24 * 60);
  });

  // x402-creds decrypts into a dot file named by its pid and renames it: a decrypt that stops
  // between the two leaves the dot file, which the script's own test can't reach (it runs on
  // plain files).
  test("cleans up a half-decrypted credential too", () => {
    const creds = read("libexec/x402-creds");
    expect(creds).toContain("tmp=$dst/.$name.$$");
    expect(creds).toContain('mv -f "$tmp" "$dst/$name"');
    expect(script).toContain('rm -f "$run/$c" "$run/.$c".*');
  });

  test("fails on any step, and keeps both AppRole IDs off the command line", () => {
    expect(script).toMatch(/^#!\/bin\/bash\n/);
    expect(script).toContain("set -euo pipefail");
    expect(script).toContain("auth/approle/login -)");
    expect(script).not.toMatch(/role_id=\$|secret_id=\$/);
  });

  test("pins the Storage Box's host key where the playbook puts it", () => {
    expect(defaultOf("X402_KNOWN_HOSTS")).toBe("/etc/x402/storage-box.known_hosts");
    expect(playbook).toContain("dest: /etc/x402/storage-box.known_hosts");
    expect(script).toContain(
      "-o StrictHostKeyChecking=yes -o UserKnownHostsFile=$X402_KNOWN_HOSTS",
    );
    const pinned = read("ansible/files/storage-box.known_hosts")
      .split("\n")
      .filter((l) => l && !l.startsWith("#"));
    // ed25519 for OpenSSH (Borg, sub2); for pgBackRest's own account (sub4) ed25519 and ECDSA,
    // which libssh2 offers first (0026). The same box, so the same keys under both names.
    expect(pinned).toHaveLength(3);
    expect(pinned[0]).toMatch(/^\[u595862-sub2\.your-storagebox\.de\]:23 ssh-ed25519 \S+$/);
    expect(pinned[1]).toMatch(/^\[u595862-sub4\.your-storagebox\.de\]:23 ssh-ed25519 \S+$/);
    expect(pinned[2]).toMatch(/^\[u595862-sub4\.your-storagebox\.de\]:23 ecdsa-sha2-nistp521 \S+$/);
    expect(pinned[1]?.split(" ")[2]).toBe(pinned[0]?.split(" ")[2]);
  });

  test("decrypts its credentials from the directory the playbook makes", () => {
    expect(script).toContain("creds=(storage-box-ssh-key borg-passphrase)");
    expect(script).toContain("creds+=(snapshot-role-id snapshot-secret-id)");
    expect(script).toContain('x402-creds backup "${creds[@]/%/:0}"');
    expect(playbook).toContain('{ path: /srv/x402/backup/creds, owner: root, mode: "0700" }');
    expect(read("libexec/x402-creds")).toContain("src=/srv/x402/$1/creds");
  });

  test("keeps 14 daily archives (ADR 0013)", () => {
    expect(script).toContain("--keep-daily 14");
  });

  test("the policy allows the snapshot and nothing else", () => {
    const policy = read("openbao/x402-snapshot.hcl").replace(/^#.*\n/gm, "");
    expect([...policy.matchAll(/^path "([^"]+)"/gm)].map((m) => m[1])).toEqual([
      "sys/storage/raft/snapshot",
    ]);
    expect(policy).toContain('capabilities = ["read"]');
  });
});

// Compose interpolates the whole file, so a unit that runs `docker compose` without the facilitator
// must set every variable `testnet/compose.yaml` requires (code review of 0048: CI's
// production-postgres job checks only the database unit).
describe("the units that run compose without the facilitator", () => {
  const required = [...read("testnet/compose.yaml").matchAll(/\$\{([A-Z0-9_]+):\?/g)].map(
    (m) => m[1]!,
  );

  test.each([
    "x402-db-testnet@.service",
    "x402-wal-testnet@.service",
    "x402-backup-testnet@.service",
  ])("%s sets every variable compose.yaml requires", (name) => {
    const set = settings(unit(name), "Environment")
      .flatMap((line) => line.split(/\s+/))
      .map((pair) => pair.split("=")[0]);
    expect(required.length).toBeGreaterThan(0);
    expect(set).toEqual(expect.arrayContaining(required));
  });

  test("the playbook checks .env for every one compose.yaml reads from it", () => {
    const fromEnv = required.filter((name) => name !== "FACILITATOR_IMAGE");
    const playbook = read("ansible/playbook.yaml");
    for (const name of fromEnv) expect(playbook).toContain(`- ${name}\n`);
  });
});

// pgBackRest's units (ADR 0011, task 0026).
describe("pgBackRest's units", () => {
  const MARKER = "/var/lib/x402/pgbackrest-stanza.testnet";

  test("Postgres's data becomes 5432's before Postgres or its password file is touched", () => {
    expect(settings(unit("x402-db-testnet@.service"), "ExecStartPre")).toEqual([
      "/usr/local/libexec/x402/x402-pg-owner x402-production-postgres-testnet",
      "/usr/local/libexec/x402/x402-creds %i postgres-password.testnet:5432",
    ]);
    // The volume the unit chowns is the one the compose file mounts, by its name alone: a unit
    // instance or a directory renamed by network keeps the same data (ADR 0016).
    const compose = read("testnet/compose.yaml");
    expect(compose).toContain(
      "  postgres-testnet:\n    external: true\n    name: x402-production-postgres-testnet\n",
    );
    const script = read("libexec/x402-pg-owner");
    // The top directory last: its owner says the whole chown finished.
    expect(script.indexOf("find ")).toBeLessThan(script.indexOf('chown 5432:5432 "$dir"'));
  });

  test("nothing runs before stanza-create's marker, at boot either", () => {
    for (const file of [
      "x402-wal-testnet@.path",
      "x402-wal-testnet@.service",
      "x402-backup-testnet@.service",
    ])
      expect(settings(unit(file), "ConditionPathExists"), file).toEqual([MARKER]);
  });

  // archive_command's dot-named copy in progress, or one left by a copy that died, isn't a
  // segment: with DirectoryNotEmpty it started pushes with nothing to send until the start limit.
  test("the push runs when a segment waits, and waits a minute after a failure", () => {
    const path = unit("x402-wal-testnet@.path");
    expect(settings(path, "PathExistsGlob")).toEqual(["/var/lib/x402/wal/testnet/[0-9A-F]*"]);
    expect(settings(path, "DirectoryNotEmpty")).toEqual([]);
    const push = unit("x402-wal-testnet@.service");
    expect(settings(push, "ExecStart")).toEqual([
      "/usr/local/libexec/x402/x402-pgbackrest-push testnet",
    ]);
    expect(settings(push, "ExecStopPost")).toEqual([
      `/bin/sh -c 'test "$$SERVICE_RESULT" = success || sleep 60'`,
    ]);
    // Short runs while segments keep arriving would trip the default limit and stop the path
    // unit for good (Karol's review of PR 2).
    expect(settings(push, "StartLimitIntervalSec")).toEqual(["0"]);
  });

  // The probe overrides nothing on the server: a default that drifted to another folder would
  // count 0 forever (wal-failing silent), and every host-probe test sets its own folder.
  test("the probe reads the folder the push drains and the stamp the push touches", () => {
    const probe = read("libexec/x402-host-probe");
    const push = read("libexec/x402-pgbackrest-push");
    const folder = "/var/lib/x402/wal/testnet";
    expect(probe).toContain(': "${X402_WAL:=/var/lib/x402/wal}"');
    expect(probe).toContain("waiting=$X402_WAL/$network\n");
    expect(settings(unit("x402-wal-testnet@.path"), "PathExistsGlob")).toEqual([
      `${folder}/[0-9A-F]*`,
    ]);
    expect(read("testnet/compose.yaml")).toContain(
      `\${WAL_DIR_TESTNET:-${folder}}:/pgbackrest-wal`,
    );
    expect(read("ansible/playbook.yaml")).toContain(`path: ${folder}, owner: x402-pg`);
    expect(probe).toContain(': "${X402_STAMPS:=/var/lib/x402/last-ok}"');
    expect(push).toContain(': "${X402_LAST_OK:=/var/lib/x402/last-ok}"');
    expect(push).toContain('touch "$X402_LAST_OK/wal-push"');
    expect(probe).toContain('stamp_age "${stamps}wal-push"');
  });

  // Ubuntu's own paths: a wrong one would show no pending reboot forever.
  test("the probe reads Ubuntu's reboot file and the folder of its kernel scripts", () => {
    const probe = read("libexec/x402-host-probe");
    expect(probe).toContain(': "${X402_REBOOT_REQUIRED:=/var/run/reboot-required}"');
    expect(probe).toContain(': "${X402_KERNEL_SCRIPTS:=/etc/kernel/postinst.d}"');
  });

  test("the backup is full, touches its stamp, and retries like the snapshot job", () => {
    const backup = unit("x402-backup-testnet@.service");
    expect(settings(backup, "ExecStart")[0]).toMatch(
      / pgbackrest-testnet --stanza=testnet --type=full backup$/,
    );
    expect(settings(backup, "ExecStartPost")).toEqual([
      "/usr/bin/touch /var/lib/x402/last-ok/pgbackrest-backup",
    ]);
    expect(settings(backup, "Restart")).toEqual(["on-failure"]);
    expect(settings(backup, "StartLimitBurst")).toEqual(["3"]);
  });

  test("both decrypt the key and the passphrase for 5432", () => {
    for (const file of ["x402-wal-testnet@.service", "x402-backup-testnet@.service"])
      expect(settings(unit(file), "ExecStartPre"), file).toEqual([
        "/usr/local/libexec/x402/x402-creds %i storage-box-ssh-key:5432 pgbackrest-cipher.conf:5432",
      ]);
  });

  // The settings a rename or an edit would break without any other test failing (code review of
  // PR 2): pgBackRest's backup and check refuse an archive_command without "pgbackrest".
  test("compose.yaml keeps Postgres and pgBackRest as the design needs them", () => {
    const compose = read("testnet/compose.yaml");
    const service = (name: string) =>
      compose.match(new RegExp(`^ {2}${name}:\\n((?: {4}.*\\n|\\n)*)`, "m"))?.[1] ?? "";
    const postgres = service("postgres-testnet");
    expect(postgres).toContain('user: "5432:5432"');
    // Without it pg_isready, the unit's readiness, answers "no attempt" as a uid without a name.
    expect(postgres).toMatch(/^ {6}PGUSER: postgres$/m);
    expect(postgres).toMatch(
      /source: postgres-testnet\n\s+target: \/var\/lib\/postgresql\n\s+volume:\n\s+nocopy: true/,
    );
    expect(postgres).toContain("- archive_mode=on");
    const archive = postgres.match(/- archive_command=(.*)/)?.[1] ?? "";
    expect(archive).toContain("/pgbackrest-wal/");
    // A retry that finds its segment already there syncs the folder too: the rename may not have
    // been (Karol's review of PR 2).
    expect(archive).toMatch(/cmp -s %p \/pgbackrest-wal\/%f && sync \/pgbackrest-wal;/);
    // pg_hba trusts the socket, and the entrypoint makes its directory 3775 (Adam's review).
    expect(postgres).toContain("- unix_socket_permissions=0700");
    const pgbackrest = service("pgbackrest-testnet");
    expect(pgbackrest).toContain("read_only: true");
    expect(pgbackrest).toContain("- postgres-testnet:/var/lib/postgresql:ro");
    expect(pgbackrest).toContain("- pgbackrest-lock-testnet:/tmp/pgbackrest");
    expect(pgbackrest).toMatch(
      /source: pgbackrest-cipher\.conf\n\s+target: \/etc\/pgbackrest\/conf\.d\/cipher\.conf/,
    );
    expect(pgbackrest).not.toMatch(/^\s+environment:/m);
    for (const volume of ["postgres-socket-testnet", "pgbackrest-lock-testnet"])
      expect(compose).toMatch(
        new RegExp(`^ {2}${volume}:\\n(?: {4}.*\\n)*? {6}o: uid=5432,gid=5432,mode=0700`, "m"),
      );
  });
});
