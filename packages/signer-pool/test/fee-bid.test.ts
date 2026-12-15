import { Address, FeeBumpTransaction, StrKey, xdr, type rpc } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { SettlementSubmitter, type SubmitterOptions } from "../src/index.js";
import { keypairSigner } from "./testing.js";
import { FakeRpc, channels, facilitator } from "./fake-rpc.js";

const PASSPHRASE = "Test SDF Network ; September 2015";

const call = () => ({
  func: xdr.HostFunction.hostFunctionTypeInvokeContract(
    new xdr.InvokeContractArgs({
      contractAddress: Address.fromString(StrKey.encodeContract(Buffer.alloc(32, 7))).toScAddress(),
      functionName: "settle_upto",
      args: [],
    }),
  ),
  auth: [],
});

function setup(opts: Partial<SubmitterOptions> = {}, n = 1) {
  const fake = new FakeRpc(
    Object.fromEntries([
      [facilitator.publicKey(), 500n],
      ...channels.map((c, i) => [c, BigInt(1000 * (i + 1))]),
    ]),
  );
  const submitter = new SettlementSubmitter({
    rpc: fake,
    networkPassphrase: PASSPHRASE,
    signer: keypairSigner(facilitator),
    channels: channels.slice(0, n),
    inclusionFee: 100,
    now: () => fake.closeTime * 1000,
    sleep: async () => {},
    ...opts,
  });
  return { fake, submitter };
}

/** The inclusion fee bid of each sent envelope: the inner fee minus the simulated resource fee. */
const bids = (fake: FakeRpc) =>
  fake.sent.map((t) => Number((t as FeeBumpTransaction).innerTransaction.fee) - fake.resourceFee);

describe("the inclusion fee bid", () => {
  it("stays the base bid while calls wait for a channel", async () => {
    const { fake, submitter } = setup();
    // One channel and four calls: 3, 2, 1 and 0 calls wait when each envelope is built.
    await Promise.all(Array.from({ length: 4 }, () => submitter.submit(call())));
    expect(bids(fake)).toEqual([100, 100, 100, 100]);
  });

  it("counts the bid twice under a fee bump, not three times", async () => {
    // 40,000 + 2 x 100 = 40,200 fits exactly.
    const { submitter } = setup({ maxFeeStroops: 40_200 });
    expect((await submitter.submit(call())).status).toBe("success");
  });

  it("bids from getFeeStats by default", async () => {
    const { fake, submitter } = setup({ inclusionFee: undefined });
    fake.feeStats = {
      sorobanInclusionFee: { p90: "300" },
    } as unknown as rpc.Api.GetFeeStatsResponse;
    await submitter.submit(call());
    expect(bids(fake)).toEqual([300]);
  });
});
