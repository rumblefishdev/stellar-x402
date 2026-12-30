import { FallbackRpc, rpcServer, type SorobanRpc } from "@stellar-x402/signer-pool";
import type { Config } from "./config.js";
import { rpcEndpointName, type Logger } from "./logger.js";
import { UPSTREAM_TIMEOUT_MS, failureReason } from "./settlement/upstream.js";

/**
 * How long an RPC URL may take before the next one is asked too (0049). One payment check, its
 * three RPC calls together, takes 0.28 s at the median and 0.44 s at the 99th percentile (2303
 * checks timed from the server, 2026-12-28 and 29), so a healthy URL is rarely doubled and a hung
 * one costs half a second.
 */
export const ASK_NEXT_AFTER_MS = 500;

/**
 * How long a plain read (the latest ledger, ledger entries, a transaction's status) may take on one
 * RPC URL: stellar-rpc's own limit on running them.
 */
export const READ_TIMEOUT_MS = 5_000;

/**
 * The oldest latest ledger an RPC URL may answer with; an older one is frozen (0049). Healthy URLs
 * answered with one at most 9.4 s old (210 reads of 5 URLs, 2026-12-21). It can't be much higher:
 * upstream refuses a valid payment as `expiration_too_far` once its URL trails by over 2 ledgers.
 */
export const MAX_LEDGER_AGE_SECONDS = 15;

/**
 * The one RPC client over `RPC_URLS` (AD-3): the pool, every read and upstream verify
 * ({@link buildUpstream}) go through it, so one outage moves them all once. Each URL is named
 * `RPC_URLS[i]#<fingerprint>` (ADR 0011). Calls start on the URL that last answered first; after
 * `ASK_NEXT_AFTER_MS`, or at once on a failure, the next one is asked too. A URL fails after
 * `UPSTREAM_TIMEOUT_MS`, a plain read after `READ_TIMEOUT_MS`, or on a latest ledger older than
 * `MAX_LEDGER_AGE_SECONDS`. Logs `rpc_failover` (warn) when calls move, with `component: "rpc"`, the
 * network, `by`, the method or caller that saw it, and `reason`, `slow` when the URL was only late;
 * and `rpc_send_failed` (warn) for each URL that fails a send, also when another one takes it.
 * `makeRpc` and `timeoutMs` are test seams: the client of one URL, and how long a call may take on
 * it.
 */
export function buildRpc(
  config: Config,
  logger: Pick<Logger, "warn">,
  makeRpc: (url: string) => SorobanRpc = rpcServer,
  timeoutMs = UPSTREAM_TIMEOUT_MS,
): FallbackRpc {
  return new FallbackRpc(
    config.rpcUrls.map((url, i) => ({ name: rpcEndpointName(url, i), rpc: makeRpc(url) })),
    {
      timeoutMs,
      readTimeoutMs: Math.min(READ_TIMEOUT_MS, timeoutMs),
      askNextAfterMs: ASK_NEXT_AFTER_MS,
      maxLedgerAgeSeconds: MAX_LEDGER_AGE_SECONDS,
      onSwitch: (from, to, error, by) =>
        logger.warn("rpc_failover", {
          component: "rpc",
          network: config.network,
          by,
          from,
          to,
          reason: error === undefined ? "slow" : failureReason({ error }),
        }),
      onSendFailure: (endpoint, error) =>
        logger.warn("rpc_send_failed", {
          component: "rpc",
          network: config.network,
          rpc: endpoint,
          reason: failureReason({ error }),
        }),
    },
  );
}
