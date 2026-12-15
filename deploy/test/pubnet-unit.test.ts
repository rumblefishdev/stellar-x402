// Mainnet's own unit on the server (0126, ADR 0016), against testnet's: its compose file and its
// database unit are testnet's under mainnet's names, nothing of it names testnet's, and the
// playbook makes what it needs and enables what must come back after a reboot.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { copied, directory, enabled, param, PLAYBOOK, RENDERED } from "./rendered-playbook.js";

const DEPLOY = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string) => readFileSync(join(DEPLOY, path), "utf8");
/** Without comments and blank lines: only settings count. */
const code = (text: string) => text.replace(/^\s*#.*\n/gm, "").replace(/^\s*\n/gm, "");
/** Testnet's text under mainnet's names. */
const renamed = (text: string) =>
  text
    .replaceAll("x402-production", "x402-pubnet")
    .replaceAll("testnet", "pubnet")
    .replaceAll("TESTNET", "PUBNET");
const SRV = "/srv/x402/pubnet";

describe("mainnet's compose file", () => {
  const PUBNET = code(read("pubnet/compose.yaml"));
  const TESTNET = code(read("testnet/compose.yaml"));

  test("is testnet's under mainnet's names, but its subnets", () => {
    const expected = renamed(TESTNET)
      .replace("172.31.200.0/28", "172.31.200.80/28")
      .replace("172.31.200.16/28", "172.31.200.96/28")
      .replace("172.31.200.48/28", "172.31.200.112/28");
    expect(PUBNET).toBe(expected);
  });

  test("names nothing of testnet's, and testnet's nothing of mainnet's", () => {
    expect(PUBNET).not.toMatch(/testnet|x402-production|x402-entry/i);
    expect(TESTNET).not.toMatch(/pubnet/i);
  });
});

test("its forced command is testnet's under its own path", () => {
  expect(read("pubnet/deploy.sh")).toBe(renamed(read("testnet/deploy.sh")));
});

test("every subnet on the server is a /28 of 172.31.200.0/24, and no two are the same", () => {
  const files = readdirSync(DEPLOY, { recursive: true, encoding: "utf8" }).filter(
    (f) => /compose\.yaml$/.test(f) && !f.includes("node_modules"),
  );
  expect(files).toContain("pubnet/compose.yaml");
  const subnets = [...files, "ansible/playbook.yaml"].flatMap((f) =>
    [...code(read(f)).matchAll(/subnet:? (\S+)/g)].map((m) => m[1]!),
  );
  // Two /28s on 16-address steps overlap only when they are the same one.
  for (const subnet of subnets) {
    const host = Number(subnet.match(/^172\.31\.200\.(\d+)\/28$/)?.[1]);
    expect(host % 16, subnet).toBe(0);
  }
  expect(new Set(subnets).size).toBe(subnets.length);
});

describe("mainnet's units", () => {
  const db = read("systemd/x402-db-pubnet@.service");

  test("the database's is testnet's under mainnet's names, but waits for its password", () => {
    const settings = (text: string) => code(text).replace(/^Description=.*\n/gm, "");
    // In [Unit], right after `After=`: systemd ignores a condition in any other section.
    const expected = settings(renamed(read("systemd/x402-db-testnet@.service"))).replace(
      "After=docker.service\n",
      "After=docker.service\nConditionPathExists=/srv/x402/%i/creds/postgres-password.pubnet.cred\n",
    );
    expect(settings(db)).toBe(expected);
  });

  test("the database's sets every variable the compose file requires to `unused`", () => {
    const required = [...read("pubnet/compose.yaml").matchAll(/\$\{([A-Z0-9_]+):\?/g)];
    expect(required.length).toBeGreaterThan(0);
    for (const [, name] of required) expect(code(db)).toMatch(new RegExp(`[= ]${name}=unused\\b`));
  });

  test("the WAL push's and the backup's are testnet's under mainnet's names, with stamps of their own", () => {
    const settings = (text: string) => code(text).replace(/^Description=.*\n/gm, "");
    for (const kind of ["wal-%@.path", "wal-%@.service", "backup-%@.service", "backup-%@.timer"]) {
      const unit = (network: string) => read(`systemd/x402-${kind.replace("%", network)}`);
      // wal-stale and backup-age read testnet's stamps: mainnet's jobs must not refresh them.
      const expected = settings(renamed(unit("testnet"))).replaceAll(
        "/last-ok/",
        "/last-ok/pubnet/",
      );
      const own = "Environment=X402_LAST_OK=/var/lib/x402/last-ok/pubnet\n";
      const pubnet = settings(unit("pubnet"));
      expect(pubnet.includes(own), kind).toBe(kind === "wal-%@.service");
      expect(pubnet.replace(own, ""), kind).toBe(expected);
    }
    expect(directory("/var/lib/x402/last-ok/pubnet")).toBeDefined();
  });

  test("pgBackRest's config is testnet's with mainnet's stanza", () => {
    expect(code(read("pubnet/pgbackrest.conf"))).toBe(
      code(renamed(read("testnet/pgbackrest.conf"))),
    );
  });

  test.each(["x402@.service", "x402-deploy@.service"])("%s, shared, names no testnet", (name) => {
    expect(code(read(`systemd/${name}`))).not.toContain("testnet");
  });
});

test("OpenBao's socket for mainnet is testnet's under mainnet's name, in a volume of its own", () => {
  const listener = (n: string) =>
    read("openbao/config.hcl").match(
      new RegExp(
        `^listener "unix" \\{\\n  address += "/run/openbao/${n}/bao\\.sock"\\n[^}]*\\}`,
        "m",
      ),
    )?.[0];
  expect(listener("testnet")).toMatch(/"0660"\n.*"100"\n.*"1000"\n/);
  expect(listener("pubnet")).toBe(renamed(listener("testnet")!));
  const compose = read("openbao/compose.yaml");
  const volume = (n: string) =>
    compose.match(new RegExp(`^  ${n}-socket:\\n(?: {4}.*\\n)+`, "m"))?.[0];
  expect(volume("testnet")).toContain("name: x402-openbao-testnet\n");
  expect(volume("testnet")).toContain("o: uid=100,gid=1000,mode=0750\n");
  expect(volume("pubnet")).toBe(renamed(volume("testnet")!));
  for (const n of ["testnet", "pubnet"])
    expect(compose).toContain(`      - ${n}-socket:/run/openbao/${n}\n`);
});

test("its RPC URL list is https URLs, one a line, each ending with a comma", () => {
  // At most three: the facilitator refuses a longer list.
  expect(read("pubnet/rpc-urls.pubnet")).toMatch(/^(https:\/\/[^\s,@]+,\n){2,3}$/);
});

test("the metrics agent scrapes no mainnet target until task 0171", () => {
  expect(code(read("metrics/prometheus.yml"))).not.toContain("pubnet");
});

describe("the playbook, for mainnet", () => {
  test("makes its directory, its creds and its WAL folder, Postgres's own", () => {
    expect(directory(SRV)).toBeDefined();
    expect(param(directory(`${SRV}/creds`) ?? "", "mode")).toBe("0700");
    expect(param(directory("/var/lib/x402/wal/pubnet") ?? "", "owner")).toBe("x402-pg");
  });

  test("copies its compose file, RPC URL list and configs, makes its volume and digest.next", () => {
    for (const file of ["compose.yaml", "deploy.sh", "rpc-urls.pubnet", "pgbackrest.conf"])
      expect(copied(`pubnet/${file}`, `${SRV}/${file}`), file).toBe(true);
    const script = RENDERED.find((t) => param(t, "dest") === `${SRV}/deploy.sh`) ?? "";
    expect(param(script, "mode")).toBe("0755");
    expect(PLAYBOOK).toContain("docker volume create x402-pubnet-postgres-pubnet");
    const touched = RENDERED.filter((t) => /^ {8}state: touch$/m.test(t));
    expect(touched.map((t) => param(t, "path"))).toContain(`${SRV}/digest.next`);
  });

  // Task by task what testnet's .env check and RPC URL list guard do, under mainnet's names;
  // playbook.test.ts checks testnet's.
  test("checks its .env and guards its RPC URL list as testnet's", () => {
    const tasks = (network: string) =>
      RENDERED.map((t) =>
        t
          .replace(/^ {4}- name: .*\n/, "")
          .replace(/^\s*#.*\n?/gm, "")
          .trimEnd(),
      ).filter((t) => /\.env\b|rpc-urls/.test(t) && t.includes(`/${network}/`));
    const mainnets = tasks("pubnet").map((t) =>
      t
        .replaceAll("x402_pubnet_", "x402_")
        .replaceAll("pubnet", "testnet")
        .replaceAll("_PUBNET", "_TESTNET")
        .replaceAll("Opening mainnet", "Before the first deploy"),
    );
    expect(mainnets.length).toBeGreaterThan(8);
    expect(mainnets).toEqual(tasks("testnet"));
  });

  test("makes its two networks, which the router and the metrics agent join, before any compose file", () => {
    const firstCompose = RENDERED.findIndex((t) => /compose\.yaml$/.test(param(t, "dest") ?? ""));
    expect(firstCompose).toBeGreaterThan(0);
    for (const [file, name] of [
      ["production/router.compose.yaml", "router"],
      ["metrics/compose.yaml", "metrics"],
    ]) {
      const create = new RegExp(
        `docker network inspect x402-${name}-pubnet > /dev/null 2>&1 \\|\\|\\s+docker network create --internal --subnet \\S+ x402-${name}-pubnet`,
      );
      const made = RENDERED.findIndex((t) => create.test(t));
      expect(made).toBeGreaterThan(-1);
      expect(made).toBeLessThan(firstCompose);
      const compose = read(file!);
      expect(compose).toMatch(new RegExp(`^ {6}(- )?${name}-pubnet:?$`, "m"));
      expect(compose).toContain(
        `  ${name}-pubnet:\n    external: true\n    name: x402-${name}-pubnet\n`,
      );
    }
  });

  test("lets its own key, once committed, start its deploy alone", () => {
    expect(PLAYBOOK).toMatch(/NOPASSWD: \/usr\/bin\/systemctl start x402-deploy@pubnet$/m);
    expect(PLAYBOOK).toContain(
      `{% if pubnet_deploy_key_file is file %}\n          command="${SRV}/deploy.sh",restrict {{ lookup('ansible.builtin.file', pubnet_deploy_key_file) }}`,
    );
    expect(read("ansible/playbook.yaml")).toContain("/files/deploy-pubnet.pub");
  });

  test("enables its units at boot, and starts none by command", () => {
    expect(
      enabled()
        .filter((u) => u.includes("pubnet"))
        .sort(),
    ).toEqual([
      "x402-backup-pubnet@pubnet.timer",
      "x402-db-pubnet@pubnet.service",
      "x402-wal-pubnet@pubnet.path",
      "x402-watchdog@pubnet.timer",
      "x402@pubnet.service",
    ]);
    expect(PLAYBOOK).not.toMatch(/systemctl (enable|start|restart)\b[^\n]*(?<!deploy)@pubnet/);
  });
});

test("a push that changes only mainnet's files doesn't deploy testnet's facilitator", () => {
  const testnets = readFileSync(join(DEPLOY, "../.github/workflows/deploy-production.yml"), "utf8");
  const ignored = testnets.match(/^ {4}paths-ignore:\n((?: {6}.*\n)+)/m)?.[1];
  expect(ignored).toContain("      - deploy/pubnet/**\n");
  expect(ignored).toContain("      - .github/workflows/deploy-pubnet.yml\n");
});

describe("mainnet's deploy workflow", () => {
  const workflow = readFileSync(join(DEPLOY, "../.github/workflows/deploy-pubnet.yml"), "utf8");

  test("runs only by hand, and refuses in a first job until its environment has reviewers", () => {
    expect(workflow).toMatch(
      /^on:\n {2}workflow_dispatch:\n {4}inputs:\n {6}digest:\n {8}.*\n {8}required: true\n/m,
    );
    expect(workflow).not.toMatch(/^ {2}push:/m);
    expect(workflow).toMatch(/^ {2}refuse:\n(?: {4}.*\n)* {10}exit 1\n/m);
    expect(workflow).toMatch(/^ {2}deploy:\n {4}needs: \[refuse, paid\]\n/m);
  });

  test("deploys through the shared job, in an environment and a queue of its own", () => {
    for (const line of [
      "uses: ./.github/workflows/deploy-app.yml\n",
      "environment: production-pubnet\n",
      "digest: ${{ inputs.digest }}\n",
      "timeout: 75\n",
      "secrets: inherit\n",
      "group: deploy-pubnet\n",
    ])
      expect(workflow).toContain(line);
  });
});
