// The router's deploy on the server (0126, ADR 0016), as the portal's is (portal.test.ts): its
// compose file, units, forced command, playbook entries, workflow and log files against each
// other and against testnet's compose file, and the shared deploy-app.sh with the router's key
// line, run under sh with a fake sudo.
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
import { fixedAddress } from "./fixed-address.js";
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
const TESTNET = read("testnet/compose.yaml");
const UNIT = read("systemd/x402-router@.service");
const DEPLOY_UNIT = read("systemd/x402-router-deploy@.service");
const PLAYBOOK = read("ansible/playbook.yaml");

const listenHost = (service: string) => service.match(/^ {6}LISTEN_HOST: (\S+)$/m)?.[1];
const workflow = (name: string) => {
  const path = join(REPO, ".github/workflows", name);
  return existsSync(path) ? readFileSync(path, "utf8") : "";
};
const WORKFLOW = workflow("deploy-router-production.yml");
const IMAGE = "ghcr.io/rumblefishdev/x402-router";
const ROUTER_NETWORK = "x402-router-testnet";
const ENTRY_NETWORK = "x402-entry";
const ALIAS = "facilitator-testnet";
const SUBNET = "172.31.200.64/28";

/** A stand-in for fetch, loaded before a probe: it answers FAKE_STATUS, or fails on "fail". */
const STUB_DIR = mkdtempSync(join(tmpdir(), "x402-fetch-stub-"));
const FETCH_STUB = join(STUB_DIR, "fetch.cjs");
writeFileSync(
  FETCH_STUB,
  `globalThis.fetch = async (url) => {
  if (process.env.FAKE_URLS) require("node:fs").appendFileSync(process.env.FAKE_URLS, String(url) + "\\n");
  if (process.env.FAKE_STATUS === "fail") throw new TypeError("fetch failed");
  return new Response(null, { status: Number(process.env.FAKE_STATUS) });
};
`,
);
afterAll(() => rmSync(STUB_DIR, { recursive: true, force: true }));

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

  test("gives a settle in flight as long as Cloudflare waits for it before a stop cuts it", () => {
    expect(seconds(router.match(/^ {4}stop_grace_period: (\S+)$/m)?.[1])).toBeGreaterThanOrEqual(
      125,
    );
  });

  test("joins exactly the entry network and each facilitator's router network, all made elsewhere", () => {
    expect(child(router, "networks", 4)).toBe(
      "      entry:\n        aliases: [router-entry]\n      router-testnet:\n      router-pubnet:\n",
    );
    const networks = block(COMPOSE, "networks");
    expect(names(networks, 2).sort()).toEqual(["entry", "router-pubnet", "router-testnet"]);
    for (const [key, name] of [
      ["entry", ENTRY_NETWORK],
      ["router-testnet", ROUTER_NETWORK],
    ] as const) {
      const entry = child(networks, key, 2);
      expect(entry, key).toMatch(/^ {4}external: true$/m);
      expect(entry, key).toMatch(new RegExp(`^ {4}name: ${name}$`, "m"));
    }
  });

  describe("its healthcheck: the router itself answers HTTP on 4021, whatever the status", () => {
    const items = [
      ...child(
        child(child(block(COMPOSE, "services"), "router", 2), "healthcheck", 4),
        "test",
        6,
      ).matchAll(/^\s+- (.*)$/gm),
    ].map((m) => m[1]!.trim().replace(/^(['"])(.*)\1$/, "$2"));
    const probe = items[3] ?? "";
    const urls = join(STUB_DIR, "healthcheck-urls");
    const answer = (status: string) => {
      rmSync(urls, { force: true });
      return spawnSync(process.execPath, ["--require", FETCH_STUB, "-e", probe], {
        encoding: "utf8",
        env: { ...process.env, FAKE_STATUS: status, FAKE_URLS: urls },
      });
    };

    test("is a node one-liner that asks the router where it listens, router-entry:4021/health", () => {
      expect(items.slice(0, 3)).toEqual(["CMD", "node", "-e"]);
      answer("200");
      expect(readFileSync(urls, "utf8").trim()).toBe("http://router-entry:4021/health");
    });

    test("waits longer than the router waits for a facilitator, so a hung facilitator leaves the router healthy", () => {
      const source = readFileSync(join(REPO, "apps/router/src/router.ts"), "utf8");
      const ask = Number(source.match(/const ASK_TIMEOUT_MS = ([\d_]+);/)![1]!.replaceAll("_", ""));
      const healthcheck = child(router, "healthcheck", 4);
      expect(Number(probe.match(/AbortSignal\.timeout\((\d+)\)/)![1])).toBeGreaterThan(ask);
      expect(seconds(healthcheck.match(/^ {6}timeout: (\S+)$/m)?.[1]) * 1000).toBeGreaterThan(ask);
    });

    test("the router listens on its name on the entry network alone, which no other network gives it", () => {
      expect(child(router, "environment", 4)).toBe("      LISTEN_HOST: router-entry\n");
      const main = readFileSync(join(REPO, "apps/router/src/main.ts"), "utf8");
      expect(main).toContain("server.listen(PORT, HOST,");
      expect(main).toContain("const HOST = process.env.LISTEN_HOST;");
      expect(COMPOSE.match(/router-entry\]/g)).toHaveLength(1);
    });

    test.each([
      ["200", 0, "200"],
      ["503, the default network not ready", 0, "503"],
      ["500", 0, "500"],
      ["a failed request", 1, "fail"],
    ])("on %s exits %i", (_, code, status) => {
      expect(answer(status).status).toBe(code);
    });

    test("doesn't look at the status", () => {
      expect(probe).not.toBe("");
      expect(probe).not.toContain("r.ok");
    });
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
    // The routes listen on its fixed address on this network alone (0191).
    expect(listenHost(child(services, "facilitator", 2))).toBe(
      fixedAddress(child(joined("facilitator"), routerKey ?? "", 6), ROUTER_NETWORK),
    );
    // Its route out, to its RPC URLs.
    expect(names(joined("facilitator"), 6)).toContain("edge");
  });

  test("no testnet service joins the entry network: none can call the router as if from outside", () => {
    expect(TESTNET.replace(/^\s*#.*$/gm, "")).not.toContain(ENTRY_NETWORK);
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

  test("the router's mainnet entry is mainnet's alias on its router network, on its facilitator's port", () => {
    const main = readFileSync(join(REPO, "apps/router/src/main.ts"), "utf8");
    const url = new URL(main.match(/"stellar:pubnet":\s*"([^"]+)"/)![1]!);
    const compose = readFileSync(join(DEPLOY, "pubnet/compose.yaml"), "utf8");
    const facilitator = child(block(compose, "services"), "facilitator", 2);
    expect(child(facilitator, "networks", 4)).toContain(
      `      router:\n        aliases: [${url.hostname}]\n`,
    );
    expect(facilitator).toMatch(new RegExp(`^ {6}PORT: "${url.port}"$`, "m"));
    // The routes listen on the router's network alone (ADR 0011, "The client IP").
    expect(listenHost(facilitator)).toBe(
      fixedAddress(child(child(facilitator, "networks", 4), "router", 6), "x402-router-pubnet"),
    );
  });
});

describe("the router network", () => {
  const tasks = PLAYBOOK.split(/\n(?= {4}- name: )/);

  test("the playbook makes it, internal, on 172.31.200.64/28", () => {
    const made = tasks.filter((t) => t.includes(ROUTER_NETWORK) && t.includes(SUBNET));
    expect(made).toHaveLength(1);
    expect(made[0]).toMatch(/--internal\b|internal: true/);
  });

  test("the playbook makes the entry network too, internal, and the tunnel joins it", () => {
    const made = tasks.filter(
      (t) => t.includes("docker network create") && t.includes(ENTRY_NETWORK),
    );
    expect(made).toHaveLength(1);
    expect(made[0]).toMatch(/--internal\b/);
    const tunnel = readFileSync(join(DEPLOY, SERVER_DIR, "tunnel.compose.yaml"), "utf8");
    expect(child(child(block(tunnel, "services"), "cloudflared", 2), "networks", 4).trimEnd()).toBe(
      "      - tunnel\n      - entry\n      - portal",
    );
    const entry = child(block(tunnel, "networks"), "entry", 2);
    expect(entry).toMatch(/^ {4}external: true$/m);
    expect(entry).toMatch(new RegExp(`^ {4}name: ${ENTRY_NETWORK}$`, "m"));
  });

  test("the playbook makes it before it copies testnet's compose file, which takes it as external", () => {
    // A run that stops in between must not leave testnet's new compose file without its network.
    const made = tasks.findIndex(
      (t) => t.includes("docker network create") && t.includes(ROUTER_NETWORK),
    );
    const copied = tasks.findIndex(
      (t) => t.includes("{{ repo_deploy }}/testnet/") && /name: "?compose\.yaml"?[,\s}]/.test(t),
    );
    expect(made).toBeGreaterThanOrEqual(0);
    expect(copied).toBeGreaterThanOrEqual(0);
    expect(made).toBeLessThan(copied);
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
      "/usr/local/libexec/x402/x402-app-deploy router %i",
    ]);
    expect(settings(DEPLOY_UNIT, "ExecStopPost")).toEqual([
      "/usr/local/libexec/x402/x402-app-deploy router %i stopped",
    ]);
    expect(settings(DEPLOY_UNIT, "StandardOutput")).toEqual([
      "append:/var/log/x402/%i/router-deploy.log",
    ]);
    expect(settings(DEPLOY_UNIT, "TimeoutStartSec")).toEqual(["10min"]);
    for (const unit of units(DEPLOY_UNIT, "Wants")) expect(unit).not.toMatch(/^x402-db-/);
  });

  // Its one health rule is the compose file's healthcheck, which the deploy waits for.
  test("the deploy unit sets nothing about health for the script", () => {
    expect(settings(DEPLOY_UNIT, "Environment")).toEqual([]);
  });
});

// The real x402-app-deploy and x402-app-compose under sh, with fakes first on PATH (docker,
// systemctl, sleep), as portal.test.ts runs them. The fake `docker compose … ps --format
// {{.Health}}` reports FAKE_HEALTH, as Docker does from the router's compose healthcheck, which
// passes on a 503 (its tests above).
describe("x402-app-deploy, for the router", () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-app-deploy-router-"));
  const fakes = join(dir, "bin");
  const srv = join(dir, "srv", SERVER_DIR);
  const log = join(dir, "calls.log");
  const A = `sha256:${"a".repeat(64)}`;
  const B = `sha256:${"b".repeat(64)}`;

  const fake = (name: string, body: string) => {
    writeFileSync(join(fakes, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(fakes, name), 0o755);
  };

  beforeAll(() => {
    mkdirSync(fakes);
    fake(
      "docker",
      `echo "docker $* image=$APP_IMAGE" >> "$FAKE_LOG"
case "$1" in
  pull) exit 0 ;;
  image) [ "$2" = ls ] && printf '%s\\n' $FAKE_IMAGES; exit 0 ;;
  compose) echo "$FAKE_HEALTH" ;;
esac`,
    );
    fake("systemctl", `echo "systemctl $*" >> "$FAKE_LOG"`);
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
  /** A deploy of B over a good A, Docker reporting `health` for the new container. */
  const deploy = (health: string) => {
    put("router.digest.next", B);
    put("router.digest", A);
    put("router.digest.good", A);
    const r = spawnSync("sh", [join(DEPLOY, "libexec/x402-app-deploy"), "router", SERVER_DIR], {
      encoding: "utf8",
      env: {
        PATH: `${fakes}:${process.env["PATH"]}`,
        X402_SRV: join(dir, "srv"),
        X402_RUN: join(dir, "run"),
        X402_LIBEXEC: join(DEPLOY, "libexec"),
        X402_APP_WAIT: "0",
        FAKE_LOG: log,
        FAKE_IMAGES: "",
        FAKE_HEALTH: health,
      },
    });
    return { ...r, digest: state("router.digest"), good: state("router.digest.good") };
  };

  test("a router Docker reports healthy is deployed, its own image and unit", () => {
    const r = deploy("healthy");
    expect([r.status, r.stdout.trim()]).toEqual([0, `deployed ${B}`]);
    expect([r.digest, r.good]).toEqual([B, B]);
    expect(calls()).toContain(`docker pull --quiet ${IMAGE}@${B} image=`);
    expect(calls()).toContain(`systemctl restart x402-router@${SERVER_DIR}`);
    expect(
      calls().some((c) => c.includes(`ps --format {{.Health}} router image=${IMAGE}@${B}`)),
    ).toBe(true);
  });

  test.each(["starting", "unhealthy"])(
    "a router Docker reports %s goes back to the good one",
    (health) => {
      const r = deploy(health);
      expect(r.status).toBe(1);
      expect([r.digest, r.good]).toEqual([A, A]);
    },
  );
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
    // The router's key runs the shared unit's forced command, which the playbook already copies.
    expect(copy).toContain('- { name: deploy-app.sh, mode: "0755" }');
    expect(playbook).not.toContain("deploy-router.sh");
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

  test("holds the router's key to deploy-app.sh router, once the key is committed", () => {
    const line = playbook.match(
      new RegExp(
        `\\{% if (\\w+) is file %\\}\\n\\s*command="${SHARED}/deploy-app\\.sh router",restrict \\{\\{ lookup\\('ansible\\.builtin\\.file', (\\w+)\\) \\}\\}\\n\\s*\\{% endif %\\}`,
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

  test("a push to deploy/production that changes the router's own files or this workflow", () => {
    expect(WORKFLOW).toContain("branches: [deploy/production]\n");
    const paths = pushList(WORKFLOW, "paths");
    expect(paths.filter((p) => p !== "!**/*.md").sort()).toEqual(
      [
        "apps/router/**",
        "apps/facilitator/openapi.json",
        ".github/workflows/deploy-router-production.yml",
      ].sort(),
    );
    for (const shared of [
      "package.json",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
      "tsconfig.base.json",
      ".dockerignore",
    ])
      expect(paths).not.toContain(shared);
    expect(WORKFLOW).toMatch(/^ {2}workflow_dispatch:\n {4}inputs:\n {6}digest:$/m);
  });

  test("builds the router's image from its Dockerfile", () => {
    expect(WORKFLOW).toContain("uses: ./.github/actions/build-image\n");
    expect(WORKFLOW).toContain("app: router\n");
    expect(existsSync(join(REPO, "apps/router/Dockerfile"))).toBe(true);
  });

  test("deploys through the shared deploy job, in an environment and a queue of its own", () => {
    expect(WORKFLOW).toContain("uses: ./.github/workflows/deploy-app.yml\n");
    expect(WORKFLOW).toContain("environment: production-router\n");
    expect(WORKFLOW).toContain("secrets: inherit\n");
    expect(WORKFLOW).not.toContain("HOST_KEY");
    expect(WORKFLOW).toMatch(
      /^concurrency:\n {2}group: deploy-router-production\n {2}cancel-in-progress: false$/m,
    );
  });

  test("a push that changes only the router doesn't deploy the facilitator", () => {
    // As the facilitator's deploy leaves out the portal's app and its workflow.
    const ignored = pushList(facilitators, "paths-ignore");
    expect(ignored).toContain("apps/portal/**");
    expect(ignored).toContain("apps/router/**");
    expect(ignored).toContain(".github/workflows/deploy-router-production.yml");
  });

  test("a push that changes only the OpenAPI document or its descriptions doesn't deploy the facilitator", () => {
    const ignored = pushList(facilitators, "paths-ignore");
    expect(ignored).toContain("apps/facilitator/openapi.json");
    expect(ignored).toContain("apps/facilitator/scripts/openapi.ts");
    expect(ignored).toContain("apps/facilitator/src/http/*.openapi.ts");
  });

  test("the facilitator loads no OpenAPI description, so a change to one needs no deploy", () => {
    const http = join(REPO, "apps/facilitator/src/http");
    const running = readdirSync(http).filter((file) => !file.endsWith(".openapi.ts"));
    const imports = running.flatMap(
      (file) =>
        readFileSync(join(http, file), "utf8").match(/^import [^;]*\.openapi\.js";/gm) ?? [],
    );
    expect(imports).not.toEqual([]);
    for (const line of imports) expect(line).toMatch(/^import type /);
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

// The shared forced command with the router's key line, on a directory standing in for
// /srv/x402/<environment>.
describe("deploy-app.sh router", () => {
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
    copyFileSync(join(DEPLOY, SERVER_DIR, "deploy-app.sh"), join(srv, "deploy-app.sh"));
    const r = spawnSync("sh", [join(srv, "deploy-app.sh"), "router"], {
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
