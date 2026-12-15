import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * The testnet buyer that holds USDC, from `.env.e2e-testnet` at the repo root (git-ignored) or the
 * file `E2E_ENV_FILE` names: the same buyer `apps/mcp-local/e2e` pays with. Friendbot gives XLM
 * only: the MCP area pays deployed sellers in USDC, and a payment refused for a USDC trustline
 * needs a payer that holds some.
 */
export function usdcBuyer(): { publicKey: string; secret: string } {
  const file =
    process.env.E2E_ENV_FILE || fileURLToPath(new URL("../../.env.e2e-testnet", import.meta.url));
  const values = new Map<string, string>();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    // `KEY=value`, with an optional `export ` and the value in matching quotes or none.
    const match = /^(?:export\s+)?([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (match) values.set(match[1]!, match[2]!.trim().replace(/^(["'])(.*)\1$/, "$2"));
  }
  const publicKey = values.get("E2E_BUYER_PUBLIC");
  const secret = values.get("E2E_BUYER_SECRET");
  if (!publicKey || !secret)
    throw new Error(`E2E_BUYER_PUBLIC or E2E_BUYER_SECRET is missing from ${file}`);
  return { publicKey, secret };
}
