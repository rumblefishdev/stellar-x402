import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import {
  Account,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
} from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { MIGRATIONS, migrate } from "../src/adapters/postgres-schema.js";
import { parseConfig } from "../src/config.js";
import { apiKeyHash, newApiKey } from "@stellar-x402/api-keys";
import { supportedResponse } from "../src/http/supported.js";
import { jsonLogger, rpcEndpointName } from "../src/logger.js";
import { main } from "../src/main.js";
import { spendHorizonMs } from "../src/pruner.js";
import { longestSpendWindowMs } from "../src/spend/limits.js";
import { start, type Started } from "../src/start.js";
import { memoryMetrics } from "../src/metrics.js";
import { registeredKey } from "./api-key.js";
import { testDatabase } from "./database.js";
import { hardened, ledgerEntries, rpcStub } from "./rpc-stub.js";
import { fakeOpenBao, signerEnv } from "./fake-openbao.js";
import { noSearchModel } from "./vectors.js";

type PromModule = typeof import("../src/adapters/prometheus-metrics.js");
/** Each `prometheusMetrics()` call's options and writer: `main()`'s issue logging and liveness. */
const prom = vi.hoisted(() => ({
  options: [] as Parameters<PromModule["prometheusMetrics"]>[0][],
  writers: [] as ReturnType<PromModule["prometheusMetrics"]>[],
  /** How many `/metrics` listeners `main()` made. */
  listeners: 0,
}));
vi.mock("../src/adapters/prometheus-metrics.js", async (importActual) => {
  const actual = await importActual<PromModule>();
  return {
    ...actual,
    prometheusMetrics: (opts: Parameters<PromModule["prometheusMetrics"]>[0]) => {
      prom.options.push(opts);
      const writer = actual.prometheusMetrics(opts);
      prom.writers.push(writer);
      return writer;
    },
    metricsListener: (render: () => string) => {
      prom.listeners++;
      return actual.metricsListener(render);
    },
  };
});

const db = testDatabase();
const key = Keypair.random();
const facilitator = key.publicKey();
const env = {
  DATABASE_URL: db.urlFor(db.schema),
  ...signerEnv(facilitator),
  CLIENT_IP: "socket",
  RPC_URLS: "http://127.0.0.1:9",
  SEARCH_MODEL_URL: "http://127.0.0.1:9",
  CHANNELS: Keypair.random().publicKey(),
  BODY_LIMIT_BYTES: "1024",
};
/** A channel whose master key still signs: the startup check refuses it. */
const masterActive = Keypair.random().publicKey();

// `main()` checks every channel at startup, on the RPC it builds from `RPC_URLS`.
let rpc: Awaited<ReturnType<typeof rpcStub>>;
beforeAll(async () => {
  rpc = await rpcStub({
    [env.CHANNELS]: hardened(facilitator),
    [masterActive]: { signers: [facilitator], masterWeight: 1 },
    // The fee account, holding the float (ADR 0013): above the balance floor.
    [facilitator]: { signers: [], masterWeight: 1, balance: 1_000_000_000n },
  });
});
afterAll(() => rpc.close());

describe("facilitator boot", () => {
  const lines: string[] = [];
  let app: Started;
  let url: string;

  beforeAll(async () => {
    const config = parseConfig({ ...env, PORT: "0", LISTEN_HOST: "127.0.0.1" });
    const logger = jsonLogger("debug", (line) => lines.push(line));
    const verify = async () => ({ isValid: true });
    const settle = async () => ({
      response: { success: false, transaction: "", network: config.network },
    });
    app = await start({
      config,
      embedder: noSearchModel,
      logger,
      metrics: memoryMetrics(),
      stores: db.stores(),
      verify,
      settle,
      extensionResponses: () => undefined,
      supported: supportedResponse(config.network, facilitator),
    });
    url = `http://127.0.0.1:${app.port}`;
  });
  afterAll(() => app.close());

  it("answers an unknown route with a 404, with no CORS headers", async () => {
    const response = await fetch(`${url}/unknown`, {
      headers: { origin: "https://other.example" },
    });
    expect(response.status).toBe(404);
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("answers a client's bad body with a 4xx and doesn't log it as an error", async () => {
    const post = (body: string, headers: Record<string, string> = {}) =>
      fetch(`${url}/settle`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body,
      });
    const cases = [
      [413, "payload_too_large", JSON.stringify({ pad: "x".repeat(2_000) }), {}],
      [400, "bad_request", "{", {}],
      [415, "unsupported_media_type", "{}", { "content-type": "application/json; charset=latin1" }],
      [415, "unsupported_media_type", "{}", { "content-encoding": "x-foo" }],
    ] as const;
    for (const [status, error, body, headers] of cases) {
      const response = await post(body, headers);
      expect([response.status, await response.json()]).toEqual([status, { error }]);
    }
    expect(lines.join("")).not.toContain("http_error");
  });

  it("logs one JSON event per line and never the AppRole secret", () => {
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line.indexOf("\n")).toBe(line.length - 1);
    expect(lines.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({ level: "info", event: "listening", network: "stellar:testnet" }),
    );
    expect(lines.join("")).not.toContain("secret-id");
  });
});

describe("startup with a bad config", () => {
  it("exits with 1 and names each bad value without printing it", () => {
    const bad = Keypair.random().secret();
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/server.ts"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { FACILITATOR_ADDRESS: bad },
      encoding: "utf8",
    });
    const output = result.stdout + result.stderr;
    expect(result.status, output).toBe(1);
    expect(output).toContain("FACILITATOR_ADDRESS must be a Stellar account address");
    expect(output).toContain("CHANNELS is required");
    expect(output).not.toContain(bad);
  }, 20_000);

  it("fails pnpm migrate with 1 and never prints the URL", () => {
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/migrate.ts"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { DATABASE_URL: "mysql://u:secret@db/x" },
      encoding: "utf8",
    });
    const output = result.stdout + result.stderr;
    expect(result.status, output).toBe(1);
    expect(output).toContain("DATABASE_URL must be a postgres:// URL");
    expect(output).not.toContain("secret");
  }, 20_000);
});

describe("the startup channel check", () => {
  /** Runs `src/server.ts` until it exits; its stdout as JSON events, and all its output. */
  async function serve(extra: Record<string, string>) {
    const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { ...env, PORT: "0", LISTEN_HOST: "127.0.0.1", ...extra },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const [code] = await once(child, "exit");
    const events = stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    return { code, events, output: stdout + stderr };
  }

  it("refuses to start on a channel another key can sign for, and names it", async () => {
    const { code, events, output } = await serve({
      CHANNELS: `${env.CHANNELS},${masterActive}`,
      RPC_URLS: rpc.url,
    });
    expect(code, output).toBe(1);
    expect(events.map((event) => event.event)).toEqual(["startup_failed"]);
    expect(output).toContain(`${masterActive}: master-key-active`);
    expect(output).not.toContain(`${env.CHANNELS}:`);
  }, 20_000);

  it("refuses to start when no RPC answers, naming the endpoint, never its host", async () => {
    // A URL can carry its API key in the path, and its host can name a paid provider (ADR 0011).
    const down = createServer((_req, res) => res.writeHead(503).end()).listen(0, "127.0.0.1");
    await once(down, "listening");
    const url = `http://127.0.0.1:${(down.address() as AddressInfo).port}/apikey-S3CR3T`;
    try {
      const { code, events, output } = await serve({ RPC_URLS: url });
      expect(code, output).toBe(1);
      expect(events.map((event) => event.event)).toEqual(["startup_failed"]);
      expect(output).toContain(rpcEndpointName(url, 0));
      expect(output).not.toContain("S3CR3T");
      expect(output).not.toContain("127.0.0.1");
    } finally {
      down.close();
    }
  }, 20_000);

  it("refuses to start when an RPC_URLS entry serves another network, and names it", async () => {
    // An RPC of another network answers every channel read with no entry: the pool would retire
    // live channels as missing once calls fail over to it.
    const pubnet = await rpcStub({}, Networks.PUBLIC);
    try {
      const { code, events, output } = await serve({ RPC_URLS: `${rpc.url},${pubnet.url}` });
      expect(code, output).toBe(1);
      expect(events.map((event) => event.event)).toEqual(["startup_failed"]);
      // Quotes arrive escaped inside the JSON log line.
      expect(output).toContain(`${rpcEndpointName(pubnet.url, 1)}: serves \\"${Networks.PUBLIC}`);
      expect(output).not.toContain(`${rpcEndpointName(rpc.url, 0)}:`);
      expect(output).not.toContain("127.0.0.1");
    } finally {
      await pubnet.close();
    }
  }, 20_000);
});

describe("main()", () => {
  it("names an RPC_URLS entry in its logs and console.error lines, never its host", async () => {
    // A URL can carry its API key in the path, and its host can name a paid provider (ADR 0011).
    const original = console.error;
    const lines: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((line) => {
      lines.push(String(line));
      return true;
    });
    const url = `${rpc.url}/K/`;
    const app = await main({
      ...env,
      RPC_URLS: url,
      PORT: "0",
      LISTEN_HOST: "127.0.0.1",
      LOG_LEVEL: "error",
    });
    try {
      app.logger.error("http_error", { error: new Error(`request to ${url}rpc failed`) });
      console.error(`request to ${url}rpc failed`);
      expect(lines).toHaveLength(2);
      for (const line of lines) {
        expect(line).toContain(rpcEndpointName(url, 0));
        expect(line).not.toContain("127.0.0.1");
      }
    } finally {
      write.mockRestore();
      console.error = original;
      await app.close();
    }
  });

  it("reports ready and listed on /health once it holds the lease and a sweep has listed", async () => {
    const openbao = await fakeOpenBao(key);
    const app = await main({
      ...env,
      ...signerEnv(facilitator, openbao.socketPath),
      RPC_URLS: rpc.url,
      PORT: "0",
      LISTEN_HOST: "127.0.0.1",
      LOG_LEVEL: "error",
    });
    try {
      await app.reconciled;
      await vi.waitFor(async () => {
        const response = await fetch(`http://127.0.0.1:${app.port}/health`);
        expect([response.status, await response.json()]).toEqual([
          200,
          { ready: true, listed: true, signer: "ok" },
        ]);
      });
    } finally {
      await app.close();
      openbao.close();
    }
  });

  it("names the commit it was built from on /health (0029)", async () => {
    const openbao = await fakeOpenBao(key);
    const app = await main({
      ...env,
      ...signerEnv(facilitator, openbao.socketPath),
      RPC_URLS: rpc.url,
      PORT: "0",
      LISTEN_HOST: "127.0.0.1",
      LOG_LEVEL: "error",
      GIT_COMMIT: "e577fe6a",
    });
    try {
      const response = await fetch(`http://127.0.0.1:${app.port}/health`);
      expect(await response.json()).toMatchObject({ commit: "e577fe6a" });
    } finally {
      await app.close();
      openbao.close();
    }
  });

  it("starts and serves with OpenBao down, and reports the failed check on /health (0036)", async () => {
    const app = await main({
      ...env,
      RPC_URLS: rpc.url,
      PORT: "0",
      LISTEN_HOST: "127.0.0.1",
      LOG_LEVEL: "error",
    });
    try {
      const base = `http://127.0.0.1:${app.port}`;
      const supported = (await (await fetch(`${base}/supported`)).json()) as {
        signers: Record<string, string[]>;
      };
      expect(supported.signers).toEqual({ "stellar:*": [facilitator] });
      // A payment on this network, so it reaches upstream's scheme, which takes the signer.
      const requirements = {
        scheme: "exact",
        network: "stellar:testnet",
        asset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
        amount: "1000",
        payTo: Keypair.random().publicKey(),
        maxTimeoutSeconds: 60,
        extra: {},
      };
      const verified = await fetch(`${base}/verify`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(await registeredKey(app.stores)) },
        body: JSON.stringify({
          x402Version: 2,
          paymentPayload: {
            x402Version: 2,
            accepted: requirements,
            payload: { transaction: "AAAA" },
          },
          paymentRequirements: requirements,
        }),
      });
      expect([verified.status, await verified.json()]).toEqual([
        200,
        { isValid: false, invalidReason: "invalid_exact_stellar_payload_malformed" },
      ]);
      await vi.waitFor(async () => {
        const health = (await (await fetch(`${base}/health`)).json()) as { signer: string };
        expect(health.signer).toBe("failed");
      });
    } finally {
      await app.close();
      await db.pool.query("DELETE FROM api_keys; DELETE FROM rate_limits WHERE key LIKE '%:key:%'");
    }
  });

  it("wires facilitator-delegated upto on testnet: only its payTo's owner settles it (0015 slice 4)", async () => {
    const app = await main({
      ...env,
      RPC_URLS: rpc.url,
      PORT: "0",
      LISTEN_HOST: "127.0.0.1",
      LOG_LEVEL: "error",
      UPTO_VERIFY: "true",
    });
    try {
      const payTo = Keypair.random().publicKey();
      // The fee account is the receiver authorizer: the facilitator signs, so the payTo's owner sets
      // the amount. The owner check comes before the checks, so the entry needn't be a real one.
      const requirements = {
        scheme: "upto",
        network: "stellar:testnet",
        asset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
        amount: "300",
        payTo,
        maxTimeoutSeconds: 60,
        extra: { receiverAuthorizer: facilitator },
      };
      const settle = (headers: Record<string, string> = {}) =>
        fetch(`http://127.0.0.1:${app.port}/settle`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify({
            x402Version: 2,
            paymentPayload: {
              x402Version: 2,
              accepted: { ...requirements, amount: "1000" },
              payload: { authorization: "AAAA" },
            },
            paymentRequirements: requirements,
          }),
        });
      const keyless = await settle();
      expect([keyless.status, await keyless.json()]).toEqual([401, { error: "missing_api_key" }]);
      const key = newApiKey();
      await app.stores.apiKeys.issue({
        hash: apiKeyHash(key),
        owner: "operator:seller",
        now: Date.now(),
      });
      const bearer = { authorization: `Bearer ${key}` };
      const unlinked = (await (await settle(bearer)).json()) as { errorReason?: string };
      expect(unlinked.errorReason).toBe("settle_upto_stellar_caller_not_payto_owner");
      await app.stores.payToOwners.link({
        payTo,
        owner: "operator:seller",
        proof: "operator",
        now: Date.now(),
      });
      // Linked, the call passes the owner check and reaches the checks, which refuse the entry.
      const linked = (await (await settle(bearer)).json()) as { errorReason?: string };
      expect(linked.errorReason).toBe("invalid_upto_stellar_payload_malformed");
    } finally {
      await app.close();
    }
  });

  it("refuses to start on a schema behind the code, naming what it lacks, and starts on one ahead", async () => {
    const fresh = `${db.schema}_behind`;
    await db.pool.query(`CREATE SCHEMA ${fresh}`);
    const pool = db.poolFor(fresh, 2);
    const freshEnv = {
      ...env,
      DATABASE_URL: db.urlFor(fresh),
      RPC_URLS: rpc.url,
      PORT: "0",
      LISTEN_HOST: "127.0.0.1",
    };
    try {
      await migrate(pool, 0, MIGRATIONS.slice(0, 1));
      const error = await main({ ...freshEnv, LOG_LEVEL: "error" }, { write: () => {} }).catch(
        (e: unknown) => e,
      );
      const rest = MIGRATIONS.slice(1).map((migration) => migration.name);
      expect((error as Error).message).toBe(`the schema lacks migrations: ${rest.join(", ")}`);
      // A rollback to an earlier image runs on the newer schema (ADR 0012).
      await migrate(pool);
      await pool.query("INSERT INTO schema_migrations (name, applied_at) VALUES ('9999_next', 0)");
      const app = await main({ ...freshEnv, LOG_LEVEL: "error" });
      await app.close();
    } finally {
      await pool.end();
      await db.pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
    }
  });

  it("serves /metrics on METRICS_PORT, with the liveness series once started, until close() (0139)", async () => {
    const app = await main(
      {
        ...env,
        RPC_URLS: rpc.url,
        PORT: "0",
        LISTEN_HOST: "127.0.0.1",
        METRICS_PORT: "0",
        METRICS_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
      },
      { write: () => {} },
    );
    const metricsUrl = `http://127.0.0.1:${app.metricsPort}/metrics`;
    try {
      await app.reconciled;
      // Off the public port, which the tunnel reaches: there /metrics is an unknown route.
      expect(app.metricsPort).not.toBe(app.port);
      expect((await fetch(`http://127.0.0.1:${app.port}/metrics`)).status).toBe(404);
      const response = await fetch(metricsUrl);
      expect(response.status).toBe(200);
      const text = await response.text();
      expect(text).toMatch(/^facilitator_started_timestamp_seconds \d/m);
      expect(text).toContain(
        'settlement_sweeps_total{network="stellar:testnet",outcome="listed"} 1',
      );
    } finally {
      await app.close();
    }
    // Closed last, the scraper's kept-alive connection included.
    await expect(fetch(metricsUrl)).rejects.toThrow();
  });

  it("listens on LISTEN_HOST and METRICS_HOST alone, so no one else takes either port (0175)", async () => {
    const app = await main(
      {
        ...env,
        RPC_URLS: rpc.url,
        PORT: "0",
        LISTEN_HOST: "127.0.0.1",
        METRICS_PORT: "0",
        METRICS_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
      },
      { write: () => {} },
    );
    // On every interface, macOS lets another process bind 127.0.0.1 on the same port and hands it
    // the test's connections: a 404 `not found` from someone else's server (0175).
    const bindTaken = async (port: number) => {
      const other = createServer().listen(port, "127.0.0.1");
      const [result] = await Promise.race([
        once(other, "error").then(([e]) => [(e as NodeJS.ErrnoException).code]),
        once(other, "listening").then(() => ["listening"]),
      ]);
      await new Promise((resolve) => other.close(resolve));
      return result;
    };
    try {
      // macOS only: Linux refuses this bind beside one on every interface as well.
      expect(await bindTaken(app.port)).toBe("EADDRINUSE");
      expect(await bindTaken(app.metricsPort!)).toBe("EADDRINUSE");
      // Both systems: a listener on every interface would answer on ::1.
      await expect(fetch(`http://[::1]:${app.port}/supported`)).rejects.toThrow();
      await expect(fetch(`http://[::1]:${app.metricsPort}/metrics`)).rejects.toThrow();
    } finally {
      await app.close();
    }
  });

  it("takes a name in LISTEN_HOST, and puts /metrics on METRICS_HOST when it is set (0191)", async () => {
    const app = await main(
      {
        ...env,
        RPC_URLS: rpc.url,
        PORT: "0",
        LISTEN_HOST: "localhost",
        METRICS_PORT: "0",
        METRICS_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
      },
      { write: () => {} },
    );
    try {
      expect((await fetch(`http://localhost:${app.port}/supported`)).status).toBe(200);
      expect((await fetch(`http://127.0.0.1:${app.metricsPort}/metrics`)).status).toBe(200);
    } finally {
      await app.close();
    }
    // A name that doesn't resolve stops the start, so /metrics never listens somewhere unasked.
    await expect(
      main(
        {
          ...env,
          RPC_URLS: rpc.url,
          PORT: "0",
          LISTEN_HOST: "127.0.0.1",
          METRICS_PORT: "0",
          METRICS_HOST: "no-such-host.invalid",
          LOG_LEVEL: "error",
        },
        { write: () => {} },
      ),
    ).rejects.toThrow(/ENOTFOUND/);
    // The same for the routes' own listener.
    await expect(
      main(
        {
          ...env,
          RPC_URLS: rpc.url,
          PORT: "0",
          LISTEN_HOST: "no-such-host.invalid",
          LOG_LEVEL: "error",
        },
        { write: () => {} },
      ),
    ).rejects.toThrow(/ENOTFOUND/);
  });

  it("listens on every interface, both listeners, with LISTEN_HOST unset, as the container needs (0175)", async () => {
    const lines: string[] = [];
    const app = await main(
      { ...env, RPC_URLS: rpc.url, PORT: "0", METRICS_PORT: "0", LOG_LEVEL: "info" },
      { write: (line) => void lines.push(line) },
    );
    // Nothing connects: the ports are on every interface, where 0175's hijack can reach them.
    await app.close();
    const events = lines.map((line) => JSON.parse(line));
    const hosts = ["listening", "metrics_listening"].map(
      (event) => events.find((e) => e.event === event)?.host,
    );
    for (const host of hosts) expect(["::", "0.0.0.0"]).toContain(host);
  });

  it("listens for /metrics only when METRICS_PORT is set (0139)", async () => {
    const app = await main(
      { ...env, RPC_URLS: rpc.url, PORT: "0", LISTEN_HOST: "127.0.0.1", LOG_LEVEL: "error" },
      { write: () => {} },
    );
    await app.close();
    expect(app.metricsPort).toBeUndefined();
  });

  it("writes no liveness series for a start that fails, and closes /metrics (0139)", async () => {
    prom.writers.length = 0;
    prom.listeners = 0;
    // A port known in advance: `main()` rejects, so it never reports the one it took.
    const probe = createServer().listen(0, "127.0.0.1");
    await once(probe, "listening");
    const port = (probe.address() as AddressInfo).port;
    await new Promise((resolve) => probe.close(resolve));
    const error = await main(
      {
        ...env,
        CHANNELS: `${env.CHANNELS},${masterActive}`,
        RPC_URLS: rpc.url,
        PORT: "0",
        LISTEN_HOST: "127.0.0.1",
        METRICS_PORT: String(port),
        METRICS_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
      },
      { write: () => {} },
    ).catch((e: unknown) => e);
    expect(String(error)).toContain(`${masterActive}: master-key-active`);
    // A crash loop of short starts shows as a missing series, so `facilitator-silent` fires.
    expect(prom.writers).toHaveLength(1);
    expect(prom.writers[0]!.render()).not.toContain("facilitator_started_timestamp_seconds");
    // It listened before the channel check refused the start, and closed on the way out.
    expect(prom.listeners).toBe(1);
    await expect(fetch(`http://127.0.0.1:${port}/metrics`)).rejects.toThrow();
  });

  it("logs each issue the writer reports as a metric_issue warning (0027)", async () => {
    prom.options.length = 0;
    const lines: string[] = [];
    const app = await main(
      { ...env, RPC_URLS: rpc.url, PORT: "0", LISTEN_HOST: "127.0.0.1", LOG_LEVEL: "warn" },
      { write: (line) => void lines.push(line) },
    );
    try {
      prom.options[0]!.onIssue!({
        kind: "unknown-value",
        name: "settlement_sweeps_total",
        label: "outcome",
        value: "bogus",
      });
      const logged = lines
        .filter((line) => line.includes('"event":"metric_issue"'))
        .map((line) => JSON.parse(line) as Record<string, unknown>);
      expect(logged).toEqual([
        expect.objectContaining({
          level: "warn",
          event: "metric_issue",
          kind: "unknown-value",
          name: "settlement_sweeps_total",
          label: "outcome",
          value: "bogus",
        }),
      ]);
    } finally {
      await app.close();
    }
  });

  it("serves /supported for the key it checked the channels against", async () => {
    const app = await main({
      ...env,
      RPC_URLS: rpc.url,
      PORT: "0",
      LISTEN_HOST: "127.0.0.1",
      LOG_LEVEL: "error",
    });
    try {
      const response = await fetch(`http://127.0.0.1:${app.port}/supported`, {
        headers: { origin: "https://other.example" },
      });
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
      const body = await response.text();
      expect(JSON.parse(body)).toEqual(supportedResponse("stellar:testnet", facilitator));
      expect(body).not.toContain(env.CHANNELS);
    } finally {
      await app.close();
    }
  });

  it("asks a stellar:pubnet request for a key from its registry, and passes a registered one on to the verifier (0105)", async () => {
    const app = await main({
      ...env,
      RPC_URLS: rpc.url,
      PORT: "0",
      LISTEN_HOST: "127.0.0.1",
      LOG_LEVEL: "error",
    });
    try {
      const requirements = {
        scheme: "exact",
        network: "stellar:pubnet",
        asset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
        amount: "1000",
        payTo: Keypair.random().publicKey(),
        maxTimeoutSeconds: 60,
        extra: {},
      };
      const body = JSON.stringify({
        x402Version: 2,
        paymentPayload: { x402Version: 2, accepted: requirements, payload: { transaction: "AA" } },
        paymentRequirements: requirements,
      });
      const verify = async (headers: Record<string, string> = {}) => {
        const response = await fetch(`http://127.0.0.1:${app.port}/verify`, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body,
        });
        return [response.status, await response.json()];
      };
      const counters = async () =>
        (
          await db.pool.query(
            "SELECT key, count FROM rate_limits ORDER BY key LIKE 'verify:key:%', key",
          )
        ).rows;
      const before = await counters();
      expect(await verify()).toEqual([401, { error: "missing_api_key" }]);
      const apiKey = newApiKey();
      const authorization = `Bearer ${apiKey}`;
      expect(await verify({ authorization })).toEqual([401, { error: "invalid_api_key" }]);

      await app.stores.apiKeys.issue({
        hash: apiKeyHash(apiKey),
        owner: "operator:acme",
        now: Date.now(),
      });
      // The real verifier's answer: this process serves testnet.
      expect(await verify({ authorization })).toEqual([
        200,
        {
          isValid: false,
          invalidReason: "invalid_network",
          invalidMessage: "this facilitator serves stellar:testnet",
        },
      ]);
      // Only the request with the registered key counted, under the key's owner: the counters
      // other tests of this file left are as they were.
      expect(await counters()).toEqual([...before, { key: "verify:key:operator:acme", count: 1 }]);
    } finally {
      await app.close();
      await db.pool.query(
        "DELETE FROM api_keys; DELETE FROM rate_limits WHERE key LIKE 'verify:key:%'",
      );
    }
  });

  // A facilitator per network sits behind one router (ADR 0016). Should the router ever send a
  // payment to the wrong network's process, that process refuses it itself: nothing verified as
  // valid, nothing settled, nothing signed.
  describe("a payment for a network this process doesn't serve (0126)", () => {
    let app: Awaited<ReturnType<typeof main>>;
    let openbao: Awaited<ReturnType<typeof fakeOpenBao>>;
    const apiKey = newApiKey();
    const authorization = `Bearer ${apiKey}`;

    beforeAll(async () => {
      openbao = await fakeOpenBao(key);
      app = await main({
        ...env,
        ...signerEnv(facilitator, openbao.socketPath),
        RPC_URLS: rpc.url,
        PORT: "0",
        LISTEN_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
      });
      // Ready means the lease is held: a /settle refused now is refused for its network, not
      // for want of a lease (0025). The signer's own startup check signs once: it has to be over,
      // or its signature lands between a test's two counts of signatures.
      await vi.waitFor(async () => {
        const response = await fetch(`http://127.0.0.1:${app.port}/health`);
        expect(await response.json()).toMatchObject({ ready: true, signer: "ok" });
      });
      await app.stores.apiKeys.issue({
        hash: apiKeyHash(apiKey),
        owner: "operator:acme",
        now: Date.now(),
      });
    });
    afterAll(async () => {
      await app.close();
      openbao.close();
      await db.pool.query("DELETE FROM api_keys; DELETE FROM rate_limits WHERE key LIKE '%:key:%'");
    });

    const bodyFor = (network: string) => {
      const requirements = {
        scheme: "exact",
        network,
        asset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
        amount: "1000",
        payTo: Keypair.random().publicKey(),
        maxTimeoutSeconds: 60,
        extra: {},
      };
      return JSON.stringify({
        x402Version: 2,
        paymentPayload: { x402Version: 2, accepted: requirements, payload: { transaction: "AA" } },
        paymentRequirements: requirements,
      });
    };
    const post = async (
      path: "/verify" | "/settle",
      body: string | Buffer,
      headers: Record<string, string> = {},
    ) => {
      const response = await fetch(`http://127.0.0.1:${app.port}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body,
      });
      return [response.status, await response.json()];
    };
    /** What a payment leaves once anything is claimed, signed or sent. */
    const traces = async () => ({
      signs: openbao.signs.length,
      settlements: (await db.pool.query("SELECT count(*)::int AS n FROM settlements")).rows[0].n,
      inFlight: (await db.pool.query("SELECT count(*)::int AS n FROM settlement_in_flight")).rows[0]
        .n,
    });
    const refusedVerify = {
      isValid: false,
      invalidReason: "invalid_network",
      invalidMessage: "this facilitator serves stellar:testnet",
    };
    // Today the refusal names the process's own network, not the one the payment asked for.
    const refusedSettle = {
      success: false,
      errorReason: "invalid_network",
      errorMessage: "this facilitator serves stellar:testnet",
      transaction: "",
      network: "stellar:testnet",
    };

    it("refuses a stellar:pubnet /settle on testnet's process, 401 without a key and invalid_network with one, and signs or records nothing", async () => {
      const before = await traces();
      // The API-key rule reads the body's network first: a mainnet payment without a key never
      // reaches the settler (0105).
      expect(await post("/settle", bodyFor("stellar:pubnet"))).toEqual([
        401,
        { error: "missing_api_key" },
      ]);
      const [status, answer] = await post("/settle", bodyFor("stellar:pubnet"), { authorization });
      expect(status).toBe(200);
      expect(answer).toEqual(refusedSettle);
      expect(await traces()).toEqual(before);
    });

    it("refuses a gzip-compressed stellar:pubnet body on /verify and /settle as it refuses a plain one", async () => {
      const before = await traces();
      // The router passes the body on unchanged, compressed or not; the facilitator inflates it.
      const gzip = { "content-encoding": "gzip" };
      for (const path of ["/verify", "/settle"] as const) {
        expect(await post(path, gzipSync(bodyFor("stellar:pubnet")), gzip)).toEqual([
          401,
          { error: "missing_api_key" },
        ]);
      }
      expect(
        await post("/verify", gzipSync(bodyFor("stellar:pubnet")), { ...gzip, authorization }),
      ).toEqual([200, refusedVerify]);
      const [status, answer] = await post("/settle", gzipSync(bodyFor("stellar:pubnet")), {
        ...gzip,
        authorization,
      });
      expect(status).toBe(200);
      expect(answer).toEqual(refusedSettle);
      expect(await traces()).toEqual(before);
    });

    it("refuses a payment on a network that isn't Stellar's on /verify and /settle with invalid_network, and signs or records nothing", async () => {
      const before = await traces();
      // Base mainnet: no Stellar process serves it, and no key rule names it.
      expect(await post("/verify", bodyFor("eip155:8453"))).toEqual([200, refusedVerify]);
      const [status, answer] = await post("/settle", bodyFor("eip155:8453"));
      expect(status).toBe(200);
      expect(answer).toEqual(refusedSettle);
      expect(await traces()).toEqual(before);
    });
  });

  it("prunes the stores with the config's windows", async () => {
    const day = 86_400_000;
    const hour = 3_600_000;
    const app = await main({
      ...env,
      RPC_URLS: rpc.url,
      PORT: "0",
      LISTEN_HOST: "127.0.0.1",
      LOG_LEVEL: "error",
      SPEND_WINDOW_MS: String(40 * day),
      RATE_LIMIT_WINDOW_MS: String(hour),
    });
    try {
      // A window longer than an account's month of 31 days, so the horizon is the config's window.
      const reserve = (id: string, at: number) =>
        app.stores.spend.reserve({
          id,
          amount: 1n,
          limits: [{ scope: "global", maxStroops: 10n, windowMs: 40 * day }],
          now: at,
        });
      const now = Date.now();
      // A 40-day window keeps 80 days.
      await reserve("old", now - 80 * day - 60_000);
      await reserve("kept", now - 79 * day);
      // An hour's window is kept for an hour after it ends: the one before this hour stays.
      const hit = (key: string, at: number) => app.stores.rateLimits.hit(key, hour, at);
      await hit("old", now - 3 * hour);
      await hit("ended", now - hour);
      await app.pruner.runOnce();
      // Read over 81 days, past the window, to see which reservations are still stored.
      expect(await app.stores.spend.used("global", 81 * day, Date.now())).toBe(1n);
      // A stored window counts on; a pruned one starts again at 1.
      expect((await hit("old", now - 3 * hour)).count).toBe(1);
      expect((await hit("ended", now - hour)).count).toBe(2);
    } finally {
      await app.close();
    }
  });

  it("keeps a month of an account's reservations on testnet, which requires a key too", async () => {
    const day = 86_400_000;
    const app = await main({
      ...env,
      RPC_URLS: rpc.url,
      PORT: "0",
      LISTEN_HOST: "127.0.0.1",
      LOG_LEVEL: "error",
    });
    try {
      const scope = "account:operator:acme";
      const reserve = (id: string, at: number) =>
        app.stores.spend.reserve({
          id,
          amount: 1n,
          limits: [{ scope, maxStroops: 10n, windowMs: 70 * day }],
          now: at,
        });
      const now = Date.now();
      // The default window is a day, but an account's payments count from its month's 1st.
      await reserve("past the horizon", now - 63 * day);
      await reserve("the month's first day", now - 31 * day);
      await app.pruner.runOnce();
      expect(await app.stores.spend.used(scope, 70 * day, Date.now())).toBe(1n);
    } finally {
      await app.close();
    }
  });

  it("keeps an account's month of reservations where a key is required (0107)", () => {
    const day = 86_400_000;
    // An account's payments count from its month's 1st, up to 31 days back; the pruner keeps
    // twice its window, so about 62 days, as 0107 decision 24 has it.
    expect(longestSpendWindowMs(day, true)).toBe(31 * day);
    expect(spendHorizonMs(longestSpendWindowMs(day, true))).toBe(62 * day);
    expect(longestSpendWindowMs(40 * day, true)).toBe(40 * day);
    // Where none is, no month is counted: SPEND_WINDOW_MS alone, as in the test above.
    expect(longestSpendWindowMs(5 * day, false)).toBe(5 * day);
  });

  it("prunes on its timer until it closes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const app = await main({
        ...env,
        RPC_URLS: rpc.url,
        PORT: "0",
        LISTEN_HOST: "127.0.0.1",
        LOG_LEVEL: "error",
      });
      const prune = vi.spyOn(app.stores.spend, "prune");
      // What stops the timer is the pruner's own test; here, that `main()`'s close calls it (0157).
      const close = vi.spyOn(app.pruner, "close");
      try {
        // A tick comes within a minute, ±10%. It reads the latest ledger before any table, a
        // real request to the RPC that fake timers don't wait for (0156).
        await vi.advanceTimersByTimeAsync(66_000);
        await vi.waitFor(() => expect(prune).toHaveBeenCalled());
      } finally {
        await app.close();
      }
      // Deterministic, unlike the check below: a stray tick reads the RPC before it prunes, a real
      // request the fake timers don't wait for, so on a loaded machine that check can pass alone.
      expect(close).toHaveBeenCalledTimes(1);
      prune.mockClear();
      await vi.advanceTimersByTimeAsync(10 * 66_000);
      expect(prune).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads the fee account's balance for the floor from start, on its timer, until it closes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const lines: string[] = [];
    try {
      const app = await main(
        {
          ...env,
          RPC_URLS: rpc.url,
          PORT: "0",
          LISTEN_HOST: "127.0.0.1",
          SPEND_BALANCE_INTERVAL_MS: "1000",
        },
        { write: (line) => lines.push(line) },
      );
      const reads = () => rpc.reads.filter((account) => account === facilitator).length;
      const before = reads();
      try {
        // Read before the lease is taken, so the first `/settle` isn't refused for want of one.
        expect(before).toBeGreaterThan(0);
        expect(lines.map((line) => JSON.parse(line))).toContainEqual(
          expect.objectContaining({ event: "facilitator_funded", account: facilitator }),
        );
        // Each tick's read is a real request, which the next tick waits for.
        for (let tick = 1; tick <= 3; tick++) {
          await vi.advanceTimersByTimeAsync(1_000);
          await vi.waitFor(() => expect(reads()).toBe(before + tick));
        }
      } finally {
        await app.close();
      }
      const after = reads();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(reads()).toBe(after);
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers /verify with the real verifier, then exits 0 on SIGTERM", async () => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { ...env, PORT: "0", LISTEN_HOST: "127.0.0.1", RPC_URLS: rpc.url },
    });
    // A payment for a network this process doesn't serve: the real verifier rejects it before any
    // RPC call; a stub wouldn't. Not pubnet, whose requests need an API key first (0105).
    const requirements = {
      scheme: "exact",
      network: "stellar:futurenet",
      asset: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
      amount: "1000",
      payTo: Keypair.random().publicKey(),
      maxTimeoutSeconds: 60,
      extra: {},
    };
    const body = {
      x402Version: 2,
      paymentPayload: { x402Version: 2, accepted: requirements, payload: { transaction: "AAAA" } },
      paymentRequirements: requirements,
    };
    let output = "";
    let answer: Promise<unknown> | undefined;
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const port = listeningPort(output);
      if (answer || port === undefined) return;
      answer = fetch(`http://127.0.0.1:${port}/verify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
        .then(async (response) => [response.status, await response.json()])
        .finally(() => child.kill("SIGTERM"));
    });
    const [code, signal] = await once(child, "exit");
    expect(await answer).toEqual([
      200,
      {
        isValid: false,
        invalidReason: "invalid_network",
        invalidMessage: "this facilitator serves stellar:testnet",
      },
    ]);
    // Without a handler the process dies by the signal: code null, signal "SIGTERM".
    expect([code, signal], output).toEqual([0, null]);
  }, 20_000);
});

describe("upstream's console.error in main()", () => {
  it("never writes an RPC URL's key to a log line or stderr when upstream's RPC calls fail", async () => {
    // Both URLs answer 503, so upstream's simulation fails and it prints the AxiosError. On the
    // second request the second URL answers a failed simulation: a verdict, from `RPC_URLS[1]`.
    // Upstream's 503 is `unexpected_verify_error`, which moves no client (0045 decision 22).
    let request = 0;
    const rpc = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += chunk));
      req.on("end", () => {
        const { id, method, params } = JSON.parse(body) as {
          id: number;
          method: string;
          params: { keys: string[] };
        };
        res.setHeader("content-type", "application/json");
        // The startup checks: both URLs serve testnet, and the channel is set up as AD-12 requires.
        if (method === "getNetwork") {
          return void res.end(
            JSON.stringify({ jsonrpc: "2.0", id, result: { passphrase: Networks.TESTNET } }),
          );
        }
        if (method === "getLedgerEntries") {
          const accounts = { [env.CHANNELS]: hardened(facilitator) };
          return void res.end(
            JSON.stringify({ jsonrpc: "2.0", id, result: ledgerEntries(params.keys, accounts) }),
          );
        }
        if (request < 2 || !req.url?.includes("0TH3R")) return void res.writeHead(503).end();
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result: { latestLedger: 1, error: "boom" } }));
      });
    }).listen(0, "127.0.0.1");
    await once(rpc, "listening");
    const base = `http://127.0.0.1:${(rpc.address() as AddressInfo).port}`;
    const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: {
        ...env,
        PORT: "0",
        LISTEN_HOST: "127.0.0.1",
        RPC_URLS: `${base}/apikey-S3CR3T,${base}/apikey-0TH3R`,
      },
    });
    // A transfer that passes upstream's checks up to the simulation.
    const asset = StrKey.encodeContract(Buffer.alloc(32, 7));
    const payer = Keypair.random().publicKey();
    const payTo = Keypair.random().publicKey();
    const transaction = new TransactionBuilder(new Account(payer, "1"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.invokeContractFunction({
          contract: asset,
          function: "transfer",
          args: [
            nativeToScVal(payer, { type: "address" }),
            nativeToScVal(payTo, { type: "address" }),
            nativeToScVal(1000n, { type: "i128" }),
          ],
        }),
      )
      .setTimeout(60)
      .build();
    const requirements = {
      scheme: "exact",
      network: "stellar:testnet",
      asset,
      amount: "1000",
      payTo,
      maxTimeoutSeconds: 60,
      extra: {},
    };
    const body = {
      x402Version: 2,
      paymentPayload: {
        x402Version: 2,
        accepted: requirements,
        payload: { transaction: transaction.toXDR() },
      },
      paymentRequirements: requirements,
    };

    let stdout = "";
    let stderr = "";
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const authorization = await registeredKey(db.stores());
    const post = (port: number) =>
      fetch(`http://127.0.0.1:${port}/verify`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authorization },
        body: JSON.stringify(body),
      }).then((response) => response.status);
    let statuses: Promise<number[]> | undefined;
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const port = listeningPort(stdout);
      if (statuses || port === undefined) return;
      statuses = (async () => {
        const first = await post(port);
        request = 2;
        return [first, await post(port)];
      })().finally(() => child.kill("SIGTERM"));
    });
    await once(child, "exit");

    expect(await statuses).toEqual([503, 200]);
    const events = stdout
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    for (const event of ["console_error", "rpc_exhausted", "verify_rpc_unavailable", "verified"]) {
      expect(events.map((e) => e.event)).toContain(event);
    }
    for (const key of ["S3CR3T", "0TH3R"]) expect(stdout + stderr).not.toContain(key);
    await db.pool.query("DELETE FROM api_keys; DELETE FROM rate_limits WHERE key LIKE '%:key:%'");
  }, 20_000);
});

/** The port in the server's `listening` log line, once that line has arrived whole. */
function listeningPort(stdout: string): number | undefined {
  const line = stdout
    .split("\n")
    .slice(0, -1)
    .find((text) => text.includes('"event":"listening"'));
  return line === undefined ? undefined : JSON.parse(line).port;
}
