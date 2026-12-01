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
 * The script's last word on an account, read from Horizon after the steps: ready with what it
 * holds, or the reason it still cannot be paid. A trustline its issuer deauthorized is such a
 * reason, and neither step fixes it. The USDC read is this issuer's, never another's of the code.
 * @param {readonly object[] | null} balances Horizon's `balances` of the account
 * @returns {{ ready: true, xlm: string, usdc: string } | { ready: false, reason: string }}
 */
export function verdict(balances) {
  if (planRecovery(balances).length > 0 || balances === null)
    return {
      ready: false,
      reason: "still not payable after the steps above: read Horizon and rerun",
    };
  const rows = /** @type {readonly Record<string, unknown>[]} */ (balances);
  const line = rows.find((b) => b["asset_code"] === USDC.code && b["asset_issuer"] === USDC.issuer);
  if (line?.["is_authorized"] === false)
    return {
      ready: false,
      reason:
        `the ${USDC.code} trustline is there but its issuer deauthorized it: only ${USDC.issuer} ` +
        "can authorize it again, nothing here fixes it",
    };
  const amount = (/** @type {Record<string, unknown> | undefined} */ row) =>
    typeof row?.["balance"] === "string" ? row["balance"] : "0";
  return {
    ready: true,
    xlm: amount(rows.find((b) => b["asset_type"] === "native")),
    usdc: amount(line),
  };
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
