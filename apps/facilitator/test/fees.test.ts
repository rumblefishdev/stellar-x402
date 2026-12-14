import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { ConfigError, parseConfig } from "../src/config.js";
import { feeSettings } from "../src/settlement/fees.js";
import { signerEnv } from "./fake-openbao.js";

const env = {
  ...signerEnv(Keypair.random().publicKey()),
  DATABASE_URL: "postgres://db.internal/x402",
  CLIENT_IP: "socket",
  RPC_URLS: "http://127.0.0.1:9",
  SEARCH_MODEL_URL: "http://127.0.0.1:9",
  CHANNELS: Keypair.random().publicKey(),
};

describe("feeSettings (AD-10)", () => {
  it("feeds one ceiling and one fixed inclusion bid to upstream and the pool", async () => {
    const config = parseConfig({
      ...env,
      MAX_FEE_STROOPS: "300000",
      INCLUSION_FEE_STROOPS: "500",
    });
    const fees = feeSettings(config.fees);
    expect(fees.maxFeeStroops).toBe(300_000);
    expect(fees.inclusionFee).toBe(500);
    expect(fees.pool).toEqual({
      maxFeeStroops: 300_000,
      inclusionFee: 500,
    });
  });

  it("refuses fee settings a number can't hold", () => {
    const tooLarge = String(BigInt(Number.MAX_SAFE_INTEGER) + 1n);
    for (const name of ["MAX_FEE_STROOPS", "INCLUSION_FEE_STROOPS", "UPTO_MAX_FEE_STROOPS"]) {
      expect(() => parseConfig({ ...env, [name]: tooLarge }), name).toThrow(ConfigError);
    }
    // Every spend budget, an account plan's included, must hold one settlement at the ceiling.
    const max = String(Number.MAX_SAFE_INTEGER);
    const budgets = Object.fromEntries(
      [
        "SPEND_GLOBAL_STROOPS",
        "SPEND_PER_PAYER_STROOPS",
        "SPEND_PER_PAY_TO_STROOPS",
        "SPEND_PER_ASSET_STROOPS",
        "SPEND_PER_ASSET_OTHER_STROOPS",
        "SPEND_TIER_OTHER_STROOPS",
        "SPEND_FREE_STROOPS",
      ].map((name) => [name, max]),
    );
    const plans = { ACCOUNT_PLANS: `free:1000:${max}` };
    // `upto`'s ceiling is at least the `exact` one, so it rises with it.
    const fees = { MAX_FEE_STROOPS: max, UPTO_MAX_FEE_STROOPS: max };
    expect(() => parseConfig({ ...env, ...budgets, ...plans, ...fees })).not.toThrow();
  });
});
