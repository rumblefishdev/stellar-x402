import type { Keypair } from "@stellar/stellar-sdk";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { NETWORK, XLM_SAC_TESTNET } from "./testnet.js";

/**
 * A seller's terms for an `exact` payment of `amount` base units of `asset` to `payTo`: by
 * default stroops of testnet XLM. The client signs for 300 s (60 ledgers): the facilitator wants 4
 * left at `/verify`, and a test may land a transaction and wait for Horizon twice before it.
 */
export function terms(
  payTo: string,
  amount = "1000",
  asset = XLM_SAC_TESTNET,
): PaymentRequirements {
  return {
    scheme: "exact",
    network: NETWORK,
    asset,
    amount,
    payTo,
    maxTimeoutSeconds: 300,
    extra: { areFeesSponsored: true },
  };
}

/**
 * The payment `payer` signs for `requirements`, with upstream's client, as a buyer sends it to a
 * seller: the payload names the terms it accepted.
 */
export async function signPayment(
  payer: Keypair,
  requirements: PaymentRequirements,
): Promise<PaymentPayload> {
  const signer = createEd25519Signer(payer.secret(), NETWORK);
  const signed = await new ExactStellarScheme(signer).createPaymentPayload(2, requirements);
  return { ...signed, accepted: requirements } as PaymentPayload;
}
