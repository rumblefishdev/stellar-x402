import http from "node:http";
import { Readable } from "node:stream";
import { createProxyServer } from "httpxy";

/**
 * The router (ADR 0016): one address for every network's facilitator. It sends `/verify` and
 * `/settle` to the facilitator of the network their payment requirements name, and `/discovery/*`
 * to the network the query names, or the default one. `/links/challenge` and `/links/proof` go to
 * the network their body's `network` names (task 0015 slice 5). `/health` and `/supported` answer for every
 * network at once. It holds no key, settles nothing and never retries: a payment
 * reaches at most one facilitator, once. A payment it can't read a network from goes to the default network's
 * facilitator, which answers it as it answers any malformed request.
 */
export interface RouterOptions {
  /** Each network's facilitator, by its CAIP-2 id: "stellar:testnet" → "http://host:4021". */
  networks: Record<string, string>;
  /** The network `/discovery/*` without a `network` uses, and whose `/health` sets the status. */
  defaultNetwork: string;
  /** The OpenAPI document of this address, answered at `/openapi.json` as it is. */
  openapi: Buffer;
}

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
/** The facilitator's own `Retry-After`, when it can't answer yet and when it is stopping. */
const RETRY_AFTER_S = 5;
/**
 * The facilitator's body limit (`BODY_LIMIT_BYTES`). The router holds a payment's body in memory
 * to read its network, so without the limit one request of 100 MB took over 500 MB of it.
 */
const MAX_BODY_BYTES = 65_536;
/**
 * How long requests still open may take once the settles are done, before a stop cuts their
 * connections: the facilitator's own grace (`SHUTDOWN_GRACE_MS`).
 */
const STOP_GRACE_MS = 15_000;

export interface Router {
  server: http.Server;
  /**
   * The stop, as a facilitator stops (ADR 0011): from here a new `/settle` gets 503
   * `shutting_down`, the settles in flight get their answers, and then the server closes.
   */
  stop(): Promise<void>;
  /**
   * Asks every network what it supports and keeps each answer. Also called at the start, so a
   * network that goes down before any seller asked is known too.
   */
  readSupported(): Promise<void>;
}

export function createRouter({ networks, defaultNetwork, openapi }: RouterOptions): Router {
  // The table's own entries only: a network named `constructor` is one the router doesn't serve.
  const served = (network: string) => Object.hasOwn(networks, network);
  // Without it a `/discovery` request and a payment the router can't read would get no answer.
  if (!served(defaultNetwork))
    throw new Error(`the default network ${defaultNetwork} has no facilitator in the table`);
  // No time limit of its own on a facilitator's answer: each facilitator ends a settle within its
  // own budget (ADR 0011).
  const proxy = createProxyServer({
    agent: new http.Agent({ keepAlive: true, timeout: UPSTREAM_IDLE_MS }),
  });
  // With no `error` listener the library rejects, so a failed forward is answered here, where
  // its network is known.
  const forward = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    network: string,
    body?: Buffer,
  ) => {
    try {
      await proxy.web(req, res, {
        target: networks[network]!,
        ...(body && { buffer: Readable.from([body]) }),
      });
    } catch (error) {
      log("error", "forward_failed", { network, error: withCause(error) });
      if (!res.headersSent) sendJson(res, 502, { error: "facilitator_unavailable" });
      else res.destroy();
    }
  };

  let stopping = false;
  let settlesInFlight = 0;
  let settlesDone = () => {};

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://router");
      // A facilitator matches a path in any letter case and with one slash at its end; so does the
      // router, or a caller that writes `/settle/` would lose its payment here.
      const path = url.pathname.toLowerCase().replace(/(.)\/$/, "$1");
      if (path === "/verify" || path === "/settle") {
        const settle = path === "/settle";
        if (settle && stopping) return shuttingDown(res);
        const body = await readBody(req);
        if (body === undefined) return sendJson(res, 413, { error: "payload_too_large" });
        if (settle) {
          // A stop waits for the settles a facilitator may hold, not for a body still on its way:
          // one that arrives whole only after the stop began is refused as a new one.
          if (stopping) return shuttingDown(res);
          settlesInFlight += 1;
          res.once("close", () => {
            settlesInFlight -= 1;
            if (settlesInFlight === 0) settlesDone();
          });
        }
        const network = paymentNetwork(body);
        // Not JSON, compressed, or naming no network: the default network's facilitator answers
        // it, as it answers any malformed request.
        if (network === undefined) return await forward(req, res, defaultNetwork, body);
        // A network no facilitator serves gets the router's own refusal, shaped as a facilitator's.
        if (!served(network)) return sendJson(res, 200, unserved(path, network));
        return await forward(req, res, network, body);
      }
      if (path === "/links/challenge" || path === "/links/proof") {
        const body = await readBody(req);
        if (body === undefined) return sendJson(res, 413, { error: "payload_too_large" });
        // A seller's links live in each network's own database (ADR 0018 decision 2). A body
        // naming no network goes to the default network's facilitator, which refuses it.
        const network = linkNetwork(body);
        if (network === undefined) return await forward(req, res, defaultNetwork, body);
        if (!served(network)) return sendJson(res, 400, { error: "invalid_network" });
        return await forward(req, res, network, body);
      }
      if (path.startsWith("/discovery/")) {
        const network = url.searchParams.get("network") ?? defaultNetwork;
        return await forward(req, res, served(network) ? network : defaultNetwork);
      }
      if (path === "/health") return await health(res);
      if (path === "/supported") return await mergedSupported(res);
      if (path === "/openapi.json") {
        // The API hub's reference page reads it from another origin, so any origin may.
        res.writeHead(200, {
          "content-type": "application/json",
          "access-control-allow-origin": "*",
        });
        return res.end(openapi);
      }
      return sendJson(res, 404, { error: "not_found" });
    } catch (error) {
      log("error", "router_error", { url: req.url, error: withCause(error) });
      if (!res.headersSent) sendJson(res, 500, { error: "internal_error" });
    }
  });
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = KEEP_ALIVE_TIMEOUT_MS + 1_000;

  async function health(res: http.ServerResponse): Promise<void> {
    const answers = await Promise.all(
      Object.entries(networks).map(async ([network, base]) => {
        try {
          return [network, await ask(`${base}/health`)] as const;
        } catch (error) {
          // The cause names the facilitator's address on the server's network: the log keeps it.
          log("warn", "health_unavailable", { network, error: withCause(error) });
          return [network, { ready: false, error: "unreachable" }] as const;
        }
      }),
    );
    const networksBody = Object.fromEntries(answers);
    const own = networksBody[defaultNetwork] as Record<string, unknown> | undefined;
    // The default network's own fields on top, as one facilitator answers. Every network's answer
    // under `networks`, where the uptime probes read `ready` and the conformance gate testnet's
    // `commit`.
    const body = { ...own, network: defaultNetwork, networks: networksBody };
    sendJson(res, own?.ready === true ? 200 : 503, body);
  }

  // Each network's last answer to `/supported`. What a network settles doesn't change while it is
  // down, and a seller on the other network needs the list to start.
  const lastSupported = new Map<string, Supported>();

  async function readSupported(): Promise<void> {
    await Promise.all(
      Object.entries(networks).map(async ([network, base]) => {
        try {
          lastSupported.set(network, (await ask(`${base}/supported`)) as Supported);
        } catch (error) {
          log("warn", "supported_unavailable", { network, error: withCause(error) });
        }
      }),
    );
  }

  async function mergedSupported(res: http.ServerResponse): Promise<void> {
    await readSupported();
    if (lastSupported.size < Object.keys(networks).length) {
      // A network that has not answered since the router started. A seller's server asks once, at
      // its start: a list short of one network would stand there as the truth, an error is asked
      // again.
      res.setHeader("Retry-After", `${RETRY_AFTER_S}`);
      return sendJson(res, 503, { error: "facilitator_unavailable" });
    }
    const kinds: unknown[] = [];
    const extensions = new Set<string>();
    const signers: Record<string, string[]> = {};
    for (const [network, answer] of lastSupported) {
      kinds.push(...(answer.kinds ?? []));
      for (const extension of answer.extensions ?? []) extensions.add(extension);
      // Each network's own fee account under its own id, not the facilitator's `stellar:*`.
      signers[network] = Object.values(answer.signers ?? {}).flat();
    }
    sendJson(res, 200, { kinds, extensions: [...extensions], signers });
  }

  async function stop(): Promise<void> {
    stopping = true;
    if (settlesInFlight > 0) await new Promise<void>((resolve) => (settlesDone = resolve));
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    const cut = setTimeout(() => server.closeAllConnections(), STOP_GRACE_MS);
    await closed;
    clearTimeout(cut);
  }

  return { server, stop, readSupported };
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

/**
 * The body, or undefined when it is past the limit. The rest of a body past the limit is read and
 * dropped, not kept, so the 413 goes out after the client has finished sending and reaches it.
 */
function readBody(req: http.IncomingMessage): Promise<Buffer | undefined> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    req.on("end", () => resolve(size <= MAX_BODY_BYTES ? Buffer.concat(chunks) : undefined));
    req.on("error", reject);
  });
}

/** The network the payment requirements name, when the body's own bytes are JSON that names one. */
function paymentNetwork(body: Buffer): string | undefined {
  try {
    const network = (
      JSON.parse(body.toString("utf8")) as { paymentRequirements?: { network?: unknown } }
    )?.paymentRequirements?.network;
    return typeof network === "string" ? network : undefined;
  } catch {
    // Not JSON as sent: a compressed body is one of these.
    return undefined;
  }
}

/** The network a link request's body names, when its bytes are JSON that names one. */
function linkNetwork(body: Buffer): string | undefined {
  try {
    const network = (JSON.parse(body.toString("utf8")) as { network?: unknown })?.network;
    return typeof network === "string" ? network : undefined;
  } catch {
    return undefined;
  }
}

async function ask(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(ASK_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response.json();
}

function shuttingDown(res: http.ServerResponse): void {
  res.setHeader("Retry-After", `${RETRY_AFTER_S}`);
  sendJson(res, 503, { error: "shutting_down" });
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** An error with its cause: a failed `fetch` says only "fetch failed", and its cause says why. */
function withCause(error: unknown): string {
  const cause = error instanceof Error ? error.cause : undefined;
  return cause === undefined ? String(error) : `${String(error)}: ${String(cause)}`;
}

/** One JSON line on stdout, in the facilitator's and the portal's shape. */
export function log(
  level: "info" | "warn" | "error",
  event: string,
  fields: Record<string, unknown>,
): void {
  const line = { ...fields, time: new Date().toISOString(), level, event };
  process.stdout.write(`${JSON.stringify(line)}\n`);
}
