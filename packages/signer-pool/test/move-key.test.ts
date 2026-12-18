import { Account, Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { MAX_MOVE_CHANNELS, buildMoveKeyTx, type MoveKeyOptions } from "../src/index.js";

const PASSPHRASE = "Test SDF Network ; September 2015";
const oldKey = Keypair.random().publicKey();
const newKey = Keypair.random().publicKey();
const channels = [Keypair.random().publicKey(), Keypair.random().publicKey()];

const intact = (over: Partial<MoveKeyOptions> = {}) =>
  buildMoveKeyTx({
    mode: "intact",
    source: new Account(oldKey, "10"),
    oldKey,
    newKey,
    channels,
    networkPassphrase: PASSPHRASE,
    ...over,
  });

const fallback = (over: Partial<MoveKeyOptions> = {}) =>
  buildMoveKeyTx({
    mode: "fallback",
    source: new Account(newKey, "10"),
    oldKey,
    newKey,
    channels,
    merge: true,
    networkPassphrase: PASSPHRASE,
    ...over,
  });

const swapOf = (ch: string) => [
  { type: "setOptions", source: ch, signer: { ed25519PublicKey: oldKey, weight: 0 } },
  {
    type: "setOptions",
    source: ch,
    signer: { ed25519PublicKey: newKey, weight: 1 },
    lowThreshold: 0,
    medThreshold: 0,
    highThreshold: 0,
  },
];

describe("buildMoveKeyTx, intact mode", () => {
  it("creates the new account, swaps each channel's signer and merges the old fee account last", () => {
    const { tx, signers } = intact();
    expect(tx.source).toBe(oldKey);
    expect(tx.operations).toMatchObject([
      { type: "createAccount", destination: newKey, startingBalance: "1.0000000" },
      ...swapOf(channels[0]!),
      ...swapOf(channels[1]!),
      { type: "accountMerge", destination: newKey },
    ]);
    // The old fee account is the transaction's source, so the create and the merge name none.
    expect(tx.operations[0]!.source).toBeUndefined();
    expect(tx.operations.at(-1)!.source).toBeUndefined();
    expect(signers).toEqual([oldKey]);
  });

  it("removes the old key before it adds the new one, so a channel never needs more reserve", () => {
    const [, remove, add] = intact().tx.operations;
    expect(remove).toMatchObject({ signer: { ed25519PublicKey: oldKey, weight: 0 } });
    expect(add).toMatchObject({ signer: { ed25519PublicKey: newKey, weight: 1 } });
  });

  // 0099 decision 31: a merge the chain would refuse fails every swap with it.
  it("leaves the merge out when told it can't apply, and still swaps every channel", () => {
    const { tx, signers } = intact({ merge: false });
    expect(tx.operations).toMatchObject([
      { type: "createAccount", destination: newKey },
      ...swapOf(channels[0]!),
      ...swapOf(channels[1]!),
    ]);
    expect(tx.operations.map((op) => op.type)).not.toContain("accountMerge");
    expect(signers).toEqual([oldKey]);
  });

  // 0099 decision 32: a thief's higher thresholds would leave the new key below them.
  it("sets each channel's thresholds back to 0 in the operation that adds the new key", () => {
    const [, remove, add] = intact().tx.operations;
    // The SDK reads an unset threshold back as null.
    expect((remove as { highThreshold?: number | null }).highThreshold).toBeNull();
    expect(add).toMatchObject({ lowThreshold: 0, medThreshold: 0, highThreshold: 0 });
  });

  it("still creates and merges when every channel was lost", () => {
    const { tx } = intact({ channels: [] });
    expect(tx.operations.map((op) => op.type)).toEqual(["createAccount", "accountMerge"]);
  });

  it("moves 49 channels in 100 operations and refuses a 50th", () => {
    const many = Array.from({ length: MAX_MOVE_CHANNELS }, () => Keypair.random().publicKey());
    expect(intact({ channels: many }).tx.operations).toHaveLength(100);
    expect(() => intact({ channels: [...many, Keypair.random().publicKey()] })).toThrow(/49/);
  });

  it("refuses a source other than the old fee account", () => {
    expect(() => intact({ source: new Account(newKey, "10") })).toThrow(/source/);
  });
});

describe("buildMoveKeyTx, fallback mode", () => {
  it("is sourced from the new account, creates nothing and merges the old fee account as its own source", () => {
    const { tx, signers } = fallback();
    expect(tx.source).toBe(newKey);
    expect(tx.operations).toMatchObject([
      ...swapOf(channels[0]!),
      ...swapOf(channels[1]!),
      { type: "accountMerge", destination: newKey, source: oldKey },
    ]);
    expect(signers).toEqual([oldKey, newKey]);
  });

  it("leaves the merge out when the old fee account is gone", () => {
    const { tx, signers } = fallback({ merge: false });
    expect(tx.operations.map((op) => op.type)).toEqual(Array(4).fill("setOptions"));
    expect(signers).toEqual([oldKey, newKey]);
  });

  it("refuses to build an empty transaction", () => {
    expect(() => fallback({ channels: [], merge: false })).toThrow(/nothing/);
  });

  it("refuses a source other than the new account", () => {
    expect(() => fallback({ source: new Account(oldKey, "10") })).toThrow(/source/);
  });
});

describe("buildMoveKeyTx, inputs", () => {
  it("refuses the same key as old and new", () => {
    expect(() => intact({ newKey: oldKey })).toThrow(/differ/);
  });

  it("refuses a channel listed twice", () => {
    expect(() => intact({ channels: [channels[0]!, channels[0]!] })).toThrow(/twice/);
  });

  it("refuses a channel that is the old or the new key's account", () => {
    expect(() => intact({ channels: [oldKey] })).toThrow(/channel/);
    expect(() => intact({ channels: [newKey] })).toThrow(/channel/);
  });

  it("uses the given fee per operation and timeout", () => {
    const { tx } = intact({ fee: 1000, timeoutSeconds: 60 });
    expect(tx.fee).toBe(String(1000 * tx.operations.length));
    const { maxTime, minTime } = tx.timeBounds!;
    expect(Number(maxTime) - Math.floor(Date.now() / 1000)).toBeLessThanOrEqual(60);
    expect(Number(minTime)).toBe(0);
  });
});
