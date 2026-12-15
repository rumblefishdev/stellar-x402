// Mainnet has everything testnet has (task 0171, ADR 0016). Each of testnet's own files has
// mainnet's, the same but for the names and DIFFERENCES. A file both networks share names testnet
// only where it names mainnet the same way, or where EXCEPTIONS says why not.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { renamed } from "./mainnets-names.js";
import { PLAYBOOK } from "./rendered-playbook.js";

const DEPLOY = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string) => readFileSync(join(DEPLOY, path), "utf8");
/**
 * Only settings count: no comments, no blank lines, a line continued with `\` as one line. In a unit
 * and a `.conf` a comment is a whole line: a `#` after a setting is part of its value.
 */
const code = (file: string, text: string) =>
  text
    .replace(/^systemd\/|\.conf$/.test(file) ? /^[ \t]*#.*$/gm : /(^|[ \t]+)#.*$/gm, "")
    .replace(/\\\n\s*/g, " ")
    .replace(/^\s*\n/gm, "");

/** What mainnet's file says in place of testnet's text, once that text has mainnet's names. */
const DIFFERENCES = [
  // Docker refuses two networks with one subnet.
  { file: "testnet/compose.yaml", testnet: "172.31.200.0/28", pubnet: "172.31.200.80/28" },
  { file: "testnet/compose.yaml", testnet: "172.31.200.16/28", pubnet: "172.31.200.96/28" },
  { file: "testnet/compose.yaml", testnet: "172.31.200.48/28", pubnet: "172.31.200.112/28" },
  // A description only.
  {
    file: "systemd/x402-db-testnet@.service",
    testnet: "Description=x402 pubnet PostgreSQL",
    pubnet: "Description=x402 mainnet PostgreSQL",
  },
  // The playbook enables mainnet's database before its password is made: until then a boot skips it.
  {
    file: "systemd/x402-db-testnet@.service",
    testnet: "After=docker.service\n",
    pubnet:
      "After=docker.service\nConditionPathExists=/srv/x402/%i/creds/postgres-password.pubnet.cred\n",
  },
  // Mainnet's jobs stamp a folder of their own, so they never make testnet's stamps look fresh.
  {
    file: "systemd/x402-wal-testnet@.service",
    testnet: "OPENBAO_KEY_VERSION_PUBNET=unused\n",
    pubnet:
      "OPENBAO_KEY_VERSION_PUBNET=unused\nEnvironment=X402_LAST_OK=/var/lib/x402/last-ok/pubnet\n",
  },
  {
    file: "systemd/x402-backup-testnet@.service",
    testnet: "/last-ok/",
    pubnet: "/last-ok/pubnet/",
  },
];

const PLAYBOOK_FILE = "ansible/playbook.yaml";
const RULES = "metrics/rules/x402-production.yml";
const INFRA = "../infra/envs/production.json";

/** Where a shared file names testnet alone. Each text is part of one such line. */
const EXCEPTIONS: { file: string; texts: string[]; why: string }[] = [
  // These stay.
  {
    file: PLAYBOOK_FILE,
    texts: ["--subnet 172.31.200.64/28", "--subnet 172.31.200.144/28"],
    why: "mainnet's networks have subnets of their own: Docker refuses two networks with one",
  },
  {
    file: PLAYBOOK_FILE,
    texts: ["command=/srv/x402/testnet/deploy.sh"],
    why: "mainnet's line reads a deploy key of its own, which task 0171 still has to make",
  },
  {
    file: PLAYBOOK_FILE,
    texts: [":role/x402-production-logging"],
    why: "the server's one role for logs, which carries both networks' logs",
  },
  {
    file: "libexec/x402-host-probe",
    texts: ['[ "$network" != testnet ]'],
    why: "testnet's stamps lie in last-ok itself, mainnet's in a folder under it",
  },
  {
    file: INFRA,
    texts: ['"horizonUrl": "https://horizon-testnet.stellar.org"'],
    why: "mainnet's Horizon is horizon.stellar.org, without its network's name",
  },
  {
    file: INFRA,
    texts: ['"stellar:testnet": "G', '"stellar:testnet": "https://'],
    why: "the fee account and the RPC are each network's own; infra's config check refuses a network in `networks` without them",
  },
  // Missing on mainnet's side until task 0171 adds it.
  {
    file: "libexec/x402-host-probe",
    texts: ["X402_NETWORKS:=testnet"],
    why: "missing, task 0171: the probe reads testnet's socket, WAL folder and stamps alone",
  },
  {
    file: "metrics/prometheus.yml",
    texts: ["facilitator-testnet:9464", 'network: "stellar:testnet"'],
    why: "missing, task 0171: mainnet's facilitator is no scrape target",
  },
  {
    file: INFRA,
    texts: ['"networks": ["stellar:testnet"]'],
    why: "missing, task 0171: no alarm is made for mainnet",
  },
  {
    file: INFRA,
    texts: [
      '"network": "stellar:testnet"',
      '"rpcUrl": "https://soroban-testnet.stellar.org"',
      '"url": "https://api-testnet.sorobanscan.com/',
    ],
    why: "missing, task 0171: the sellers' check reads testnet's sellers alone",
  },
  {
    file: RULES,
    texts: [
      "The search model has not answered",
      "No reconciliation sweep on",
      "OpenBao has been down",
      "More than 10 WAL segments wait",
      "No push has finished for 10 minutes",
      "The facilitator's liveness series has been missing",
      "search-words-only",
      "search-vector-failed",
      "store-outage",
      "facilitator-failed",
      "The watchdog stopped an unhealthy facilitator",
    ],
    why: "missing, task 0171: the alarm's text names testnet's unit, socket or folder alone",
  },
  {
    file: RULES,
    texts: ["absent(settlement_oldest_open_seconds_last_read_timestamp_seconds"],
    why: "missing, task 0171: gauge-stale looks for testnet's gauges alone",
  },
  {
    file: "systemd/x402-portal@.service",
    texts: ["Wants=x402-db-testnet@testnet.service", "x402-tunnel@%i.service x402-db-testnet@"],
    why: "missing, task 0171: the portal's keys are in testnet's database until the portal moves",
  },
  {
    file: "systemd/x402-portal-deploy@.service",
    texts: ["Wants=x402-db-testnet@testnet.service", "After=docker.service x402-db-testnet@"],
    why: "missing, task 0171: as the portal's unit",
  },
  {
    file: "production/portal.compose.yaml",
    texts: ["x402-production-db"],
    why: "missing, task 0171: as the portal's unit",
  },
  {
    file: "production/portal.compose.yaml",
    texts: ["x402-production-edge"],
    why: "the tunnel's network, which testnet's project makes until task 0172",
  },
  {
    file: "production/tunnel.compose.yaml",
    texts: ["x402-production-edge"],
    why: "the tunnel's network, which testnet's project makes until task 0172",
  },
];

/** Not compared: what never runs on the server, and what is compared on its own below. */
const NOT_SHARED = [
  "ansible", // its playbook is read below as it renders
  "node_modules",
  "pubnet",
  "scripts", // run by hand or in CI, most on testnet alone
  "secrets", // a rehearsal's own, ignored by git
  "test",
  "testnet",
];
const sharedDirs = readdirSync(DEPLOY, { withFileTypes: true })
  .filter((d) => d.isDirectory() && !NOT_SHARED.includes(d.name))
  .map((d) => d.name);

const filesIn = (dir: string) =>
  readdirSync(join(DEPLOY, dir), { recursive: true, withFileTypes: true })
    .filter((f) => f.isFile())
    .map((f) => relative(DEPLOY, join(f.parentPath, f.name)));

const testnetsFiles = [
  ...filesIn("testnet"),
  ...sharedDirs.flatMap(filesIn).filter((file) => file.includes("testnet")),
];

describe("testnet's own files", () => {
  test.each(testnetsFiles)("%s has mainnet's, the same under mainnet's names", (file) => {
    expect(existsSync(join(DEPLOY, renamed(file))), `${renamed(file)} is missing`).toBe(true);
    // The providers are each network's own; pubnet-unit.test.ts checks the list's form.
    if (file === "testnet/rpc-urls.testnet") return;
    let expected = renamed(code(file, read(file)));
    for (const d of DIFFERENCES.filter((d) => d.file === file)) {
      expect(expected, "DIFFERENCES lists a text testnet's file no longer has").toContain(
        d.testnet,
      );
      expected = expected.replaceAll(d.testnet, d.pubnet);
    }
    expect(code(renamed(file), read(renamed(file))), `${renamed(file)} differs from ${file}`).toBe(
      expected,
    );
  });
});

describe("the files both networks share", () => {
  const files = sharedDirs
    .flatMap(filesIn)
    .filter((file) => !/testnet|pubnet|\.test\.yml$/.test(file));
  const texts = [
    // Without its tasks' names, which are prose, and the quotes only a templated value needs.
    { file: PLAYBOOK_FILE, text: PLAYBOOK.replace(/^ {4}- name: .*$/gm, "").replaceAll('"', "") },
    // One rule holds the texts of several checks, one `if` branch each.
    ...files.map((file) => ({ file, text: read(file).replaceAll("{{ else", "\n{{ else") })),
    { file: INFRA, text: read(INFRA) },
  ];
  // Testnet's Docker networks and containers keep their `production` names until task 0172.
  const testnetAlone = (line: string) =>
    /testnet|x402-production-[a-z]/i.test(line) && !/pubnet/i.test(line);
  const found = texts.flatMap(({ file, text }) => {
    const lines = code(file, text)
      .split("\n")
      .map((line) => line.trim());
    return [...new Set(lines)]
      .filter((line) => testnetAlone(line) && !lines.includes(renamed(line)))
      .map((line) => ({ file, line }));
  });

  test("name testnet only where they name mainnet too, or where EXCEPTIONS says why not", () => {
    const unlisted = found.filter(
      ({ file, line }) =>
        !EXCEPTIONS.some((e) => e.file === file && e.texts.some((text) => line.includes(text))),
    );
    expect(unlisted, "these lines name testnet, and no line says the same of mainnet").toEqual([]);
  });

  test("EXCEPTIONS lists nothing that is gone", () => {
    const stale = EXCEPTIONS.flatMap(({ file, texts }) =>
      texts
        .filter((text) => !found.some((f) => f.file === file && f.line.includes(text)))
        .map((text) => ({ file, text })),
    );
    expect(stale, "no line needs these exceptions any more: delete them").toEqual([]);
  });
});
