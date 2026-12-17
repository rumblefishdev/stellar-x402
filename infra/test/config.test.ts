import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { ALARM_GROUPS, type EnvironmentConfig, validateConfig } from "../src/lib/config.js";
import { INFRA_ROOT } from "../src/lib/names.js";
import { production } from "./fixtures.js";

const invalid = (change: (c: EnvironmentConfig) => unknown) => {
  const c = production() as unknown as Record<string, unknown>;
  change(c as unknown as EnvironmentConfig);
  return () => validateConfig(c as unknown as EnvironmentConfig);
};
type Mutable<T> = { -readonly [K in keyof T]: Mutable<T[K]> };
const m = (c: EnvironmentConfig) => c as Mutable<EnvironmentConfig>;
const PRICES_PAY_TO = "GCH5WHIRNCHA2J23YDM2O2SYDBCAHUJ6YKTLM74FEI7DV4IOJR4N5WEN";

describe("envs/production.json", () => {
  test("validates", () => {
    expect(() => validateConfig(production())).not.toThrow();
  });

  test("watches both networks", () => {
    expect(production().networks).toEqual(["stellar:testnet", "stellar:pubnet"]);
  });

  test("has on only the groups whose series have data: EMF errors, uptime, the sellers, the facilitator, the host, the backups, the snapshots, disk, memory, log volume, the balance, the protocol, upstream, the heartbeat (26, 37, 72, 73; 0139; 0029, 23; 0026; 0042)", () => {
    const on = Object.entries(production().alarmGroups)
      .filter(([, v]) => v)
      .map(([g]) => g);
    expect(on).toEqual([
      "uptime",
      "sellers",
      "telemetry",
      "facilitator",
      "host",
      "backups",
      "snapshots",
      "disk",
      "memory",
      "logVolume",
      "watch",
      "protocol",
      "upstream",
      "heartbeat",
    ]);
  });

  test("probes the two sellers 0041 listed, on a route whose 402 needs no on-chain data (0042)", () => {
    const { sellers } = production().uptime;
    expect(sellers.targets).toEqual([
      {
        name: "prices",
        url: "https://prices-api.sorobanscan.com/x402/v1/assets/native/price",
        payTo: PRICES_PAY_TO,
      },
      {
        name: "sorobanscan",
        // A hash no reset can remove: the 402 comes before the lookup.
        url: `https://api-testnet.sorobanscan.com/x402/v1/transactions/${"0".repeat(64)}`,
        payTo: "GAE63ENKLHRYHJP4V3PYYSPIAKW7DLZ3JOYGS6TQSSJGDH5MGQFVZFVC",
      },
    ]);
    expect(sellers).toMatchObject({
      network: "stellar:testnet",
      catalogUrl: "https://x402-facilitator.sorobanscan.com",
      horizonUrl: "https://horizon-testnet.stellar.org",
      rpcUrl: "https://soroban-testnet.stellar.org",
    });
  });

  test("probes the facilitator, the portal's backend and the API hub's backend (0106 decision 21)", () => {
    expect(production().uptime).toMatchObject({
      url: "https://x402-facilitator.sorobanscan.com/health",
      portalUrl: "https://x402-portal.sorobanscan.com/health",
      // Through the explorer's CloudFront, as a member's browser reaches the hub.
      hubUrl: "https://sorobanscan.com/api/hub/me",
    });
    // Off until their probes have published (decision 26); the hub's until its backend is in the
    // explorer's distribution, which today answers /api/hub/me with a redirect to /api/.
    expect(production().alarmGroups).toMatchObject({ portalUptime: false, hubUptime: false });
    // The sellers probe's is on (0042): deployed, and its series had data, on 2026-12-01.
    expect(production().alarmGroups.sellers).toBe(true);
  });

  test("names each network's fee account, the signer its /supported shows", () => {
    expect(production().feeAccounts).toEqual({
      "stellar:testnet": "GDV2PC2U7QGHWHOFNA34XRGIINFTZDPMJSJOTVNQ72UIBL6IY2KESBWP",
      "stellar:pubnet": "GDEBVX3RMCI7FIYNJWICZOUIMGUWX5D2OHWVEFZBUB6PWYNX7H3D3ICK",
    });
  });

  test("reads each fee account through the first RPC of its facilitator's list", () => {
    const first = (list: string) =>
      readFileSync(join(INFRA_ROOT, "../deploy", list), "utf8").split(",")[0];
    expect(production().watch.rpcUrls).toEqual({
      "stellar:testnet": first("testnet/rpc-urls.testnet"),
      "stellar:pubnet": first("pubnet/rpc-urls.pubnet"),
    });
  });

  test("reads the protocol of testnet and mainnet, at the versions of 2026-11-25 (decision 70)", () => {
    expect(production().watch.protocol).toEqual({
      "stellar:testnet": {
        horizonUrl: "https://horizon-testnet.stellar.org",
        expected: 30,
        supported: 30,
      },
      // Mainnet moved to 30 on 2026-11-23 (protocol-changed fired at 17:11 UTC): the version testnet
      // runs and 0111's SDK reads.
      "stellar:pubnet": { horizonUrl: "https://horizon.stellar.org", expected: 30, supported: 30 },
    });
  });

  test("names every group", () => {
    expect(Object.keys(production().alarmGroups).sort()).toEqual([...ALARM_GROUPS].sort());
  });
});

describe("validateConfig", () => {
  test.each<[string, (c: EnvironmentConfig) => unknown, RegExp]>([
    ["an unknown network", (c) => (m(c).networks = ["stellar:futurenet" as never]), /networks/],
    ["no network", (c) => (m(c).networks = []), /at least one/],
    ["a network twice", (c) => (m(c).networks = ["stellar:testnet", "stellar:testnet"]), /twice/],
    ["a bad CN", (c) => (m(c).logging.certificateCn = "X402 Agent"), /certificateCn/],
    [
      "a CA path outside infra/",
      (c) => (m(c).logging.trustAnchorCertificate = "../ca.crt"),
      /trustAnchor/,
    ],
    ["a relative SSM name", (c) => (m(c).logging.serverIpSsmParam = "x402/ip"), /serverIpSsmParam/],
    [
      "a session past Roles Anywhere's 12 h",
      (c) => (m(c).logging.sessionHours = 13),
      /sessionHours/,
    ],
    [
      "a bad monitoring VM CN",
      (c) => (m(c).monitoringVm.certificateCn = "X402 VM"),
      /monitoringVm\.certificateCn/,
    ],
    [
      "a relative monitoring VM SSM name",
      (c) => (m(c).monitoringVm.ipSsmParam = "x402/vm-ip"),
      /monitoringVm\.ipSsmParam/,
    ],
    ["an http uptime URL", (c) => (m(c).uptime.url = "http://example.com/health"), /uptime.url/],
    [
      "an http portal URL",
      (c) => (m(c).uptime.portalUrl = "http://x402-portal.sorobanscan.com/health"),
      /uptime.portalUrl/,
    ],
    ["no hub URL", (c) => delete (m(c).uptime as { hubUrl?: string }).hubUrl, /uptime.hubUrl/],
    ["no sellers", (c) => delete (m(c).uptime as { sellers?: unknown }).sellers, /uptime.sellers/],
    [
      "an http catalog for the sellers probe",
      (c) => (m(c).uptime.sellers.catalogUrl = "http://catalog.example.com"),
      /uptime\.sellers\.catalogUrl/,
    ],
    [
      "an http Horizon for the sellers probe",
      (c) => (m(c).uptime.sellers.horizonUrl = "http://horizon.example.com"),
      /uptime\.sellers\.horizonUrl/,
    ],
    [
      "an http RPC for the sellers probe",
      (c) => (m(c).uptime.sellers.rpcUrl = "http://rpc.example.com"),
      /uptime\.sellers\.rpcUrl/,
    ],
    [
      "a sellers network that isn't Stellar's",
      (c) => (m(c).uptime.sellers.network = "stellar:futurenet" as never),
      /uptime\.sellers\.network/,
    ],
    ["no seller", (c) => (m(c).uptime.sellers.targets = []), /uptime\.sellers\.targets/],
    [
      "a seller on http",
      (c) => (m(c).uptime.sellers.targets[0]!.url = "http://prices.example.com/x"),
      /uptime\.sellers\.targets\.0\.url/,
    ],
    [
      "a seller's payTo with a typo",
      (c) => (m(c).uptime.sellers.targets[0]!.payTo = `${PRICES_PAY_TO.slice(0, -1)}A`),
      /uptime\.sellers\.targets\.0\.payTo/,
    ],
    [
      "a seller's name that is no log field",
      (c) => (m(c).uptime.sellers.targets[0]!.name = "Prices API"),
      /uptime\.sellers\.targets\.0\.name/,
    ],
    [
      "two sellers of one name",
      (c) => (m(c).uptime.sellers.targets[1]!.name = "prices"),
      /uptime\.sellers\.targets\.1\.name is used twice/,
    ],
    [
      "an asset issuer with a typo, reported as the others are",
      (c) => (m(c).uptime.sellers.asset.issuer = `${PRICES_PAY_TO.slice(0, -1)}A`),
      /Invalid infra config[\s\S]*uptime\.sellers\.asset\.issuer must be a G/,
    ],
    [
      "an asset code that is no code, reported as the others are",
      (c) => (m(c).uptime.sellers.asset.code = "US-DC"),
      /Invalid infra config[\s\S]*uptime\.sellers\.asset\.code must be an asset code/,
    ],
    [
      "an asset contract that is not the issuer's",
      (c) => (m(c).uptime.sellers.asset.code = "EURC"),
      /uptime\.sellers\.asset\.contract is not EURC:GBBD47IF.* on stellar:testnet/,
    ],
    [
      "an unknown key among the sellers' settings",
      (c) =>
        ((m(c).uptime.sellers as unknown as Record<string, unknown>)["friendbotUrl"] = "https://x"),
      /uptime\.sellers\.friendbotUrl is not a known key/,
    ],
    [
      "a Slack ID in place of its SSM name",
      (c) => (m(c).slack.channelIdSsmParam = "C012345"),
      /slack/,
    ],
    [
      "a group left out",
      (c) => delete (m(c).alarmGroups as Partial<Record<string, boolean>>).host,
      /alarmGroups.host/,
    ],
    [
      "an unknown group",
      (c) => ((m(c).alarmGroups as Record<string, boolean>)["cpu"] = false),
      /cpu is not a group/,
    ],
    ["a zero threshold", (c) => (m(c).thresholds.pendingSeconds = 0), /pendingSeconds/],
    ["a percentage over 100", (c) => (m(c).thresholds.auditDiskUsedPercent = 101), /percentage/],
    ["a fractional count", (c) => (m(c).thresholds.sequenceResyncCount = 2.5), /integer/],
    [
      "a null threshold that has no measure step",
      (c) => (m(c).thresholds.walStaleSeconds = null as never),
      /walStaleSeconds/,
    ],
    [
      "a flap count at uptime's run",
      (c) => (m(c).thresholds.uptimeFlapFailingMinutes = 7),
      /uptimeFlapFailingMinutes/,
    ],
    [
      "a flap count at its window",
      (c) => (m(c).thresholds.uptimeFlapFailingMinutes = 30),
      /uptimeFlapFailingMinutes/,
    ],
    [
      "critical not below low",
      (c) => (m(c).thresholds.balanceCriticalStroops = 250_000_000),
      /below balanceLow/,
    ],
    [
      "an unknown threshold",
      (c) => ((m(c).thresholds as Record<string, number>)["cpu"] = 1),
      /cpu is not a threshold/,
    ],
    [
      "disk on with no threshold",
      (c) => {
        m(c).alarmGroups.disk = true;
        m(c).thresholds.diskUsedPercent = null;
      },
      /alarmGroups.disk/,
    ],
    [
      "memory on with no threshold",
      (c) => {
        m(c).alarmGroups.memory = true;
        m(c).thresholds.memoryUsedPercent = null;
      },
      /alarmGroups.memory/,
    ],
    [
      "log volume on with no threshold",
      (c) => {
        m(c).alarmGroups.logVolume = true;
        m(c).thresholds.logVolumeBytesPerHour = null;
      },
      /alarmGroups.logVolume/,
    ],
    [
      "host on with no audit mount",
      (c) => {
        m(c).alarmGroups.host = true;
        m(c).host = { ...m(c).host, auditDiskMount: null };
      },
      /auditDiskMount/,
    ],
    [
      "host on without the log-volume ceiling",
      (c) => {
        m(c).alarmGroups.host = true;
        m(c).alarmGroups.logVolume = false;
      },
      /alarmGroups.host needs alarmGroups.logVolume/,
    ],
    [
      "a network with no fee account",
      (c) => delete (m(c).feeAccounts as Partial<Record<string, string>>)["stellar:testnet"],
      /feeAccounts.stellar:testnet/,
    ],
    [
      "a fee account whose checksum fails",
      (c) =>
        ((m(c).feeAccounts as Record<string, string>)["stellar:testnet"] =
          "GAVE5V5IOMNNBOZXGZSQOP447L2QLCG6ELIIPO6CFJLGZVY4YIK3KKRQ"),
      /feeAccounts.stellar:testnet/,
    ],
    [
      "a fee account's secret key",
      (c) =>
        ((m(c).feeAccounts as Record<string, string>)["stellar:testnet"] =
          "SAVE5V5IOMNNBOZXGZSQOP447L2QLCG6ELIIPO6CFJLGZVY4YIK3KKRP"),
      /feeAccounts.stellar:testnet/,
    ],
    [
      "a fee account for a network not served",
      (c) => (m(c).networks = ["stellar:testnet"]),
      /feeAccounts.stellar:pubnet is not in networks/,
    ],
    [
      "a network with no RPC for the off-server check",
      (c) => delete (m(c).watch.rpcUrls as Partial<Record<string, string>>)["stellar:testnet"],
      /watch.rpcUrls.stellar:testnet must be an https/,
    ],
    [
      "a plain-http RPC",
      (c) =>
        ((m(c).watch.rpcUrls as Record<string, string>)["stellar:testnet"] =
          "http://soroban-testnet.stellar.org"),
      /watch.rpcUrls.stellar:testnet/,
    ],
    [
      "an RPC with no dotted host",
      (c) => ((m(c).watch.rpcUrls as Record<string, string>)["stellar:testnet"] = "https://x"),
      /watch.rpcUrls.stellar:testnet/,
    ],
    [
      "a protocol version that isn't an integer",
      (c) => ((m(c).watch.protocol["stellar:testnet"] as { expected: number }).expected = 30.5),
      /watch.protocol.stellar:testnet.expected/,
    ],
    [
      "a supported version below the running one",
      (c) => ((m(c).watch.protocol["stellar:testnet"] as { supported: number }).supported = 29),
      /watch.protocol.stellar:testnet.supported must be at least expected/,
    ],
    [
      "a plain-http Horizon",
      (c) =>
        ((m(c).watch.protocol["stellar:pubnet"] as { horizonUrl: string }).horizonUrl =
          "http://horizon.stellar.org"),
      /watch.protocol.stellar:pubnet.horizonUrl/,
    ],
    [
      "a protocol entry for a network that doesn't exist",
      (c) => {
        (m(c).watch.protocol as Record<string, unknown>)["stellar:mainnet"] = {
          horizonUrl: "https://horizon.stellar.org",
          expected: 29,
          supported: 30,
        };
      },
      /watch.protocol/,
    ],
    [
      "the protocol group with no network to read",
      (c) => {
        m(c).watch.protocol = {};
        m(c).alarmGroups.protocol = true;
      },
      /alarmGroups.protocol needs watch.protocol/,
    ],
    [
      "an RPC for a network not served",
      (c) => (m(c).networks = ["stellar:testnet"]),
      /watch.rpcUrls.stellar:pubnet is not in networks/,
    ],
  ])("refuses %s", (_, change, message) => {
    expect(invalid(change)).toThrow(message);
  });

  test("reports every problem at once", () => {
    const run = invalid((c) => {
      m(c).networks = [];
      m(c).thresholds.pendingSeconds = -1;
    });
    expect(run).toThrow(/networks[\s\S]*pendingSeconds/);
  });

  test("lets disk on once its threshold and mounts are set", () => {
    const c = m(production());
    c.alarmGroups.disk = true;
    c.thresholds.diskUsedPercent = 80;
    c.host.diskMounts = ["/"];
    expect(() => validateConfig(c)).not.toThrow();
  });
});

describe("the trust anchor's CA (decision 29)", () => {
  const pem = readFileSync(join(INFRA_ROOT, production().logging.trustAnchorCertificate), "utf8");
  const ca = new X509Certificate(pem);

  test("is the ClickHouse project's client CA", () => {
    expect(ca.subject).toBe("O=Soroban\nCN=soroban-internal-ca-2026");
    expect(ca.issuer).toBe(ca.subject);
  });

  test("is a CA, as Roles Anywhere requires of an anchor", () => {
    expect(ca.ca).toBe(true);
    expect(ca.verify(ca.publicKey)).toBe(true);
  });

  test("has a year left at least, so a rotation is planned rather than found", () => {
    const yearAhead = Date.now() + 365 * 24 * 3600 * 1000;
    expect(new Date(ca.validTo).getTime()).toBeGreaterThan(yearAhead);
  });

  test("is one certificate, no key", () => {
    expect(pem.match(/BEGIN CERTIFICATE/g)).toHaveLength(1);
    expect(pem).not.toMatch(/PRIVATE KEY/);
  });
});
