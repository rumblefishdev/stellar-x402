import type { PayToChallengeStore, PayToOwnerStore } from "@stellar-x402/api-keys";
import { RpcUnavailableError } from "@stellar-x402/signer-pool";
import { StrKey, type xdr } from "@stellar/stellar-sdk";
import type { RequestHandler, Response } from "express";
import {
  CHALLENGE_TTL_MS,
  challengeText,
  checkSep53,
  newChallengeNonce,
  type Sep53Refusal,
} from "../links/proof.js";
import type { Logger } from "../logger.js";
import { callerOf } from "./admit.js";

/** What the two link routes need (task 0015 slice 5). */
export interface LinkDeps {
  /** This process's network: a request naming another is refused. */
  network: string;
  /** The facilitator's public hostname, named in each challenge (`LINK_DOMAIN`). */
  domain: string;
  challenges: PayToChallengeStore;
  owners: Pick<PayToOwnerStore, "linkOf">;
  /** The account's ledger entry, or `undefined` when it doesn't exist. */
  account: (address: string) => Promise<xdr.AccountEntry | undefined>;
  logger: Pick<Logger, "info" | "warn">;
  now?: () => number;
  nonce?: () => string;
}

/** Seconds a seller waits before it sends a proof again after the RPC gave no answer. */
export const LINK_RPC_RETRY_AFTER_S = 5;

/** Every refusal of the link routes, as its body's `error`. */
export type LinkRefusal =
  | "bad_request"
  | "invalid_network"
  | "link_payto_not_supported"
  | "link_challenge_unknown"
  | "link_challenge_expired"
  | "link_owner_mismatch"
  | "link_payto_mismatch"
  | "link_owner_changed"
  | Sep53Refusal;

const NONCE = /^[0-9a-f]{64}$/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** A record's string field, or `undefined`. */
function text(body: unknown, name: string): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const value = (body as Record<string, unknown>)[name];
  return typeof value === "string" ? value : undefined;
}

/**
 * The network a link request names, at the top of its body, as the client sent it: `admit` asks
 * for the API key by it, as it does by a payment's `paymentRequirements.network`.
 */
export const linkNetwork = (body: unknown): unknown =>
  typeof body === "object" && body !== null ? (body as Record<string, unknown>).network : undefined;

function refuse(res: Response, error: LinkRefusal, status = 400): void {
  res.status(status).json({ error });
}

/**
 * The payTo a body names, checked: a valid `G…` address, or a refusal. A contract (`C…`) payTo
 * proves through the verifier contract, which comes in slice 5's second PR (decision 1).
 */
function payToOf(body: unknown): { payTo: string } | { refusal: LinkRefusal } {
  const payTo = text(body, "payTo");
  if (payTo !== undefined && StrKey.isValidEd25519PublicKey(payTo)) return { payTo };
  if (payTo !== undefined && StrKey.isValidContract(payTo))
    return { refusal: "link_payto_not_supported" };
  return { refusal: "bad_request" };
}

/**
 * `POST /links/challenge` and `POST /links/proof`: a seller links its payTo to the owner of the
 * API key it calls with (ADR 0018 decision 4, task 0015 slice 5). Both run after `admit`, which
 * requires the key by the network the body names ({@link linkNetwork}), as on `/verify` and
 * `/settle`: the key's owner is what gets linked (decision 7). A body that names no Stellar
 * network comes in without a key, so the network is checked first, and such a body is refused
 * before the owner is read.
 *
 * - `challenge` `{network, payTo}`: issues a challenge for that owner and payTo, valid
 *   {@link CHALLENGE_TTL_MS}, in place of any open one of theirs (decision 6), and answers
 *   `{nonce, challenge, expiresAt}`. The payTo signs `challenge` exactly as given.
 * - `proof` `{network, payTo, nonce, signature}`: `signature` is the payTo's SEP-53 signature of
 *   the challenge, in base64. When the challenge is open, was issued to this owner for this payTo,
 *   and the signature is the payTo's master key's with at least medium weight, the challenge is
 *   used up and the payTo linked to the owner, in place of any other (decision 8). Answers
 *   `{linked: true, payTo, owner, moved}`. When the payTo's owner changed since the challenge was
 *   issued, its text no longer says the right thing, so nothing is linked: 409
 *   `link_owner_changed`, and the seller asks for a new challenge.
 *
 * A refusal is a 4xx with its own `error`; an RPC that gave no answer is a 503 `rpc_unavailable`,
 * and the same proof may come again while its challenge is open. The logs carry the owner, the
 * payTo and the nonce, never the text or the signature.
 */
export function linkRoutes(deps: LinkDeps): { challenge: RequestHandler; proof: RequestHandler } {
  const now = deps.now ?? Date.now;
  const nonceOf = deps.nonce ?? newChallengeNonce;

  const challenge: RequestHandler = async (req, res) => {
    const network = text(req.body, "network");
    if (network === undefined) return refuse(res, "bad_request");
    if (network !== deps.network) return refuse(res, "invalid_network");
    const owner = callerOf(res)?.owner;
    if (owner === undefined) throw new Error("a link route ran without admit's API key");
    const parsed = payToOf(req.body);
    if ("refusal" in parsed) return refuse(res, parsed.refusal);
    const { payTo } = parsed;
    const current = (await deps.owners.linkOf(payTo))?.owner;
    const issuedAt = now();
    const expiresAt = issuedAt + CHALLENGE_TTL_MS;
    const nonce = nonceOf();
    const replacesOwner = current !== undefined && current !== owner;
    const body = challengeText({
      domain: deps.domain,
      network,
      payTo,
      owner,
      nonce,
      issuedAt,
      expiresAt,
      replacesOwner,
    });
    await deps.challenges.issue(
      { nonce, owner, payTo, text: body, expiresAt, seenOwner: current },
      issuedAt,
    );
    deps.logger.info("link_challenge", { owner, payTo, nonce, replacesOwner });
    res.json({ nonce, challenge: body, expiresAt: new Date(expiresAt).toISOString() });
  };

  const proof: RequestHandler = async (req, res) => {
    const network = text(req.body, "network");
    const nonce = text(req.body, "nonce");
    const signature = text(req.body, "signature");
    if (network === undefined || nonce === undefined || signature === undefined)
      return refuse(res, "bad_request");
    if (network !== deps.network) return refuse(res, "invalid_network");
    const owner = callerOf(res)?.owner;
    if (owner === undefined) throw new Error("a link route ran without admit's API key");
    const parsed = payToOf(req.body);
    if ("refusal" in parsed) return refuse(res, parsed.refusal);
    const { payTo } = parsed;
    // Only a nonce of the issued form reaches the logs: anything else is the caller's own text,
    // up to the body limit.
    const wellFormed = NONCE.test(nonce);
    const refused = (error: LinkRefusal, status = 400) => {
      deps.logger.info("link_proof", {
        owner,
        payTo,
        nonce: wellFormed ? nonce : undefined,
        error,
      });
      refuse(res, error, status);
    };
    if (!wellFormed) return refused("link_challenge_unknown");
    const held = await deps.challenges.challengeOf(nonce);
    if (!held) return refused("link_challenge_unknown");
    if (held.owner !== owner) return refused("link_owner_mismatch", 403);
    if (held.payTo !== payTo) return refused("link_payto_mismatch");
    // One instant for the expiry check and the store's: a challenge that expires during the
    // account read still links, rather than being called unknown.
    const at = now();
    if (held.expiresAt <= at) return refused("link_challenge_expired");
    if (!BASE64.test(signature)) return refused("link_signature_invalid");
    let refusal: Sep53Refusal | undefined;
    try {
      refusal = await checkSep53({
        payTo,
        text: held.text,
        signature: Buffer.from(signature, "base64"),
        account: deps.account,
      });
    } catch (error) {
      if (!(error instanceof RpcUnavailableError)) throw error;
      deps.logger.warn("link_rpc_unavailable", { owner, payTo, nonce, error });
      res.setHeader("Retry-After", `${LINK_RPC_RETRY_AFTER_S}`);
      res.status(503).json({ error: "rpc_unavailable" });
      return;
    }
    if (refusal) return refused(refusal);
    // The challenge may have been used or replaced since it was read, and the payTo's owner may
    // have changed: only the store's transaction decides.
    const outcome = await deps.challenges.prove({ nonce, proof: "sep53", now: at });
    if (!outcome.proved)
      return outcome.reason === "owner_changed"
        ? refused("link_owner_changed", 409)
        : refused("link_challenge_unknown");
    const moved = outcome.previous !== undefined && outcome.previous !== owner;
    // Whose link a move took, for a dispute afterwards; owners are in the logs already.
    deps.logger.info("link_proof", {
      owner,
      payTo,
      nonce,
      linked: true,
      moved,
      ...(moved && { previous: outcome.previous }),
    });
    res.json({ linked: true, payTo, owner, moved });
  };

  return { challenge, proof };
}
