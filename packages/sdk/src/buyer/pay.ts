import type { PaymentPayload, PaymentRequired } from "@x402/core/types";
import type { PaidOffer, PaymentCall } from "./call.js";
import { PaymentError } from "./errors.js";
import { readAuthorization, type SentPayment } from "./sent.js";
import type { PaymentTerms } from "./terms.js";

/** What was paid for an answer. */
export interface Payment {
  /**
   * The settlement's transaction hash. Null when the seller answered without a settlement it
   * could show: the answer is still what was paid for.
   */
  transaction: string | null;
  network: string;
  asset: string;
  /** Paid, in the asset's atomic units. */
  amount: string;
}

/** No registered scheme can pay what the seller asks: its terms, or a network, scheme or version. */
export function cannotPay(error: unknown): PaymentError {
  return new PaymentError(
    "unsupported_payment",
    "The seller asks for a payment that cannot be made.",
    { cause: String(error) },
  );
}

/** The signed payment left this process and whether the seller settled it is unknown. */
export function outcomeUnknown(
  cause: unknown,
  payment: SentPayment,
  toolError?: string,
): PaymentError {
  return new PaymentError(
    "payment_unknown",
    "The payment's outcome is unknown; it counts as spent.",
    { cause, payment, toolError },
  );
}

/** The seller asked for payment again without a settlement: it refused the one sent. */
export function sellerRefused(cause: string, payment: SentPayment): PaymentError {
  return new PaymentError("payment_rejected", "The seller refused the payment.", {
    cause: cause.slice(0, 500),
    payment,
  });
}

/** The seller's settlement says the payment failed. */
export function settlementFailed(
  settle: { errorReason?: unknown; errorMessage?: unknown },
  payment: SentPayment,
): PaymentError {
  return new PaymentError("payment_rejected", "The seller's facilitator refused the payment.", {
    // Seller-written, so in the cause only: the message's ledger could be any number.
    cause: [settle.errorReason, settle.errorMessage].filter(Boolean).join(": "),
    payment,
  });
}

/** The settlement's transaction; null for anything but the 64 hex characters of a Stellar hash. */
export function transactionHash(transaction: unknown): string | null {
  return typeof transaction === "string" && /^[0-9a-f]{64}$/i.test(transaction)
    ? transaction
    : null;
}

export function paymentFor(paid: PaidOffer, transaction: string | null): Payment {
  return {
    transaction,
    network: paid.network,
    asset: paid.asset,
    amount: paid.amount.toString(),
  };
}

/**
 * Signs the one payment of a call for the seller's terms, within the call's limits, and reads from
 * it what the chain will know it by. Nothing is sent. A refusal or a failed signing is thrown, its
 * amount given back.
 */
export async function signPayment(
  call: PaymentCall,
  terms: PaymentTerms,
): Promise<{ payload: PaymentPayload; paid: PaidOffer; sent: SentPayment }> {
  let payload;
  try {
    // Without a `resource` too: it is only copied into the payment, where x402 makes it optional.
    payload = await call.client.createPaymentPayload(terms as PaymentRequired);
  } catch (error) {
    // A refusal of the limits, or signing failed (the amount went back in the failure hook);
    // otherwise no registered scheme can pay any offer: a network, scheme or version not ours.
    throw call.failure() ?? cannotPay(error);
  }
  // Set by the hook before signing, which ran: the payload was created.
  const paid = call.paid()!;
  // The nonce and expiry the chain will know the payment by.
  const signed = readAuthorization(payload.payload, paid.network);
  if (!signed) {
    // The RPC added an entry the signer is never asked about: one of the transaction's source
    // account, or one that came already signed.
    await call.giveBack();
    throw new PaymentError(
      "unexpected_authorization",
      "The RPC's answer holds more than the authorization of this payment's transfer. Nothing " +
        "was sent to the seller. Use another RPC.",
    );
  }
  const sent: SentPayment = {
    network: paid.network,
    payer: signed.payer,
    payTo: paid.payTo,
    asset: paid.asset,
    amount: paid.amount.toString(),
    nonce: signed.nonce,
    signedLedger: paid.signedLedger,
    expirationLedger: signed.expirationLedger,
  };
  return { payload, paid, sent };
}
