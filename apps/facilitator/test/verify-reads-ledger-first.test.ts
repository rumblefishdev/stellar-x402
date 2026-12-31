import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { STELLAR_NETWORKS } from "@stellar-x402/config";
import { RpcUnavailableError, type SorobanRpc } from "@stellar-x402/signer-pool";
import type { PaymentRequirements, VerifyResponse } from "@x402/core/types";
import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { buildVerifier } from "../src/main.js";
import { buildRpc } from "../src/rpc.js";
import { memoryMetrics } from "../src/metrics.js";
import { feeSettings } from "../src/settlement/fees.js";
import { AMOUNT_ZERO_REASON } from "../src/settlement/verify.js";
import { signerEnv } from "./fake-openbao.js";
import { transferPayload } from "./payment.js";

const network = STELLAR_NETWORKS.testnet;
const payer = Keypair.random().publicKey();
const payTo = Keypair.random().publicKey();
const CURRENT = 1_000;

const requirements: PaymentRequirements = {
  scheme: "exact",
  network,
  asset: StrKey.encodeContract(Buffer.alloc(32, 7)),
  amount: "1000",
  payTo,
  maxTimeoutSeconds: 60,
  extra: {},
};
const config = parseConfig({
  ...signerEnv(Keypair.random().publicKey()),
  DATABASE_URL: "postgres://db.internal/x402",
  CLIENT_IP: "socket",
  SEARCH_MODEL_URL: "http://127.0.0.1:9",
  CHANNELS: Keypair.random().publicKey(),
  RPC_URLS: "https://rpc-a.example",
});
const payment = () => transferPayload({ payer, payTo, requirements }, CURRENT + 12);

/** `/verify`'s wiring over one RPC URL, with the order in which it calls the two that matter here. */
function setup(answer: VerifyResponse = { isValid: true, payer }) {
  const order: string[] = [];
  const latestLedger = vi.fn(async () => {
    order.push("latestLedger");
    return { sequence: CURRENT, closeTime: String(Date.now() / 1000) };
  });
  const scheme = {
    verify: vi.fn(async () => {
      order.push("upstream");
      return answer;
    }),
  };
  const logger = { warn: vi.fn() };
  const rpc = buildRpc(
    config,
    logger,
    () => ({ getLatestLedger: latestLedger }) as unknown as SorobanRpc,
  );
  const verify = buildVerifier(
    config,
    rpc,
    feeSettings(config.fees),
    { ...logger, info: vi.fn() },
    memoryMetrics().for({ network }),
    { makeScheme: () => scheme },
  );
  return { verify, order, latestLedger, scheme };
}

describe("/verify reads the ledger before upstream", () => {
  it("reads it once, first, for a payment it accepts", async () => {
    const { verify, order } = setup();
    await expect(verify(payment(), requirements)).resolves.toEqual({ isValid: true, payer });
    expect(order).toEqual(["latestLedger", "upstream"]);
  });

  it("reads it once, first, for a payment upstream refuses", async () => {
    const invalidReason = "invalid_exact_stellar_payload_wrong_amount";
    const { verify, order } = setup({ isValid: false, invalidReason, payer });
    await expect(verify(payment(), requirements)).resolves.toMatchObject({ invalidReason });
    expect(order).toEqual(["latestLedger", "upstream"]);
  });

  it("answers no verdict, without asking upstream, when the ledger can't be read", async () => {
    const { verify, latestLedger, scheme } = setup();
    latestLedger.mockRejectedValue(new Error("rpc down"));
    await expect(verify(payment(), requirements)).rejects.toBeInstanceOf(RpcUnavailableError);
    expect(scheme.verify).not.toHaveBeenCalled();
  });

  it.each([
    ["invalid_network", { network: STELLAR_NETWORKS.pubnet }],
    [AMOUNT_ZERO_REASON, { amount: "0" }],
  ])("answers %s without a read", async (invalidReason, wrong) => {
    const { verify, order } = setup();
    await expect(verify(payment(), { ...requirements, ...wrong })).resolves.toMatchObject({
      isValid: false,
      invalidReason,
    });
    expect(order).toEqual([]);
  });
});
