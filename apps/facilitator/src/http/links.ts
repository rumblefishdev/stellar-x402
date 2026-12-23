import type { PayToChallengeStore, PayToOwnerStore } from "@stellar-x402/api-keys";
import { RpcUnavailableError } from "@stellar-x402/signer-pool";
import { StrKey, type xdr } from "@stellar/stellar-sdk";
import type { RequestHandler, Response } from "express";
import { cAuthEntry, type CProofOutcome, type CProofRefusal } from "../links/c-proof.js";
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
  /**
   * A contract payTo's proof (slice 5 PR 2), on a network with a link verifier; without it, a
   * contract payTo is refused `link_payto_not_supported`, as before.
   */
  contracts?: {
    verifier: string;
    /** The latest ledger's sequence, for the issued entry's expiry (decision 8). */
    latestLedger: () => Promise<number>;
    /**
     * The proof's outcome, and the RPC endpoint calls were on once its simulation answered, for
     * the log: a contract payTo's link rests on that endpoint's word (review of #416).
     */
    check: (proof: {
      payTo: string;
      text: string;
      authEntry: string;
    }) => Promise<{ outcome: CProofOutcome; endpoint?: string }>;
  };
  logger: Pick<Logger, "info" | "warn" | "error">;
  now?: () => number;
  nonce?: () => string;
}

/**
 * Seconds a seller waits before it sends a proof again after the RPC gave no answer. Not sent
 * with `link_verifier_unavailable`, which only the operator can fix.
 */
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
  | Sep53Refusal
  | CProofRefusal;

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

/** The account or the ledger couldn't be read: the same request may come again. */
function rpcUnavailable(res: Response): void {
  res.setHeader("Retry-After", `${LINK_RPC_RETRY_AFTER_S}`);
  res.status(503).json({ error: "rpc_unavailable" });
}

/**
 * The payTo a body names, checked: a valid `G…` address, a `C…` one where a link verifier exists
 * (slice 5 PR 2), or a refusal.
 */
function payToOf(
  body: unknown,
  contracts: boolean,
): { payTo: string; contract: boolean } | { refusal: LinkRefusal } {
  const payTo = text(body, "payTo");
  if (payTo !== undefined && StrKey.isValidEd25519PublicKey(payTo))
    return { payTo, contract: false };
  if (payTo !== undefined && StrKey.isValidContract(payTo))
    return contracts ? { payTo, contract: true } : { refusal: "link_payto_not_supported" };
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
 *   `{nonce, challenge, expiresAt}`. A `G…` payTo signs `challenge` exactly as given; for a `C…`
 *   payTo the answer adds `authEntry`, the unsigned authorization of the link verifier's
 *   `prove(challenge)` in base64 XDR, which the payTo's wallet signs (slice 5 PR 2, decision 1).
 * - `proof` `{network, payTo, nonce, signature}`: `signature` is the payTo's SEP-53 signature of
 *   the challenge, in base64. When the challenge is open, was issued to this owner for this payTo,
 *   and the signature is the payTo's master key's with at least medium weight, the challenge is
 *   used up and the payTo linked to the owner, in place of any other (decision 8). Answers
 *   `{linked: true, payTo, owner, moved}`. A `C…` payTo sends `authEntry`, the signed entry, in
 *   place of `signature`: it must be the call issued, and its enforcing simulation must pass. When the payTo's owner changed since the challenge was
 *   issued, its text no longer says the right thing, so nothing is linked: 409
 *   `link_owner_changed`, and the seller asks for a new challenge.
 *
 * A refusal is a 4xx with its own `error`; an RPC that gave no answer is a 503 `rpc_unavailable`,
 * and the same proof may come again while its challenge is open. The logs carry the owner, the
 * payTo and the nonce, never the text or the signature; a contract payTo's proof adds the RPC
 * endpoint that answered and, when its simulation failed, the first line of the host's error.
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
    const parsed = payToOf(req.body, deps.contracts !== undefined);
    if ("refusal" in parsed) return refuse(res, parsed.refusal);
    const { payTo, contract } = parsed;
    // A contract payTo's entry needs the latest ledger for its expiry (decision 8): read first, so
    // an RPC that gives no answer issues nothing.
    let latestLedger: number | undefined;
    if (contract) {
      try {
        latestLedger = await deps.contracts!.latestLedger();
      } catch (error) {
        if (!(error instanceof RpcUnavailableError)) throw error;
        deps.logger.warn("link_rpc_unavailable", { owner, payTo, error });
        return rpcUnavailable(res);
      }
    }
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
    res.json({
      nonce,
      challenge: body,
      expiresAt: new Date(expiresAt).toISOString(),
      ...(latestLedger !== undefined && {
        authEntry: cAuthEntry({
          verifier: deps.contracts!.verifier,
          payTo,
          text: body,
          latestLedger,
        }).toXDR("base64"),
      }),
    });
  };

  const proof: RequestHandler = async (req, res) => {
    const network = text(req.body, "network");
    const nonce = text(req.body, "nonce");
    if (network === undefined || nonce === undefined) return refuse(res, "bad_request");
    if (network !== deps.network) return refuse(res, "invalid_network");
    const owner = callerOf(res)?.owner;
    if (owner === undefined) throw new Error("a link route ran without admit's API key");
    const parsed = payToOf(req.body, deps.contracts !== undefined);
    if ("refusal" in parsed) return refuse(res, parsed.refusal);
    const { payTo, contract } = parsed;
    // A `G…` payTo's proof is a SEP-53 signature, a `C…` one's the signed entry.
    const signature = text(req.body, contract ? "authEntry" : "signature");
    if (signature === undefined) return refuse(res, "bad_request");
    // Only a nonce of the issued form reaches the logs: anything else is the caller's own text,
    // up to the body limit.
    const wellFormed = NONCE.test(nonce);
    /** The RPC endpoint a contract payTo's simulation answered from, once it did. */
    let endpoint: string | undefined;
    const refused = (error: LinkRefusal, status = 400, detail?: string) => {
      deps.logger.info("link_proof", {
        owner,
        payTo,
        nonce: wellFormed ? nonce : undefined,
        error,
        ...(detail !== undefined && { detail }),
        ...(endpoint !== undefined && { endpoint }),
      });
      refuse(res, error, status);
    };
    /** A `G…` payTo's SEP-53 signature of `text`, in base64. */
    const checkAccount = async (signature: string, text: string) => {
      if (!BASE64.test(signature)) return { refusal: "link_signature_invalid" as const };
      const refusal = await checkSep53({
        payTo,
        text,
        signature: Buffer.from(signature, "base64"),
        account: deps.account,
      });
      return refusal && { refusal };
    };
    /** A `C…` payTo's signed entry for the verifier's `prove(text)` (slice 5 PR 2). */
    const checkContract = async (authEntry: string, text: string) => {
      const checked = await deps.contracts!.check({ payTo, text, authEntry });
      endpoint = checked.endpoint;
      return checked.outcome;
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
    let outcome: { refusal: LinkRefusal; detail?: string } | CProofOutcome;
    try {
      outcome = contract
        ? await checkContract(signature, held.text)
        : await checkAccount(signature, held.text);
    } catch (error) {
      if (!(error instanceof RpcUnavailableError)) throw error;
      deps.logger.warn("link_rpc_unavailable", { owner, payTo, nonce, error });
      return rpcUnavailable(res);
    }
    if (outcome && "unavailable" in outcome) {
      const fields = {
        owner,
        payTo,
        nonce,
        ...(outcome.detail !== undefined && { detail: outcome.detail }),
        ...(endpoint !== undefined && { endpoint }),
      };
      if (outcome.unavailable === "rpc_unavailable") {
        // A "success" no real simulation gives: an endpoint that is broken, or worse. Nothing is
        // linked; the same proof may come again, and another endpoint may answer it.
        deps.logger.error("link_simulation_unexpected", fields);
        return rpcUnavailable(res);
      }
      // The verifier isn't there, or the RPC asks for a restore: ours to fix, so no Retry-After.
      // The challenge stays open, but it expires within minutes: once it is fixed the seller asks
      // for a new one.
      deps.logger.warn("link_verifier_unavailable", fields);
      res.status(503).json({ error: "link_verifier_unavailable" });
      return;
    }
    if (outcome) return refused(outcome.refusal, 400, outcome.detail);
    // The challenge may have been used or replaced since it was read, and the payTo's owner may
    // have changed: only the store's transaction decides.
    const proved = await deps.challenges.prove({
      nonce,
      proof: contract ? "c_verifier" : "sep53",
      now: at,
    });
    if (!proved.proved)
      return proved.reason === "owner_changed"
        ? refused("link_owner_changed", 409)
        : refused("link_challenge_unknown");
    const moved = proved.previous !== undefined && proved.previous !== owner;
    // Whose link a move took, for a dispute afterwards; owners are in the logs already.
    deps.logger.info("link_proof", {
      owner,
      payTo,
      nonce,
      linked: true,
      moved,
      ...(moved && { previous: proved.previous }),
      ...(endpoint !== undefined && { endpoint }),
    });
    res.json({ linked: true, payTo, owner, moved });
  };

  return { challenge, proof };
}
