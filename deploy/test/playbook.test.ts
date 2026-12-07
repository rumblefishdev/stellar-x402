// The playbook against the files table, the units and the spine's rules for it (lore 0027
// server-side spine AD-2, AD-11, AD-13, AD-14): the directories and files it makes are the
// table's, it makes them before it copies a unit that writes there, it fetches pinned versions,
// and it starts no CloudWatch unit itself. Also the certificate check it runs.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";
import { absolute, AWS_ENV, FILES, LOG_ROOT, SERVER_DIR } from "./files.js";

const DEPLOY = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string) => readFileSync(`${DEPLOY}/${path}`, "utf8");
const PLAYBOOK = read("ansible/playbook.yaml").replaceAll("{{ x402_environment }}", SERVER_DIR);

/** A top-level var's list, as the playbook writes it: `  name:` then `      - item` lines. */
const listVar = (name: string) => {
  const block = PLAYBOOK.match(new RegExp(`^ {4}${name}:\\n((?: {6}- .*\\n)+)`, "m"));
  expect(block, name).not.toBeNull();
  return block![1]!
    .trim()
    .split("\n")
    .map((l) => l.replace(/^\s*- /, "").replace(/^"|"$/g, ""));
};
/** Each task as text, by its name. */
const TASKS = new Map(
  PLAYBOOK.split(/\n(?= {4}- name: )/)
    .slice(1)
    .map((t) => [t.match(/- name: (.*)/)![1]!, t]),
);
const task = (name: string) => {
  const t = TASKS.get(name);
  expect(t, name).toBeDefined();
  return t!;
};
const order = (name: string) => [...TASKS.keys()].indexOf(name);

describe("the playbook", () => {
  test("makes the files table's directories and files, and the symlink", () => {
    const rows = FILES.filter((r) => !r.symlinkTo);
    expect(listVar("x402_log_files").sort()).toEqual(rows.map(absolute).sort());
    const dirs = new Set([LOG_ROOT, ...FILES.map((r) => dirname(absolute(r)))]);
    expect(listVar("x402_log_dirs").sort()).toEqual([...dirs].sort());
    const link = FILES.find((r) => r.symlinkTo)!;
    const t = task("The EMF entry's path to the facilitator's stdout");
    expect(t).toContain(`path: "${absolute(link)}"`);
    expect(t).toContain(`src: ${link.symlinkTo}`);
    expect(t).toContain("state: link");
    for (const [name, mode] of [
      ["The log directories, read by the agent", '"2750"'],
      ["The log files", '"0640"'],
    ] as const) {
      expect(task(name)).toContain("group: cwagent");
      expect(task(name)).toContain(`mode: ${mode}`);
    }
  });

  // A reloaded unit opens its new append: files at its next stop or start (AD-9).
  test("installs the package, then the log paths, then the scripts and the units", () => {
    const steps = [
      "The CloudWatch agent's package",
      "The CloudWatch agent",
      "The log directories, read by the agent",
      "The log files",
      "The EMF entry's path to the facilitator's stdout",
      "The units' scripts",
      "The units",
    ].map(order);
    expect(steps.every((i) => i >= 0)).toBe(true);
    expect([...steps].sort((a, b) => a - b)).toEqual(steps);
  });

  test("fetches pinned versions from versioned URLs, checked by SHA-256", () => {
    for (const name of ["IAM Roles Anywhere's signing helper", "The CloudWatch agent's package"]) {
      const t = task(name);
      expect(t).toMatch(/url: ".*\{\{ (cwagent|signing_helper)_version \}\}/);
      expect(t).toMatch(/checksum: "sha256:\{\{ (cwagent|signing_helper)_sha256 \}\}"/);
    }
    expect(PLAYBOOK).not.toMatch(/\/latest\//);
    expect(PLAYBOOK).toMatch(/^ {4}cwagent_sha256: [0-9a-f]{64}$/m);
    expect(PLAYBOOK).toMatch(/^ {4}signing_helper_sha256: [0-9a-f]{64}$/m);
  });

  test("puts each file where the units read it", () => {
    const helper = read("systemd/x402-cloudwatch-credentials.service");
    expect(task("IAM Roles Anywhere's signing helper")).toContain(
      "dest: /usr/local/bin/aws_signing_helper",
    );
    expect(helper).toContain("ExecStart=/usr/local/bin/aws_signing_helper ");
    expect(task("The logging role's ARNs, for the signing helper")).toContain(
      "dest: /etc/x402/cloudwatch-credentials.env",
    );
    expect(helper).toContain("EnvironmentFile=/etc/x402/cloudwatch-credentials.env");
    expect(task("The rotation of our logs")).toContain("dest: /etc/x402/logrotate.conf");
    expect(read("systemd/x402-logrotate.service")).toContain(" /etc/x402/logrotate.conf");
    expect(task("The agent's certificate")).toContain(
      `dest: "/srv/x402/${SERVER_DIR}/cloudwatch-agent.crt"`,
    );
    expect(task("The agent's credentials setting")).toContain(
      'dest: "{{ cwagent_etc }}/common-config.toml"',
    );
    expect(PLAYBOOK).toContain("cwagent_etc: /opt/aws/amazon-cloudwatch-agent/etc");
  });

  test("builds the role's ARN from the anchor's account and decision 24's name", () => {
    expect(task("The logging role's ARNs, for the signing helper")).toContain(
      `ROLE_ARN=arn:aws:iam::{{ logging_trust_anchor_arn.split(':')[4] }}:role/x402-${AWS_ENV}-logging`,
    );
  });

  test("applies the agent's config with a region, without starting the agent", () => {
    const t = task("The agent's config, applied");
    expect(t).toContain("AWS_REGION={{ aws_region }}");
    expect(t).toContain("-a fetch-config -m onPremise -c file:/etc/x402/cloudwatch-agent.json");
    // -s would start the agent, or restart a running one, before the runbook's admin step.
    const ctl = t.slice(t.indexOf("amazon-cloudwatch-agent-ctl")).split("\n    ")[0]!;
    expect(ctl.replace(/\s+/g, " ")).not.toMatch(/ -s\b/);
    expect(t).toContain("notify: Restart the CloudWatch agent if it runs");
    expect(PLAYBOOK).toContain(
      "ansible.builtin.command: systemctl try-restart amazon-cloudwatch-agent.service",
    );
  });

  test("restarts a running metrics agent when its config or certificate changed", () => {
    for (const name of [
      "The metrics agent's compose file and config",
      "The metrics agent's certificate",
    ])
      expect(task(name), name).toContain("notify: Restart the metrics agent if it runs");
    expect(PLAYBOOK).toContain(
      "ansible.builtin.command: systemctl try-restart x402-metrics.service",
    );
  });

  test("starts only the watchdog's, the probe's and the rotation's timers", () => {
    const started = [...TASKS.values()].filter((t) => /state: started/.test(t));
    const units = started.flatMap((t) => [
      ...t.matchAll(/(?:name: "|- )(x402[\w@{}.-]*\.(?:timer|service)|amazon[\w.-]*)/g),
    ]);
    expect(units.map((m) => m[1]).sort()).toEqual([
      "x402-host-probe.timer",
      "x402-logrotate.timer",
      `x402-watchdog@${SERVER_DIR}.timer`,
    ]);
  });

  // Postgres and pgBackRest run as 5432 (ADR 0011, task 0026): the number is reserved on the host,
  // and the WAL folder is theirs alone under a root-only parent.
  test("reserves 5432 for Postgres's files and makes the WAL folders", () => {
    const group = task("The x402-pg group, gid 5432");
    expect(group).toContain("name: x402-pg");
    expect(group).toContain("gid: 5432");
    const user = task("The x402-pg user, uid 5432, owner of Postgres's files");
    for (const line of [
      "uid: 5432",
      "group: x402-pg",
      "shell: /usr/sbin/nologin",
      "create_home: false",
    ])
      expect(user).toContain(line);
    expect(order("The x402-pg user, uid 5432, owner of Postgres's files")).toBeLessThan(
      order("Directories"),
    );
    const dirs = task("Directories");
    expect(dirs).toContain('- { path: /var/lib/x402/wal, owner: root, mode: "0700" }');
    expect(dirs).toContain('- { path: /var/lib/x402/wal/testnet, owner: x402-pg, mode: "0700" }');
    expect(read("testnet/compose.yaml")).toContain(
      "${WAL_DIR_TESTNET:-/var/lib/x402/wal/testnet}:/pgbackrest-wal",
    );
  });

  test("puts pgBackRest's config where compose.yaml mounts it", () => {
    expect(task("The compose files and the deploy keys' forced commands")).toContain(
      '- { name: pgbackrest.conf, mode: "0644" }',
    );
    expect(read("testnet/compose.yaml")).toContain(
      "./pgbackrest.conf:/etc/pgbackrest/pgbackrest.conf:ro",
    );
  });

  // Started by the runbook's admin step after stanza-create; without the enable, a reboot would
  // drop them.
  test("enables pgBackRest's push and backup without starting them", () => {
    const t = task("pgBackRest's push and backup, enabled at boot");
    expect(t).toContain(`- "x402-wal-testnet@${SERVER_DIR}.path"`);
    expect(t).toContain(`- "x402-backup-testnet@${SERVER_DIR}.timer"`);
    expect(t).toContain("enabled: true");
    expect(t).not.toMatch(/state:/);
  });

  // Started by the runbook's admin step only; without the enable, a reboot would drop it.
  test("enables OpenBao's snapshot timer without starting it", () => {
    const t = task("OpenBao's snapshot timer, enabled at boot");
    expect(t).toContain("name: x402-openbao-snapshot.timer");
    expect(t).toContain("enabled: true");
    expect(t).not.toMatch(/state:/);
  });
});

// A run that stops part way leaves the server's files in one of two states that work: all old,
// when it stops at a check, or the units already reloaded with the scripts they call, when it
// stops while writing. So every check that can fail runs before the first write, and among the
// writes a unit reaches the server, and systemd reads it, before the compose file it names.
describe("the playbook's order", () => {
  /** The tasks section's tasks, in order, without the handlers above it. */
  const tasks = PLAYBOOK.slice(PLAYBOOK.indexOf("\n  tasks:\n"))
    .split(/\n(?= {4}- name: )/)
    .slice(1);
  /** A check reads and can fail; it writes nothing on the server. */
  const isCheck = (t: string) =>
    /^ {6}ansible\.builtin\.(assert|stat|slurp|fail|getent|uri|wait_for):/m.test(t) ||
    (/^ {6}ansible\.builtin\.(command|shell):/m.test(t) && /^ {6}changed_when: false$/m.test(t));
  const isMeta = (t: string) => /^ {6}ansible\.builtin\.meta:/m.test(t);
  const name = (t: string) => t.match(/- name: (.*)/)![1]!;
  /** Writes allowed before a check, each with its reason. None today. */
  const WRITES_BEFORE_CHECKS: string[] = [];

  test("runs every check before its first write", () => {
    const lastCheck = tasks.map(isCheck).lastIndexOf(true);
    expect(lastCheck).toBeGreaterThan(0);
    const early = tasks
      .slice(0, lastCheck)
      .filter((t) => !isCheck(t) && !isMeta(t))
      .map(name)
      .filter((n) => !WRITES_BEFORE_CHECKS.includes(n));
    expect(early).toEqual([]);
  });

  test("checks the sudo rules with visudo before it writes anything", () => {
    const check = tasks.find((t) => isCheck(t) && /^ {8}argv: \[visudo,/m.test(t));
    expect(check, "a visudo check").toBeDefined();
    // Without -q visudo names the line and column of a refused rule.
    expect(check).not.toMatch(/argv: \[visudo,[^\]]*-q/);
    const rules = tasks.find((t) => t.includes("dest: /etc/sudoers.d/x402-deploy"))!;
    const ruleVar = rules.match(/content: "\{\{ (\w+) \}\}"/)?.[1];
    expect(ruleVar, "the rules from one var").toBeDefined();
    expect(check).toContain(`{{ ${ruleVar} }}`);
  });

  test("touches the deploy user's digest.next files before it lets the deploy keys in", () => {
    const touch = tasks.findIndex((t) => /state: touch/.test(t) && /digest\.next/.test(t));
    const keys = tasks.findIndex((t) =>
      t.includes("dest: /var/lib/x402-deploy/.ssh/authorized_keys"),
    );
    expect(touch).toBeGreaterThanOrEqual(0);
    expect(touch).toBeLessThan(keys);
  });

  test("copies the scripts, then the units, reloads them, then copies the compose files", () => {
    const at = (find: (t: string) => boolean, what: string) => {
      const i = tasks.findIndex(find);
      expect(i, what).toBeGreaterThanOrEqual(0);
      return i;
    };
    const scripts = at((t) => t.includes('src: "{{ repo_deploy }}/libexec/"'), "the scripts");
    const units = at((t) => t.includes('src: "{{ repo_deploy }}/systemd/"'), "the units");
    // A reload of its own, not a flush of every handler: an agent's restart then can't stop the
    // run before the compose files.
    const reload = tasks.findIndex(
      (t, i) =>
        i > units &&
        /^ {6}ansible\.builtin\.systemd_service:\n {8}daemon_reload: true$/m.test(t) &&
        /^ {6}when: units is changed/m.test(t),
    );
    expect(scripts).toBeLessThan(units);
    expect(reload, "the units' reload after them").toBeGreaterThan(units);
    const composeCopies = tasks
      .map((t, i) => [t, i] as const)
      .filter(
        ([t]) =>
          /^ {6}ansible\.builtin\.copy:/m.test(t) &&
          /compose\.yaml/.test(t) &&
          /dest: "?\/srv\/x402\//.test(t),
      );
    expect(composeCopies.length).toBeGreaterThan(0);
    for (const [t, i] of composeCopies) expect(i, name(t)).toBeGreaterThan(reload);
  });
});

describe("check-agent-certificate.sh", () => {
  const CHECK = `${DEPLOY}/scripts/check-agent-certificate.sh`;
  const CN = `x402-cloudwatch-agent-${AWS_ENV}`;
  const dir = mkdtempSync(join(tmpdir(), "x402-cert-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const cert = (name: string, cn: string, ext: string[], days = 365) => {
    const path = join(dir, `${name}.crt`);
    const conf = join(dir, `${name}.cnf`);
    writeFileSync(
      conf,
      `[req]\ndistinguished_name=dn\n[dn]\n[x]\n${ext.join("\n")}\nsubjectKeyIdentifier=hash\n`,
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
        String(days),
        "-subj",
        `/CN=${cn}`,
        "-config",
        conf,
        "-extensions",
        "x",
        "-out",
        path,
      ],
      { stdio: "ignore" },
    );
    return path;
  };
  const GOOD = [
    "basicConstraints=critical,CA:FALSE",
    "keyUsage=critical,digitalSignature",
    "extendedKeyUsage=clientAuth",
  ];
  const run = (path: string, cn = CN, left?: string) =>
    spawnSync("sh", [CHECK, path, cn, ...(left ? [left] : [])], { encoding: "utf8" });

  test("passes the certificate the trust policy accepts", () => {
    const r = run(cert("good", CN, GOOD));
    expect([r.status, r.stderr]).toEqual([0, ""]);
  });
  test.each([
    ["another CN", () => cert("cn", "prices-api-production", GOOD), /not CN=/],
    [
      "a CA",
      () => cert("ca", CN, ["basicConstraints=critical,CA:TRUE", ...GOOD.slice(1)]),
      /CA:FALSE/,
    ],
    [
      "no client auth",
      () => cert("eku", CN, [...GOOD.slice(0, 2), "extendedKeyUsage=serverAuth"]),
      /Client/,
    ],
    ["no certificate", () => CHECK, /not a PEM certificate/],
  ])("refuses %s", (_, make, why) => {
    const r = run(make());
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(why);
  });
  test("refuses one that expires within the time asked", () => {
    const r = run(cert("short", CN, GOOD, 1), CN, String(2 * 86_400));
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/expires/);
  });

  const committed = `${DEPLOY}/ansible/files/cloudwatch-agent-${AWS_ENV}.crt`;
  test.skipIf(!existsSync(committed))("passes the committed certificate", () => {
    const r = run(committed);
    expect([r.status, r.stderr]).toEqual([0, ""]);
  });

  const metrics = `${DEPLOY}/ansible/files/metrics-agent-${AWS_ENV}.crt`;
  test.skipIf(!existsSync(metrics))("passes the committed metrics agent's certificate", () => {
    const r = run(metrics, `x402-metrics-agent-${AWS_ENV}`);
    expect([r.status, r.stderr]).toEqual([0, ""]);
  });
});
