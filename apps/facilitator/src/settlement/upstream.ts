import { RpcTimeoutError, type FallbackRpc } from "@stellar-x402/signer-pool";
import type { FacilitatorStellarSigner } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/facilitator";
import type { Config } from "../config.js";
import { rpcEndpointName, type Logger } from "../logger.js";
import { settlementInclusionFee, type FeeSettings } from "./fees.js";
import { failoverUpstream, type EndpointFailure } from "./upstream-failover.js";
import {
  UNEXPECTED_VERIFY_ERROR,
  UpstreamTimeoutError,
  type UpstreamVerifier,
  type VerifierDeps,
} from "./verify.js";

/**
 * How long upstream `verify()` may take on one RPC URL, the same as `FallbackRpc`'s timeout, which
 * `main()` sets to it. Also the bound of each probe read and of undici's header and body waits.
 */
export const UPSTREAM_TIMEOUT_MS = 10_000;

/**
 * Not a URL, so upstream reads no Horizon and counts 5 s a ledger, its own default. Horizon is one
 * server with no fallback and no timeout: while it hung, every RPC URL timed out (0049). The network
 * closes a ledger every 5 s; at 4 s, clients that do read Horizon would sign for more ledgers than
 * this allows.
 */
export const NO_HORIZON = "none";

/** Slack on the whole upstream call's deadline, so the last URL's own deadline fires first. */
export const UPSTREAM_DEADLINE_SLACK_MS = 1_000;

/**
 * The deadline of the whole upstream call (AD-3): `timeoutMs` (10 s) for each of `urls` RPC URLs,
 * plus 1 s of slack. The AD-22 ledger read and the trustline lookup after it are not included.
 */
export function upstreamDeadlineMs(urls: number, timeoutMs = UPSTREAM_TIMEOUT_MS): number {
  return timeoutMs * urls + UPSTREAM_DEADLINE_SLACK_MS;
}

/** What `buildUpstream` passes to `ExactStellarScheme`, besides the facilitator's signer. */
export type SchemeOptions = NonNullable<ConstructorParameters<typeof ExactStellarScheme>[1]>;

export type MakeScheme = (
  signer: FacilitatorStellarSigner,
  options: SchemeOptions,
) => UpstreamVerifier;

/**
 * Test seams of {@link buildUpstream}: the scheme per URL, and how long one URL may take
 * (`UPSTREAM_TIMEOUT_MS` by default), so a hung URL needn't cost a test 10 s.
 */
export interface UpstreamSeams {
  makeScheme?: MakeScheme;
  timeoutMs?: number;
}

/** A short, URL-free reason for the logs: an error's message can carry an RPC URL. */
export function failureReason(failure: EndpointFailure | { error: unknown }): string {
  if ("answer" in failure) return UNEXPECTED_VERIFY_ERROR;
  const { error } = failure;
  if (error instanceof UpstreamTimeoutError || error instanceof RpcTimeoutError) return "timeout";
  // What the SDK throws: an HTTP failure carries its response, a JSON-RPC error is a plain object.
  const { response, code } = (error ?? {}) as { response?: { status: number }; code?: unknown };
  if (response) return `http:${response.status}`;
  if (error instanceof Error) return `error:${error.name}`;
  return typeof code === "number" ? `rpc:${code}` : "error";
}

/**
 * Upstream verify from the config, with its deadline (AD-3, AD-10): one `ExactStellarScheme` per
 * `RPC_URLS` entry, with the fee ceiling and the fee a settlement pays at the shared bid, behind
 * `failoverUpstream`, which starts each call on `active`'s URL (the shared
 * {@link buildRpc}) and reports a throw or a timeout there. Logs `rpc_exhausted` (warn, with
 * `component: "verify"`, the network and `RPC_URLS[i]#…` names) when every URL failed; switches
 * are `active`'s to log.
 * The two belong together: spread both into `VerifierDeps`, or the deadline falls back to 10 s and
 * cuts off the second URL.
 */
export function buildUpstream(
  config: Config,
  fees: FeeSettings,
  logger: Pick<Logger, "warn">,
  facilitator: FacilitatorStellarSigner,
  active: Pick<FallbackRpc, "begin" | "markFailed">,
  seams: UpstreamSeams = {},
): Pick<VerifierDeps, "upstream" | "upstreamTimeoutMs"> {
  const {
    makeScheme = (signer, options) => new ExactStellarScheme([signer], options),
    timeoutMs = UPSTREAM_TIMEOUT_MS,
  } = seams;
  // `RPC_URLS[i]#<fingerprint>`, as everywhere else in the logs (ADR 0011, 0009 decision 47).
  const name = (i: number) => rpcEndpointName(config.rpcUrls[i]!, i);
  // Upstream reads one RPC URL, so there is one scheme per URL, in `RPC_URLS` order: the order of
  // `active`'s endpoints.
  const endpoints = config.rpcUrls.map((url, i) => ({
    name: name(i),
    verifier: makeScheme(facilitator, {
      rpcConfig: { url, horizonUrl: NO_HORIZON },
      maxTransactionFeeStroops: fees.maxFeeStroops,
      inclusionFeeStroops: settlementInclusionFee(fees.inclusionFee),
    }),
  }));
  return {
    upstream: failoverUpstream(endpoints, {
      timeoutMs,
      active,
      onExhausted: (tried) =>
        logger.warn("rpc_exhausted", {
          component: "verify",
          network: config.network,
          tried: tried.map((t) => ({ rpc: t.name, reason: failureReason(t.failure) })),
        }),
    }),
    upstreamTimeoutMs: upstreamDeadlineMs(config.rpcUrls.length, timeoutMs),
  };
}
