import { Address, TransactionBuilder } from "@stellar/stellar-sdk";
import type { Network } from "@x402/core/types";
import { getAddressCredentials, getNetworkPassphrase } from "@x402/stellar";

/**
 * A payment that left this process, with what the chain needs to find it: the payer's nonce, the
 * ledger read before it was signed and the ledger its signature expires in. A payment of unknown
 * outcome or one the seller refused carries it, so the caller can ask the chain what happened.
 */
export interface SentPayment {
  network: string;
  /** The account whose signed auth entry the payment carries. */
  payer: string;
  payTo: string;
  /** The asset contract. */
  asset: string;
  /** In the asset's atomic units. */
  amount: string;
  /** The auth entry's nonce, a signed 64-bit integer in decimal. */
  nonce: string;
  /** The latest ledger read before signing: the payment cannot land in it or before it. */
  signedLedger: number;
  /** The last ledger the signature is valid in. */
  expirationLedger: number;
}

/**
 * The most ledgers a sent payment may stay valid past the ledger read before signing: our
 * facilitator's `MAX_VALIDITY_LEDGERS`, ~330 s, above the 300 s a seller may ask for. A longer one
 * could be settled long after the caller was told its outcome.
 */
export const MAX_AUTHORIZATION_LEDGERS = 66;

/**
 * The payer's signed auth entry in an `exact` Stellar payment, or `undefined` when the payment is
 * not one transaction invoking a contract with exactly one entry, signed by an address.
 */
export function readAuthorization(
  payload: Record<string, unknown>,
  network: string,
): { payer: string; nonce: string; expirationLedger: number } | undefined {
  try {
    if (typeof payload.transaction !== "string") return undefined;
    const tx = TransactionBuilder.fromXDR(
      payload.transaction,
      getNetworkPassphrase(network as Network),
    );
    if (!("operations" in tx) || tx.operations.length !== 1) return undefined;
    const [op] = tx.operations;
    if (op?.type !== "invokeHostFunction") return undefined;
    const [entry, ...others] = op.auth ?? [];
    if (!entry || others.length > 0) return undefined;
    const credentials = getAddressCredentials(entry.credentials);
    if (!credentials) return undefined;
    return {
      payer: Address.fromScAddress(credentials.address).toString(),
      nonce: credentials.nonce.toString(),
      expirationLedger: credentials.signatureExpirationLedger,
    };
  } catch {
    return undefined;
  }
}
