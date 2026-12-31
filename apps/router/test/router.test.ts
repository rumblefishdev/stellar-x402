// Black-box tests of the router, written from its spec (task 0126, ADR 0016) without its code.
// Fake facilitators are plain node:http servers; the tests talk HTTP to the router only.
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";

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

// Nothing listens here. The tests' servers take any free port, and the system never gives out one
// below 1024, so the router can't get this port and then ask itself.
const DEAD_URL = "http://127.0.0.1:1023";

const OPENAPI = Buffer.from('{"openapi":"3.1.0"}');

async function startRouter(networks: Record<string, string>, defaultNetwork = TESTNET) {
  const { createRouter } = await import("../src/router.js");
  const { server }: { server: http.Server } = createRouter({
    networks,
    defaultNetwork,
    openapi: OPENAPI,
  });
  return listen(server);
}

function send(
  base: string,
  method: string,
  path: string,
  body?: Buffer | string,
  headers: http.OutgoingHttpHeaders = {},
  agent: http.Agent | false = false,
): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${path}`, { method, headers, agent }, (res) => {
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

// The router has no answer of its own for a payment it can't read: the default network's
// facilitator already answers a malformed request, so the router hands it over untouched.
describe("2. a payment the router can't read goes, unchanged, to the default network", () => {
  it("forwards a body that is not JSON with the same bytes and returns the facilitator's 400 as it is", async () => {
    const testnet = await startFake((_req, res) => json(res, 400, { error: "bad_request" }));
    const pubnet = await startFake((_req, res) => json(res, 200, {}));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });
    const body = "this is not json";

    const answer = await send(router, "POST", "/verify", body, {
      "content-type": "application/json",
    });

    expect(testnet.seen).toHaveLength(1);
    expect(testnet.seen[0]!.url).toBe("/verify");
    expect(testnet.seen[0]!.body.equals(Buffer.from(body))).toBe(true);
    expect(pubnet.seen).toHaveLength(0);
    expect(answer.status).toBe(400);
    expect(answer.body.toString()).toBe('{"error":"bad_request"}');
  });

  const noNetwork: [string, string][] = [
    ["no paymentRequirements.network", '{"x402Version":2,"paymentPayload":{}}'],
    ["a network that is not a string", paymentBody(42)],
  ];
  for (const [name, body] of noNetwork) {
    it(`forwards JSON with ${name} with the same bytes and returns the facilitator's answer`, async () => {
      const testnet = await startFake((_req, res) => json(res, 400, { error: "bad_request" }));
      const pubnet = await startFake((_req, res) => json(res, 200, {}));
      const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });

      const answer = await send(router, "POST", "/verify", body, {
        "content-type": "application/json",
      });

      expect(testnet.seen).toHaveLength(1);
      expect(testnet.seen[0]!.body.equals(Buffer.from(body))).toBe(true);
      expect(pubnet.seen).toHaveLength(0);
      expect(answer.status).toBe(400);
      expect(answer.body.toString()).toBe('{"error":"bad_request"}');
    });
  }

  // The router reads the bytes as sent; it never inflates a body, so a gzip payment naming
  // pubnet still goes to the default network, whose facilitator decides what to do with it.
  it("does not decompress a gzip body: the compressed bytes and header go to the default network", async () => {
    const testnet = await startFake((_req, res) => json(res, 400, { error: "bad_request" }));
    const pubnet = await startFake((_req, res) => json(res, 200, { success: true }));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });
    const compressed = gzipSync(Buffer.from(paymentBody(PUBNET)));

    const answer = await send(router, "POST", "/settle", compressed, {
      "content-type": "application/json",
      "content-encoding": "gzip",
    });

    expect(pubnet.seen).toHaveLength(0);
    expect(testnet.seen).toHaveLength(1);
    expect(testnet.seen[0]!.headers["content-encoding"]).toBe("gzip");
    expect(testnet.seen[0]!.body.equals(compressed)).toBe(true);
    expect(answer.status).toBe(400);
    expect(answer.body.toString()).toBe('{"error":"bad_request"}');
  });

  // A status no router would pick for itself, so the client's status can only be the facilitator's.
  const unreadable: [string, Buffer | string, http.OutgoingHttpHeaders][] = [
    ["not JSON", "this is not json", {}],
    ["no network", '{"x402Version":2,"paymentPayload":{}}', {}],
    ["a numeric network", paymentBody(42), {}],
    ["gzip", gzipSync(Buffer.from(paymentBody(PUBNET))), { "content-encoding": "gzip" }],
  ];
  for (const path of ["/verify", "/settle"]) {
    it(`never answers 400 itself on ${path}: the client sees the facilitator's status`, async () => {
      const testnet = await startFake((_req, res) => json(res, 422, { from: "testnet" }));
      const pubnet = await startFake((_req, res) => json(res, 200, { from: "pubnet" }));
      const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });

      for (const [, body, headers] of unreadable) {
        const answer = await send(router, "POST", path, body, {
          "content-type": "application/json",
          ...headers,
        });
        expect(answer.status).toBe(422);
        expect(parse(answer)).toEqual({ from: "testnet" });
      }
      expect(testnet.seen).toHaveLength(unreadable.length);
      expect(pubnet.seen).toHaveLength(0);
    });
  }
});

// A payment body is small; the router reads at most 64 KiB of it, counted as the bytes
// arrive on the wire, so a large or compressed body can't make it buffer more.
describe("3. a payment body over 65,536 bytes", () => {
  const LIMIT = 65_536;

  // Valid JSON naming the default network, padded to exactly `size` bytes.
  function paddedPayment(size: number): string {
    const head = '{"pad":"';
    const tail = `","paymentRequirements":{"network":"${TESTNET}"}}`;
    return head + "a".repeat(size - head.length - tail.length) + tail;
  }

  it("forwards a body of exactly 65,536 bytes", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, { success: true }));
    const pubnet = await startFake((_req, res) => json(res, 200, {}));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });
    const body = paddedPayment(LIMIT);
    expect(Buffer.byteLength(body)).toBe(LIMIT);

    const answer = await send(router, "POST", "/settle", body, {
      "content-type": "application/json",
    });

    expect(answer.status).toBe(200);
    expect(testnet.seen).toHaveLength(1);
    expect(testnet.seen[0]!.body.equals(Buffer.from(body))).toBe(true);
  });

  it("answers 413 payload_too_large itself to 65,537 bytes sent with Content-Length", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, {}));
    const pubnet = await startFake((_req, res) => json(res, 200, {}));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });
    const body = paddedPayment(LIMIT + 1);

    const answer = await send(router, "POST", "/settle", body, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
    });

    expect(answer.status).toBe(413);
    expect(parse(answer)).toEqual({ error: "payload_too_large" });
    expect(testnet.seen).toHaveLength(0);
    expect(pubnet.seen).toHaveLength(0);
  });

  it("answers 413 to 65,537 bytes sent chunked, with no Content-Length", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, {}));
    const pubnet = await startFake((_req, res) => json(res, 200, {}));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });
    const body = paddedPayment(LIMIT + 1);

    const answer = await send(router, "POST", "/verify", body, {
      "content-type": "application/json",
      "transfer-encoding": "chunked",
    });

    expect(answer.status).toBe(413);
    expect(parse(answer)).toEqual({ error: "payload_too_large" });
    expect(testnet.seen).toHaveLength(0);
    expect(pubnet.seen).toHaveLength(0);
  });

  it("counts the bytes as sent for a gzip body: 65,537 compressed bytes get 413", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, {}));
    const pubnet = await startFake((_req, res) => json(res, 200, {}));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });
    // Level 0 stores the input as it is, so the compressed size follows the padding byte by byte.
    let size = LIMIT - 200;
    let compressed = gzipSync(paddedPayment(size), { level: 0 });
    while (compressed.length < LIMIT + 1) {
      size += 1;
      compressed = gzipSync(paddedPayment(size), { level: 0 });
    }
    expect(compressed.length).toBe(LIMIT + 1);

    const answer = await send(router, "POST", "/settle", compressed, {
      "content-type": "application/json",
      "content-encoding": "gzip",
    });

    expect(answer.status).toBe(413);
    expect(parse(answer)).toEqual({ error: "payload_too_large" });
    expect(testnet.seen).toHaveLength(0);
    expect(pubnet.seen).toHaveLength(0);
  });
});

describe("4. a facilitator that can't be reached", () => {
  it("gets 502 with a JSON body at once, with no retry and nothing sent to the other network", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, {}));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: DEAD_URL });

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
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: DEAD_URL });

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
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: DEAD_URL });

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

describe("8a. /links/* goes to the network its body names (task 0015 slice 5)", () => {
  for (const path of ["/links/challenge", "/links/proof"]) {
    it(`${path} naming stellar:pubnet goes to pubnet with its body and key unchanged`, async () => {
      const testnet = await startFake((_req, res) => json(res, 200, { from: "testnet" }));
      const pubnet = await startFake((_req, res) => json(res, 200, { from: "pubnet" }));
      const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });
      const body = JSON.stringify({ network: PUBNET, payTo: "G".padEnd(56, "A") });

      const answer = await send(router, "POST", path, body, {
        "content-type": "application/json",
        authorization: "Bearer k",
      });

      expect(parse(answer)).toEqual({ from: "pubnet" });
      expect(pubnet.seen.map((s) => [s.url, s.body.toString(), s.headers.authorization])).toEqual([
        [path, body, "Bearer k"],
      ]);
      expect(testnet.seen).toHaveLength(0);
    });

    it(`${path} naming no network goes to the default network`, async () => {
      const testnet = await startFake((_req, res) => json(res, 400, { error: "bad_request" }));
      const pubnet = await startFake((_req, res) => json(res, 200, { from: "pubnet" }));
      const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });

      const answer = await send(router, "POST", path, "{}", { "content-type": "application/json" });

      expect(answer.status).toBe(400);
      expect(testnet.seen).toHaveLength(1);
      expect(pubnet.seen).toHaveLength(0);
    });

    it(`${path} naming a network nobody serves gets 400 invalid_network from the router`, async () => {
      const testnet = await startFake((_req, res) => json(res, 200, { from: "testnet" }));
      const router = await startRouter({ [TESTNET]: testnet.url });
      const body = JSON.stringify({ network: PUBNET });

      const answer = await send(router, "POST", path, body, { "content-type": "application/json" });

      expect(answer.status).toBe(400);
      expect(parse(answer)).toEqual({ error: "invalid_network" });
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
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: DEAD_URL });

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
    const router = await startRouter({ [TESTNET]: DEAD_URL, [PUBNET]: pubnet.url });

    const answer = await send(router, "GET", "/health");
    const body = parse(answer) as Health;

    expect(answer.status).toBe(503);
    expect(body.ready).not.toBe(true);
    expect(body.network).toBe(TESTNET);
    expect(body.networks[TESTNET]).toBeDefined();
    expect(body.networks[TESTNET]!.ready).not.toBe(true);
    expect(body.networks[PUBNET]).toEqual(ready(PUBNET));
  });

  // A facilitator answers /health with 200 even when it is not ready; `ready` carries the verdict.
  it("answers 503 when the default network answers ready: false", async () => {
    const testnet = await startFake((_req, res) =>
      json(res, 200, { ready: false, network: TESTNET }),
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

// /health is public: a network that can't answer shows only that it isn't ready, never the
// facilitator's address or the error text, which go to the router's log instead.
describe("9a. /health hides why a network can't answer", () => {
  const ready = (network: string) => ({ ready: true, network, channels: 4 });
  type Health = Record<string, unknown> & { networks: Record<string, unknown> };

  function expectNoCause(text: string, facilitatorUrl: string): void {
    expect(text).not.toContain("127.0.0.1");
    expect(text).not.toContain(new URL(facilitatorUrl).port);
    expect(text).not.toContain("fetch failed");
    expect(text).not.toContain("answered 500");
  }

  it("shows a network whose facilitator can't be reached as exactly ready: false, error: unreachable", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, ready(TESTNET)));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: DEAD_URL });

    const answer = await send(router, "GET", "/health");
    const body = parse(answer) as Health;

    expect(answer.status).toBe(200);
    expect(body.networks[PUBNET]).toEqual({ ready: false, error: "unreachable" });
    expectNoCause(answer.body.toString(), DEAD_URL);
  });

  it("shows the same object when a facilitator answers /health with 500, with no address or error text", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, ready(TESTNET)));
    const pubnet = await startFake((_req, res) => json(res, 500, { error: "boom" }));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });

    const answer = await send(router, "GET", "/health");
    const body = parse(answer) as Health;

    expect(answer.status).toBe(200);
    expect(body.networks[PUBNET]).toEqual({ ready: false, error: "unreachable" });
    expectNoCause(answer.body.toString(), pubnet.url);
  });

  it("shows the same object when a facilitator answers /health 200 with a body that is not JSON", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, ready(TESTNET)));
    const pubnet = await startFake((_req, res) => {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<html>gateway</html>");
    });
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });

    const answer = await send(router, "GET", "/health");
    const body = parse(answer) as Health;

    expect(answer.status).toBe(200);
    expect(body.networks[PUBNET]).toEqual({ ready: false, error: "unreachable" });
    expectNoCause(answer.body.toString(), pubnet.url);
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

  it("keeps every kind of a network as it came, upto's receiverAuthorizer included (0015)", async () => {
    const exact = { ...kindT, extra: { areFeesSponsored: true } };
    const upto = {
      ...kindT,
      scheme: "upto",
      extra: { areFeesSponsored: true, receiverAuthorizer: "GTESTNETSIGNER" },
    };
    const testnet = await startFake((_req, res) =>
      json(res, 200, { ...supportedT, kinds: [exact, upto] }),
    );
    const pubnet = await startFake((_req, res) => json(res, 200, supportedP));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });

    const body = parse(await send(router, "GET", "/supported")) as { kinds: unknown[] };

    expect(body.kinds).toHaveLength(3);
    expect(body.kinds).toEqual(expect.arrayContaining([exact, upto, kindP]));
  });

  // A seller's server reads /supported once at its start and refuses to start when its network
  // is missing; a partial list would start it wrongly, so the router asks it to come back.
  function expectUnavailable(answer: Answer): void {
    expect(answer.status).toBe(503);
    expect(answer.headers["retry-after"]).toBe("5");
    expect(parse(answer)).toEqual({ error: "facilitator_unavailable" });
  }

  it("answers 503 facilitator_unavailable when one network can't be reached, never a partial list", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, supportedT));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: DEAD_URL });

    expectUnavailable(await send(router, "GET", "/supported"));
  });

  // What a network supports doesn't change while it is down, so a seller on the other one starts.
  it("answers a silent network's last answer, and its new one once it is back", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, supportedT));
    const pubnet = await startFake((_req, res) => json(res, 200, supportedP));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });
    const before = await send(router, "GET", "/supported");

    await testnet.stop();
    const during = await send(router, "GET", "/supported");

    expect(before.status).toBe(200);
    expect(during.status).toBe(200);
    expect(parse(during)).toEqual(parse(before));

    // The facilitator comes back on the same address, with another fee account.
    const back = http.createServer((_req, res) =>
      json(res, 200, { ...supportedT, signers: { "stellar:*": ["GNEWSIGNER"] } }),
    );
    servers.push(back);
    await new Promise<void>((resolve) =>
      back.listen(Number(new URL(testnet.url).port), "127.0.0.1", () => resolve()),
    );
    const after = parse(await send(router, "GET", "/supported")) as { signers: unknown };

    expect(after.signers).toEqual({ [TESTNET]: ["GNEWSIGNER"], [PUBNET]: ["GPUBNETSIGNER"] });
  });

  // Each way a facilitator can be silent, on each network, and for more than one seller.
  const silences: Record<string, (res: http.ServerResponse) => void> = {
    "a 500": (res) => json(res, 500, { error: "internal_error" }),
    "a 503": (res) => json(res, 503, { error: "not_ready" }),
    "a page that isn't JSON": (res) => res.writeHead(200).end("<html></html>"),
    "a cut connection": (res) => res.destroy(),
  };
  for (const [silence, answerSilence] of Object.entries(silences)) {
    for (const silent of [TESTNET, PUBNET]) {
      it(`answers the last answer of ${silent} to every seller while it gives ${silence}`, async () => {
        let isSilent = false;
        const start = (network: string, supported: unknown) =>
          startFake((_req, res) =>
            isSilent && network === silent ? answerSilence(res) : json(res, 200, supported),
          );
        const testnet = await start(TESTNET, supportedT);
        const pubnet = await start(PUBNET, supportedP);
        const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });
        const before = parse(await send(router, "GET", "/supported"));

        isSilent = true;
        const first = await send(router, "GET", "/supported");
        const second = await send(router, "GET", "/supported");

        expect([first.status, second.status]).toEqual([200, 200]);
        expect(parse(first)).toEqual(before);
        expect(parse(second)).toEqual(before);
      });
    }
  }

  it("knows each network from the read at its start, before any seller asks", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, supportedT));
    const pubnet = await startFake((_req, res) => json(res, 200, supportedP));
    const { createRouter } = await import("../src/router.js");
    const router = createRouter({
      networks: { [TESTNET]: testnet.url, [PUBNET]: pubnet.url },
      defaultNetwork: TESTNET,
      openapi: OPENAPI,
    });
    const url = await listen(router.server);

    await router.readSupported();
    await testnet.stop();

    expect((await send(url, "GET", "/supported")).status).toBe(200);
  });

  for (const status of [500, 503]) {
    it(`counts a facilitator answering /supported with ${status} as not answering: 503`, async () => {
      const testnet = await startFake((_req, res) => json(res, 200, supportedT));
      const pubnet = await startFake((_req, res) => json(res, status, { error: "not_ready" }));
      const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });

      expectUnavailable(await send(router, "GET", "/supported"));
    });
  }

  it("answers the same 503 when no network answers", async () => {
    const router = await startRouter({ [TESTNET]: DEAD_URL, [PUBNET]: DEAD_URL });

    expectUnavailable(await send(router, "GET", "/supported"));
  });
});

describe("11. an unknown path", () => {
  it("gets 404 with a JSON body", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, {}));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: DEAD_URL });

    const answer = await send(router, "GET", "/no-such-path");

    expect(answer.status).toBe(404);
    expect(() => parse(answer)).not.toThrow();
    expect(testnet.seen).toHaveLength(0);
  });
});

// A facilitator matches a path in any letter case and with one slash at its end, so a caller that
// writes it so is served today.
describe("a path in another letter case or with one slash at its end", () => {
  for (const path of ["/verify/", "/Verify", "/settle/", "/SETTLE/"]) {
    it(`${path} goes to the payment's network, the path unchanged`, async () => {
      const testnet = await startFake((_req, res) => json(res, 200, { from: "testnet" }));
      const pubnet = await startFake((_req, res) => json(res, 200, { from: "pubnet" }));
      const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });

      const answer = await send(router, "POST", `${path}?trace=abc`, paymentBody(PUBNET), {
        "content-type": "application/json",
      });

      expect(answer.status).toBe(200);
      expect(parse(answer)).toEqual({ from: "pubnet" });
      expect(pubnet.seen.map((s) => s.url)).toEqual([`${path}?trace=abc`]);
      expect(testnet.seen).toHaveLength(0);
    });
  }

  it("gets the refusal of its own endpoint for a network the router doesn't serve", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, { from: "testnet" }));
    const router = await startRouter({ [TESTNET]: testnet.url });
    const refusal = async (path: string) =>
      parse(
        await send(router, "POST", path, paymentBody("eip155:8453"), {
          "content-type": "application/json",
        }),
      );

    expect(await refusal("/Verify/")).toMatchObject({ isValid: false });
    expect(await refusal("/Settle/")).toMatchObject({ success: false });
    expect(testnet.seen).toHaveLength(0);
  });

  it("/Discovery/Resources/ goes to the named network, the path unchanged", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, { from: "testnet" }));
    const pubnet = await startFake((_req, res) => json(res, 200, { from: "pubnet" }));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });

    const answer = await send(router, "GET", "/Discovery/Resources/?network=stellar%3Apubnet");

    expect(parse(answer)).toEqual({ from: "pubnet" });
    expect(pubnet.seen.map((s) => s.url)).toEqual([
      "/Discovery/Resources/?network=stellar%3Apubnet",
    ]);
  });

  for (const path of ["/health/", "/Health", "/supported/", "/Supported"]) {
    it(`${path} gets the router's own answer`, async () => {
      const testnet = await startFake((_req, res) => json(res, 200, { ready: true, kinds: [] }));
      const router = await startRouter({ [TESTNET]: testnet.url });

      expect((await send(router, "GET", path)).status).toBe(200);
    });
  }

  it("two slashes at the end are an unknown path, as on a facilitator", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, { from: "testnet" }));
    const router = await startRouter({ [TESTNET]: testnet.url });

    expect((await send(router, "POST", "/settle//", paymentBody(TESTNET))).status).toBe(404);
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

// The table of networks is looked up by its own keys only: a name every JavaScript object
// inherits is still a network the router doesn't serve.
describe("a network named like a property every object has", () => {
  for (const name of ["__proto__", "constructor", "toString"]) {
    it(`gets the router's own invalid_network for "${name}" on /verify and /settle`, async () => {
      const testnet = await startFake((_req, res) => json(res, 200, { from: "testnet" }));
      const pubnet = await startFake((_req, res) => json(res, 200, { from: "pubnet" }));
      const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: pubnet.url });

      const verify = await send(router, "POST", "/verify", paymentBody(name), {
        "content-type": "application/json",
      });
      const settle = await send(router, "POST", "/settle", paymentBody(name), {
        "content-type": "application/json",
      });

      expect(verify.status).toBe(200);
      expect(parse(verify)).toMatchObject({ isValid: false, invalidReason: "invalid_network" });
      expect(settle.status).toBe(200);
      expect(parse(settle)).toMatchObject({
        success: false,
        errorReason: "invalid_network",
        transaction: "",
        network: name,
      });
      expect(testnet.seen).toHaveLength(0);
      expect(pubnet.seen).toHaveLength(0);
    });
  }
});

// The router stops as a facilitator does: a settlement already sent to the chain finishes and
// its answer reaches the client; a new settlement is turned away with a time to come back.
describe("stopping", () => {
  // A facilitator that answers /settle after 300 ms and everything else at once.
  async function startSlowSettle() {
    let arrived!: () => void;
    const settleArrived = new Promise<void>((resolve) => (arrived = resolve));
    let settleAnsweredAt = 0;
    const fake = await startFake((req, res) => {
      if (req.url !== "/settle") return json(res, 200, { ready: true, isValid: true });
      arrived();
      setTimeout(() => {
        settleAnsweredAt = Date.now();
        json(res, 200, { success: true });
      }, 300);
    });
    return { fake, settleArrived, settleAnsweredAt: () => settleAnsweredAt };
  }

  async function startStoppableRouter(networks: Record<string, string>) {
    const { createRouter } = await import("../src/router.js");
    const router: { server: http.Server; stop: () => Promise<void> } = createRouter({
      networks,
      defaultNetwork: TESTNET,
      openapi: OPENAPI,
    });
    const url = await listen(router.server);
    return { url, stop: router.stop };
  }

  it("answers a new /settle itself with 503 shutting_down and Retry-After: 5, kept-alive or new connection", async () => {
    const { fake, settleArrived } = await startSlowSettle();
    const router = await startStoppableRouter({ [TESTNET]: fake.url });
    const keptAlive = new http.Agent({ keepAlive: true, maxSockets: 1 });
    await send(router.url, "GET", "/health", undefined, {}, keptAlive);

    // A settlement in flight keeps the router in its stopping state.
    const inFlight = send(router.url, "POST", "/settle", paymentBody(TESTNET), {
      "content-type": "application/json",
    });
    await settleArrived;
    const stopped = router.stop();

    const onKeptAlive = await send(
      router.url,
      "POST",
      "/settle",
      paymentBody(TESTNET),
      { "content-type": "application/json" },
      keptAlive,
    );
    const onNew = await send(router.url, "POST", "/settle", paymentBody(TESTNET), {
      "content-type": "application/json",
    });
    const onSlash = await send(router.url, "POST", "/Settle/", paymentBody(TESTNET), {
      "content-type": "application/json",
    });

    for (const answer of [onKeptAlive, onNew, onSlash]) {
      expect(answer.status).toBe(503);
      expect(answer.headers["retry-after"]).toBe("5");
      expect(parse(answer)).toEqual({ error: "shutting_down" });
    }
    expect(fake.seen.filter((s) => s.url === "/settle")).toHaveLength(1);
    await inFlight;
    await stopped;
    keptAlive.destroy();
  });

  it("lets a /settle in flight when stop() was called finish, and the client gets the facilitator's answer", async () => {
    const { fake, settleArrived } = await startSlowSettle();
    const router = await startStoppableRouter({ [TESTNET]: fake.url });

    const inFlight = send(router.url, "POST", "/settle", paymentBody(TESTNET), {
      "content-type": "application/json",
    });
    await settleArrived;
    const stopped = router.stop();
    const answer = await inFlight;

    expect(answer.status).toBe(200);
    expect(parse(answer)).toEqual({ success: true });
    await stopped;
  });

  it("still serves /verify and /health while a /settle is in flight", async () => {
    const { fake, settleArrived } = await startSlowSettle();
    const router = await startStoppableRouter({ [TESTNET]: fake.url });

    const inFlight = send(router.url, "POST", "/settle", paymentBody(TESTNET), {
      "content-type": "application/json",
    });
    await settleArrived;
    const stopped = router.stop();

    const verify = await send(router.url, "POST", "/verify", paymentBody(TESTNET), {
      "content-type": "application/json",
    });
    const health = await send(router.url, "GET", "/health");

    expect(verify.status).toBe(200);
    expect(parse(verify)).toMatchObject({ isValid: true });
    expect(health.status).toBe(200);
    expect(fake.seen.map((s) => s.url)).toContain("/verify");
    expect((await inFlight).status).toBe(200);
    await stopped;
  });

  it("resolves stop() only after the in-flight /settle is answered, then refuses connections and closes the kept-alive one", async () => {
    const { fake, settleArrived, settleAnsweredAt } = await startSlowSettle();
    const router = await startStoppableRouter({ [TESTNET]: fake.url });
    const keptAlive = new http.Agent({ keepAlive: true, maxSockets: 1 });
    await send(router.url, "GET", "/health", undefined, {}, keptAlive);
    const socket = Object.values(keptAlive.freeSockets)[0]![0]!;
    const socketClosed = new Promise<void>((resolve) => socket.once("close", () => resolve()));

    const inFlight = send(router.url, "POST", "/settle", paymentBody(TESTNET), {
      "content-type": "application/json",
    });
    await settleArrived;
    let stopResolvedAt = 0;
    const stopped = router.stop().then(() => (stopResolvedAt = Date.now()));

    await sleep(150);
    expect(stopResolvedAt).toBe(0);
    await stopped;
    expect(settleAnsweredAt()).toBeGreaterThan(0);
    expect(stopResolvedAt).toBeGreaterThanOrEqual(settleAnsweredAt());
    expect((await inFlight).status).toBe(200);

    await expect(send(router.url, "GET", "/health")).rejects.toMatchObject({
      code: "ECONNREFUSED",
    });
    const closed = await Promise.race([socketClosed.then(() => "closed"), sleep(1000)]);
    expect(closed).toBe("closed");
    keptAlive.destroy();
  });

  it("resolves stop() promptly with nothing in flight, though a client holds an idle keep-alive connection", async () => {
    const { fake } = await startSlowSettle();
    const router = await startStoppableRouter({ [TESTNET]: fake.url });
    const keptAlive = new http.Agent({ keepAlive: true, maxSockets: 1 });
    await send(router.url, "GET", "/health", undefined, {}, keptAlive);

    const started = Date.now();
    const result = await Promise.race([router.stop().then(() => "stopped"), sleep(1000)]);

    expect(result).toBe("stopped");
    expect(Date.now() - started).toBeLessThan(1000);
    keptAlive.destroy();
  });

  // A stop waits for the settles a facilitator may hold. A client that stalls in the middle of
  // sending a /settle holds none: the router closes at once, and that client only has the grace
  // every open request has.
  it("closes without waiting for a /settle whose body never finishes arriving", async () => {
    const { fake } = await startSlowSettle();
    const router = await startStoppableRouter({ [TESTNET]: fake.url });
    const stalled = http.request(`${router.url}/settle`, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": "100" },
    });
    stalled.on("error", () => {});
    stalled.write("{");
    await sleep(50);

    const stopped = router.stop();
    await sleep(100);

    // The server no longer listens: the stop is past its wait for settles.
    await expect(send(router.url, "GET", "/health")).rejects.toMatchObject({
      code: "ECONNREFUSED",
    });
    // Once the stalled client lets go, nothing is left open.
    stalled.destroy();
    const result = await Promise.race([stopped.then(() => "stopped"), sleep(1000)]);
    expect(result).toBe("stopped");
    expect(fake.seen).toHaveLength(0);
  });
});

// The default network answers /discovery/* and tops /health; a table without it is a
// configuration mistake the router must refuse before it serves anything.
describe("a table of networks without the default network", () => {
  for (const name of [PUBNET, "constructor"]) {
    it(`is refused at start when the default network is "${name}", naming it`, async () => {
      const testnet = await startFake((_req, res) => json(res, 200, {}));
      const { createRouter } = await import("../src/router.js");

      expect(() =>
        createRouter({
          networks: { [TESTNET]: testnet.url },
          defaultNetwork: name,
          openapi: OPENAPI,
        }),
      ).toThrow(name);
    });
  }
});

// The router's log lines have the same shape as the facilitators' and the portal's, so one
// query reads all of them: one JSON object per line on stdout.
describe("log lines", () => {
  type Line = Record<string, unknown>;
  let stdout: MockInstance;
  let stderr: MockInstance;
  let consoleError: MockInstance;

  beforeEach(() => {
    stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Every JSON object the router wrote to stdout, one per line.
  function writtenLines(): Line[] {
    const lines: Line[] = [];
    for (const [chunk] of stdout.mock.calls) {
      for (const text of String(chunk).split("\n")) {
        try {
          const value: unknown = JSON.parse(text);
          if (value && typeof value === "object" && !Array.isArray(value))
            lines.push(value as Line);
        } catch {
          // Not a log line of the router.
        }
      }
    }
    return lines;
  }

  const withEvent = (event: string) => writtenLines().filter((line) => line.event === event);

  it("logs forward_failed as an error with the payment's network, and nothing on stderr", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, {}));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: DEAD_URL });

    await send(router, "POST", "/settle", paymentBody(PUBNET), {
      "content-type": "application/json",
    });

    const lines = withEvent("forward_failed");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: "error", network: PUBNET });
    expect(typeof lines[0]!.error).toBe("string");
    expect(lines[0]!.error).not.toBe("");
    expect(stderr).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("logs health_unavailable as a warning with the network and the cause /health hides", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, { ready: true }));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: DEAD_URL });

    await send(router, "GET", "/health");

    const lines = withEvent("health_unavailable");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: "warn", network: PUBNET });
    expect(typeof lines[0]!.error).toBe("string");
    expect(lines[0]!.error).not.toBe("");
    // A facilitator that is down fails the ask with "fetch failed": the line must say why.
    expect(lines[0]!.error).toContain("ECONNREFUSED");
  });

  it("logs supported_unavailable as a warning with the network and its cause", async () => {
    const testnet = await startFake((_req, res) =>
      json(res, 200, { kinds: [], extensions: [], signers: {} }),
    );
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: DEAD_URL });

    await send(router, "GET", "/supported");

    const lines = withEvent("supported_unavailable");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: "warn", network: PUBNET });
    expect(typeof lines[0]!.error).toBe("string");
    expect(lines[0]!.error).not.toBe("");
  });

  it("gives every line a time that parses as a date, a level and an event", async () => {
    const testnet = await startFake((_req, res) => json(res, 200, { ready: true }));
    const router = await startRouter({ [TESTNET]: testnet.url, [PUBNET]: DEAD_URL });

    await send(router, "POST", "/settle", paymentBody(PUBNET), {
      "content-type": "application/json",
    });
    await send(router, "GET", "/health");
    await send(router, "GET", "/supported");

    const lines = writtenLines();
    expect(lines.length).toBeGreaterThanOrEqual(3);
    for (const line of lines) {
      expect(typeof line.time).toBe("string");
      expect(Number.isNaN(Date.parse(line.time as string))).toBe(false);
      expect(["info", "warn", "error"]).toContain(line.level);
      expect(typeof line.event).toBe("string");
    }
  });
});

describe("11. /openapi.json", () => {
  it("answers the document as it is, readable from any origin, while no network answers", async () => {
    const base = await startRouter({ [TESTNET]: DEAD_URL, [PUBNET]: DEAD_URL });
    const answer = await send(base, "GET", "/openapi.json");
    expect(answer.status).toBe(200);
    expect(answer.headers["content-type"]).toBe("application/json");
    expect(answer.headers["access-control-allow-origin"]).toBe("*");
    expect(answer.body).toEqual(OPENAPI);
    // Only this path: the routes that carry payments stay same-origin.
    const other = await send(base, "GET", "/health");
    expect(other.headers["access-control-allow-origin"]).toBeUndefined();
  });
});
