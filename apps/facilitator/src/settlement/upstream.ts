import { RpcTimeoutError, RpcUnavailableError, type FallbackRpc } from "@stellar-x402/signer-pool";
import type { FacilitatorStellarSigner } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/facilitator";
import type { Config } from "../config.js";
import { rpcEndpointName, type Logger } from "../logger.js";
import { settlementInclusionFee, type FeeSettings } from "./fees.js";
import {
  UNEXPECTED_VERIFY_ERROR,
  UnexpectedVerifyError,
  UpstreamTimeoutError,
  type UpstreamCheck,
  type UpstreamVerifier,
} from "./verify.js";

/**
 * How long one RPC URL may take for one payment check, its latest ledger and upstream `verify()`
 * together: `FallbackRpc`'s own `timeoutMs`, which `main()` sets to it. Also the bound of undici's
 * header and body waits.
 */
export const UPSTREAM_TIMEOUT_MS = 10_000;

/**
 * Not a URL, so upstream reads no Horizon and counts 5 s a ledger, its own default. Horizon is one
 * server with no fallback and no timeout: while it hung, every RPC URL timed out (0049). The network
 * closes a ledger every 5 s; at 4 s, clients that do read Horizon would sign for more ledgers than
 * this allows.
 */
export const NO_HORIZON = "none";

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
export function failureReason({ error }: { error: unknown }): string {
  if (error instanceof UnexpectedVerifyError) return UNEXPECTED_VERIFY_ERROR;
  if (error instanceof UpstreamTimeoutError || error instanceof RpcTimeoutError) return "timeout";
  // What the SDK throws: an HTTP failure carries its response, a JSON-RPC error is a plain object.
  const { response, code } = (error ?? {}) as { response?: { status: number }; code?: unknown };
  if (response) return `http:${response.status}`;
  if (error instanceof Error) return `error:${error.name}`;
  return typeof code === "number" ? `rpc:${code}` : "error";
}

/**
 * Upstream verify from the config (AD-3, AD-10): one `ExactStellarScheme` per `RPC_URLS` entry, with
 * the fee ceiling and the fee a settlement pays at the shared bid. Each check goes through `rpc`,
 * the shared {@link buildRpc}, so it starts on the RPC every other call starts on, and one outage
 * moves them all. On each RPC it asks, it reads a fresh latest ledger first and upstream's answer
 * after: a frozen RPC gives no answer from its old ledger (0049), and the caller judges the expiry
 * against the same RPC. The first answer counts, valid or not; `unexpected_verify_error` is none,
 * since upstream answers it for its own exceptions, such as a failed RPC call. Verifying sends
 * nothing, so asking two RPCs at once is safe. An abandoned check keeps running: upstream's clients
 * can't be cancelled, and undici's global timeouts bound its requests.
 *
 * With no answer from any RPC it throws `RpcUnavailableError`, `/verify`'s 503, and logs
 * `rpc_exhausted` (warn, with `component: "verify"`, the network and `RPC_URLS[i]#…` names);
 * switches are `rpc`'s to log.
 */
export function buildUpstream(
  config: Config,
  fees: FeeSettings,
  logger: Pick<Logger, "warn">,
  facilitator: FacilitatorStellarSigner,
  rpc: Pick<FallbackRpc, "firstAnswer" | "freshLedger">,
  seams: UpstreamSeams = {},
): UpstreamCheck {
  const {
    makeScheme = (signer, options) => new ExactStellarScheme([signer], options),
    timeoutMs = UPSTREAM_TIMEOUT_MS,
  } = seams;
  // Upstream reads one RPC URL, so there is one scheme per URL, in the order of `rpc`'s endpoints.
  const schemes = config.rpcUrls.map((url) =>
    makeScheme(facilitator, {
      rpcConfig: { url, horizonUrl: NO_HORIZON },
      maxTransactionFeeStroops: fees.maxFeeStroops,
      inclusionFeeStroops: settlementInclusionFee(fees.inclusionFee),
    }),
  );
  return {
    async verify(payload, requirements, trace) {
      try {
        const verdict = await rpc.firstAnswer("verify", timeoutMs, async (i) => {
          const { sequence } = await rpc.freshLedger(i);
          const answer = await schemes[i]!.verify(payload, requirements);
          if (answer.invalidReason === UNEXPECTED_VERIFY_ERROR)
            throw new UnexpectedVerifyError(answer);
          return { answer, currentLedger: sequence, rpcIndex: i };
        });
        // `RPC_URLS[i]#<fingerprint>`, as everywhere else in the logs (ADR 0011, 0009 decision 47).
        if (trace) trace.rpc = rpcEndpointName(config.rpcUrls[verdict.rpcIndex]!, verdict.rpcIndex);
        return verdict;
      } catch (error) {
        if (error instanceof RpcUnavailableError) {
          logger.warn("rpc_exhausted", {
            component: "verify",
            network: config.network,
            tried: error.failures.map((f) => ({ rpc: f.name, reason: failureReason(f) })),
          });
        }
        throw error;
      }
    },
  };
}
