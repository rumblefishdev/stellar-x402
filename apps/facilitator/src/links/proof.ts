import { randomBytes } from "node:crypto";
import { Keypair, StrKey, type xdr } from "@stellar/stellar-sdk";

/**
 * How long a link challenge counts (task 0015 slice 5 decision 5): long enough for a hardware
 * wallet, short enough that a captured one goes stale. A proof also uses it up at once.
 */
export const CHALLENGE_TTL_MS = 5 * 60_000;

/** A new challenge nonce: 32 random bytes in lower-case hex, as the challenge table takes. */
export const newChallengeNonce = (): string => randomBytes(32).toString("hex");

/** What a link challenge binds; every field appears in the text the payTo signs. */
export interface ChallengeFields {
  /** The facilitator's public hostname (`LINK_DOMAIN`). */
  domain: string;
  network: string;
  payTo: string;
  owner: string;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
  /** Whether the payTo has another owner now, whom the link replaces (slice 5 decision 8). */
  replacesOwner: boolean;
}

/**
 * The text a seller's payTo signs to link it to an owner (ADR 0018 decision 4, slice 5 decision 5).
 * It names the facilitator, what the signature is for, the network, the payTo, the owner, a nonce
 * and its validity, so a wallet shows everything it binds and a phishing page can't pass it off as
 * a sign-in. When the payTo has another owner it says the link replaces it, without naming it: an
 * owner's name is the owner's own. Plain ASCII lines, so every wallet shows it as written.
 */
export function challengeText(fields: ChallengeFields): string {
  return [
    `${fields.domain} asks you to link a payTo to an API key owner.`,
    "Signing lets that owner's API key set the amount of facilitator-delegated upto payments to this payTo.",
    ...(fields.replacesOwner ? ["This replaces the payTo's current owner."] : []),
    `Facilitator: ${fields.domain}`,
    `Network: ${fields.network}`,
    `payTo: ${fields.payTo}`,
    `Owner: ${fields.owner}`,
    `Nonce: ${fields.nonce}`,
    `Issued: ${new Date(fields.issuedAt).toISOString()}`,
    `Expires: ${new Date(fields.expiresAt).toISOString()}`,
  ].join("\n");
}

/** Why a SEP-53 proof links nothing; each is the error code `/links/proof` answers. */
export type Sep53Refusal =
  "link_signature_invalid" | "link_payto_not_found" | "link_master_key_too_weak";

/**
 * Whether `signature` is the payTo's SEP-53 signature of `text`, by a master key that can act for
 * the account (ADR 0018 decision 4).
 *
 * SEP-53 checks the master key only, and the master key is the address itself; the account may
 * have retired it (weight 0) or need more than it in a multisig. So the account, read from the
 * chain, must exist and its master key's weight must meet its medium threshold. The signature is
 * checked first, and the account read only for a valid one, so a made-up proof costs no read.
 */
export async function checkSep53(proof: {
  payTo: string;
  text: string;
  signature: Uint8Array;
  account: (address: string) => Promise<xdr.AccountEntry | undefined>;
}): Promise<Sep53Refusal | undefined> {
  if (!StrKey.isValidEd25519PublicKey(proof.payTo)) return "link_signature_invalid";
  if (proof.signature.length !== 64) return "link_signature_invalid";
  let valid: boolean;
  try {
    valid = Keypair.fromPublicKey(proof.payTo).verifyMessage(proof.text, proof.signature);
  } catch {
    valid = false;
  }
  if (!valid) return "link_signature_invalid";
  const account = await proof.account(proof.payTo);
  if (!account) return "link_payto_not_found";
  const [master = 0, , medium = 0] = account.thresholds.toBytes();
  return master > 0 && master >= medium ? undefined : "link_master_key_too_weak";
}
