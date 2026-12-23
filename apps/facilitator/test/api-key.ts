import { apiKeyHash, newApiKey } from "@stellar-x402/api-keys";
import type { Stores } from "../src/ports/index.js";

/**
 * Registers a key for `owner`, as the operator's script does, and resolves the header that sends
 * it: `/verify` and `/settle` need one on both Stellar networks.
 */
export async function registeredKey(
  stores: Stores,
  owner = "operator:acme",
): Promise<{ authorization: string }> {
  const key = newApiKey();
  if (!(await stores.apiKeys.issue({ hash: apiKeyHash(key), owner, now: Date.now() })))
    throw new Error(`${owner} already has an active key`);
  return { authorization: `Bearer ${key}` };
}
