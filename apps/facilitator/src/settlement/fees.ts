import type { SubmitterOptions } from "@stellar-x402/signer-pool";
import type { Config } from "../config.js";

export interface FeeSettings {
  /** Ceiling of the total fee, for upstream's `maxTransactionFeeStroops` and the pool. */
  maxFeeStroops: number;
  /** The inclusion bid both components use: `INCLUSION_FEE_STROOPS`. */
  inclusionFee: number;
  /** Options of the pool's `SettlementSubmitter`, which pays the fee. */
  pool: Pick<SubmitterOptions, "maxFeeStroops" | "inclusionFee" | "feeEscalation">;
}

/**
 * One fee configuration for both components (AD-10), so `/verify` and the pool agree on the
 * ceiling and the bid. The client's fee is never read. The config bounds both values to safe
 * integers.
 */
export function feeSettings(fees: Config["fees"]): FeeSettings {
  const maxFeeStroops = Number(fees.maxFeeStroops);
  const inclusionFee = Number(fees.inclusionFeeStroops);
  return {
    maxFeeStroops,
    inclusionFee,
    pool: { maxFeeStroops, inclusionFee, feeEscalation: fees.escalation },
  };
}

/**
 * The inclusion fee a settlement pays at bid `bid`. The pool settles under a fee bump, where the
 * inner operation and the bump each pay the bid (CAP-15), so its total is the resource fee plus
 * twice the bid (`signer-pool`'s `FeeLimitError` check). Upstream's `ExactStellarScheme` gets it as
 * its inclusion fee, so `/verify` refuses exactly what the pool would. Fee escalation under load
 * can raise the pool's bid later; the pool checks its own total again before signing.
 */
export function settlementInclusionFee(bid: number): number {
  return 2 * bid;
}
