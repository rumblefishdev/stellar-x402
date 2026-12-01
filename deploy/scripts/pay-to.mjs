// @ts-check
// What restore-pay-to.mjs decides without the network (task 0042), apart from it so tests read it.
import { StrKey } from "@stellar/stellar-sdk";

/**
 * Testnet USDC as a classic asset, the one the sellers take: the same code and issuer as
 * `uptime.sellers.asset` in infra/envs/production.json, whose trustline the sellers probe reads (a
 * test ties the two).
 */
export const USDC = /** @type {const} */ ({
  code: "USDC",
  issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
});

/**
 * The steps an account still needs before it can be paid in USDC: `fund` when it does not exist
 * (`balances` is null), `trust` when it holds no trustline to the asset. An account that needs
 * none is left alone, so a rerun changes nothing.
 * @param {readonly object[] | null} balances Horizon's `balances` of the account
 * @returns {("fund" | "trust")[]}
 */
export function planRecovery(balances) {
  if (balances === null) return ["fund", "trust"];
  const trusted = balances.some((balance) => {
    const b = /** @type {{ asset_code?: unknown, asset_issuer?: unknown }} */ (balance);
    return b.asset_code === USDC.code && b.asset_issuer === USDC.issuer;
  });
  return trusted ? [] : ["trust"];
}

/**
 * Whether the account's USDC trustline exists but the issuer deauthorized it. Neither step fixes
 * that: only the issuer can authorize it again, and until then no payment reaches the account.
 * @param {readonly object[]} balances Horizon's `balances` of the account
 */
export function trustlineRevoked(balances) {
  return balances.some((balance) => {
    const b =
      /** @type {{ asset_code?: unknown, asset_issuer?: unknown, is_authorized?: unknown }} */ (
        balance
      );
    return (
      b.asset_code === USDC.code && b.asset_issuer === USDC.issuer && b.is_authorized === false
    );
  });
}

/**
 * The one secret key in `text`: a bare `S...`, or a JSON value holding one, as Secrets Manager
 * returns a key-value secret. Throws without repeating the text, which may hold the key.
 * @param {string} text
 * @returns {string}
 */
export function secretFrom(text) {
  const found = new Set(
    (text.match(/\bS[A-Z2-7]{55}\b/g) ?? []).filter((s) => StrKey.isValidEd25519SecretSeed(s)),
  );
  if (found.size !== 1)
    throw new Error(
      `expected one Stellar secret key (S...) on stdin, bare or inside JSON, found ${found.size}`,
    );
  return /** @type {string} */ ([...found][0]);
}
