// The router's deploy on the server (0126, ADR 0016), as the portal's is (portal.test.ts): its
// compose file, units, forced command, playbook entries, workflow and log files against each
// other and against testnet's compose file, and deploy-router.sh run under sh with a fake sudo.
// What the path promises: the router reaches testnet's facilitator by an alias on a network of
// its own, no network's database or deploy holds the router up, and the router's key and deploy
// never reach the facilitator.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { GROUPS, LOG_ROOT, SERVER_DIR } from "./files.js";

const DEPLOY = fileURLToPath(new URL("..", import.meta.url));
const REPO = join(DEPLOY, "..");
/** A file's text, or "" while it doesn't exist, so each test fails on its own. */
const read = (path: string) =>
  existsSync(join(DEPLOY, path)) ? readFileSync(join(DEPLOY, path), "utf8") : "";
const settings = (text: string, key: string) =>
  [...text.matchAll(new RegExp(`^${key}=(.*)$`, "gm"))].map((m) => m[1]!.trim());
/** Each unit a dependency setting names, one per entry. */
const units = (text: string, key: string) => settings(text, key).flatMap((s) => s.split(/\s+/));

/** A top-level block of a YAML file (`services:`, `networks:`…) as text. */
const block = (text: string, key: string) =>
  text.match(new RegExp(`^${key}:\\n((?:[ #].*\\n|\\n)*)`, "m"))?.[1] ?? "";
/** The lines under `key:` at this indent, as text. */
const child = (text: string, key: string, indent: number) =>
  text.match(
    new RegExp(`^ {${indent}}${key}:\\n((?: {${indent + 1},}.*\\n|[ \\t]*\\n)*)`, "m"),
  )?.[1] ?? "";
/** The keys of a mapping, or the items of a list, at this indent. */
const names = (text: string, indent: number) =>
  [...text.matchAll(new RegExp(`^ {${indent}}(?:- )?([\\w.-]+)`, "gm"))].map((m) => m[1]!);
/** A service's or network entry's `aliases`, inline or as a list. */
const aliases = (entry: string) => {
  const inline = entry.match(/^\s+aliases: \[(.*)\]$/m);
  const items = inline
    ? inline[1]!.split(/,\s*/)
    : [...(entry.match(/^\s+aliases:\n((?:\s+- .*\n)+)/m)?.[1] ?? "").matchAll(/- (.*)/g)].map(
        (m) => m[1]!,
      );
  return items.map((s) => s.trim().replace(/^["']|["']$/g, ""));
};
/** Compose's duration (`90s`, `1m30s`) or systemd's time span (`120`, `2min`) in seconds. */
const seconds = (span: string | undefined) => {
  if (span === undefined) return Number.NaN;
  if (/^\d+$/.test(span)) return Number(span);
  const unit: Record<string, number> = { h: 3600, min: 60, m: 60, s: 1 };
  let total = 0;
  for (const [, n, u] of span.matchAll(/(\d+)\s*(h|min|m|s)/g)) total += Number(n) * unit[u!]!;
  return total;
};
/** An IPv4 CIDR's first and last address, as numbers. */
const range = (cidr: string) => {
  const [ip, bits] = cidr.split("/");
  const n = ip!.split(".").reduce((a, o) => a * 256 + Number(o), 0);
  const size = 2 ** (32 - Number(bits));
  return [n - (n % size), n - (n % size) + size - 1] as const;
};

const COMPOSE = read(`${SERVER_DIR}/router.compose.yaml`);
const PORTAL_COMPOSE = read(`${SERVER_DIR}/portal.compose.yaml`);
const TESTNET = read("testnet/compose.yaml");
const UNIT = read("systemd/x402-router@.service");
const DEPLOY_UNIT = read("systemd/x402-router-deploy@.service");
const PLAYBOOK = read("ansible/playbook.yaml");
const workflow = (name: string) => {
  const path = join(REPO, ".github/workflows", name);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
};
const WORKFLOW = workflow("deploy-router-production.yml");
const IMAGE = "ghcr.io/rumblefishdev/x402-router";
const ROUTER_NETWORK = "x402-router";
const ALIAS = "facilitator-testnet";
const SUBNET = "172.31.200.64/28";

describe("the router's compose project", () => {
  const services = block(COMPOSE, "services");
  const router = child(services, "router", 2);

  test("is its own project with the one service, run from the image x402-app-compose names", () => {
    expect(COMPOSE.match(/^name: (.*)$/m)?.[1]).toBe(`x402-router-${SERVER_DIR}`);
    expect(names(services, 2)).toEqual(["router"]);
    expect(router).toMatch(/^ {4}image: \$\{APP_IMAGE:\?.*\}$/m);
  });

  test("drops what the portal drops, with the portal's memory and CPU", () => {
    for (const line of [
      "read_only: true",
      "cap_drop: [ALL]",
      "security_opt: [no-new-privileges:true]",
      "mem_limit: 256m",
      "cpus: 0.5",
    ])
      expect(router).toContain(`    ${line}\n`);
  });

  test("has no secret, volume, port or restart policy", () => {
    expect(COMPOSE).not.toBe("");
    expect(COMPOSE).not.toMatch(/^\s*(secrets|volumes|ports|restart):/m);
  });

  test("gives a settle in flight its 85 s before a stop cuts it", () => {
    expect(seconds(router.match(/^ {4}stop_grace_period: (\S+)$/m)?.[1])).toBeGreaterThanOrEqual(
      90,
    );
  });

  test("joins exactly edge and the router network, both made elsewhere", () => {
    expect(names(child(router, "networks", 4), 6).sort()).toEqual(["edge", "router"]);
    const networks = block(COMPOSE, "networks");
    expect(names(networks, 2).sort()).toEqual(["edge", "router"]);
    for (const [key, name] of [
      ["edge", "x402-production-edge"],
      ["router", ROUTER_NETWORK],
    ] as const) {
      const entry = child(networks, key, 2);
      expect(entry, key).toMatch(/^ {4}external: true$/m);
      expect(entry, key).toMatch(new RegExp(`^ {4}name: ${name}$`, "m"));
    }
  });

  test("checks its health with the portal's one-liner, on 4021", () => {
    const probe = (text: string, service: string) =>
      child(child(child(block(text, "services"), service, 2), "healthcheck", 4), "test", 6);
    const portal = probe(PORTAL_COMPOSE, "portal");
    expect(portal).toContain("fetch('http://127.0.0.1:4022/health',");
    expect(probe(COMPOSE, "router")).toBe(portal.replace("4022", "4021"));
  });
});

describe("testnet's facilitator on the router network", () => {
  const services = block(TESTNET, "services");
  const networks = block(TESTNET, "networks");
  const routerKey = names(networks, 2).find((key) =>
    new RegExp(`^ {4}name: ${ROUTER_NETWORK}$`, "m").test(child(networks, key, 2)),
  );
  const joined = (service: string) => child(child(services, service, 2), "networks", 4);

  test("declares the router network as external, by its name", () => {
    expect(routerKey).toBeDefined();
    expect(child(networks, routerKey ?? "", 2)).toMatch(/^ {4}external: true$/m);
  });

  test("the facilitator joins it as facilitator-testnet and stays on edge", () => {
    expect(names(joined("facilitator"), 6)).toContain(routerKey);
    expect(aliases(child(joined("facilitator"), routerKey ?? "", 6))).toContain(ALIAS);
    // The tunnel's old route to facilitator:4021 still works for a rollback.
    expect(names(joined("facilitator"), 6)).toContain("edge");
  });

  test("no other testnet service joins it", () => {
    const others = names(services, 2).filter((s) => s !== "facilitator");
    expect(others.length).toBeGreaterThan(0);
    for (const service of others)
      expect(names(joined(service), 6), service).not.toContain(routerKey ?? ROUTER_NETWORK);
  });

  test("the router's testnet entry is that alias, on the facilitator's port", () => {
    const main = readFileSync(join(REPO, "apps/router/src/main.ts"), "utf8");
    const url = new URL(main.match(/"stellar:testnet":\s*"([^"]+)"/)![1]!);
    const port = child(services, "facilitator", 2).match(/^ {6}PORT: "?(\d+)"?$/m)?.[1];
    expect(port).toBeDefined();
    expect(url.hostname).toBe(ALIAS);
    expect(url.port).toBe(port);
  });
});

describe("the router network", () => {
  const tasks = PLAYBOOK.split(/\n(?= {4}- name: )/);

  test("the playbook makes it, internal, on 172.31.200.64/28", () => {
    const made = tasks.filter((t) => t.includes(ROUTER_NETWORK) && t.includes(SUBNET));
    expect(made).toHaveLength(1);
    expect(made[0]).toMatch(/--internal\b|internal: true/);
  });

  test("no compose file makes it: each that names it takes it as external", () => {
    const composeFiles = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
        if (e.name === "node_modules") return [];
        const path = join(dir, e.name);
        if (e.isDirectory()) return composeFiles(path);
        return /\.ya?ml$/.test(e.name) && /^services:/m.test(readFileSync(path, "utf8"))
          ? [path]
          : [];
      });
    const files = composeFiles(DEPLOY);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      // Comments may name the subnet; only settings make a network.
      const text = readFileSync(file, "utf8").replace(/^\s*#.*$/gm, "");
      const where = relative(DEPLOY, file);
      expect(text, where).not.toContain(SUBNET.split("/")[0]);
      const networks = block(text, "networks");
      for (const key of names(networks, 2)) {
        const entry = child(networks, key, 2);
        if (!new RegExp(`^ {4}name: ${ROUTER_NETWORK}$`, "m").test(entry)) continue;
        expect(entry, `${where} ${key}`).toMatch(/^ {4}external: true$/m);
        expect(entry, `${where} ${key}`).not.toMatch(/^ {4}(ipam|internal|driver):/m);
      }
    }
  });

  test("its subnet overlaps none of testnet's", () => {
    const subnets = [...TESTNET.matchAll(/subnet: (\S+)/g)].map((m) => m[1]!);
    expect(subnets.length).toBeGreaterThan(0);
    const [a0, a1] = range(SUBNET);
    for (const subnet of subnets) {
      const [b0, b1] = range(subnet);
      expect(a0 <= b1 && b0 <= a1, subnet).toBe(false);
    }
  });
});

describe("the router's units", () => {
  test("x402-router@ runs the image router.digest names, skipped until a deploy wrote it", () => {
    expect(settings(UNIT, "WorkingDirectory")).toEqual(["/srv/x402/%i"]);
    expect(settings(UNIT, "ConditionPathExists")).toEqual(["/srv/x402/%i/router.digest"]);
    expect(settings(UNIT, "ExecStartPre")).toContain(
      "/bin/sh -c '[ -e /run/x402/%i/router.deploying ] || cp router.digest.good router.digest'",
    );
    expect(settings(UNIT, "ExecStart")).toEqual([
      "/usr/local/libexec/x402/x402-app-compose router %i up --no-log-prefix --no-color --no-deps --pull never --exit-code-from router router",
    ]);
    expect(settings(UNIT, "ExecStop")).toEqual([
      "/usr/local/libexec/x402/x402-app-compose router %i stop router",
    ]);
    expect(settings(UNIT, "StandardOutput")).toEqual(["append:/var/log/x402/%i/router.log"]);
    expect(settings(UNIT, "Restart")).toEqual(["on-failure"]);
    expect(settings(UNIT, "SuccessExitStatus")).toEqual(["130"]);
  });

  test("x402-router@ waits longer for a stop than Compose gives the container", () => {
    const grace = seconds(
      child(block(COMPOSE, "services"), "router", 2).match(/^ {4}stop_grace_period: (\S+)$/m)?.[1],
    );
    expect(grace).toBeGreaterThan(0);
    expect(seconds(settings(UNIT, "TimeoutStopSec")[0])).toBeGreaterThan(grace);
  });

  test("x402-router@ decrypts no credential and waits on no network's database or deploy", () => {
    expect(UNIT).not.toBe("");
    expect(UNIT).not.toContain("x402-creds");
    for (const key of ["Wants", "Requires", "After"])
      for (const unit of units(UNIT, key))
        expect(unit, key).not.toMatch(/^x402-db-|^x402@|^x402-deploy@/);
  });

  test("the deploy unit runs the script, and again after any end", () => {
    expect(settings(DEPLOY_UNIT, "Type")).toEqual(["oneshot"]);
    expect(settings(DEPLOY_UNIT, "ExecStart")).toEqual([
      "/usr/local/libexec/x402/x402-app-deploy router 4021 %i",
    ]);
    expect(settings(DEPLOY_UNIT, "ExecStopPost")).toEqual([
      "/usr/local/libexec/x402/x402-app-deploy router 4021 %i stopped",
    ]);
    expect(settings(DEPLOY_UNIT, "StandardOutput")).toEqual([
      "append:/var/log/x402/%i/router-deploy.log",
    ]);
    expect(settings(DEPLOY_UNIT, "TimeoutStartSec")).toEqual(["10min"]);
    for (const unit of units(DEPLOY_UNIT, "Wants")) expect(unit).not.toMatch(/^x402-db-/);
  });
});

describe("the playbook, for the router", () => {
  const playbook = PLAYBOOK.replaceAll("{{ x402_environment }}", SERVER_DIR);
  const tasks = playbook.split(/\n(?= {4}- name: )/);
  const SHARED = `/srv/x402/${SERVER_DIR}`;
  /** A task's unit names: its `name`, or each item of its loop. */
  const unitsOf = (task: string) => {
    const name = task.match(/^ {8}name: "?([^"\n]+?)"?$/m)?.[1] ?? "";
    if (name !== "{{ item }}") return [name];
    return [...task.matchAll(/^ {8}- "?([^"\n]+?)"?$/gm)].map((m) => m[1]!);
  };
  const enabled = () =>
    tasks.filter((t) => /^ {8}enabled: true$/m.test(t)).flatMap((t) => unitsOf(t));
  const disabled = () => [
    ...tasks.filter((t) => /^ {8}enabled: false$/m.test(t)).flatMap((t) => unitsOf(t)),
    ...[...playbook.matchAll(/systemctl disable[^\n]*/g)].flatMap((m) => m[0].split(/\s+/)),
  ];

  test("copies the compose file and the forced command to the shared directory", () => {
    const copy = tasks.find((t) => t.includes(`dest: "${SHARED}/{{ item.name }}"`)) ?? "";
    expect(copy).toContain('- { name: router.compose.yaml, mode: "0644" }');
    expect(copy).toContain('- { name: deploy-router.sh, mode: "0755" }');
  });

  test("makes router.digest.next as it makes portal.digest.next", () => {
    const touch = tasks.find((t) => t.includes(`"${SHARED}/portal.digest.next"`)) ?? "";
    expect(touch).toMatch(/^ {8}state: touch$/m);
    expect(touch).toContain(`- "${SHARED}/router.digest.next"\n`);
  });

  test("lets the deploy user start the router's deploy unit", () => {
    expect(playbook).toContain(
      `x402-deploy ALL=(root) NOPASSWD: /usr/bin/systemctl start x402-router-deploy@${SERVER_DIR}\n`,
    );
  });

  test("holds the router's key to deploy-router.sh, once the key is committed", () => {
    const line = playbook.match(
      new RegExp(
        `\\{% if (\\w+) is file %\\}\\n\\s*command="${SHARED}/deploy-router\\.sh",restrict \\{\\{ lookup\\('ansible\\.builtin\\.file', (\\w+)\\) \\}\\}\\n\\s*\\{% endif %\\}`,
      ),
    );
    expect(line).not.toBeNull();
    expect(line![1]).toBe(line![2]);
    expect(playbook).toContain(
      `${line![1]}: "{{ playbook_dir }}/files/deploy-router-${SERVER_DIR}.pub"`,
    );
  });

  test("enables x402-router@ and never disables it", () => {
    expect(enabled()).toContain(`x402-router@${SERVER_DIR}.service`);
    expect(disabled().filter((unit) => unit.startsWith("x402-router"))).toEqual([]);
  });

  test("makes the router's two log files", () => {
    const files = [
      ...(playbook.match(/^ {4}x402_log_files:\n((?: {6}.*\n)+)/m)?.[1] ?? "").matchAll(
        /- "?([^"\n]+?)"?$/gm,
      ),
    ].map((m) => m[1]!);
    expect(files).toContain(`${LOG_ROOT}/${SERVER_DIR}/router.log`);
    expect(files).toContain(`${LOG_ROOT}/${SERVER_DIR}/router-deploy.log`);
  });
});

describe("the workflows", () => {
  const facilitators = workflow("deploy-production.yml");
  /** A list under `on.push`, as written. */
  const pushList = (text: string, key: string) =>
    [
      ...(
        text.match(new RegExp(`^ {4}${key}:\\n((?: {6}(?:- .*|#.*)\\n)+)`, "m"))?.[1] ?? ""
      ).matchAll(/^ {6}- (.*)$/gm),
    ].map((m) => m[1]!.trim().replace(/^"(.*)"$/, "$1"));

  test("a push to deploy/production that changes what the router's image is built from", () => {
    expect(WORKFLOW).toContain("branches: [deploy/production]\n");
    expect(pushList(WORKFLOW, "paths").sort()).toEqual(
      [
        "apps/router/**",
        "package.json",
        "pnpm-lock.yaml",
        "pnpm-workspace.yaml",
        "tsconfig.base.json",
        ".dockerignore",
        ".github/workflows/deploy-router-production.yml",
        "!**/*.md",
      ].sort(),
    );
    expect(WORKFLOW).toMatch(/^ {2}workflow_dispatch:\n {4}inputs:\n {6}digest:$/m);
  });

  test("builds the router's image from its Dockerfile", () => {
    expect(WORKFLOW).toContain(`IMAGE: ${IMAGE}\n`);
    expect(WORKFLOW).toContain("file: apps/router/Dockerfile\n");
    expect(existsSync(join(REPO, "apps/router/Dockerfile"))).toBe(true);
  });

  test("has an environment and a queue of its own, and the same host key", () => {
    expect(WORKFLOW).toContain("name: production-router\n");
    expect(WORKFLOW).toMatch(
      /^concurrency:\n {2}group: deploy-router-production\n {2}cancel-in-progress: false$/m,
    );
    const hostKey = (text: string) => text.match(/HOST_KEY: "(.*)"/)?.[1];
    expect(hostKey(facilitators)).toBeDefined();
    expect(hostKey(WORKFLOW)).toBe(hostKey(facilitators));
  });

  test("a push that changes only the router doesn't deploy the facilitator", () => {
    // As the facilitator's deploy leaves out the portal's app and its workflow.
    const ignored = pushList(facilitators, "paths-ignore");
    expect(ignored).toContain("apps/portal/**");
    expect(ignored).toContain("apps/router/**");
    expect(ignored).toContain(".github/workflows/deploy-router-production.yml");
  });
});

describe("the CloudWatch agent, for the router", () => {
  test("ships the router's log and its deploy's, each to its own stream", () => {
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
    for (const [file, stream] of [
      ["router.log", "router"],
      ["router-deploy.log", "router-deploy"],
    ] as const) {
      const entry = at(`${LOG_ROOT}/${SERVER_DIR}/${file}`);
      expect(entry?.log_stream_name, file).toBe(stream);
      expect(entry?.log_group_name, file).toBe(GROUPS.app);
    }
  });
});

// The forced command itself, on a directory standing in for /srv/x402/<environment>.
describe("deploy-router.sh", () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-deploy-router-"));
  const fakes = join(dir, "bin");
  const log = join(dir, "calls.log");
  const B = `sha256:${"b".repeat(64)}`;

  beforeAll(() => {
    mkdirSync(fakes);
    writeFileSync(join(fakes, "sudo"), `#!/bin/sh\necho "sudo $*" >> "$FAKE_LOG"\n`);
    chmodSync(join(fakes, "sudo"), 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  beforeEach(() => {
    rmSync(join(dir, "srv"), { recursive: true, force: true });
    rmSync(log, { force: true });
  });

  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  const forced = (env: string, command: string | undefined) => {
    const srv = join(dir, "srv", env);
    mkdirSync(srv, { recursive: true });
    copyFileSync(join(DEPLOY, SERVER_DIR, "deploy-router.sh"), join(srv, "deploy-router.sh"));
    const r = spawnSync("sh", [join(srv, "deploy-router.sh")], {
      encoding: "utf8",
      env: {
        PATH: `${fakes}:${process.env["PATH"]}`,
        FAKE_LOG: log,
        ...(command !== undefined && { SSH_ORIGINAL_COMMAND: command }),
      },
    });
    const state = (file: string) =>
      existsSync(join(srv, file)) ? readFileSync(join(srv, file), "utf8").trim() : undefined;
    return { ...r, state };
  };

  test.each([SERVER_DIR, "staging"])(
    "writes the digest and starts the router's deploy unit, its environment from its path (%s)",
    (env) => {
      const r = forced(env, B);
      expect([r.status, r.stderr]).toEqual([0, ""]);
      expect(r.state("router.digest.next")).toBe(B);
      expect(r.state("portal.digest.next")).toBeUndefined();
      expect(r.state("digest.next")).toBeUndefined();
      expect(calls()).toEqual([`sudo systemctl start x402-router-deploy@${env}`]);
    },
  );

  test.each([
    ["no command", undefined],
    ["an empty string", ""],
    ["a tag", "latest"],
    ["a short digest", "sha256:abc"],
    ["a digest one digit too long", `sha256:${"b".repeat(65)}`],
    ["an upper-case digest", `sha256:${"A".repeat(64)}`],
    ["a digest without its prefix", "b".repeat(64)],
    ["another algorithm", `sha512:${"b".repeat(64)}`],
    ["a command after the digest", `${B}; systemctl start x402-deploy@testnet`],
    ["a newline and a command after the digest", `${B}\nsystemctl start x402-deploy@testnet`],
    ["a command", "systemctl start x402-portal-deploy@production"],
  ])("refuses %s, starting nothing", (_, command) => {
    const r = forced(SERVER_DIR, command);
    expect(r.status).toBe(2);
    expect(r.state("router.digest.next") ?? "").toBe("");
    expect(calls()).toEqual([]);
  });
});
