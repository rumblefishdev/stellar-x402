import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type Server } from "node:http";
import {
  createServer as createNetServer,
  type AddressInfo,
  type Server as NetServer,
} from "node:net";
import { networkInterfaces } from "node:os";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

// The proxy is started the way the x402 e2e suite starts it: `bash run.sh` in its folder, PORT set.
const folder = fileURLToPath(new URL("../external-proxy", import.meta.url));

interface Seen {
  method?: string;
  url?: string;
  contentType?: string;
  authorization?: string;
  body: string;
}

/** A facilitator stand-in that records each request and answers what `answer` says. */
let seen: Seen[] = [];
interface Answer {
  status: number;
  contentType: string;
  body: string | Buffer;
  headers?: Record<string, string>;
}
const valid: Answer = { status: 200, contentType: "application/json", body: '{"isValid":true}' };
let answer = valid;
let facilitator: Server;
let facilitatorUrl: string;

beforeAll(async () => {
  facilitator = createServer(async (req, res) => {
    const body = await text(req);
    const { "content-type": contentType, authorization } = req.headers;
    seen.push({ method: req.method, url: req.url, contentType, authorization, body });
    res.writeHead(answer.status, {
      ...(answer.contentType && { "content-type": answer.contentType }),
      ...answer.headers,
    });
    res.end(answer.body);
  });
  await new Promise<void>((resolve) => facilitator.listen(0, "127.0.0.1", resolve));
  facilitatorUrl = `http://127.0.0.1:${(facilitator.address() as AddressInfo).port}`;
});

afterAll(() => facilitator.close());

/**
 * A facilitator that accepts each connection and drops it at once, so every call to it fails the
 * way an unreachable one does. It holds its port for the whole run: a port probed free and closed
 * could be taken by another test's server in between, which would then answer.
 */
let dropping: NetServer;
let droppingUrl: string;

beforeAll(async () => {
  dropping = createNetServer((socket) => socket.destroy());
  await new Promise<void>((resolve) => dropping.listen(0, "127.0.0.1", resolve));
  droppingUrl = `http://127.0.0.1:${(dropping.address() as AddressInfo).port}`;
});

afterAll(() => dropping.close());

const started: ChildProcess[] = [];

afterEach(() => {
  for (const child of started.splice(0)) if (child.exitCode === null) child.kill("SIGKILL");
  seen = [];
  answer = valid;
});

/**
 * Starts the proxy on a port the system picks and resolves, with that port, once it printed the
 * line the suite waits for.
 */
async function startProxy(target = facilitatorUrl, apiKey = "") {
  const child = spawn("bash", ["run.sh"], {
    cwd: folder,
    env: { ...process.env, PORT: "0", GATE_FACILITATOR_URL: target, GATE_API_KEY: apiKey },
  });
  started.push(child);
  let stdout = "";
  let stderr = "";
  child.stderr!.on("data", (chunk) => (stderr += chunk));
  const port = await new Promise<string>((resolve, reject) => {
    child.stdout!.on("data", (chunk) => {
      stdout += chunk;
      // The comma after the number: stdout can arrive cut mid-number.
      const listening = /Facilitator listening on port (\d+),/.exec(stdout);
      if (listening) resolve(listening[1]!);
    });
    child.on("exit", (code) => reject(new Error(`proxy exited with ${code}: ${stderr}`)));
  });
  return { child, url: `http://localhost:${port}` };
}

function exited(child: ChildProcess) {
  return new Promise<{ code: number | null; signal: string | null }>((resolve) =>
    child.on("exit", (code, signal) => resolve({ code, signal })),
  );
}

describe("external proxy", () => {
  it("sends GATE_API_KEY with the payment calls only", async () => {
    const proxy = await startProxy(facilitatorUrl, "x402_test");
    for (const path of ["/verify", "/settle"]) {
      await fetch(`${proxy.url}${path}`, { method: "POST", body: "{}" });
    }
    await fetch(`${proxy.url}/supported`);
    expect(seen.map(({ url, authorization }) => [url, authorization])).toEqual([
      ["/verify", "Bearer x402_test"],
      ["/settle", "Bearer x402_test"],
      ["/supported", undefined],
    ]);
  });

  // An address of this machine other than loopback, as another host on the network would use.
  const lanAddress = Object.values(networkInterfaces())
    .flat()
    .find((address) => address && !address.internal && address.family === "IPv4")?.address;

  it.skipIf(!lanAddress)("is not reachable from the network, only from this machine", async () => {
    const proxy = await startProxy();
    const port = new URL(proxy.url).port;
    await expect(fetch(`http://${lanAddress}:${port}/health`)).rejects.toThrow();
    expect((await fetch(`${proxy.url}/health`)).status).toBe(200);
  });

  it("answers /health itself with a JSON body", async () => {
    const proxy = await startProxy();
    const res = await fetch(`${proxy.url}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
    expect(seen).toEqual([]);
  });

  it("forwards /verify with its body and returns the facilitator's answer", async () => {
    const proxy = await startProxy();
    const body = JSON.stringify({ x402Version: 2, paymentPayload: {}, paymentRequirements: {} });
    const res = await fetch(`${proxy.url}/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"isValid":true}');
    expect(seen).toEqual([
      { method: "POST", url: "/verify", contentType: "application/json", body },
    ]);
  });

  it("passes a facilitator error through unchanged", async () => {
    answer = { status: 500, contentType: "application/json", body: '{"error":"internal_error"}' };
    const proxy = await startProxy();
    const res = await fetch(`${proxy.url}/settle`, { method: "POST", body: "{}" });
    expect(res.status).toBe(500);
    expect(await res.text()).toBe('{"error":"internal_error"}');
    expect(seen.map((request) => `${request.method} ${request.url}`)).toEqual(["POST /settle"]);
  });

  it("passes a non-JSON answer through with its content type, like a load balancer's error page", async () => {
    answer = { status: 503, contentType: "text/html", body: "<h1>busy</h1>" };
    const proxy = await startProxy();
    const res = await fetch(`${proxy.url}/supported`);
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toBe("text/html");
    expect(await res.text()).toBe("<h1>busy</h1>");
  });

  it("labels an answer without a content type as nothing", async () => {
    answer = { status: 200, contentType: "", body: "ok" };
    const proxy = await startProxy();
    const res = await fetch(`${proxy.url}/supported`);
    expect(res.headers.get("content-type")).toBeNull();
    expect(await res.text()).toBe("ok");
  });

  it("forwards GET /supported", async () => {
    answer = { status: 200, contentType: "application/json", body: '{"kinds":[]}' };
    const proxy = await startProxy();
    const res = await fetch(`${proxy.url}/supported`);
    expect(await res.text()).toBe('{"kinds":[]}');
    expect(seen.map((request) => `${request.method} ${request.url}`)).toEqual(["GET /supported"]);
  });

  it("passes the facilitator's response headers through", async () => {
    answer = {
      ...valid,
      headers: { "extension-responses": "e30=", "retry-after": "5" },
    };
    const proxy = await startProxy();
    const res = await fetch(`${proxy.url}/settle`, { method: "POST", body: "{}" });
    expect(res.headers.get("extension-responses")).toBe("e30=");
    expect(res.headers.get("retry-after")).toBe("5");
    expect(await res.text()).toBe('{"isValid":true}');
  });

  // fetch has decoded the body by the time the proxy forwards it: the encoding left on would have
  // the suite's client gunzip plain JSON, and the compressed length would cut the body short
  // (0123, P8).
  it("returns a gzip answer decoded, without its content-encoding or its length", async () => {
    const body = gzipSync('{"isValid":true}');
    answer = {
      ...valid,
      body,
      headers: { "content-encoding": "gzip", "content-length": String(body.length) },
    };
    const proxy = await startProxy();
    const res = await fetch(`${proxy.url}/verify`, { method: "POST", body: "{}" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-encoding")).toBeNull();
    expect(res.headers.get("content-length")).not.toBe(String(body.length));
    expect(await res.json()).toEqual({ isValid: true });
  });

  it("forwards nothing else", async () => {
    const proxy = await startProxy();
    for (const [method, path] of [
      ["GET", "/discovery/resources"],
      ["GET", "/verify"],
      ["POST", "/supported"],
      ["GET", "/settle?x=1"],
    ] as const) {
      const res = await fetch(`${proxy.url}${path}`, { method });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    expect(seen).toEqual([]);
  });

  it("answers 502 when the facilitator cannot be reached", async () => {
    const proxy = await startProxy(droppingUrl);
    const res = await fetch(`${proxy.url}/supported`);
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({ error: "facilitator_unreachable" });
  });

  it("exits 0 after answering /close", async () => {
    const proxy = await startProxy();
    const exit = exited(proxy.child);
    const res = await fetch(`${proxy.url}/close`, { method: "POST" });
    expect(res.status).toBe(200);
    expect(await exit).toEqual({ code: 0, signal: null });
  });

  it("stops on SIGTERM to the process the suite started, freeing its port", async () => {
    const proxy = await startProxy();
    const exit = exited(proxy.child);
    proxy.child.kill("SIGTERM");
    await exit;
    await expect(fetch(`${proxy.url}/health`)).rejects.toThrow();
  });

  // The proxy exits before it listens, so the port is never bound. The message pins the proxy's own
  // check: an uncaught error exits 1 too, as `listen(70000)` would with ERR_SOCKET_BAD_PORT.
  it.each([
    ["without a target", { PORT: "0", GATE_FACILITATOR_URL: "" }],
    ["without a port", { PORT: "", GATE_FACILITATOR_URL: "http://127.0.0.1:1" }],
    [
      "with a port that is not a number",
      { PORT: "abc", GATE_FACILITATOR_URL: "http://127.0.0.1:1" },
    ],
    ["with a port past 65535", { PORT: "70000", GATE_FACILITATOR_URL: "http://127.0.0.1:1" }],
  ])("refuses to start %s", async (_, env) => {
    const child = spawn("bash", ["run.sh"], { cwd: folder, env: { ...process.env, ...env } });
    started.push(child);
    // Read to its end: the exit can come before the last of stderr.
    const stderr = text(child.stderr!);
    expect(await exited(child)).toEqual({ code: 1, signal: null });
    expect(await stderr).toContain("GATE_FACILITATOR_URL and PORT (0-65535) must be set");
  });
});
