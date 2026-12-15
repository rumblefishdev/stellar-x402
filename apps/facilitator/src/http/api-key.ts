import { isApiKey } from "@stellar-x402/api-keys";

/** `Authorization: Bearer <key>` (RFC 6750); the scheme's case is free, as RFC 9110 has it. */
const BEARER = /^Bearer +(\S+)$/i;

/**
 * The key of an `Authorization` header, or `undefined` when the header holds anything but
 * `Bearer` and one well-formed key. A key that isn't well-formed can't be in the registry, so it
 * is refused without a read.
 */
export function bearerApiKey(authorization: string): string | undefined {
  const key = BEARER.exec(authorization)?.[1];
  return key !== undefined && isApiKey(key) ? key : undefined;
}
