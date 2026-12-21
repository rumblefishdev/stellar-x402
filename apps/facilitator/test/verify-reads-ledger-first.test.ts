import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { STELLAR_NETWORKS } from "@stellar-x402/config";
import { FakeRpc } from "@stellar-x402/signer-pool/testing";
import type { PaymentRequirements, VerifyResponse } from "@x402/core/types";
import { describe, expect, it, vi } from "vitest";
import { memoryMetrics } from "../src/metrics.js";
import {
  AMOUNT_ZERO_REASON,
  createChecker,
  createVerifier,
  type VerifierDeps,
} from "../src/settlement/verify.js";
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
const payment = () => transferPayload({ payer, payTo, requirements }, CURRENT + 12);

/** The verifier's dependencies, with the order in which it calls the two that matter here. */
function setup(answer: VerifyResponse = { isValid: true, payer }) {
  const order: string[] = [];
  const latestLedger = vi.fn(async () => {
    order.push("latestLedger");
    return CURRENT;
  });
  const upstream = {
    verify: vi.fn(async () => {
      order.push("upstream");
      return answer;
    }),
  };
  const deps: VerifierDeps = {
    network,
    upstream,
    facilitator: Keypair.random().publicKey(),
    channels: [Keypair.random().publicKey()],
    minValidityLedgers: 12,
    maxValidityLedgers: 66,
    latestLedger,
    missingTrustline: async () => undefined,
    nonceUsed: async () => false,
    metrics: memoryMetrics().for({ network }),
    logger: { warn: () => {} },
    assets: { kind: async () => "wasm" },
    rpc: new FakeRpc({}),
  };
  return { deps, order, latestLedger, upstream };
}

describe.each([
  ["createVerifier", createVerifier],
  ["createChecker", createChecker],
])("%s reads the ledger before upstream", (_, create) => {
  it("reads it once, first, for a payment it accepts", async () => {
    const { deps, order } = setup();
    await create(deps)(payment(), requirements);
    expect(order).toEqual(["latestLedger", "upstream"]);
  });

  it("reads it once, first, for a payment upstream refuses", async () => {
    const { deps, order } = setup({
      isValid: false,
      invalidReason: "invalid_exact_stellar_payload_wrong_amount",
      payer,
    });
    await create(deps)(payment(), requirements);
    expect(order).toEqual(["latestLedger", "upstream"]);
  });

  it("waits for the ledger's answer before it asks upstream", async () => {
    const { deps, latestLedger, upstream } = setup();
    let answer!: (ledger: number) => void;
    latestLedger.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const checked = create(deps)(payment(), requirements);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(latestLedger).toHaveBeenCalledTimes(1);
    expect(upstream.verify).not.toHaveBeenCalled();
    answer(CURRENT);
    await checked;
    expect(upstream.verify).toHaveBeenCalledTimes(1);
  });

  it("throws the read's own error, without asking upstream", async () => {
    const { deps, latestLedger, upstream } = setup();
    const down = new Error("rpc down");
    latestLedger.mockRejectedValue(down);
    await expect(create(deps)(payment(), requirements)).rejects.toBe(down);
    expect(latestLedger).toHaveBeenCalledTimes(1);
    expect(upstream.verify).not.toHaveBeenCalled();
  });

  it.each([
    ["another network", { network: STELLAR_NETWORKS.pubnet }],
    ["amount 0", { amount: "0" }],
  ])("reads no ledger for a payment refused for %s", async (_, wrong) => {
    const { deps, order } = setup();
    await create(deps)(payment(), { ...requirements, ...wrong });
    expect(order).toEqual([]);
  });
});

describe("the free checks' answers", () => {
  it.each([
    ["invalid_network", { network: STELLAR_NETWORKS.pubnet }],
    [AMOUNT_ZERO_REASON, { amount: "0" }],
  ])("still are %s when the ledger can't be read", async (invalidReason, wrong) => {
    const { deps, latestLedger } = setup();
    latestLedger.mockRejectedValue(new Error("rpc down"));
    await expect(
      createVerifier(deps)(payment(), { ...requirements, ...wrong }),
    ).resolves.toMatchObject({ isValid: false, invalidReason });
  });
});
