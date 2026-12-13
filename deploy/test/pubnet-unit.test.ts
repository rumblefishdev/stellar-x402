// Mainnet's own unit on the server (0126, ADR 0016): its compose file, units, forced command,
// OpenBao listener, playbook entries, workflow and log files, against testnet's and each other.
// What it promises: mainnet's facilitator shares no secret, volume, network, subnet, socket or
// .env variable with testnet's, reaches the router and the metrics agent by a name of its own,
// archives its WAL as testnet's does into a folder of its own, with no backups until they come,
// and nothing starts it before its first
// deploy; a first deploy that fails leaves nothing a reboot would start.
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
import { LOG_ROOT, TESTNET_DIR } from "./files.js";

const DEPLOY = fileURLToPath(new URL("..", import.meta.url));
const REPO = join(DEPLOY, "..");
/** A file's text, or "" while it doesn't exist, so each test fails on its own. */
const read = (path: string) =>
  existsSync(join(DEPLOY, path)) ? readFileSync(join(DEPLOY, path), "utf8") : "";
/** Without its comment lines: comments may name the other network, only settings count. */
const code = (text: string) => text.replace(/^\s*#.*$/gm, "");
/** Exec lines may continue with a trailing backslash: joined, so a setting reads as one line. */
const unit = (name: string) => read(`systemd/${name}`).replace(/\\\n\s*/g, " ");
/** A template unit as systemd runs it for one instance. */
const instance = (name: string, i: string) => unit(name).replaceAll("%i", i);
const settings = (text: string, key: string) =>
  [...text.matchAll(new RegExp(`^${key}=(.*)$`, "gm"))].flatMap((m) => m[1]!.trim().split(/\s+/));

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
/** A network entry's `aliases`, inline or as a list. */
const aliases = (entry: string) => {
  const inline = entry.match(/^\s+aliases: \[(.*)\]$/m);
  const items = inline
    ? inline[1]!.split(/,\s*/)
    : [...(entry.match(/^\s+aliases:\n((?:\s+- .*\n)+)/m)?.[1] ?? "").matchAll(/- (.*)/g)].map(
        (m) => m[1]!,
      );
  return items.map((s) => s.trim().replace(/^["']|["']$/g, ""));
};
/** An IPv4 CIDR's first and last address, as numbers. */
const range = (cidr: string) => {
  const [ip, bits] = cidr.split("/");
  const n = ip!.split(".").reduce((a, o) => a * 256 + Number(o), 0);
  const size = 2 ** (32 - Number(bits));
  return [n - (n % size), n - (n % size) + size - 1] as const;
};

const PUBNET_DIR = "pubnet";
const SRV = `/srv/x402/${PUBNET_DIR}`;
const LOGS = `${LOG_ROOT}/${PUBNET_DIR}`;
const PUBNET = read("pubnet/compose.yaml");
const TESTNET = read("testnet/compose.yaml");
/** A facilitator's own networks to the router and to the metrics agent, made outside its project. */
const MADE_ELSEWHERE = {
  testnet: ["x402-metrics-testnet", "x402-router-testnet"],
  pubnet: ["x402-metrics-pubnet", "x402-router-pubnet"],
};

const service = (text: string, name: string) => child(block(text, "services"), name, 2);
const envValue = (svc: string, key: string) =>
  child(svc, "environment", 4)
    .match(new RegExp(`^ {6}${key}: (.*)$`, "m"))?.[1]
    ?.trim();
/** A top-level section's keys and the real `name:` each sets. */
const realNames = (text: string, section: string) =>
  names(block(text, section), 2).flatMap((key) => {
    const name = child(block(text, section), key, 2).match(/^ {4}name: (\S+)$/m)?.[1];
    return name ? [name] : [];
  });
/** The key under `networks:` (or `volumes:`) whose real name is this one. */
const keyNamed = (text: string, section: string, name: string) =>
  names(block(text, section), 2).find((key) =>
    new RegExp(`^ {4}name: ${name}$`, "m").test(child(block(text, section), key, 2)),
  );
const secretKeys = (text: string) => names(block(text, "secrets"), 2);
const subnets = (text: string) => [...code(text).matchAll(/subnet:? (\S+)/g)].map((m) => m[1]!);

// The playbook, rendered as Ansible would: its plain vars substituted, each looped task once per
// item, so a test reads paths and unit names whichever var or loop the playbook spells them with.
const RAW = read("ansible/playbook.yaml");
const VARS_BLOCK = RAW.match(/^ {2}vars:\n([\s\S]*?)^ {2}\w+:/m)?.[1] ?? "";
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
const started = () => named(/^ {8}state: (started|restarted)$/m);
const copied = (srcSuffix: string, dest: string) =>
  RENDERED.some((t) => param(t, "src")?.endsWith(`/${srcSuffix}`) && param(t, "dest") === dest);
const directory = (path: string) =>
  RENDERED.find((t) => /^ {8}state: directory$/m.test(t) && param(t, "path") === path);
const renderedList = (name: string) => (LISTS.get(name) ?? []).map(renderVars);

describe("mainnet's compose project", () => {
  test("is the project x402-pubnet", () => {
    expect(PUBNET.match(/^name: (.*)$/m)?.[1]).toBe("x402-pubnet");
  });

  test("runs exactly the facilitator, the search model, its migration and its database, no pgBackRest", () => {
    expect(names(block(PUBNET, "services"), 2).sort()).toEqual(
      ["facilitator", "migrate-pubnet", "postgres-pubnet", "search-model"].sort(),
    );
  });
});

describe("mainnet's facilitator", () => {
  const facilitator = service(PUBNET, "facilitator");
  const testnet = service(TESTNET, "facilitator");

  test("takes its network from the directory's .env, required, with no default", () => {
    expect(envValue(facilitator, "NETWORK")).toMatch(/^\$\{NETWORK_PUBNET:\?.+\}$/);
  });

  test.each(["FACILITATOR_ADDRESS", "CHANNELS", "OPENBAO_KEY", "OPENBAO_KEY_VERSION"])(
    "takes %s from the directory's .env, required, under its _PUBNET name",
    (key) => {
      expect(envValue(facilitator, key)).toMatch(new RegExp(`^\\$\\{${key}_PUBNET:\\?.+\\}$`));
    },
  );

  test("signs over mainnet's own OpenBao socket", () => {
    expect(envValue(facilitator, "OPENBAO_SOCKET")).toBe("/run/openbao/pubnet/bao.sock");
  });

  test("mounts exactly its four secrets: database URL, RPC URLs and the AppRole pair", () => {
    expect(names(child(facilitator, "secrets", 4), 6).sort()).toEqual(
      [
        "approle-role-id.pubnet",
        "approle-secret-id.pubnet",
        "database-url.pubnet",
        "rpc-urls.pubnet",
      ].sort(),
    );
  });

  test("mounts the external volume x402-openbao-pubnet at /run/openbao/pubnet", () => {
    const key = keyNamed(PUBNET, "volumes", "x402-openbao-pubnet");
    expect(key).toBeDefined();
    expect(child(block(PUBNET, "volumes"), key ?? "", 2)).toMatch(/^ {4}external: true$/m);
    expect(child(facilitator, "volumes", 4)).toMatch(
      new RegExp(`^ {6}- ${key}:/run/openbao/pubnet$`, "m"),
    );
  });

  test("runs testnet's image variable on testnet's port", () => {
    const image = (svc: string) => svc.match(/^ {4}image: (.*)$/m)?.[1];
    expect(image(testnet)).toBeDefined();
    expect(image(facilitator)).toBe(image(testnet));
    expect(envValue(facilitator, "PORT")).toBe('"4021"');
  });

  test.each(["read_only", "cap_drop", "security_opt", "mem_limit", "cpus"])(
    "sets %s as testnet's facilitator does",
    (key) => {
      const line = (svc: string) => svc.match(new RegExp(`^ {4}${key}: (.*)$`, "m"))?.[1];
      expect(line(testnet)).toBeDefined();
      expect(line(facilitator)).toBe(line(testnet));
    },
  );

  test("x402@pubnet decrypts exactly the secrets it mounts, for its user", () => {
    const listed = names(child(facilitator, "secrets", 4), 6);
    const creds = settings(
      instance("x402@.service", PUBNET_DIR)
        .split("\n")
        .filter((l) => /^ExecStartPre=\S*x402-creds /.test(l))
        .join("\n"),
      "ExecStartPre",
    ).slice(2);
    expect(listed.length).toBeGreaterThan(0);
    // The RPC URL list is mounted too, but it is a file beside the compose file, not a credential (0117).
    const credentials = listed.filter((s) => s !== "rpc-urls.pubnet");
    expect(creds.sort()).toEqual(credentials.map((s) => `${s}:1000`).sort());
  });
});

describe("the two networks' compose files share nothing of their own", () => {
  const FILE = { testnet: TESTNET, pubnet: PUBNET };
  const pairs = [
    ["testnet", "pubnet"],
    ["pubnet", "testnet"],
  ] as const;

  test.each(pairs)("no secret of %s's appears in %s's", (a, b) => {
    const [mine, other] = [FILE[a], FILE[b]];
    expect(other).not.toBe("");
    expect(secretKeys(mine).length).toBeGreaterThan(0);
    for (const secret of secretKeys(mine)) expect(code(other), secret).not.toContain(secret);
  });

  test.each(pairs)("no volume of %s's, by its real name, appears in %s's", (a, b) => {
    const [mine, other] = [FILE[a], FILE[b]];
    expect(other).not.toBe("");
    expect(realNames(mine, "volumes").length).toBeGreaterThan(0);
    for (const name of realNames(mine, "volumes")) expect(code(other), name).not.toContain(name);
  });

  test.each(pairs)("no network of %s's own, by its real name, appears in %s's", (a, b) => {
    const [mine, other] = [FILE[a], FILE[b]];
    expect(other).not.toBe("");
    const own = realNames(mine, "networks");
    expect(own.length).toBeGreaterThan(0);
    for (const name of own) expect(code(other), name).not.toContain(name);
  });

  test("no network holds both facilitators: neither can call the other past the router", () => {
    const joined = (text: string) =>
      names(child(service(text, "facilitator"), "networks", 4), 6).map(
        (key) => child(block(text, "networks"), key, 2).match(/^ {4}name: (\S+)$/m)?.[1],
      );
    expect(joined(TESTNET)).toHaveLength(5);
    expect(joined(PUBNET)).toHaveLength(5);
    expect(joined(TESTNET).filter((name) => joined(PUBNET).includes(name))).toEqual([]);
  });

  test("no facilitator joins the network where the tunnel reaches the router", () => {
    expect(code(TESTNET)).not.toContain("x402-entry");
    expect(code(PUBNET)).not.toContain("x402-entry");
  });

  test.each(pairs)("no subnet of %s's appears in %s's", (a, b) => {
    const [mine, other] = [FILE[a], FILE[b]];
    expect(other).not.toBe("");
    expect(subnets(mine).length).toBeGreaterThan(0);
    for (const subnet of subnets(mine)) expect(subnets(other), subnet).not.toContain(subnet);
  });

  test.each(pairs)("no OpenBao socket path of %s's appears in %s's", (a, b) => {
    const [mine, other] = [FILE[a], FILE[b]];
    expect(other).not.toBe("");
    const sockets = [...new Set(code(mine).match(/\/run\/openbao\/[\w-]+/g) ?? [])];
    expect(sockets.length).toBeGreaterThan(0);
    for (const socket of sockets) expect(code(other), socket).not.toContain(socket);
  });

  test("no .env variable of one network's suffix appears in the other's", () => {
    expect(code(TESTNET)).toMatch(/_TESTNET\b/);
    expect(code(PUBNET)).toMatch(/_PUBNET\b/);
    expect(code(PUBNET)).not.toMatch(/_TESTNET\b/);
    expect(code(TESTNET)).not.toMatch(/_PUBNET\b/);
  });

  test("every mainnet secret is named .pubnet and read from /run/x402/pubnet, but the RPC URL list", () => {
    const keys = secretKeys(PUBNET);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) {
      expect(key).toMatch(/\.pubnet$/);
      const file =
        key === "rpc-urls.pubnet"
          ? /^ {4}file: \.\/rpc-urls\.pubnet$/m
          : new RegExp(`^ {4}file: \\$\\{SECRETS_DIR:-/run/x402/pubnet\\}/${key}$`, "m");
      expect(child(block(PUBNET, "secrets"), key, 2), key).toMatch(file);
    }
  });

  test("every variable mainnet's file reads, but the image and the local secrets dir, ends in _PUBNET", () => {
    const vars = [...new Set([...code(PUBNET).matchAll(/\$\{(\w+)/g)].map((m) => m[1]!))].filter(
      (v) => v !== "FACILITATOR_IMAGE" && v !== "SECRETS_DIR",
    );
    expect(vars.length).toBeGreaterThan(0);
    for (const v of vars) expect(v).toMatch(/_PUBNET$/);
  });

  test("every subnet on the server is a /28 of 172.31.200.0/24, and no two overlap", () => {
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
    expect(files.map((f) => relative(DEPLOY, f))).toContain("pubnet/compose.yaml");
    const all = [
      ...files.flatMap((f) => subnets(readFileSync(f, "utf8"))),
      ...[...code(RAW).matchAll(/--subnet (\S+)/g)].map((m) => m[1]!),
    ];
    const [lo, hi] = range("172.31.200.0/24");
    for (const subnet of all) {
      expect(subnet.endsWith("/28"), subnet).toBe(true);
      const [a, b] = range(subnet);
      expect(a >= lo && b <= hi, subnet).toBe(true);
    }
    for (const [i, x] of all.entries())
      for (const y of all.slice(i + 1)) {
        const [a0, a1] = range(x);
        const [b0, b1] = range(y);
        expect(a0 <= b1 && b0 <= a1, `${x} ${y}`).toBe(false);
      }
  });
});

describe("mainnet's networks", () => {
  const networks = block(PUBNET, "networks");
  const entry = (name: string) => child(networks, keyNamed(PUBNET, "networks", name) ?? "", 2);

  test("are exactly its edge, db and search, and its own to the metrics agent and the router", () => {
    expect(realNames(PUBNET, "networks").sort()).toEqual(
      ["x402-pubnet-edge", "x402-pubnet-db", "x402-pubnet-search", ...MADE_ELSEWHERE.pubnet].sort(),
    );
  });

  test.each([
    ["x402-pubnet-edge", "172.31.200.80/28", false],
    ["x402-pubnet-db", "172.31.200.96/28", true],
    ["x402-pubnet-search", "172.31.200.112/28", true],
  ])("%s on %s, internal: %s", (name, subnet, internal) => {
    expect(subnets(entry(name))).toEqual([subnet]);
    if (internal) expect(entry(name)).toMatch(/^ {4}internal: true$/m);
    else expect(entry(name)).not.toMatch(/^ {4}internal: true$/m);
  });

  test.each(MADE_ELSEWHERE.pubnet)("%s is external, made elsewhere", (name) => {
    expect(entry(name)).toMatch(/^ {4}external: true$/m);
    expect(entry(name)).not.toMatch(/^ {4}(ipam|internal|driver):/m);
  });

  test("none is testnet's x402-production-* network", () => {
    expect(realNames(PUBNET, "networks").length).toBeGreaterThan(0);
    for (const name of realNames(PUBNET, "networks"))
      expect(name.startsWith("x402-production"), name).toBe(false);
  });
});

describe("each facilitator's name on its networks to the router and the metrics agent", () => {
  const aliasOn = (text: string, network: string) => {
    const key = keyNamed(text, "networks", network) ?? "";
    return aliases(child(child(service(text, "facilitator"), "networks", 4), key, 6));
  };

  test.each([
    ["testnet", "x402-router-testnet", "facilitator-testnet"],
    ["testnet", "x402-metrics-testnet", "facilitator-testnet"],
    ["pubnet", "x402-router-pubnet", "facilitator-pubnet"],
    ["pubnet", "x402-metrics-pubnet", "facilitator-pubnet"],
  ])("%s's facilitator joins %s as %s", (network, own, alias) => {
    expect(aliasOn(network === "testnet" ? TESTNET : PUBNET, own)).toContain(alias);
  });

  test("the router and the metrics agent join each facilitator's network, and the playbook makes the router's", () => {
    const router = read("production/router.compose.yaml");
    const metrics = read("metrics/compose.yaml");
    expect(realNames(router, "networks").sort()).toEqual(
      ["x402-entry", "x402-router-pubnet", "x402-router-testnet"].sort(),
    );
    expect(names(child(service(router, "router"), "networks", 4), 6)).toEqual([
      "entry",
      "router-testnet",
      "router-pubnet",
    ]);
    expect(child(service(metrics, "agent"), "networks", 4).trimEnd()).toBe(
      "      - metrics\n      - metrics-testnet\n      - metrics-pubnet",
    );
    for (const name of ["x402-metrics-testnet", "x402-metrics-pubnet"]) {
      expect(
        child(block(metrics, "networks"), keyNamed(metrics, "networks", name) ?? "", 2),
      ).toMatch(/^ {4}external: true$/m);
      expect(RAW).toMatch(new RegExp(`docker network create --internal --subnet \\S+ ${name}`));
    }
    expect(RAW).toMatch(/docker network create --internal --subnet \S+ x402-router-pubnet/);
    expect(RAW).toMatch(/docker network create --internal --subnet \S+ x402-router-testnet/);
  });

  test("the metrics agent scrapes testnet's facilitator by its alias, and no mainnet target yet", () => {
    const targets = [...read("metrics/prometheus.yml").matchAll(/targets: \[(.*)\]/g)].flatMap(
      (m) => m[1]!.split(/,\s*/).map((t) => t.trim()),
    );
    expect(targets).toContain("facilitator-testnet:9464");
    expect(targets).not.toContain("facilitator:9464");
    expect(targets.filter((t) => t.includes("pubnet"))).toEqual([]);
  });
});

describe("mainnet's database", () => {
  const postgres = service(PUBNET, "postgres-pubnet");

  test("archives its WAL as testnet's does, into its own folder", () => {
    const testnet = service(TESTNET, "postgres-testnet");
    const archive = (s: string) => s.match(/^ {6}- archive_command=.*$/m)?.[0];
    expect(postgres).toMatch(/^ {6}- archive_mode=on$/m);
    expect(archive(postgres)).toBeDefined();
    expect(archive(postgres)).toBe(archive(testnet));
    expect(postgres).toContain("- ${WAL_DIR_PUBNET:-/var/lib/x402/wal/pubnet}:/pgbackrest-wal");
    // The playbook makes that folder as Postgres's user: left to Docker it would be root's, and
    // Postgres couldn't archive into it.
    expect(RAW).toContain('- { path: /var/lib/x402/wal/pubnet, owner: x402-pg, mode: "0700" }');
    expect(postgres).not.toContain("wal/testnet");
  });

  test("keeps its data in the external volume x402-pubnet-postgres-pubnet", () => {
    const volumes = child(postgres, "volumes", 4);
    const key =
      volumes.match(/source: ([\w.-]+)\n\s+target: \/var\/lib\/postgresql\n/)?.[1] ??
      volumes.match(/- ([\w.-]+):\/var\/lib\/postgresql(?::|$)/m)?.[1];
    expect(key).toBeDefined();
    const entry = child(block(PUBNET, "volumes"), key ?? "", 2);
    expect(entry).toMatch(/^ {4}external: true$/m);
    expect(entry).toMatch(/^ {4}name: x402-pubnet-postgres-pubnet$/m);
  });

  test("reads its password from the secret postgres-password.pubnet", () => {
    expect(names(child(postgres, "secrets", 4), 6)).toContain("postgres-password.pubnet");
    expect(envValue(postgres, "POSTGRES_PASSWORD_FILE")).toBe(
      "/run/secrets/postgres-password.pubnet",
    );
  });
});

describe("mainnet's deploy.sh", () => {
  test("is testnet's, byte for byte, but its own path in the comments", () => {
    const pubnet = read("pubnet/deploy.sh");
    expect(pubnet).not.toBe("");
    expect(pubnet).toBe(
      read("testnet/deploy.sh").replaceAll(
        "/srv/x402/testnet/deploy.sh",
        "/srv/x402/pubnet/deploy.sh",
      ),
    );
  });

  describe("run from /srv/x402/pubnet", () => {
    const dir = mkdtempSync(join(tmpdir(), "x402-deploy-pubnet-"));
    const fakes = join(dir, "bin");
    const srv = join(dir, "srv", PUBNET_DIR);
    const log = join(dir, "calls.log");
    const B = `sha256:${"b".repeat(64)}`;

    beforeAll(() => {
      mkdirSync(fakes);
      for (const [name, body] of [
        ["sudo", 'echo "sudo $*" >> "$FAKE_LOG"'],
        // flock isn't on every test machine; the lock is the server's.
        ["flock", ":"],
      ]) {
        writeFileSync(join(fakes, name!), `#!/bin/sh\n${body}\n`);
        chmodSync(join(fakes, name!), 0o755);
      }
    });
    afterAll(() => rmSync(dir, { recursive: true, force: true }));
    beforeEach(() => {
      rmSync(join(dir, "srv"), { recursive: true, force: true });
      rmSync(log, { force: true });
      mkdirSync(srv, { recursive: true });
    });

    test("writes the digest and starts x402-deploy@pubnet, its network from its directory", () => {
      copyFileSync(join(DEPLOY, "pubnet/deploy.sh"), join(srv, "deploy.sh"));
      const r = spawnSync("sh", [join(srv, "deploy.sh")], {
        encoding: "utf8",
        env: { PATH: `${fakes}:${process.env["PATH"]}`, FAKE_LOG: log, SSH_ORIGINAL_COMMAND: B },
      });
      expect([r.status, r.stderr]).toEqual([0, ""]);
      expect(readFileSync(join(srv, "digest.next"), "utf8").trim()).toBe(B);
      expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
        "sudo systemctl start x402-deploy@pubnet",
      ]);
    });
  });
});

describe("mainnet's database unit", () => {
  const NAME = "x402-db-pubnet@.service";
  /** A unit's settings, comments and the lines that only describe it left out. */
  const lines = (text: string) =>
    code(text)
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !/^\[/.test(l) && !/^(Description|Documentation|Environment)=/.test(l));
  const toPubnet = (text: string) =>
    text
      .replaceAll("x402-production-postgres-testnet", "x402-pubnet-postgres-pubnet")
      .replaceAll("testnet", "pubnet");

  test("mirrors testnet's, with its service, log, volume and password named for pubnet", () => {
    expect(unit(NAME)).not.toBe("");
    expect(lines(unit(NAME))).toEqual(lines(toPubnet(unit("x402-db-testnet@.service"))));
    expect(code(unit(NAME))).not.toContain("testnet");
  });

  test("sets every variable mainnet's compose file requires to `unused`", () => {
    const required = [...PUBNET.matchAll(/\$\{([A-Z0-9_]+):\?/g)].map((m) => m[1]!);
    const set = new Map(
      settings(unit(NAME), "Environment").map((pair) => pair.split("=") as [string, string]),
    );
    expect(required.length).toBeGreaterThan(0);
    for (const name of required) expect(set.get(name), name).toBe("unused");
  });

  test("is mainnet's only unit file: no WAL push or backup for it yet", () => {
    for (const absent of [
      "x402-wal-pubnet@.path",
      "x402-wal-pubnet@.service",
      "x402-backup-pubnet@.service",
      "x402-backup-pubnet@.timer",
    ])
      expect(existsSync(join(DEPLOY, "systemd", absent)), absent).toBe(false);
    expect(readdirSync(join(DEPLOY, "systemd")).filter((f) => f.includes("pubnet"))).toEqual([
      NAME,
    ]);
  });
});

describe("the facilitator's and the deploy's units, run as pubnet", () => {
  test.each(["x402@.service", "x402-deploy@.service"])("%s names no testnet", (name) => {
    expect(unit(name)).not.toBe("");
    expect(code(unit(name))).not.toContain("testnet");
  });

  test.each(["x402@.service", "x402-deploy@.service"])(
    "%s wants and follows x402-db-pubnet@pubnet",
    (name) => {
      const u = instance(name, PUBNET_DIR);
      expect(settings(u, "Wants")).toContain("x402-db-pubnet@pubnet.service");
      expect(settings(u, "After")).toContain("x402-db-pubnet@pubnet.service");
    },
  );

  test("x402@pubnet decrypts pubnet's credentials", () => {
    const creds = settings(instance("x402@.service", PUBNET_DIR), "ExecStartPre");
    for (const cred of [
      "database-url.pubnet:1000",
      "approle-role-id.pubnet:1000",
      "approle-secret-id.pubnet:1000",
    ])
      expect(creds).toContain(cred);
  });
});

// x402-deploy run under sh with fakes first on PATH (docker, systemctl, sleep, date) and a fake
// libexec (x402-creds, x402-compose), on a directory standing in for /srv/x402 and /run/x402.
describe("a first deploy that fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-deploy-first-"));
  const fakes = join(dir, "bin");
  const libexec = join(dir, "libexec");
  const log = join(dir, "calls.log");
  const clock = join(dir, "clock");
  const B = `sha256:${"b".repeat(64)}`;

  const fake = (where: string, name: string, body: string) => {
    writeFileSync(join(where, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(where, name), 0o755);
  };

  beforeAll(() => {
    mkdirSync(fakes);
    mkdirSync(libexec);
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
    fake(
      fakes,
      "systemctl",
      `echo "systemctl $*" >> "$FAKE_LOG"; [ "$1" != restart ] || exit "\${FAKE_RESTART_EXIT:-0}"`,
    );
    fake(fakes, "sleep", ":");
    // Each call is 1000 s after the one before, so the 120 s wait for health ends at once.
    fake(
      fakes,
      "date",
      `n=$(cat "$FAKE_CLOCK" 2>/dev/null || echo 0); echo $((n + 1000)) > "$FAKE_CLOCK"; echo "$n"`,
    );
    fake(libexec, "x402-creds", `echo "x402-creds $*" >> "$FAKE_LOG"`);
    // The facilitator never answers ready, listed and signing.
    fake(libexec, "x402-compose", `echo "x402-compose $*" >> "$FAKE_LOG"; exit 1`);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  beforeEach(() => {
    rmSync(join(dir, "srv"), { recursive: true, force: true });
    rmSync(join(dir, "run"), { recursive: true, force: true });
    rmSync(log, { force: true });
    rmSync(clock, { force: true });
  });

  const deploy = (env: string, extra: Record<string, string> = {}) => {
    mkdirSync(join(dir, "srv", env), { recursive: true });
    mkdirSync(join(dir, "run", env), { recursive: true });
    writeFileSync(join(dir, "srv", env, "digest.next"), `${B}\n`);
    const r = spawnSync("sh", [join(DEPLOY, "libexec/x402-deploy"), env], {
      encoding: "utf8",
      env: {
        PATH: `${fakes}:${process.env["PATH"]}`,
        X402_SRV: join(dir, "srv"),
        X402_RUN: join(dir, "run"),
        X402_LIBEXEC: libexec,
        FAKE_LOG: log,
        FAKE_CLOCK: clock,
        FAKE_IMAGES: B,
        ...extra,
      },
    });
    const systemctl = (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []).filter(
      (c) => c.startsWith("systemctl "),
    );
    const has = (file: string) => existsSync(join(dir, "srv", env, file));
    return { ...r, systemctl, has };
  };

  test.each([TESTNET_DIR, PUBNET_DIR])(
    "on a facilitator that never gets ready stops x402@%s and leaves no digest",
    (env) => {
      const r = deploy(env);
      expect(r.status).toBe(1);
      expect(r.has("digest")).toBe(false);
      expect(r.has("digest.good")).toBe(false);
      expect(r.systemctl.at(-1)).toMatch(new RegExp(`^systemctl stop (--\\S+ )*x402@${env}$`));
    },
  );

  test("on a unit that doesn't start stops x402@pubnet and leaves no digest", () => {
    const r = deploy(PUBNET_DIR, { FAKE_RESTART_EXIT: "1" });
    expect(r.status).toBe(1);
    expect(r.has("digest")).toBe(false);
    expect(r.systemctl.at(-1)).toMatch(/^systemctl stop (--\S+ )*x402@pubnet$/);
  });

  // The deploy's ExecStopPost, after the deploy was stopped by hand or by its unit's time cap.
  const C = `sha256:${"c".repeat(64)}`;
  const stopped = (env: string, result: string, files: Record<string, string>) => {
    mkdirSync(join(dir, "srv", env), { recursive: true });
    mkdirSync(join(dir, "run", env), { recursive: true });
    for (const [name, text] of Object.entries(files))
      writeFileSync(join(dir, "srv", env, name), text);
    const r = spawnSync("sh", [join(DEPLOY, "libexec/x402-deploy"), env, "stopped"], {
      encoding: "utf8",
      env: {
        PATH: `${fakes}:${process.env["PATH"]}`,
        X402_SRV: join(dir, "srv"),
        X402_RUN: join(dir, "run"),
        X402_LIBEXEC: libexec,
        FAKE_LOG: log,
        FAKE_CLOCK: clock,
        FAKE_IMAGES: `${B} ${C}`,
        SERVICE_RESULT: result,
      },
    });
    const systemctl = (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []).filter(
      (c) => c.startsWith("systemctl "),
    );
    const has = (file: string) => existsSync(join(dir, "srv", env, file));
    const text = (file: string) => readFileSync(join(dir, "srv", env, file), "utf8");
    return { ...r, systemctl, has, text };
  };

  test.each(
    [TESTNET_DIR, PUBNET_DIR].flatMap((env) =>
      ["timeout", "exit-code", "signal"].map((result) => [env, result]),
    ),
  )("stopped on %s (%s) with no digest.good stops x402@ and leaves no digest", (env, result) => {
    const r = stopped(env, result, { digest: `${B}\n` });
    expect(r.has("digest")).toBe(false);
    expect(r.has("digest.good")).toBe(false);
    expect(r.systemctl.at(-1)).toMatch(new RegExp(`^systemctl stop (--\\S+ )*x402@${env}$`));
  });

  test("stopped with a digest.good goes back to it, and doesn't stop x402@", () => {
    const r = stopped(PUBNET_DIR, "timeout", { digest: `${B}\n`, "digest.good": `${C}\n` });
    expect(r.text("digest")).toBe(`${C}\n`);
    expect(r.text("digest.good")).toBe(`${C}\n`);
    expect(r.systemctl.some((c) => /^systemctl stop (--\S+ )*x402@pubnet$/.test(c))).toBe(false);
  });

  test("stopped after a success, with no digest.good, changes nothing", () => {
    const r = stopped(PUBNET_DIR, "success", { digest: `${B}\n` });
    expect(r.status).toBe(0);
    expect(r.text("digest")).toBe(`${B}\n`);
    expect(r.systemctl).toEqual([]);
  });

  test("x402@ starts when digest or digest.good exists, and is skipped when neither does", () => {
    expect(settings(unit("x402@.service"), "ConditionPathExists").sort()).toEqual([
      "|/srv/x402/%i/digest",
      "|/srv/x402/%i/digest.good",
    ]);
  });
});

describe("OpenBao's listener for mainnet", () => {
  const config = read("openbao/config.hcl");
  const listeners = [...config.matchAll(/^listener "unix" \{\n([\s\S]*?)^\}/gm)].map((m) =>
    Object.fromEntries(
      [...m[1]!.matchAll(/^\s*(\w+)\s*=\s*"([^"]*)"/gm)].map((kv) => [kv[1]!, kv[2]!]),
    ),
  );
  const at = (address: string) => listeners.find((l) => l["address"] === address);
  const compose = read("openbao/compose.yaml");
  const volumes = block(compose, "volumes");
  const mounts = child(service(compose, "openbao"), "volumes", 4);

  test("testnet's listener is unchanged", () => {
    expect(at("/run/openbao/testnet/bao.sock")).toEqual({
      address: "/run/openbao/testnet/bao.sock",
      socket_mode: "0660",
      socket_user: "100",
      socket_group: "1000",
    });
  });

  test("a second unix listener at /run/openbao/pubnet/bao.sock, with testnet's owner and mode", () => {
    const testnet = at("/run/openbao/testnet/bao.sock");
    expect(at("/run/openbao/pubnet/bao.sock")).toEqual({
      ...testnet,
      address: "/run/openbao/pubnet/bao.sock",
    });
  });

  test("its socket sits in its own volume x402-openbao-pubnet, made as testnet's is", () => {
    const pubnet = keyNamed(compose, "volumes", "x402-openbao-pubnet");
    const testnet = keyNamed(compose, "volumes", "x402-openbao-testnet");
    expect(pubnet).toBeDefined();
    expect(mounts).toMatch(new RegExp(`^ {6}- ${pubnet}:/run/openbao/pubnet$`, "m"));
    const without = (key: string) => child(volumes, key, 2).replace(/^ {4}name: .*\n/m, "");
    expect(without(pubnet ?? "").trimEnd()).toBe(without(testnet ?? "").trimEnd());
  });

  test("testnet's socket volume is unchanged", () => {
    expect(mounts).toMatch(/^ {6}- testnet-socket:\/run\/openbao\/testnet$/m);
    expect(child(volumes, "testnet-socket", 2).trimEnd() + "\n").toBe(
      "    name: x402-openbao-testnet\n    driver_opts:\n      type: tmpfs\n      device: tmpfs\n      o: uid=100,gid=1000,mode=0750\n",
    );
  });
});

describe("the playbook, for mainnet", () => {
  test("makes /srv/x402/pubnet and its creds, 0700", () => {
    expect(directory(SRV)).toBeDefined();
    expect(param(directory(`${SRV}/creds`) ?? "", "mode")).toBe("0700");
  });

  test("makes /var/log/x402/pubnet and its four files", () => {
    expect(renderedList("x402_log_dirs")).toContain(LOGS);
    const files = renderedList("x402_log_files");
    for (const file of [
      "facilitator.log",
      "facilitator.err.log",
      "postgres-pubnet.log",
      "deploy.log",
    ])
      expect(files).toContain(`${LOGS}/${file}`);
  });

  test("makes the database volume x402-pubnet-postgres-pubnet", () => {
    expect(PLAYBOOK).toContain("docker volume create x402-pubnet-postgres-pubnet");
  });

  test.each(["compose.yaml", "deploy.sh"])(
    "copies deploy/pubnet/%s to /srv/x402/pubnet",
    (file) => {
      expect(copied(`pubnet/${file}`, `${SRV}/${file}`)).toBe(true);
    },
  );

  test("touches /srv/x402/pubnet/digest.next for the deploy user", () => {
    const touched = RENDERED.filter((t) => /^ {8}state: touch$/m.test(t)).map((t) =>
      param(t, "path"),
    );
    expect(touched).toContain(`${SRV}/digest.next`);
  });

  test("lets the deploy user start both networks' deploys", () => {
    for (const env of [TESTNET_DIR, PUBNET_DIR])
      expect(PLAYBOOK).toMatch(
        new RegExp(`NOPASSWD: /usr/bin/systemctl start x402-deploy@${env}$`, "m"),
      );
  });

  test("holds testnet's key to its deploy.sh, and mainnet's own key, once committed, to its", () => {
    expect(PLAYBOOK).toContain(`command="/srv/x402/${TESTNET_DIR}/deploy.sh",restrict`);
    const line = PLAYBOOK.match(
      /command="\/srv\/x402\/pubnet\/deploy\.sh",restrict \{\{ lookup\('ansible\.builtin\.file', (\w+)\) \}\}/,
    );
    expect(line).not.toBeNull();
    const keyVar = line?.[1] ?? "";
    expect(PLAYBOOK).toContain(`{% if ${keyVar} is file %}`);
    expect(renderVars(SCALARS.get(keyVar) ?? "")).toMatch(/\/files\/deploy-pubnet\.pub$/);
  });

  test("enables and starts no mainnet unit", () => {
    expect(enabled().filter((u) => u.includes("pubnet"))).toEqual([]);
    expect(started().filter((u) => u.includes("pubnet"))).toEqual([]);
    expect(PLAYBOOK).not.toMatch(
      /systemctl (enable|start|restart)\b[^\n]*x402(-db|-watchdog)?(-pubnet)?@pubnet/,
    );
  });

  test.each([
    "x402@testnet.service",
    "x402-db-testnet@testnet.service",
    "x402-watchdog@testnet.timer",
  ])("still enables %s", (name) => {
    expect(enabled()).toContain(name);
  });
});

describe("mainnet's deploy workflow", () => {
  const path = join(REPO, ".github/workflows/deploy-pubnet.yml");
  const workflow = existsSync(path) ? readFileSync(path, "utf8") : "";

  test("refuses in a first job until task 0171 starts mainnet, which the deploy waits for", () => {
    expect(workflow).toMatch(
      /^ {2}refuse:\n(?: {4}.*\n)* {6}- name: Refuse until task 0171\n {8}run: \|\n(?: {10}.*\n)* {10}exit 1\n/m,
    );
    expect(child(block(workflow, "jobs"), "deploy", 2)).toMatch(/^ {4}needs: refuse$/m);
  });
  const production = readFileSync(join(REPO, ".github/workflows/deploy-production.yml"), "utf8");
  const on = block(workflow, "on");

  test("runs only by hand, never on a push", () => {
    expect(names(on, 2)).toEqual(["workflow_dispatch"]);
  });

  test("requires a digest", () => {
    const digest = child(child(child(on, "workflow_dispatch", 2), "inputs", 4), "digest", 6);
    expect(digest).toMatch(/^ {8}required: true$/m);
  });

  test("deploys in the environment production-pubnet, in its own queue", () => {
    expect(workflow).toMatch(/^ {6}environment: production-pubnet$/m);
    expect(block(workflow, "concurrency")).toMatch(/^ {2}group: deploy-pubnet$/m);
  });

  // The shared unit's deploy job sends only the digest, over SSH, with the environment's key and
  // production's pinned host key; mainnet's key runs its own deploy.sh.
  test("sends the digest through the shared deploy job, above the deploy unit's 60 min cap", () => {
    const deploy = child(block(workflow, "jobs"), "deploy", 2);
    expect(deploy).toMatch(/^ {4}uses: \.\/\.github\/workflows\/deploy-app\.yml$/m);
    expect(deploy).toMatch(/^ {6}digest: \$\{\{ inputs\.digest \}\}$/m);
    expect(deploy).toMatch(/^ {6}timeout: 75$/m);
    expect(deploy).toMatch(/^ {4}secrets: inherit$/m);
    expect(workflow).not.toContain("HOST_KEY");
    const shared = readFileSync(join(REPO, ".github/workflows/deploy-app.yml"), "utf8");
    const hostKey = (text: string) => text.match(/HOST_KEY: "(.*)"/)?.[1];
    expect(hostKey(production)).toBeDefined();
    expect(hostKey(shared)).toBe(hostKey(production));
  });
});

describe("mainnet's logs", () => {
  const entries = (
    JSON.parse(read("cloudwatch-agent/config.json")) as {
      logs: {
        logs_collected: {
          files: { collect_list: { file_path: string; log_stream_name: string }[] };
        };
      };
    }
  ).logs.logs_collected.files.collect_list;
  const testnetStreams = entries
    .filter((e) => e.file_path.startsWith(`${LOG_ROOT}/${TESTNET_DIR}/`))
    .map((e) => e.log_stream_name);

  test.each(["facilitator.log", "facilitator.err.log", "postgres-pubnet.log", "deploy.log"])(
    "the agent ships /var/log/x402/pubnet/%s to a stream of its own",
    (file) => {
      const entry = entries.find((e) => e.file_path === `${LOGS}/${file}`);
      expect(entry).toBeDefined();
      expect(entry?.log_stream_name).toContain("pubnet");
      expect(testnetStreams).not.toContain(entry?.log_stream_name);
    },
  );

  test("logrotate covers /var/log/x402/pubnet", () => {
    const globs = read("logrotate/x402-logs.conf")
      .split("\n")
      .filter((l) => l.startsWith("/"))
      .flatMap((l) => l.replace(/\s*\{\s*$/, "").split(/\s+/));
    expect(globs).toContain(`${LOGS}/*.log`);
  });
});
