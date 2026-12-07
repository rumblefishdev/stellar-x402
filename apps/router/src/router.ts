import http from "node:http";
import { Readable } from "node:stream";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";
import { createProxyServer } from "httpxy";

/**
 * The router (ADR 0016): one address for every network's facilitator. It sends `/verify` and
 * `/settle` to the facilitator of the network their payment requirements name, and `/discovery/*`
 * to the network the query names, or the default one. `/health` and `/supported` answer for every
 * network at once. It holds no key, settles nothing and never retries: a payment reaches at most
 * one facilitator, once.
 */
export interface RouterOptions {
  /** Each network's facilitator, by its CAIP-2 id: "stellar:testnet" → "http://host:4021". */
  networks: Record<string, string>;
  /** The network `/discovery/*` without a `network` uses, and whose `/health` sets the status. */
  defaultNetwork: string;
}

/**
 * Above the longest settle budget a facilitator accepts (`SETTLE_BUDGET_MS`, at most 80 s). The
 * budget starts once the facilitator has admitted the request, so a settle that waited long before
 * it can still be cut: the seller then gets a 502, and a repeat is answered from its record.
 */
const FORWARD_TIMEOUT_MS = 85_000;
/** The facilitator's own healthcheck waits 5 s for `/health`; the router asks the same way. */
const ASK_TIMEOUT_MS = 5_000;
/**
 * Above `cloudflared`'s 90 s idle keep-alive, as the facilitator's server is (ADR 0011): a
 * connection the router closed while the tunnel reuses it would reach a seller as a 502.
 */
const KEEP_ALIVE_TIMEOUT_MS = 125_000;
/**
 * Below the facilitator's own 125 s idle timeout, so the router drops an idle connection to it
 * first and never sends a payment on one the facilitator is closing, which would end in a 502.
 */
const UPSTREAM_IDLE_MS = 60_000;
/** The facilitator's own `Retry-After` when it can't answer yet (`rpc_unavailable`). */
const RETRY_AFTER_S = 5;
/**
 * The facilitator's body limit (`BODY_LIMIT_BYTES`), here on the decompressed body: a small
 * compressed body can expand a thousand times, and the facilitator refuses anything larger anyway.
 */
const MAX_DECODED_BYTES = 65_536;

export function createRouter({ networks, defaultNetwork }: RouterOptions): http.Server {
  const proxy = createProxyServer({
    proxyTimeout: FORWARD_TIMEOUT_MS,
    agent: new http.Agent({ keepAlive: true, timeout: UPSTREAM_IDLE_MS }),
  });
  // Each network's last `/supported` answer, so a facilitator that is down still lists its kinds.
  const supported = new Map<string, Supported>();

  proxy.on("error", (error, _req, res) => {
    log("forward_failed", { error: error.message });
    if (res instanceof http.ServerResponse && !res.headersSent)
      sendJson(res, 502, { error: "facilitator_unavailable" });
    else if (res instanceof http.ServerResponse) res.destroy();
  });

  const forward = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    target: string,
    body?: Buffer,
  ) => proxy.web(req, res, { target, ...(body && { buffer: Readable.from([body]) }) });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://router");
      if (url.pathname === "/verify" || url.pathname === "/settle") {
        const body = await readBody(req);
        const network = paymentNetwork(body, req.headers["content-encoding"]);
        if (network === undefined)
          return sendJson(res, 400, {
            error: "invalid_request",
            detail: "no paymentRequirements.network",
          });
        const target = networks[network];
        // A network no facilitator serves gets the answer a facilitator gives it, from the router.
        if (target === undefined) return sendJson(res, 200, unserved(url.pathname, network));
        return await forward(req, res, target, body);
      }
      if (url.pathname.startsWith("/discovery/")) {
        const network = url.searchParams.get("network") ?? defaultNetwork;
        return await forward(req, res, networks[network] ?? networks[defaultNetwork]!);
      }
      if (url.pathname === "/health") return await health(res);
      if (url.pathname === "/supported") return await mergedSupported(res);
      return sendJson(res, 404, { error: "not_found" });
    } catch (error) {
      log("router_error", { url: req.url, error: String(error) });
      if (!res.headersSent) sendJson(res, 500, { error: "internal_error" });
    }
  });
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = KEEP_ALIVE_TIMEOUT_MS + 5_000;

  async function health(res: http.ServerResponse): Promise<void> {
    const answers = await Promise.all(
      Object.entries(networks).map(async ([network, base]) => {
        const answer = await ask(`${base}/health`).catch((error: unknown) => ({
          ready: false,
          error: String(error),
        }));
        return [network, answer] as const;
      }),
    );
    const networksBody = Object.fromEntries(answers);
    const own = networksBody[defaultNetwork] as Record<string, unknown> | undefined;
    // The default network's own fields on top, as one facilitator answers: the uptime probe reads
    // `ready` and the conformance gate `commit` there. Every network's answer under `networks`.
    const body = { ...own, network: defaultNetwork, networks: networksBody };
    sendJson(res, own?.ready === true ? 200 : 503, body);
  }

  async function mergedSupported(res: http.ServerResponse): Promise<void> {
    await Promise.all(
      Object.entries(networks).map(async ([network, base]) => {
        try {
          supported.set(network, (await ask(`${base}/supported`)) as Supported);
        } catch (error) {
          log("supported_unavailable", { network, error: String(error) });
        }
      }),
    );
    const kinds: unknown[] = [];
    const extensions = new Set<string>();
    const signers: Record<string, string[]> = {};
    for (const [network, answer] of supported) {
      kinds.push(...(answer.kinds ?? []));
      for (const extension of answer.extensions ?? []) extensions.add(extension);
      // Each network's own fee account under its own id, not the facilitator's `stellar:*`.
      signers[network] = Object.values(answer.signers ?? {}).flat();
    }
    if (supported.size === 0) {
      // No facilitator has answered yet: a seller's client retries an error, but keeps an empty
      // list as the truth until it restarts.
      res.setHeader("Retry-After", `${RETRY_AFTER_S}`);
      return sendJson(res, 503, { error: "facilitators_unavailable" });
    }
    sendJson(res, 200, { kinds, extensions: [...extensions], signers });
  }

  return server;
}

/** A facilitator's refusal of a network it doesn't serve (`invalid_network`), per route. */
function unserved(path: string, network: string) {
  const message = `this facilitator doesn't serve ${network}`;
  return path === "/verify"
    ? { isValid: false, invalidReason: "invalid_network", invalidMessage: message }
    : {
        success: false,
        errorReason: "invalid_network",
        errorMessage: message,
        transaction: "",
        network,
      };
}

interface Supported {
  kinds?: unknown[];
  extensions?: string[];
  signers?: Record<string, string[]>;
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** The network the payment requirements name, read as the facilitator reads the body. */
function paymentNetwork(body: Buffer, encoding: string | undefined): string | undefined {
  try {
    const text = decode(body, encoding).toString("utf8");
    const network = (JSON.parse(text) as { paymentRequirements?: { network?: unknown } })
      ?.paymentRequirements?.network;
    return typeof network === "string" ? network : undefined;
  } catch {
    // Not JSON, or not in the encoding it names: the caller answers 400.
    return undefined;
  }
}

function decode(body: Buffer, encoding: string | undefined): Buffer {
  switch (encoding?.trim().toLowerCase()) {
    case undefined:
    case "":
    case "identity":
      return body;
    case "gzip":
      return gunzipSync(body, { maxOutputLength: MAX_DECODED_BYTES });
    case "deflate":
      return inflateSync(body, { maxOutputLength: MAX_DECODED_BYTES });
    case "br":
      return brotliDecompressSync(body, { maxOutputLength: MAX_DECODED_BYTES });
    default:
      throw new Error(`content-encoding ${encoding} not supported`);
  }
}

async function ask(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(ASK_TIMEOUT_MS) });
  if (!response.ok && response.status !== 503)
    throw new Error(`${url} answered ${response.status}`);
  return response.json();
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function log(event: string, fields: Record<string, unknown>): void {
  process.stderr.write(`${JSON.stringify({ time: new Date().toISOString(), event, ...fields })}\n`);
}
