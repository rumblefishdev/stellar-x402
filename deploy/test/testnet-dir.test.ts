// Testnet's directory and unit instances named by its network (0126, ADR 0016): testnet's files,
// units and logs move to `testnet`, while `production` stays the shared unit (the portal, the
// tunnel, the CloudWatch agent) and the AWS and Docker names.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { GROUPS, LOG_ROOT, SERVER_DIR, TESTNET_DIR } from "./files.js";

const DEPLOY = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string) => readFileSync(`${DEPLOY}/${path}`, "utf8");
/** Exec lines may continue with a trailing backslash: joined, so a setting reads as one line. */
const unit = (name: string) => read(`systemd/${name}`).replace(/\\\n\s*/g, " ");
/** A template unit as systemd runs it for one instance. */
const instance = (name: string, i: string) => unit(name).replaceAll("%i", i);
const settings = (text: string, key: string) =>
  [...text.matchAll(new RegExp(`^${key}=(.*)$`, "gm"))].flatMap((m) => m[1]!.trim().split(/\s+/));

const SRV = `/srv/x402/${TESTNET_DIR}`;
const SHARED = `/srv/x402/${SERVER_DIR}`;
const LOGS = `${LOG_ROOT}/${TESTNET_DIR}`;
const SHARED_LOGS = `${LOG_ROOT}/${SERVER_DIR}`;

/** A top-level block of a YAML file (`networks:`, `secrets:`…) as text. */
const block = (text: string, key: string) =>
  text.match(new RegExp(`^${key}:\\n((?:[ #].*\\n|\\n)*)`, "m"))?.[1] ?? "";

// The playbook, rendered as Ansible would: its plain vars substituted, each looped task once per
// item, so a test reads paths and unit names whichever var or loop the playbook spells them with.
const RAW = read("ansible/playbook.yaml");
const VARS_BLOCK = RAW.match(/^ {2}vars:\n([\s\S]*?)^ {2}\w+:/m)![1]!;
const SCALARS = new Map(
  [...VARS_BLOCK.matchAll(/^ {4}(\w+): (\S.*)$/gm)].map((m) => [
    m[1]!,
    m[2]!.replace(/^"(.*)"$/, "$1"),
  ]),
);
const LISTS = new Map(
  [...VARS_BLOCK.matchAll(/^ {4}(\w+):\n((?: {6}(?:- .*|#.*)\n)+)/gm)].map((m) => [
    m[1]!,
    m[2]!
      .split("\n")
      .filter((l) => /^\s*- /.test(l))
      .map((l) => l.replace(/^\s*- /, "").replace(/^"(.*)"$/, "$1")),
  ]),
);
const renderVars = (text: string) => {
  let out = text;
  for (let pass = 0; pass < 4; pass++)
    for (const [name, value] of SCALARS) out = out.replaceAll(`{{ ${name} }}`, value);
  return out;
};
const flowDict = (item: string) =>
  Object.fromEntries(
    item
      .replace(/^\{\s*|\s*\}$/g, "")
      .split(/,\s*/)
      .map((kv) => {
        const at = kv.indexOf(":");
        return [
          kv.slice(0, at).trim(),
          kv
            .slice(at + 1)
            .trim()
            .replace(/^"(.*)"$/, "$1"),
        ];
      }),
  ) as Record<string, string>;
const loopItems = (task: string): string[] | undefined => {
  const inline = task.match(/^ {6}loop: \[(.*)\]$/m);
  if (inline) return inline[1]!.split(/,\s*/).map((s) => s.trim().replace(/^"(.*)"$/, "$1"));
  const ref = task.match(/^ {6}loop: "\{\{ (\w+) \}\}"$/m);
  if (ref) return LISTS.get(ref[1]!) ?? [];
  const list = task.match(/^ {6}loop:\n((?: {8}.*(?:\n|$))+)/m);
  if (list)
    return list[1]!
      .split("\n")
      .filter((l) => /^\s*- /.test(l))
      .map((l) =>
        l
          .replace(/^\s*- /, "")
          .trim()
          .replace(/^"(.*)"$/, "$1"),
      );
  return undefined;
};
const withItem = (task: string, item: string) => {
  if (!item.startsWith("{")) return task.replaceAll("{{ item }}", item);
  const dict = flowDict(item);
  return task.replace(/\{\{ item\.(\w+) \}\}/g, (_, k: string) => dict[k] ?? `{{ item.${k} }}`);
};
const RENDERED: string[] = RAW.split(/\n(?= {4}- name: )/)
  .slice(1)
  .flatMap((task) => {
    const items = loopItems(task);
    return (items ? items.map((i) => withItem(task, i)) : [task]).map(renderVars);
  });
const PLAYBOOK = RENDERED.join("\n");
const param = (text: string, key: string) =>
  text.match(new RegExp(`^ {8}${key}: "?([^"\\n]+?)"?$`, "m"))?.[1];
const named = (pattern: RegExp) =>
  RENDERED.filter((t) => pattern.test(t)).map((t) => param(t, "name") ?? "");
const enabled = () => named(/^ {8}enabled: true$/m);
const disabled = () => [
  ...named(/^ {8}enabled: false$/m),
  ...[...PLAYBOOK.matchAll(/systemctl disable[^\n]*/g)].flatMap((m) => m[0].split(/\s+/)),
];
const copied = (srcSuffix: string, dest: string) =>
  RENDERED.some((t) => param(t, "src")?.endsWith(`/${srcSuffix}`) && param(t, "dest") === dest);
const directory = (path: string) =>
  RENDERED.find((t) => /^ {8}state: directory$/m.test(t) && param(t, "path") === path);

describe("1. testnet's own files live in /srv/x402/testnet", () => {
  test.each(["compose.yaml", "deploy.sh", "pgbackrest.conf"])(
    "the playbook copies deploy/testnet/%s there",
    (file) => {
      expect(copied(`testnet/${file}`, `${SRV}/${file}`)).toBe(true);
    },
  );

  test("the playbook makes the directory and its creds, 0700", () => {
    expect(directory(SRV)).toBeDefined();
    expect(param(directory(`${SRV}/creds`) ?? "", "mode")).toBe("0700");
  });

  test("the playbook reads testnet's .env from there", () => {
    const slurp = RENDERED.find((t) => /ansible\.builtin\.slurp:/.test(t));
    expect(param(slurp ?? "", "src")).toBe(`${SRV}/.env`);
    const stat = RENDERED.find(
      (t) => /ansible\.builtin\.stat:/.test(t) && /register: x402_env_file$/m.test(t),
    );
    expect(param(stat ?? "", "path")).toBe(`${SRV}/.env`);
  });

  test("testnet's units work in it", () => {
    for (const name of ["x402@.service", "x402-db-testnet@.service", "x402-wal-testnet@.service"])
      expect(settings(instance(name, TESTNET_DIR), "WorkingDirectory"), name).toEqual([SRV]);
  });
});

describe("2. the shared unit stays in /srv/x402/production", () => {
  test.each(["portal.compose.yaml", "deploy-app.sh"])("the portal's %s", (file) => {
    expect(copied(`${SERVER_DIR}/${file}`, `${SHARED}/${file}`)).toBe(true);
  });

  test("the CloudWatch agent's key and certificate", () => {
    expect(PLAYBOOK).toContain(`${SHARED}/creds/cloudwatch-agent-key.cred`);
    expect(RENDERED.some((t) => param(t, "dest") === `${SHARED}/cloudwatch-agent.crt`)).toBe(true);
    expect(param(directory(`${SHARED}/creds`) ?? "", "mode")).toBe("0700");
  });

  test("the tunnel works there", () => {
    expect(settings(instance("x402-tunnel@.service", SERVER_DIR), "WorkingDirectory")).toEqual([
      SHARED,
    ]);
  });
});

describe("3. the tunnel has its own compose file", () => {
  const PATH = `${SERVER_DIR}/tunnel.compose.yaml`;
  const tunnel = () => (existsSync(`${DEPLOY}/${PATH}`) ? read(PATH) : "");

  test("deploy/production/tunnel.compose.yaml exists, copied to /srv/x402/production", () => {
    expect(existsSync(`${DEPLOY}/${PATH}`)).toBe(true);
    expect(copied(PATH, `${SHARED}/tunnel.compose.yaml`)).toBe(true);
  });

  test("its project is not testnet's", () => {
    const name = tunnel().match(/^name: (\S+)$/m)?.[1];
    expect(name).toBeDefined();
    expect(name).not.toBe("x402-production");
  });

  test("cloudflared joins testnet's edge network as an external network", () => {
    expect(block(tunnel(), "services")).toMatch(/^ {2}cloudflared:$/m);
    const networks = block(tunnel(), "networks");
    expect(networks).toMatch(/^\s+external: true$/m);
    expect(networks).toMatch(/^\s+name: x402-production-edge$/m);
  });

  test("testnet's compose file no longer has cloudflared or the tunnel token", () => {
    const testnet = read("testnet/compose.yaml");
    expect(block(testnet, "services")).not.toMatch(/^ {2}cloudflared:$/m);
    expect(testnet).not.toMatch(/^\s*(- )?tunnel-token:?\s*$/m);
  });

  test("x402-tunnel@ runs its own file, without testnet's placeholders", () => {
    const u = unit("x402-tunnel@.service");
    for (const key of ["ExecStart", "ExecStop"])
      expect(u, key).toMatch(
        new RegExp(`^${key}=\\S*docker compose -f tunnel\\.compose\\.yaml `, "m"),
      );
    expect(u).not.toMatch(/_TESTNET=unused/);
  });
});

describe("4. testnet's Compose file keeps the Docker names", () => {
  const testnet = read("testnet/compose.yaml");

  test("the project stays x402-production", () => {
    expect(testnet).toMatch(/^name: x402-production$/m);
  });

  test.each(["x402-production-edge", "x402-production-db", "x402-production-search"])(
    "the network %s",
    (name) => {
      expect(block(testnet, "networks")).toMatch(new RegExp(`^\\s+name: ${name}$`, "m"));
    },
  );

  test("the external volume x402-production-postgres-testnet, made by the playbook", () => {
    expect(block(testnet, "volumes")).toMatch(
      /^ {2}postgres-testnet:\n\s+external: true\n\s+name: x402-production-postgres-testnet$/m,
    );
    expect(PLAYBOOK).toContain("x402-production-postgres-testnet");
    expect(PLAYBOOK).not.toContain("x402-testnet-postgres-testnet");
  });
});

describe("5. secrets read from each unit's own /run/x402 directory", () => {
  // But the RPC URL list: not a credential, it sits beside compose.yaml (0117).
  test("every secret of testnet's compose file reads from /run/x402/testnet", () => {
    const files = [...block(read("testnet/compose.yaml"), "secrets").matchAll(/^\s+file: (.*)$/gm)];
    expect(files.length).toBeGreaterThan(1);
    for (const [, file] of files.filter(([, file]) => file !== "./rpc-urls.testnet"))
      expect(file).toMatch(/^\$\{SECRETS_DIR:-\/run\/x402\/testnet\}\//);
  });

  test("the tunnel's from /run/x402/production", () => {
    const path = `${DEPLOY}/${SERVER_DIR}/tunnel.compose.yaml`;
    const text = existsSync(path) ? readFileSync(path, "utf8") : "";
    const files = [...block(text, "secrets").matchAll(/^\s+file: (.*)$/gm)];
    expect(files.map((m) => m[1])).toEqual(["${SECRETS_DIR:-/run/x402/production}/tunnel-token"]);
  });
});

describe("6. the playbook enables testnet's unit instances by network", () => {
  test.each([
    "x402@testnet.service",
    "x402-db-testnet@testnet.service",
    "x402-wal-testnet@testnet.path",
    "x402-backup-testnet@testnet.timer",
    "x402-watchdog@testnet.timer",
    "x402-tunnel@production.service",
    "x402-portal@production.service",
  ])("enables %s", (name) => {
    expect(enabled()).toContain(name);
  });

  test.each([
    "x402@production.service",
    "x402-db-testnet@production.service",
    "x402-wal-testnet@production.path",
    "x402-backup-testnet@production.timer",
    "x402-watchdog@production.timer",
  ])("disables the old %s and no longer enables it", (name) => {
    expect(disabled()).toContain(name);
    expect(enabled()).not.toContain(name);
  });

  test.each(["x402-tunnel@production", "x402-portal@production"])(
    "never disables the shared %s",
    (name) => {
      expect(disabled().filter((unit) => unit.startsWith(name))).toEqual([]);
    },
  );

  test.each(["compose.yaml", "deploy.sh", "pgbackrest.conf"])(
    "removes /srv/x402/production/%s",
    (file) => {
      const removed = RENDERED.filter((t) => /^ {8}state: absent$/m.test(t)).map((t) =>
        param(t, "path"),
      );
      expect(removed).toContain(`${SHARED}/${file}`);
    },
  );
});

describe("7. the deploy key and sudoers name testnet's deploy", () => {
  test("the facilitator's key runs /srv/x402/testnet/deploy.sh, the portal's stays", () => {
    expect(PLAYBOOK).toContain(`command="${SRV}/deploy.sh",restrict`);
    expect(PLAYBOOK).not.toContain(`command="${SHARED}/deploy.sh"`);
    expect(PLAYBOOK).toContain(`command="${SHARED}/deploy-app.sh portal",restrict`);
  });

  test("sudoers allows x402-deploy@testnet and x402-portal-deploy@production", () => {
    expect(PLAYBOOK).toMatch(/NOPASSWD: \/usr\/bin\/systemctl start x402-deploy@testnet$/m);
    expect(PLAYBOOK).not.toMatch(/systemctl start x402-deploy@production$/m);
    expect(PLAYBOOK).toMatch(
      /NOPASSWD: \/usr\/bin\/systemctl start x402-portal-deploy@production$/m,
    );
  });
});

describe("8. units across the two name each other's instance explicitly", () => {
  test.each(["x402-portal@.service", "x402-portal-deploy@.service"])(
    "%s wants and follows x402-db-testnet@testnet.service",
    (name) => {
      const u = unit(name);
      expect(settings(u, "Wants")).toContain("x402-db-testnet@testnet.service");
      expect(settings(u, "After")).toContain("x402-db-testnet@testnet.service");
      expect(u).not.toContain("x402-db-testnet@%i");
    },
  );

  test("x402@testnet and x402-deploy@testnet name testnet's database unit and credentials", () => {
    const facilitator = instance("x402@.service", "testnet");
    const deploy = instance("x402-deploy@.service", "testnet");
    for (const u of [facilitator, deploy]) {
      expect(settings(u, "Wants")).toContain("x402-db-testnet@testnet.service");
      expect(settings(u, "After")).toContain("x402-db-testnet@testnet.service");
    }
    expect(facilitator).toContain(
      "x402-creds testnet database-url.testnet:1000 approle-role-id.testnet:1000 approle-secret-id.testnet:1000",
    );
  });

  test("x402@ follows the shared tunnel x402-tunnel@production.service", () => {
    const u = unit("x402@.service");
    expect(settings(u, "After")).toContain("x402-tunnel@production.service");
    expect(u).not.toContain("x402-tunnel@%i");
  });
});

describe("9. testnet's logs under /var/log/x402/testnet, the same log groups", () => {
  const TESTNET_FILES = [
    { file: "facilitator.log", group: GROUPS.app, stream: "facilitator" },
    { file: "emf/facilitator.log", group: GROUPS.metrics, stream: "facilitator" },
    { file: "facilitator.err.log", group: GROUPS.app, stream: "facilitator-stderr" },
    { file: "postgres-testnet.log", group: GROUPS.app, stream: "postgres-testnet" },
    { file: "deploy.log", group: GROUPS.app, stream: "deploy" },
  ];
  const SHARED_FILES = ["portal.log", "portal-deploy.log", "cloudflared.log"];

  test.each([
    ["x402@.service", TESTNET_DIR, `${LOGS}/facilitator.log`],
    ["x402-db-testnet@.service", TESTNET_DIR, `${LOGS}/postgres-testnet.log`],
    ["x402-deploy@.service", TESTNET_DIR, `${LOGS}/deploy.log`],
    ["x402-portal@.service", SERVER_DIR, `${SHARED_LOGS}/portal.log`],
    ["x402-portal-deploy@.service", SERVER_DIR, `${SHARED_LOGS}/portal-deploy.log`],
    ["x402-tunnel@.service", SERVER_DIR, `${SHARED_LOGS}/cloudflared.log`],
  ])("%s@%s writes %s", (name, i, path) => {
    expect(settings(instance(name, i), "StandardOutput")).toEqual([`append:${path}`]);
  });

  test("the playbook makes testnet's files, its emf symlink and both directories", () => {
    const files = (LISTS.get("x402_log_files") ?? []).map(renderVars);
    for (const { file } of TESTNET_FILES.filter((f) => !f.file.startsWith("emf/")))
      expect(files).toContain(`${LOGS}/${file}`);
    for (const file of SHARED_FILES) expect(files).toContain(`${SHARED_LOGS}/${file}`);
    const dirs = (LISTS.get("x402_log_dirs") ?? []).map(renderVars);
    for (const dir of [LOGS, `${LOGS}/emf`, SHARED_LOGS]) expect(dirs).toContain(dir);
    const link = RENDERED.find((t) => /^ {8}state: link$/m.test(t));
    expect(param(link ?? "", "path")).toBe(`${LOGS}/emf/facilitator.log`);
  });

  test("the agent ships testnet's files from the new paths to the same groups", () => {
    const entries = (
      JSON.parse(read("cloudwatch-agent/config.json")) as {
        logs: {
          logs_collected: {
            files: {
              collect_list: {
                file_path: string;
                log_group_name: string;
                log_stream_name: string;
              }[];
            };
          };
        };
      }
    ).logs.logs_collected.files.collect_list;
    const at = (path: string) => entries.find((e) => e.file_path === path);
    for (const { file, group, stream } of TESTNET_FILES) {
      expect(at(`${LOGS}/${file}`)?.log_group_name, file).toBe(group);
      expect(at(`${LOGS}/${file}`)?.log_stream_name, file).toBe(stream);
      expect(at(`${SHARED_LOGS}/${file}`), file).toBeUndefined();
    }
    for (const file of SHARED_FILES) expect(at(`${SHARED_LOGS}/${file}`), file).toBeDefined();
    expect(Object.values(GROUPS).every((g) => g.startsWith("/x402/production/"))).toBe(true);
  });

  test("logrotate covers both directories", () => {
    const globs = read("logrotate/x402-logs.conf")
      .split("\n")
      .filter((l) => l.startsWith("/"))
      .flatMap((l) => l.replace(/\s*\{\s*$/, "").split(/\s+/));
    expect(globs).toContain(`${LOGS}/*.log`);
    expect(globs).toContain(`${SHARED_LOGS}/*.log`);
  });
});

describe("10. the host probe keeps the shared names", () => {
  const probe = read("libexec/x402-host-probe");

  test("the project x402-production and the certificate in /srv/x402/production", () => {
    expect(probe).toMatch(/^: "\$\{X402_PROJECT:=x402-production\}"$/m);
    expect(probe).toContain(`: "\${X402_CERT:=${SHARED}/cloudwatch-agent.crt}"`);
  });
});

describe("11. the playbook refuses to move testnet while its old layout runs", () => {
  const index = (name: string) => RENDERED.findIndex((t) => t.startsWith(`    - name: ${name}\n`));
  const guard = () =>
    RENDERED.find((t) => /^ {6}ansible\.builtin\.assert:$/m.test(t) && /x402_old_units/.test(t)) ??
    "";

  test("it asks systemd whether testnet's old facilitator or database still runs", () => {
    const ask = RENDERED.find((t) => /register: x402_old_units/.test(t)) ?? "";
    expect(ask).toContain(
      "systemctl is-active x402@production.service x402-db-testnet@production.service",
    );
    expect(ask).toMatch(/^ {6}check_mode: false$/m);
  });

  test("it stops unless both are down and the .env was copied", () => {
    expect(guard()).toMatch(/x402_old_units\.stdout_lines/);
    expect(guard()).toMatch(/x402_old_env_file\.stat\.exists/);
    expect(guard()).toMatch(/x402_new_env_file\.stat\.exists/);
    expect(RENDERED.join("\n")).toContain('path: "/srv/x402/production/.env"');
  });

  test("before it removes the old files or disables the old instances", () => {
    const at = RENDERED.indexOf(guard());
    expect(at).toBeGreaterThanOrEqual(0);
    expect(at).toBeLessThan(index("Testnet's old files in the shared directory, removed"));
    expect(at).toBeLessThan(index("Testnet's old unit instances, disabled"));
  });
});
