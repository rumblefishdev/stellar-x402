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
