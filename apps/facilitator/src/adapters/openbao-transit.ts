import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { Agent, request } from "undici";

/**
 * A signature from OpenBao's Transit engine, over its unix socket, checked against the key's
 * account (ADR 0013, task 0036). The facilitator's settlement signer and the key move CLI (task
 * 0099 decision 18) both sign through it; each brings its own token, so no login lives here.
 */

/**
 * How long one request to OpenBao may take. The slowest of 10,000 measured signatures at half a
 * CPU took 286 ms (0036 decision 13); a hung OpenBao must not hold a channel longer.
 */
export const REQUEST_TIMEOUT_MS = 1_000;

/**
 * Why OpenBao didn't give a usable signature, for the logs and `signer_failures_total`:
 * `sealed` (503), `denied` (403: an expired, revoked or unauthorised token, or, where lockout is
 * on, an AppRole locked after 5 failed logins; `deploy/openbao/config.hcl` turns it off), `refused` (another 4xx, e.g. a wrong secret ID), `error` (a 5xx, such as an audit log it can't write, or an answer
 * without a signature), `timeout`, `unreachable` (no socket), `address_mismatch` (signed by a key
 * other than the configured address's).
 */
export type SignerFailure =
  "sealed" | "denied" | "refused" | "error" | "timeout" | "unreachable" | "address_mismatch";

export class SignerError extends Error {
  override readonly name = "SignerError";
  constructor(
    readonly reason: SignerFailure,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/** One connection to OpenBao's socket, made once by its user and shared by its requests. */
export interface OpenBaoClient {
  /** POSTs `payload` to `path`; a non-200 answer or no answer throws a {@link SignerError}. */
  post(
    path: string,
    payload: unknown,
    headers?: Record<string, string>,
  ): Promise<Record<string, unknown>>;
  /** GETs `path`, with the same errors as {@link OpenBaoClient.post}. */
  get(path: string, headers?: Record<string, string>): Promise<Record<string, unknown>>;
  /** Closes the connection, so a one-off process can exit. */
  close(): Promise<void>;
}

export function openBaoClient(socketPath: string): OpenBaoClient {
  const dispatcher = new Agent({ connect: { socketPath } });
  async function send(
    method: "GET" | "POST",
    path: string,
    payload: unknown,
    headers: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    let res: Awaited<ReturnType<typeof request>>;
    let text: string;
    try {
      // The host names nothing: the socket is the address.
      res = await request(`http://openbao${path}`, {
        method,
        dispatcher,
        headers: { "content-type": "application/json", ...headers },
        ...(method === "POST" && { body: JSON.stringify(payload) }),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      text = await res.body.text();
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError")
        throw new SignerError(
          "timeout",
          `OpenBao didn't answer ${path} within ${REQUEST_TIMEOUT_MS} ms`,
        );
      // No socket (ENOENT), nobody listening (ECONNREFUSED), or the connection dropped.
      const code = (error as NodeJS.ErrnoException).code ?? (error as Error).name;
      throw new SignerError("unreachable", `OpenBao can't be reached (${code})`, {
        cause: error,
      });
    }
    if (res.statusCode === 200) return JSON.parse(text) as Record<string, unknown>;
    const said = `OpenBao answered ${res.statusCode} on ${path}: ${text.slice(0, 200)}`;
    if (res.statusCode === 503) throw new SignerError("sealed", said);
    if (res.statusCode === 403) throw new SignerError("denied", said);
    if (res.statusCode < 500) throw new SignerError("refused", said);
    throw new SignerError("error", said);
  }
  return {
    post: (path, payload, headers = {}) => send("POST", path, payload, headers),
    get: (path, headers = {}) => send("GET", path, undefined, headers),
    close: () => dispatcher.close(),
  };
}

/** Which Transit key signs, which account it must be, and the token that may use it. */
export interface TransitKey {
  /** The Transit key's name. */
  key: string;
  /** Pinned, so a rotated Transit key can't sign in place of the one on chain. */
  keyVersion: number;
  /** The key's own account on chain: the signature must verify against it. */
  address: string;
  token: string;
}

/** OpenBao's signature of `hash` with `signer.key`, checked against `signer.address`. */
export async function transitSignature(
  client: OpenBaoClient,
  signer: TransitKey,
  hash: Uint8Array,
): Promise<Buffer> {
  const { key, keyVersion, address, token } = signer;
  const answer = await client.post(
    `/v1/transit/sign/${key}`,
    { input: Buffer.from(hash).toString("base64"), key_version: keyVersion },
    { "X-Vault-Token": token },
  );
  const prefix = `vault:v${keyVersion}:`;
  const signature = (answer.data as { signature?: unknown } | undefined)?.signature;
  if (typeof signature !== "string" || !signature.startsWith(prefix))
    throw new SignerError("error", `OpenBao's answer has no ${prefix} signature`);
  const bytes = Buffer.from(signature.slice(prefix.length), "base64");
  if (!Keypair.fromPublicKey(address).verify(hash, bytes))
    throw new SignerError("address_mismatch", `OpenBao signed with a key other than ${address}'s`);
  return bytes;
}

/**
 * The account of Transit key `key` at `keyVersion`: its ed25519 public key, read with `token`
 * (`transit/keys/<key>`). The key move CLI names the new key and reads its address here, so no
 * address is typed by hand (task 0099); every signature is still checked against it.
 */
export async function transitPublicKey(
  client: OpenBaoClient,
  key: string,
  keyVersion: number,
  token: string,
): Promise<string> {
  const answer = await client.get(`/v1/transit/keys/${key}`, { "X-Vault-Token": token });
  const data = answer.data as
    { type?: unknown; keys?: Record<string, { public_key?: unknown } | undefined> } | undefined;
  if (data?.type !== "ed25519")
    throw new SignerError("error", `Transit key ${key} isn't an ed25519 key`);
  const publicKey = data.keys?.[String(keyVersion)]?.public_key;
  if (typeof publicKey !== "string")
    throw new SignerError("error", `Transit key ${key} has no version ${keyVersion}`);
  const raw = Buffer.from(publicKey, "base64");
  if (raw.length !== 32)
    throw new SignerError("error", `Transit key ${key}'s public key isn't 32 bytes`);
  return StrKey.encodeEd25519PublicKey(raw);
}
