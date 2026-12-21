// The metrics agent's key crosses three files: the unit decrypts it for a uid, Compose mounts it as
// a secret, and prometheus.yml reads that secret. A rename in one, or another uid, leaves the agent
// without its key, and nothing but the admin step or the VM's silence rule would show it.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { fixedAddress } from "./fixed-address.js";

const DEPLOY = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string) => readFileSync(`${DEPLOY}/${path}`, "utf8");
const UNIT = read("systemd/x402-metrics.service");
const COMPOSE = read("metrics/compose.yaml");
const CONFIG = read("metrics/prometheus.yml");
const PRODUCTION = read("testnet/compose.yaml");

describe("the metrics agent's key", () => {
  test("is the one secret the unit decrypts, Compose mounts and prometheus.yml reads", () => {
    const creds = UNIT.match(/^ExecStartPre=\S*x402-creds metrics (.+)$/m)![1]!.split(" ");
    const secrets = COMPOSE.match(/^ {4}secrets:\n((?: {6}- .*\n)+)/m)![1]!
      .trim()
      .split("\n")
      .map((l) => l.trim().replace(/^- /, ""));
    // 65534 is `nobody`, the user prom/prometheus runs as; Compose's file secrets keep the
    // host's owner and mode, so another uid couldn't read the key.
    expect(creds).toEqual(secrets.map((s) => `${s}:65534`));
    expect(COMPOSE).not.toMatch(/^\s+user:/m);
    for (const secret of secrets) {
      expect(COMPOSE).toContain(
        `  ${secret}:\n    file: \${SECRETS_DIR:-/run/x402/metrics}/${secret}\n`,
      );
      expect(CONFIG).toContain(`key_file: /run/secrets/${secret}\n`);
    }
  });
});

// The facilitator's /metrics crosses two projects: production's Compose sets its port and joins the
// agent's network, and prometheus.yml scrapes that port by the service's name. If they drift
// apart, the first sign is `x402-target-down` in production (Oskar's review of #241).
describe("the facilitator's /metrics", () => {
  test("is scraped on METRICS_PORT, over the agent's network", () => {
    const port = PRODUCTION.match(/^ {6}METRICS_PORT: "(\d+)"$/m)![1];
    expect(CONFIG).toMatch(
      new RegExp(
        `- job_name: facilitator\\n\\s+static_configs:\\n\\s+- targets: \\[facilitator-testnet-metrics:${port}\\]\\n\\s+labels: { network: "stellar:testnet" }`,
      ),
    );
    // A series that brings its own `network` keeps the target's: two facilitators on one agent
    // can't write each other's.
    expect(CONFIG).not.toMatch(/^\s*honor_labels: true/m);
    expect(CONFIG).toContain("- { action: labeldrop, regex: exported_network }\n");
    const facilitator = PRODUCTION.match(/^ {2}facilitator:\n((?: {4}.*\n)+)/m)![1]!;
    // By the name the agent scrapes, which is this facilitator's alone once mainnet's joins its own network.
    expect(facilitator).toMatch(
      /^ {4}networks:\n(?: {6,}.*\n)* {6}metrics:\n {8}aliases: \[facilitator-testnet-metrics\]\n/m,
    );
    // /metrics listens on its fixed address on the agent's network alone (ADR 0011, "The client IP").
    const pubnet = read("pubnet/compose.yaml");
    for (const [compose, network] of [
      [PRODUCTION, "x402-metrics-testnet"],
      [pubnet, "x402-metrics-pubnet"],
    ] as const) {
      const service = compose.match(/^ {2}facilitator:\n((?: {4}.*\n|\n)+?)(?=^ {2}\S)/m)![1]!;
      const metrics = service.match(/^ {6}metrics:\n((?: {8}.*\n)+)/m)![1]!;
      expect(service.match(/^ {6}METRICS_HOST: (\S+)$/m)?.[1]).toBe(fixedAddress(metrics, network));
      // Inside its container a facilitator answers only there: the healthcheck asks it there.
      expect(service).toContain("fetch('http://'+process.env.LISTEN_HOST+':4021/health'");
    }
    // Mainnet's agent target is that facilitator's name on its own metrics network.
    expect(CONFIG).toContain(
      '- targets: [facilitator-pubnet-metrics:9464]\n        labels: { network: "stellar:pubnet" }',
    );
    expect(pubnet).toMatch(/^ {6}metrics:\n {8}aliases: \[facilitator-pubnet-metrics\]$/m);
    expect(read("libexec/x402-deploy")).toContain(
      "if(!process.env.LISTEN_HOST)process.exit(2);fetch('http://'+process.env.LISTEN_HOST+':4021/health'",
    );
    // A network per facilitator: the agent is on it, node_exporter is not.
    expect(PRODUCTION).toMatch(
      /^ {2}metrics:\n {4}external: true\n {4}name: x402-metrics-testnet\n/m,
    );
    // The playbook makes it, before it copies testnet's compose file, which takes it as external
    // too: a facilitator restart must never find its file naming a network that isn't there.
    expect(COMPOSE).toMatch(
      /^ {2}metrics-testnet:\n {4}external: true\n {4}name: x402-metrics-testnet\n/m,
    );
    const playbook = read("ansible/playbook.yaml");
    const made = playbook.indexOf(
      "docker network create --internal --subnet 172.31.200.144/28 x402-metrics-testnet",
    );
    expect(made).toBeGreaterThan(0);
    expect(made).toBeLessThan(
      playbook.indexOf("- name: The compose files and the deploy keys' forced commands"),
    );
    expect(COMPOSE).toMatch(
      /^ {2}agent:\n(?: {4}.*\n)* {4}networks:\n {6}- metrics\n {6}- metrics-testnet\n/m,
    );
    expect(COMPOSE).toMatch(/^ {2}node-exporter:\n(?: {4}.*\n)* {4}networks:\n {6}- metrics\n\n/m);
  });
});
