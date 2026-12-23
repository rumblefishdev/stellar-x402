import { createHash } from "node:crypto";
import { TransactionBuilder, authorizeEntry } from "@stellar/stellar-sdk";
import type { TransactionSigner } from "@stellar-x402/signer-pool";
import { getNetworkPassphrase } from "@x402/stellar";
import type { Logger } from "../logger.js";
import type { NetworkMetrics } from "../metrics.js";
import {
  AuthEntryRefusedError,
  receiverEntryProblem,
  type AuthEntrySigner,
} from "../settlement/receiver-entry.js";
import {
  openBaoClient,
  SignerError,
  transitSignature,
  type SignerFailure,
} from "./openbao-transit.js";

/**
 * The facilitator key held in OpenBao's Transit engine (ADR 0013, task 0036): the signer sends a
 * transaction's 32-byte hash to `transit/sign/<key>` over OpenBao's unix socket
 * ({@link transitSignature}) and adds the signature. No secret seed reaches this process. This
 * file holds what only the facilitator does: the AppRole login, `/health`'s state and the check.
 */

/**
 * A token with less than this left is replaced before it signs, while it still works, so no
 * signature waits on an expired one (0036 decision 10). The AWS SDK refreshes 5 minutes early too.
 */
const RELOGIN_MARGIN_MS = 5 * 60_000;
/**
 * How soon a failed check after start tries again (an assumption): OpenBao opens seconds after its
 * unit starts (ADR 0013), and `/health` shouldn't need a payment to show that it did. It stops at
 * the first pass: later, only a signature changes `signer`.
 */
const CHECK_RETRY_MS = 30_000;
/** What the check tries again after: an OpenBao that may yet open. A wrong secret ID or key stays wrong. */
const CHECK_RETRIES_ON: readonly SignerFailure[] = ["sealed", "unreachable", "timeout", "error"];
/** What the check after start signs: the hash of a text, which no transaction has. */
const CHECK_HASH = createHash("sha256").update("stellar-x402 signer check").digest();

/** `/health`'s `signer`: the outcome of the latest signature, or of the check after start. */
export type SignerState = "unchecked" | "ok" | "failed";

/** Where a failure happened: signing, or the start-up check of the key. */
export type SignerStep = "sign" | "check";

interface OpenBaoSignerOptions {
  /** The OpenBao key's own account: the fee account and the channels' signer (ADR 0013). */
  address: string;
  socketPath: string;
  /** The Transit key's name. */
  key: string;
  /** Pinned, so a rotated Transit key can't sign in place of the one on chain. */
  keyVersion: number;
  roleId: string;
  secretId: string;
  network: string;
  /**
   * The network's canonical UptoProxy, the one contract whose `settle_upto` the fee account
   * consents to (0015 slice 4 decision 6). Without it, `signAuthEntry` refuses every entry.
   */
  uptoProxy?: string;
  logger: Pick<Logger, "info" | "error">;
  metrics: NetworkMetrics;
  /** Test seam: the clock tokens expire by. */
  now?: () => number;
  /** Test seam: {@link CHECK_RETRY_MS}. */
  checkRetryMs?: number;
}

export { AuthEntryRefusedError };

export interface OpenBaoSigner extends TransactionSigner, AuthEntrySigner {
  state(): SignerState;
  /**
   * Signs a fixed value and checks it against `address`, and again while OpenBao may yet open; the
   * outcome goes to {@link state}. The retry's timer keeps no process alive.
   */
  check(): Promise<void>;
  /**
   * Stops the check's retries. The connection to OpenBao stays open: settlements still in flight
   * at shutdown sign through it while the service drains.
   */
  close(): void;
}

export function openBaoSigner(opts: OpenBaoSignerOptions): OpenBaoSigner {
  const { address, keyVersion, network, logger, metrics } = opts;
  const now = opts.now ?? Date.now;
  // Pinned at startup: the fee account consents for this network only (ADR 0017; review of #393,
  // decision 9).
  const passphrase = getNetworkPassphrase(network as Parameters<typeof getNetworkPassphrase>[0]);
  const client = openBaoClient(opts.socketPath);
  let token: { value: string; expiresAt: number } | undefined;
  let login: Promise<void> | undefined;
  let state: SignerState = "unchecked";
  let retry: NodeJS.Timeout | undefined;
  let closed = false;

  async function logIn(): Promise<void> {
    const answer = await client.post("/v1/auth/approle/login", {
      role_id: opts.roleId,
      secret_id: opts.secretId,
    });
    const auth = answer.auth as { client_token?: unknown; lease_duration?: unknown } | undefined;
    if (typeof auth?.client_token !== "string" || typeof auth.lease_duration !== "number")
      throw new SignerError("error", "OpenBao's login answer has no token or lease");
    token = { value: auth.client_token, expiresAt: now() + auth.lease_duration * 1000 };
  }

  /** A token with more than 5 minutes left; a login that fails fails the signature (0036 decision 11). */
  async function currentToken(): Promise<string> {
    if (token && token.expiresAt - now() > RELOGIN_MARGIN_MS) return token.value;
    // Signatures that need a login at once share it.
    login ??= logIn().finally(() => (login = undefined));
    await login;
    return token!.value;
  }

  /** OpenBao's signature of `hash`, checked against `address`. */
  async function signatureOf(hash: Uint8Array): Promise<Buffer> {
    return transitSignature(
      client,
      { key: opts.key, keyVersion, address, token: await currentToken() },
      hash,
    );
  }

  function failed(step: SignerStep, error: unknown): void {
    const reason = error instanceof SignerError ? error.reason : "error";
    metrics.increment("signer_failures_total", { reason, step });
    logger.error("signer_failed", { network, step, reason, error });
    state = "failed";
  }

  async function check(): Promise<void> {
    try {
      await signatureOf(CHECK_HASH);
    } catch (error) {
      failed("check", error);
      const reason = error instanceof SignerError ? error.reason : "error";
      if (!closed && CHECK_RETRIES_ON.includes(reason))
        retry = setTimeout(check, opts.checkRetryMs ?? CHECK_RETRY_MS).unref();
      return;
    }
    state = "ok";
    logger.info("signer_checked", { network, address });
  }

  return {
    address,
    async signTransaction(xdr, { networkPassphrase }) {
      const tx = TransactionBuilder.fromXDR(xdr, networkPassphrase);
      let signature: Buffer;
      try {
        signature = await signatureOf(tx.hash());
      } catch (error) {
        failed("sign", error);
        throw error;
      }
      tx.addSignature(address, signature.toString("base64"));
      state = "ok";
      return { signedTxXdr: tx.toXDR(), signerAddress: address };
    },
    /**
     * The fee account's consent to one `settle_upto` (ADR 0017 decision 1), on this signer's own
     * network. The network and the shape are checked here, beside the key, whatever the caller
     * checked: an entry of another shape is refused
     * with an {@link AuthEntryRefusedError} and never reaches OpenBao. `authorizeEntry` builds the
     * preimage, sets the expiry and checks the signature against the entry's address.
     */
    async signAuthEntry(entry, { clientEntry, expirationLedger, networkPassphrase }) {
      const problem =
        opts.uptoProxy === undefined
          ? "this facilitator settles no facilitator-delegated upto"
          : networkPassphrase !== passphrase
            ? `the entry is for another network than ${network}`
            : receiverEntryProblem(address, opts.uptoProxy, entry, clientEntry, expirationLedger);
      if (problem) throw new AuthEntryRefusedError(`refused to sign the entry: ${problem}`);
      let signed;
      try {
        signed = await authorizeEntry(
          entry,
          async (_preimage, hash) => signatureOf(hash),
          expirationLedger,
          networkPassphrase,
        );
      } catch (error) {
        failed("sign", error);
        throw error;
      }
      state = "ok";
      return signed;
    },
    state: () => state,
    check,
    close() {
      closed = true;
      clearTimeout(retry);
    },
  };
}
