import { STATUS_CODES } from "node:http";
import { StrKey } from "@stellar/stellar-sdk";
import { PaymentRequirementsV2Schema } from "@x402/core/schemas";
import type { SupportedResponse, VerifyRequest, VerifyResponse } from "@x402/core/types";
import { PaymentPayloadV2Schema } from "@stellar-x402/bazaar";
import { byName } from "@stellar-x402/metrics-catalog";
import { RpcUnavailableError } from "@stellar-x402/signer-pool";
import express, { type ErrorRequestHandler, type Express, type RequestHandler } from "express";
import type { SignerState } from "../adapters/openbao-signer.js";
import type { Config } from "../config.js";
import type { Logger } from "../logger.js";
import type { ProcessMetrics } from "../metrics.js";
import type { Embedder, Stores } from "../ports/index.js";
import type { SettlementHooks } from "../settlement/hooks.js";
import type { LeaseKeeper } from "../settlement/lease.js";
import type { Reconciliation } from "../settlement/reconcile.js";
import { StoreUnavailableError } from "../settlement/refusals.js";
import type { Settle } from "../settlement/settle.js";
import { TRUSTLINE_REASONS } from "../settlement/trustline.js";
import {
  FEE_EXCEEDS_MAXIMUM,
  UpstreamTimeoutError,
  type Verify,
  type VerifyTrace,
} from "../settlement/verify.js";
import type { BalanceReader } from "../spend/balance-floor.js";
import { admit, callerOf, delegatedUpto } from "./admit.js";
import { discoveryResources } from "./discovery.js";
import { EXTENSION_RESPONSES_HEADER, encodeExtensionResponses } from "./extension-responses.js";
import { linkRoutes, type LinkDeps } from "./links.js";
import { rateLimit, rateLimiter, type RateLimit } from "./rate-limit.js";
import { discoverySearch } from "./search.js";

/** What the composition root hands to the HTTP adapter. Lanes add their services here. */
export interface AppDeps {
  config: Config;
  logger: Logger;
  metrics: ProcessMetrics;
  stores: Stores;
  verify: Verify;
  settle: Settle;
  /** The `EXTENSION-RESPONSES` header of a `success` settle answer (AD-8). */
  extensionResponses: SettlementHooks["extensionResponses"];
  /** The `GET /supported` answer, fixed for the life of the process. */
  supported: SupportedResponse;
  /** Settlement reconciliation (0019), started and stopped with the server. */
  reconciliation?: Reconciliation;
  /**
   * The channel lease (0025), started and stopped with the server. While it isn't held,
   * `/settle` answers 503; tests that pass no `lease` settle as if they held it.
   */
  lease?: LeaseKeeper;
  /**
   * The fee account's balance floor (0024), read from before the lease is taken until the
   * server closes. `/settle` refuses below it, and before its first reading.
   */
  floor?: BalanceReader;
  /** Whether the process is shutting down (0025); `start()` sets it. */
  closing?: () => boolean;
  /**
   * The settlement drain (0025): closes the pool, refusing every call that sent nothing, then
   * waits for each submission under way and its record write. Run by `start()`'s `close()`.
   */
  drain?: () => Promise<void>;
  /** The facilitator key's signer as `/health` reports it (0036); tests may leave it out. */
  signerState?: () => SignerState;
  /** The search model (ADR 0014); `/discovery/search` ranks by words alone while it fails. */
  embedder: Embedder;
  /**
   * The receiver authorizers that make an `upto` payment facilitator-delegated, the fee account,
   * when `/settle` settles `upto`: `/settle` then reads such a payment's API key on every network
   * (ADR 0018 decision 6). Unset, no network-less key is read.
   */
  uptoReceiverAuthorizers?: readonly string[];
  /**
   * The account reader of the link routes (task 0015 slice 5): with it, `/links/challenge` and
   * `/links/proof` are served; without it, as in tests that don't link, they are 404s.
   */
  links?: Pick<LinkDeps, "account" | "now" | "nonce">;
}

/** Seconds a client waits before it tries `/settle` again on a process that can't settle now. */
export const NO_LEASE_RETRY_AFTER_S = 5;

/**
 * How long a seller should wait before it sends the same `/verify` again after the RPC gave no
 * answer: one ledger. No measurement of how fast an RPC recovers sets it; it only asks a seller not
 * to retry at once.
 */
export const RPC_UNAVAILABLE_RETRY_AFTER_S = 5;

/**
 * The refusals whose message the `verified` and `settled` logs carry: it names the account and the
 * asset (0078), or the archived entries to restore (0066). Both are bounded.
 */
const LOGGED_MESSAGES: ReadonlySet<string | undefined> = new Set([
  ...TRUSTLINE_REASONS,
  FEE_EXCEEDS_MAXIMUM,
]);

/** The status as a body code, like `not_found`: 413 → `payload_too_large`. */
const code = (status: number) =>
  (STATUS_CODES[status] ?? "error").toLowerCase().replace(/[^a-z]+/g, "_");

/**
 * How deeply a request body may nest. The x402 objects need about 6 levels, but `extensions` is
 * free JSON: upstream's client copies a seller's whole Bazaar declaration into it, JSON Schema
 * included, and each nullable object in an output schema adds 4. The settlement fingerprint's
 * canonical JSON recurses once per level and overflows only at about 20 000.
 */
export const MAX_BODY_DEPTH = 256;

/**
 * A NUL, or a lone UTF-16 surrogate (`\p{Cs}` matches only an unpaired one under the `u` flag).
 * PostgreSQL refuses a NUL in `text` and `jsonb`, and `jsonb` a lone surrogate, so either would
 * fail the settlement's store write with a 500.
 */
const UNSTORABLE_TEXT = /[\0\p{Cs}]/u;

/**
 * Whether `value` nests deeper than `max` arrays and objects, or holds a string or key matching
 * {@link UNSTORABLE_TEXT}; walked without recursion.
 */
function refusedBody(value: unknown, max: number): boolean {
  const stack: [unknown, number][] = [[value, 0]];
  while (stack.length > 0) {
    const [item, depth] = stack.pop()!;
    if (typeof item === "string" && UNSTORABLE_TEXT.test(item)) return true;
    if (item === null || typeof item !== "object") continue;
    if (depth >= max) return true;
    for (const [key, child] of Object.entries(item)) {
      if (UNSTORABLE_TEXT.test(key)) return true;
      stack.push([child, depth + 1]);
    }
  }
  return false;
}

/**
 * An x402 v2 verify or settle request (AD-13), checked with x402's schemas (the payment's through
 * `@stellar-x402/bazaar`, lore 0130). The objects pass on as the client sent them; `undefined`
 * means a 400.
 *
 * The schema takes any non-empty `amount`, and upstream's `BigInt(amount)` throws on anything but
 * an integer, which it reports as `unexpected_verify_error`: no verdict, a 503 that a repeat can't
 * change. So `amount` must be digits.
 * A body nested deeper than {@link MAX_BODY_DEPTH} is a 400 too, before anything recurses on it,
 * and so is a NUL or a lone surrogate anywhere in it.
 */
export function parsePaymentRequest(body: unknown): VerifyRequest | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  if (refusedBody(body, MAX_BODY_DEPTH)) return undefined;
  const { x402Version, paymentPayload, paymentRequirements } = body as Record<string, unknown>;
  const requirements = PaymentRequirementsV2Schema.safeParse(paymentRequirements);
  const valid =
    x402Version === 2 &&
    PaymentPayloadV2Schema.safeParse(paymentPayload).success &&
    requirements.success &&
    /^\d+$/.test(requirements.data.amount);
  return valid ? (body as VerifyRequest) : undefined;
}

/**
 * The routes `http_requests_total` names, from its catalog entry (the only list of them); every
 * other path is `other`. `/discovery` also counts its subpaths.
 */
const COUNTED_ROUTES: ReadonlySet<string> = new Set(
  (byName("http_requests_total")?.values?.route ?? []).filter((r) => r !== "other"),
);

/**
 * The `route` label of a request: a fixed value, never the raw path, so a scan of made-up paths
 * adds no series. Express routes ignore case and a trailing slash, so the label does too. Read
 * from `req.path`, as `req.route` isn't set for a 404 or a request a rate limit refused.
 */
export function routeLabel(path: string): string {
  const p = path.toLowerCase().replace(/(.)\/$/, "$1");
  if (COUNTED_ROUTES.has(p)) return p;
  if (p.startsWith("/discovery/")) return "/discovery";
  if (p.startsWith("/links/")) return "/links";
  return "other";
}

/**
 * Counts every answer as `http_requests_total{route,status}`, once, when its response closes.
 * Mounted first, so it sees the 404s, the 429s, body-parser's 4xx, the lease's 503s and the error
 * handler's 500s. A response that didn't finish is `aborted`: the client left first, or the
 * connection was cut. That includes a route that threw after its headers went out, before its
 * body ended: the error handler can't send a 500 then, Express destroys the socket, and the
 * status that reads 200 was never answered in full. It counts as `aborted`, not 200 or 500, and
 * the `http_error` log carries it.
 */
function countRequests(metrics: ProcessMetrics): RequestHandler {
  return (req, res, next) => {
    // Read now: inside `app.use("/discovery", …)` Express strips the prefix from `req.url`, and a
    // 429 answered there, or a client that leaves there, closes the response before it is back.
    const route = routeLabel(req.path);
    res.once("close", () => {
      metrics.increment("http_requests_total", {
        route,
        status: res.writableFinished ? String(res.statusCode) : "aborted",
      });
    });
    next();
  };
}

/**
 * The inbound HTTP adapter (AD-13). There is a body size limit and no CORS anywhere (spine "HTTP
 * hardening"). `/verify`, `/settle` and `/discovery/*` each have a rate limit (AD-11), and a
 * malformed or oversized request counts too; `/supported` has none. `/verify` and `/settle` read
 * the body first, since it names the network, and the network decides whether the request needs
 * an API key and what it is counted under (`admit`, 0105).
 */
export function createApp({
  config,
  logger,
  metrics,
  stores,
  verify,
  settle,
  extensionResponses,
  supported,
  reconciliation,
  lease,
  closing,
  signerState,
  embedder,
  uptoReceiverAuthorizers,
  links,
}: AppDeps): Express {
  const app = express();
  app.disable("x-powered-by");
  // Before everything else, so every answer is counted (process-scoped: no `network`).
  app.use(countRequests(metrics));
  const budget = (route: string, limit: number): RateLimit => ({
    route,
    limit,
    windowMs: config.http.rateLimit.windowMs,
    clientIp: config.http.clientIp,
    store: stores.rateLimits,
    logger,
  });
  const json = express.json({ limit: config.http.bodyLimitBytes });
  /** A payment route's way in: its body, its API key where the network requires one, its budget. */
  const admitted = (route: "verify" | "settle") =>
    admit({
      json,
      limiter: rateLimiter(budget(route, config.http.rateLimit[route])),
      apiKeys: stores.apiKeys,
      // Only the payTo's owner may set a facilitator-delegated `upto` amount, so `/settle` reads
      // its key on testnet too (ADR 0018 decision 6). `/verify` sets nothing and stays keyless.
      ...(route === "settle" &&
        uptoReceiverAuthorizers && { keyWanted: delegatedUpto(uptoReceiverAuthorizers) }),
    });
  // First on `/settle`, so a process that is stopping or doesn't hold the lease answers at once,
  // with no store call and without reading the body (0025 decisions 1, 4, 8).
  const leased: RequestHandler = (_req, res, next) => {
    const refusal = closing?.() ? "shutting_down" : lease && !lease.held() ? "no_lease" : undefined;
    if (refusal) {
      res.setHeader("Retry-After", `${NO_LEASE_RETRY_AFTER_S}`);
      res.status(503).json({ error: refusal });
      return;
    }
    next();
  };

  // A verify outcome, valid or not, is a 200 with an x402 body. No verdict from any RPC URL, hung or
  // upstream's own `unexpected_verify_error`, is a 503: the payment wasn't judged, so the same
  // request may come again. Any other thrown error is a 500.
  app.post("/verify", admitted("verify"), async (req, res) => {
    const request = parsePaymentRequest(req.body);
    if (!request) {
      res.status(400).json({ error: code(400) });
      return;
    }
    const trace: VerifyTrace = {};
    let response: VerifyResponse;
    try {
      response = await verify(request.paymentPayload, request.paymentRequirements, trace);
    } catch (error) {
      // The settlement store didn't answer (0086): a refusal it couldn't record would invite a
      // second signature, so there is no verdict, and the same payment may come again.
      if (error instanceof StoreUnavailableError) {
        logger.warn("verify_store_unavailable", {
          network: request.paymentRequirements.network,
          error,
        });
        res.setHeader("Retry-After", `${RPC_UNAVAILABLE_RETRY_AFTER_S}`);
        res.status(503).json({ error: "store_unavailable" });
        return;
      }
      // `FallbackRpc` turns its own timeouts into `RpcUnavailableError` once every URL failed.
      const noAnswer =
        error instanceof UpstreamTimeoutError || error instanceof RpcUnavailableError;
      if (!noAnswer) throw error;
      logger.warn("verify_rpc_unavailable", {
        network: request.paymentRequirements.network,
        error,
      });
      res.setHeader("Retry-After", `${RPC_UNAVAILABLE_RETRY_AFTER_S}`);
      res.status(503).json({ error: "rpc_unavailable" });
      return;
    }
    const { network, asset } = request.paymentRequirements;
    logger.info("verified", {
      network,
      // Ties a refusal to its token's `asset_kind_read_failed`, logged once in 15 minutes (0189).
      // The client's own text, of any length, unless it is a contract address.
      asset: StrKey.isValidContract(asset) ? asset : undefined,
      // The API key's owner, where the network requires a key (0105).
      caller: callerOf(res)?.owner,
      isValid: response.isValid,
      invalidReason: response.invalidReason,
      // Our own code next to upstream's, e.g. for a channel account.
      reason: response.extra?.reason,
      payer: response.payer,
      // Which RPC URL answered: a lagging fallback rejects valid payments (AD-3).
      rpc: trace.rpc,
      message: LOGGED_MESSAGES.has(response.invalidReason) ? response.invalidMessage : undefined,
      // Upstream's message our refusal replaced: the fee of a payment creating payTo's balance.
      upstreamMessage: trace.upstreamMessage,
    });
    res.json(response);
  });
  // Like `/verify`: any settle outcome is a 200 with an x402 body (AD-6), an RPC that gave the checks
  // no verdict included. A thrown error, such as the store down before the claim, is a 500.
  app.post("/settle", leased, admitted("settle"), async (req, res) => {
    const request = parsePaymentRequest(req.body);
    if (!request) {
      res.status(400).json({ error: code(400) });
      return;
    }
    // A client that left before the answer: a repeat stops waiting, and no success is used up.
    const left = new AbortController();
    res.once("close", () => {
      if (!res.writableEnded) left.abort();
    });
    const { response, record, afterResponse, key, replay, upstreamMessage } = await settle(
      request.paymentPayload,
      request.paymentRequirements,
      left.signal,
      callerOf(res),
    );
    // Every `success` answer carries the header (a success is answered once, AD-6); it never
    // changes the body.
    if (response.success && record) {
      try {
        const header = extensionResponses(record);
        if (header) res.setHeader(EXTENSION_RESPONSES_HEADER, encodeExtensionResponses(header));
      } catch (error) {
        logger.error("extension_responses_failed", { settlementKey: record.key, error });
      }
    }
    logger.info("settled", {
      network: response.network,
      caller: callerOf(res)?.owner,
      settlementKey: key,
      replay: replay ?? false,
      success: response.success,
      errorReason: response.errorReason,
      message: LOGGED_MESSAGES.has(response.errorReason) ? response.errorMessage : undefined,
      upstreamMessage,
      payer: response.payer,
      transaction: response.transaction || undefined,
    });
    res.json(response);
    // `onSuccess` after the response; a client that already left has closed it (0031).
    if (afterResponse) {
      if (res.closed) afterResponse();
      else res.once("close", afterResponse);
    }
  });
  app.get("/supported", (_req, res) => {
    res.json(supported);
  });
  // Liveness for the container healthcheck: 200 while the server is up, whatever the lease or the
  // store (ADR 0011). The deploy waits for `ready`, the lease held outside a shutdown, as `/settle`
  // needs (`main()` starts only on a migrated schema; 0049 adds the frozen RPCs), and `listed`, a
  // sweep having listed the open records (0019 decision 36), and for `signer` ok, so an image that
  // can't sign doesn't become the last good one. Tests without them count as both.
  app.get("/health", (_req, res) => {
    res.json({
      ready: !closing?.() && (lease?.held() ?? true),
      // Not part of `ready`: the service runs and verifies without OpenBao (0036 decision 4).
      ...(signerState && { signer: signerState() }),
      listed: reconciliation?.listed() ?? true,
      // Which build answers, so a conformance run's record can name it (0029).
      commit: config.gitCommit,
    });
  });
  app.use("/discovery", rateLimit(budget("discovery", config.http.rateLimit.discovery)));
  app.get("/discovery/resources", discoveryResources(stores.catalog, logger, metrics));
  app.get("/discovery/search", discoverySearch(stores.catalog, embedder, logger, metrics));
  if (links) {
    // A seller links its payTo to its key's owner (task 0015 slice 5). The key is required on
    // every network, since its owner is what gets linked (decision 7); both routes share a budget.
    const linked = admit({
      json,
      limiter: rateLimiter(budget("links", config.http.rateLimit.links)),
      apiKeys: stores.apiKeys,
      keyWanted: () => true,
    });
    const { challenge, proof } = linkRoutes({
      ...links,
      network: config.network,
      domain: config.links.domain,
      challenges: stores.payToChallenges,
      owners: stores.payToOwners,
      logger,
    });
    app.post("/links/challenge", linked, challenge);
    app.post("/links/proof", linked, proof);
  }

  app.use((_req, res) => {
    res.status(404).json({ error: "not_found" });
  });

  const onError: ErrorRequestHandler = (error, _req, res, next) => {
    // body-parser marks the client's mistakes as `expose` (400 malformed JSON, 413 body over the
    // limit, 415 charset or encoding); anything else is ours.
    const status: number =
      error?.expose && error.status >= 400 && error.status < 500 ? error.status : 500;
    if (status === 500) logger.error("http_error", { error });
    // A route that already started its answer can't switch to an error: Express ends the
    // connection.
    if (res.headersSent) return next(error);
    res.status(status).json({ error: status === 500 ? "internal_error" : code(status) });
  };
  app.use(onError);
  return app;
}
