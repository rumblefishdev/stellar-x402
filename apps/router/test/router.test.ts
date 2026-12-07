// Black-box tests of the router, written from its spec (task 0126, ADR 0016) without its code.
// Fake facilitators are plain node:http servers; the tests talk HTTP to the router only.
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";

const TESTNET = "stellar:testnet";
const PUBNET = "stellar:pubnet";

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: Buffer };
type Fake = { url: string; seen: Seen[]; stop: () => Promise<void> };
type Answer = { status: number; headers: http.IncomingHttpHeaders; body: Buffer };

const servers: http.Server[] = [];

function stopServer(server: http.Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) => server.close(() => resolve()));
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(stopServer));
});

function listen(server: http.Server): Promise<string> {
  servers.push(server);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    });
  });
}

// A fake facilitator: records every request with its raw body, then lets `answer` reply.
async function startFake(
  answer: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<Fake> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: Buffer.concat(chunks),
      });
      answer(req, res);
    });
  });
  const url = await listen(server);
  return { url, seen, stop: () => stopServer(server) };
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

// A URL where nothing listens: a server is started and stopped to free its port.
async function deadUrl(): Promise<string> {
  const server = http.createServer();
  const url = await listen(server);
  servers.splice(servers.indexOf(server), 1);
  await stopServer(server);
  return url;
}

async function startRouter(networks: Record<string, string>, defaultNetwork = TESTNET) {
  const { createRouter } = await import("../src/router.js");
  const server: http.Server = createRouter({ networks, defaultNetwork });
  return listen(server);
}

function send(
  base: string,
  method: string,
  path: string,
  body?: Buffer | string,
  headers: http.OutgoingHttpHeaders = {},
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${path}`, { method, headers, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () =>
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
      );
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

function parse(answer: Answer): Record<string, unknown> {
  return JSON.parse(answer.body.toString("utf8")) as Record<string, unknown>;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Odd spacing and key order, so any re-serialisation shows in the bytes.
function paymentBody(network: unknown): string {
  return `{ "x402Version":2,\n  "paymentPayload": {"z":1, "a":"é"},\n  "paymentRequirements": {"amount":"100", "network": ${JSON.stringify(network)} } }`;
}

describe("1. /verify and /settle are forwarded to the requirements' network", () => {
  it("forwards method, path, query, headers and body unchanged and returns the answer unchanged", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, { from: "testnet" }));
    const pubnet = await startFake((_req, res) => {
      res.writeHead(200, { "content-type": "application/json", "x-facilitator": "pubnet" });
      res.end('{"isValid":true,  "payer":"GP"}');
    });
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });
    const body = paymentBody(PUBNET);

    const answer = await send(router, "POST", "/verify?trace=abc", body, {
      "content-type": "application/json",
      authorization: "Bearer sk_test_key",
      "cf-connecting-ip": "203.0.113.7",
    });

    expect(testnet.seen).toHaveLength(0);
    expect(pubnet.seen).toHaveLength(1);
    const seen = pubnet.seen[0]!;
    expect(seen.method).toBe("POST");
    expect(seen.url).toBe("/verify?trace=abc");
    expect(seen.headers.authorization).toBe("Bearer sk_test_key");
    expect(seen.headers["cf-connecting-ip"]).toBe("203.0.113.7");
    expect(seen.body.equals(Buffer.from(body))).toBe(true);
    expect(answer.status).toBe(200);
    expect(answer.headers["x-facilitator"]).toBe("pubnet");
    expect(answer.body.toString()).toBe('{"isValid":true,  "payer":"GP"}');
  });

  it("returns a facilitator's error status and body for /settle as they are, never a redirect", async () => {
    const testnet = await startFake((_req, res) =>
      json(res, 402, { success: false, errorReason: "insufficient_funds" }),
    );
    const pubnet = await startFake((_req, res) => json(res, 200, {}));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });

    const answer = await send(router, "POST", "/settle", paymentBody(TESTNET), {
      "content-type": "application/json",
    });

    expect(answer.status).toBe(402);
    expect(answer.headers.location).toBeUndefined();
    expect(parse(answer)).toEqual({ success: false, errorReason: "insufficient_funds" });
    expect(testnet.seen.map((s) => s.url)).toEqual(["/settle"]);
    expect(pubnet.seen).toHaveLength(0);
  });
});

describe("2. a body the router can't route gets its own 400", () => {
  const cases: [string, string][] = [
    ["not JSON", "this is not json"],
    ["no paymentRequirements", '{"x402Version":2,"paymentPayload":{}}'],
    ["network not a string", paymentBody(42)],
  ];
  for (const [name, body] of cases) {
    it(`answers 400 with a JSON body for ${name}, and no facilitator sees it`, async () => {
      const testnet = await startFake((_req, res) => json(res, 200, {}));
      const pubnet = await startFake((_req, res) => json(res, 200, {}));
      const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });

      const answer = await send(router, "POST", "/verify", body, {
        "content-type": "application/json",
      });

      expect(answer.status).toBe(400);
      expect(() => parse(answer)).not.toThrow();
      expect(testnet.seen).toHaveLength(0);
      expect(pubnet.seen).toHaveLength(0);
    });
  }
});

describe("3. a gzip body", () => {
  it("is routed by its decompressed network and forwarded as the original compressed bytes", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, {}));
    const pubnet = await startFake((_req, res) => json(res, 200, { success: true }));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });
    const compressed = gzipSync(Buffer.from(paymentBody(PUBNET)));

    const answer = await send(router, "POST", "/settle", compressed, {
      "content-type": "application/json",
      "content-encoding": "gzip",
    });

    expect(answer.status).toBe(200);
    expect(testnet.seen).toHaveLength(0);
    expect(pubnet.seen).toHaveLength(1);
    expect(pubnet.seen[0]!.headers["content-encoding"]).toBe("gzip");
    expect(pubnet.seen[0]!.body.equals(compressed)).toBe(true);
  });
});

describe("4. a facilitator that can't be reached", () => {
  it("gets 502 with a JSON body at once, with no retry and nothing sent to the other network", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, {}));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: await deadUrl() });

    const started = Date.now();
    const answer = await send(router, "POST", "/settle", paymentBody(PUBNET), {
      "content-type": "application/json",
    });

    expect(answer.status).toBe(502);
    expect(() => parse(answer)).not.toThrow();
    expect(Date.now() - started).toBeLessThan(3000);
    expect(testnet.seen).toHaveLength(0);
  });
});

describe("5. a /settle is forwarded exactly once", () => {
  it("does not resend it when the facilitator resets the connection mid-answer", async () => {
    const testnet = await startFake((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"succ');
      setTimeout(() => req.socket.destroy(), 50);
    });
    const pubnet = await startFake((_req, res) => json(res, 200, {}));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });

    await send(router, "POST", "/settle", paymentBody(TESTNET), {
      "content-type": "application/json",
    }).catch(() => undefined);
    await sleep(1000);

    expect(testnet.seen).toHaveLength(1);
    expect(pubnet.seen).toHaveLength(0);
  });
});

describe("6. the client closing its connection", () => {
  it("aborts the forwarded request before the facilitator answers", async () => {
    let arrived!: () => void;
    const reached = new Promise<void>((resolve) => (arrived = resolve));
    let closed!: (endedBeforeClose: boolean) => void;
    const closedAt = new Promise<boolean>((resolve) => (closed = resolve));
    const testnet = await startFake((_req, res) => {
      res.on("close", () => closed(res.writableEnded));
      arrived();
      // Never answers.
    });
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: await deadUrl() });

    const client = http.request(`${router}/settle`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      agent: false,
    });
    client.on("error", () => undefined);
    client.end(paymentBody(TESTNET));
    await reached;
    client.destroy();

    const endedBeforeClose = await Promise.race([closedAt, sleep(3000).then(() => "timeout")]);
    expect(endedBeforeClose).toBe(false);
  });
});

describe("7. no short default timeout", () => {
  it("gets an answer from a facilitator that takes 2 s", { timeout: 10_000 }, async () => {
    const testnet = await startFake((_req, res) =>
      setTimeout(() => json(res, 200, { success: true }), 2000),
    );
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: await deadUrl() });

    const answer = await send(router, "POST", "/settle", paymentBody(TESTNET), {
      "content-type": "application/json",
    });

    expect(answer.status).toBe(200);
    expect(parse(answer)).toEqual({ success: true });
  });
});

describe("8. /discovery/* goes to the named network, else to the default one", () => {
  for (const path of ["/discovery/resources", "/discovery/search"]) {
    it(`${path} with network=stellar:pubnet goes to pubnet with the query unchanged`, async () => {
      const testnet = await startFake((_req, res) => json(res, 200, { from: "testnet" }));
      const pubnet = await startFake((_req, res) => json(res, 200, { from: "pubnet" }));
      const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });
      const query = "?network=stellar%3Apubnet&limit=5&query=weather";

      const answer = await send(router, "GET", `${path}${query}`);

      expect(parse(answer)).toEqual({ from: "pubnet" });
      expect(pubnet.seen.map((s) => s.url)).toEqual([`${path}${query}`]);
      expect(testnet.seen).toHaveLength(0);
    });

    it(`${path} without network goes to the default network`, async () => {
      const testnet = await startFake((_req, res) => json(res, 200, { from: "testnet" }));
      const pubnet = await startFake((_req, res) => json(res, 200, { from: "pubnet" }));
      const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url }, PUBNET);

      const answer = await send(router, "GET", `${path}?limit=5`);

      expect(parse(answer)).toEqual({ from: "pubnet" });
      expect(pubnet.seen.map((s) => s.url)).toEqual([`${path}?limit=5`]);
      expect(testnet.seen).toHaveLength(0);
    });
  }
});

describe("9. /health carries the default network's fields on top and every network under `networks`", () => {
  const ready = (network: string) => ({ ready: true, network, channels: 4 });
  type Health = Record<string, unknown> & { networks: Record<string, { ready?: unknown }> };

  it("answers 200 when both are ready: the default's fields on top, each answer under `networks`", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, ready(TESTNET)));
    const pubnet = await startFake((_req, res) => json(res, 200, ready(PUBNET)));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });

    const answer = await send(router, "GET", "/health");

    expect(answer.status).toBe(200);
    expect(parse(answer)).toEqual({
      ...ready(TESTNET),
      network: TESTNET,
      networks: { [TESTNET]: ready(TESTNET), [PUBNET]: ready(PUBNET) },
    });
    expect(testnet.seen.map((s) => s.url)).toEqual(["/health"]);
    expect(pubnet.seen.map((s) => s.url)).toEqual(["/health"]);
  });

  it("answers 200 when only the non-default network is down, ready on top, that network not ready", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, ready(TESTNET)));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: await deadUrl() });

    const answer = await send(router, "GET", "/health");
    const body = parse(answer) as Health;

    expect(answer.status).toBe(200);
    expect(body.ready).toBe(true);
    expect(body.network).toBe(TESTNET);
    expect(body.channels).toBe(4);
    expect(body.networks[TESTNET]).toEqual(ready(TESTNET));
    expect(body.networks[PUBNET]).toBeDefined();
    expect(body.networks[PUBNET]!.ready).not.toBe(true);
  });

  it("answers 503 when the default network is down, still with `network` and `networks` on top", async () => {
    const pubnet = await startFake((_req, res) => json(res, 200, ready(PUBNET)));
    const router = await startRouter({ [TESTNET]: await deadUrl(), [PUBNET]: pubnet.url });

    const answer = await send(router, "GET", "/health");
    const body = parse(answer) as Health;

    expect(answer.status).toBe(503);
    expect(body.ready).not.toBe(true);
    expect(body.network).toBe(TESTNET);
    expect(body.networks[TESTNET]).toBeDefined();
    expect(body.networks[TESTNET]!.ready).not.toBe(true);
    expect(body.networks[PUBNET]).toEqual(ready(PUBNET));
  });

  it("answers 503 when the default network answers ready: false", async () => {
    const testnet = await startFake((_req, res) =>
      json(res, 503, { ready: false, network: TESTNET }),
    );
    const pubnet = await startFake((_req, res) => json(res, 200, ready(PUBNET)));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });

    const answer = await send(router, "GET", "/health");

    expect(answer.status).toBe(503);
    expect(parse(answer)).toEqual({
      ready: false,
      network: TESTNET,
      networks: {
        [TESTNET]: { ready: false, network: TESTNET },
        [PUBNET]: ready(PUBNET),
      },
    });
  });

  it("copies the default's `commit` to the top, with the router's `network` winning over the facilitator's", async () => {
    const own = { ready: true, commit: "abc123", network: "stellar:testnet-own" };
    const testnet = await startFake((_req, res) => json(res, 200, own));
    const pubnet = await startFake((_req, res) => json(res, 200, ready(PUBNET)));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });

    const answer = await send(router, "GET", "/health");
    const body = parse(answer) as Health;

    expect(answer.status).toBe(200);
    expect(body.ready).toBe(true);
    expect(body.commit).toBe("abc123");
    expect(body.network).toBe(TESTNET);
    expect(body.networks[TESTNET]).toEqual(own);
  });
});

describe("10. /supported merges every network's answer", () => {
  const kindT = { x402Version: 2, scheme: "exact", network: TESTNET };
  const kindP = { x402Version: 2, scheme: "exact", network: PUBNET };
  const supportedT = {
    kinds: [kindT],
    extensions: ["bazaar"],
    signers: { "stellar:*": ["GTESTNETSIGNER"] },
  };
  const supportedP = {
    kinds: [kindP],
    extensions: ["bazaar", "api-key"],
    signers: { "stellar:*": ["GPUBNETSIGNER"] },
  };

  it("concatenates kinds, unions extensions and keys signers by concrete network id", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, supportedT));
    const pubnet = await startFake((_req, res) => json(res, 200, supportedP));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });

    const answer = await send(router, "GET", "/supported");
    const body = parse(answer) as { kinds: unknown[]; extensions: string[]; signers: unknown };

    expect(answer.status).toBe(200);
    expect(body.kinds).toHaveLength(2);
    expect(body.kinds).toEqual(expect.arrayContaining([kindT, kindP]));
    expect([...body.extensions].sort()).toEqual(["api-key", "bazaar"]);
    expect(body.signers).toEqual({ [TESTNET]: ["GTESTNETSIGNER"], [PUBNET]: ["GPUBNETSIGNER"] });
  });

  it("keeps a down network's last good answer", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, supportedT));
    const pubnet = await startFake((_req, res) => json(res, 200, supportedP));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });

    await send(router, "GET", "/supported");
    await pubnet.stop();
    const answer = await send(router, "GET", "/supported");
    const body = parse(answer) as { kinds: unknown[]; signers: Record<string, unknown> };

    expect(answer.status).toBe(200);
    expect(body.kinds).toEqual(expect.arrayContaining([kindT, kindP]));
    expect(body.signers[PUBNET]).toEqual(["GPUBNETSIGNER"]);
  });
});

describe("11. an unknown path", () => {
  it("gets 404 with a JSON body", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, {}));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: await deadUrl() });

    const answer = await send(router, "GET", "/no-such-path");

    expect(answer.status).toBe(404);
    expect(() => parse(answer)).not.toThrow();
    expect(testnet.seen).toHaveLength(0);
  });
});

describe("a request line the router can't parse", () => {
  it("gets an answer and leaves the router serving", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, { ready: true }));
    const router = await startRouter({ [TESTNET]: testnet.url });
    const { port } = new URL(router);
    const raw = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(Number(port), "127.0.0.1", () =>
        socket.end("GET //a:99999 HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"),
      );
      let text = "";
      socket.on("data", (chunk: Buffer) => (text += chunk.toString()));
      socket.on("end", () => resolve(text));
      socket.on("error", reject);
    });
    expect(raw).toMatch(/^HTTP\/1\.1 [45]\d\d /);
    expect((await send(router, "GET", "/health")).status).toBe(200);
  });
});

describe("a network the router doesn't serve", () => {
  it("gets the router's own invalid_network on /verify, as a facilitator answers it", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, { from: "testnet" }));
    const router = await startRouter({ [TESTNET]: testnet.url });
    const answer = await send(router, "POST", "/verify", paymentBody("eip155:8453"), {
      "content-type": "application/json",
    });
    expect(testnet.seen).toHaveLength(0);
    expect(answer.status).toBe(200);
    expect(parse(answer)).toMatchObject({ isValid: false, invalidReason: "invalid_network" });
  });

  it("and on /settle", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, { from: "testnet" }));
    const router = await startRouter({ [TESTNET]: testnet.url });
    const answer = await send(router, "POST", "/settle", paymentBody("eip155:8453"), {
      "content-type": "application/json",
    });
    expect(testnet.seen).toHaveLength(0);
    expect(answer.status).toBe(200);
    expect(parse(answer)).toMatchObject({
      success: false,
      errorReason: "invalid_network",
      transaction: "",
      network: "eip155:8453",
    });
  });
});

describe("a compressed body that expands past 64 KiB", () => {
  it("gets the router's 400 and reaches no facilitator", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, { from: "testnet" }));
    const router = await startRouter({ [TESTNET]: testnet.url });
    const padded = `{"pad":"${"a".repeat(70_000)}","paymentRequirements":{"network":"${TESTNET}"}}`;
    const answer = await send(router, "POST", "/settle", gzipSync(padded), {
      "content-type": "application/json",
      "content-encoding": "gzip",
    });
    expect(answer.status).toBe(400);
    expect(testnet.seen).toHaveLength(0);
  });
});

describe("/supported before any facilitator answered", () => {
  it("is 503 with Retry-After, so a seller's client asks again", async () => {
    const router = await startRouter({ [TESTNET]: await deadUrl() });
    const answer = await send(router, "GET", "/supported");
    expect(answer.status).toBe(503);
    expect(answer.headers["retry-after"]).toBe("5");
  });
});
