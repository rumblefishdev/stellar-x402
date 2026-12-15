import { Account, Keypair, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { MAX_CHANNELS_PER_TX, buildCreateChannelsTx, checkChannel } from "../src/index.js";
import { ledgerEntries } from "./fake-rpc.js";

const PASSPHRASE = "Test SDF Network ; September 2015";

describe("buildCreateChannelsTx", () => {
  it("creates each channel with the reserve and makes the facilitator its only signer", () => {
    const fac = Keypair.random();
    const chans = [Keypair.random(), Keypair.random()];
    const tx = buildCreateChannelsTx({
      funder: new Account(fac.publicKey(), "10"),
      signer: fac.publicKey(),
      channels: chans,
      networkPassphrase: PASSPHRASE,
    });
    expect(tx.source).toBe(fac.publicKey());
    expect(tx.operations).toHaveLength(4);
    const [create, options] = tx.operations;
    expect(create).toMatchObject({
      type: "createAccount",
      destination: chans[0]!.publicKey(),
      startingBalance: "1.5000000",
    });
    expect(options).toMatchObject({
      type: "setOptions",
      source: chans[0]!.publicKey(),
      masterWeight: 0,
      signer: { ed25519PublicKey: fac.publicKey(), weight: 1 },
    });
  });

  it("lets another account fund the channels, so the facilitator key signs nothing", () => {
    const funder = Keypair.random();
    const fac = Keypair.random();
    const chans = [Keypair.random()];
    const tx = buildCreateChannelsTx({
      funder: new Account(funder.publicKey(), "10"),
      signer: fac.publicKey(),
      channels: chans,
      networkPassphrase: PASSPHRASE,
    });
    expect(tx.source).toBe(funder.publicKey());
    expect(tx.operations[0]).toMatchObject({
      type: "createAccount",
      destination: chans[0]!.publicKey(),
    });
    // No operation names the facilitator key as its source, so nothing needs its signature.
    expect(tx.operations[0]!.source).toBeUndefined();
    expect(tx.operations[1]).toMatchObject({
      type: "setOptions",
      source: chans[0]!.publicKey(),
      masterWeight: 0,
      signer: { ed25519PublicKey: fac.publicKey(), weight: 1 },
    });
  });

  it("limits a transaction to 19 channels (20 signatures with the funder's)", () => {
    const funder = Keypair.random().publicKey();
    const many = Array.from({ length: MAX_CHANNELS_PER_TX + 1 }, () => Keypair.random());
    expect(() =>
      buildCreateChannelsTx({
        funder: new Account(funder, "1"),
        signer: funder,
        channels: many,
        networkPassphrase: PASSPHRASE,
      }),
    ).toThrow();
  });
});

function accountEntry(signers: { key: string; weight: number }[], thresholds = [0, 0, 0, 0]) {
  return {
    signers: () =>
      signers.map(
        (s) =>
          new xdr.Signer({
            key: xdr.SignerKey.signerKeyTypeEd25519(Keypair.fromPublicKey(s.key).rawPublicKey()),
            weight: s.weight,
          }),
      ),
    thresholds: () => Buffer.from(thresholds),
  } as unknown as xdr.AccountEntry;
}

describe("checkChannel", () => {
  const fac = Keypair.random().publicKey();
  const ch = Keypair.random().publicKey();
  const rpcWith = (entry?: xdr.AccountEntry) => ({
    getLedgerEntries: async () => ledgerEntries(entry),
  });

  it("accepts a channel the facilitator can sign for", async () => {
    expect(await checkChannel(rpcWith(accountEntry([{ key: fac, weight: 1 }])), ch, fac)).toBe(
      undefined,
    );
  });

  it("reports missing accounts, missing signers and thresholds above the signer weight", async () => {
    expect(await checkChannel(rpcWith(), ch, fac)).toBe("missing");
    const other = Keypair.random().publicKey();
    expect(await checkChannel(rpcWith(accountEntry([{ key: other, weight: 1 }])), ch, fac)).toBe(
      "facilitator-not-signer",
    );
    expect(
      await checkChannel(rpcWith(accountEntry([{ key: fac, weight: 1 }], [1, 1, 2, 2])), ch, fac),
    ).toBe("thresholds-too-high");
  });

  it("requires the facilitator to be the only signer", async () => {
    const other = Keypair.random().publicKey();
    const withMaster = accountEntry([{ key: fac, weight: 1 }], [1, 0, 0, 0]);
    expect(await checkChannel(rpcWith(withMaster), ch, fac)).toBe("master-key-active");
    const shared = accountEntry([
      { key: fac, weight: 1 },
      { key: other, weight: 1 },
    ]);
    expect(await checkChannel(rpcWith(shared), ch, fac)).toBe("extra-signer");
    const zeroWeight = accountEntry([
      { key: fac, weight: 1 },
      { key: other, weight: 0 },
    ]);
    expect(await checkChannel(rpcWith(zeroWeight), ch, fac)).toBe(undefined);
  });

  it("throws RPC errors other than not-found instead of reporting missing", async () => {
    const flaky = { getLedgerEntries: async () => Promise.reject(new Error("fetch failed")) };
    await expect(checkChannel(flaky, ch, fac)).rejects.toThrow("fetch failed");
  });
});
