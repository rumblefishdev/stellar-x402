import { Keypair, StrKey, type xdr } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  CHALLENGE_TTL_MS,
  challengeText,
  checkSep53,
  newChallengeNonce,
} from "../src/links/proof.js";
import { accountEntry } from "./link-fixtures.js";

const fields = {
  domain: "x402-facilitator.sorobanscan.com",
  network: "stellar:pubnet",
  payTo: Keypair.random().publicKey(),
  owner: "discord:412345678901234567",
  nonce: "ab".repeat(32),
  issuedAt: Date.UTC(2026, 11, 18, 10, 0, 0),
  expiresAt: Date.UTC(2026, 11, 18, 10, 5, 0),
  replacesOwner: false,
};

describe("the link challenge's text (slice 5 decision 5)", () => {
  it("names everything the signature binds, one field a line", () => {
    const text = challengeText(fields);
    expect(text.split("\n")).toEqual([
      "x402-facilitator.sorobanscan.com asks you to link a payTo to an API key owner.",
      "Signing lets that owner's API key set the amount of facilitator-delegated upto payments to this payTo.",
      "Facilitator: x402-facilitator.sorobanscan.com",
      "Network: stellar:pubnet",
      `payTo: ${fields.payTo}`,
      "Owner: discord:412345678901234567",
      `Nonce: ${"ab".repeat(32)}`,
      "Issued: 2026-12-18T10:00:00.000Z",
      "Expires: 2026-12-18T10:05:00.000Z",
    ]);
  });

  it("says the link replaces the payTo's owner, without naming it (decision 8)", () => {
    const text = challengeText({ ...fields, replacesOwner: true });
    expect(text.split("\n")[2]).toBe("This replaces the payTo's current owner.");
    expect(text.split("\n")).toHaveLength(10);
  });

  it("lives 5 minutes, with a fresh 32-byte nonce each time", () => {
    expect(CHALLENGE_TTL_MS).toBe(300_000);
    const a = newChallengeNonce();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(newChallengeNonce()).not.toBe(a);
  });
});

describe("a SEP-53 proof (ADR 0018 decision 4)", () => {
  const payTo = Keypair.random();
  const text = challengeText({ ...fields, payTo: payTo.publicKey() });
  const signed = payTo.signMessage(text);
  const reads = (entry: xdr.AccountEntry | undefined) => vi.fn(async () => entry);

  it("passes for the payTo's signature of the text, with a master key at medium weight", async () => {
    const account = reads(accountEntry(payTo.publicKey(), 1, 0));
    expect(
      await checkSep53({ payTo: payTo.publicKey(), text, signature: signed, account }),
    ).toBeUndefined();
    expect(account).toHaveBeenCalledWith(payTo.publicKey());
  });

  it("passes for a multisig master key that meets medium by itself", async () => {
    const account = reads(accountEntry(payTo.publicKey(), 2, 2));
    expect(
      await checkSep53({ payTo: payTo.publicKey(), text, signature: signed, account }),
    ).toBeUndefined();
  });

  it.each([
    ["another key's signature", () => Keypair.random().signMessage(text)],
    ["a signature of another text", () => payTo.signMessage(`${text} `)],
    ["a transaction signature of the same bytes", () => payTo.sign(Buffer.from(text))],
    ["a signature cut short", () => signed.subarray(0, 63)],
    ["no signature", () => Buffer.alloc(0)],
  ])("refuses %s, without reading the account", async (_name, signature) => {
    const account = reads(accountEntry(payTo.publicKey(), 1, 0));
    expect(
      await checkSep53({ payTo: payTo.publicKey(), text, signature: signature(), account }),
    ).toBe("link_signature_invalid");
    expect(account).not.toHaveBeenCalled();
  });

  it("refuses a contract payTo: SEP-53 has no key for it", async () => {
    const contract = StrKey.encodeContract(Buffer.alloc(32, 7));
    const account = reads(undefined);
    expect(await checkSep53({ payTo: contract, text, signature: signed, account })).toBe(
      "link_signature_invalid",
    );
  });

  it("refuses a payTo with no account on chain", async () => {
    expect(
      await checkSep53({
        payTo: payTo.publicKey(),
        text,
        signature: signed,
        account: reads(undefined),
      }),
    ).toBe("link_payto_not_found");
  });

  it.each([
    ["a retired master key (weight 0)", 0, 0],
    ["a master key below medium", 1, 2],
  ])("refuses %s", async (_name, master, medium) => {
    const account = reads(accountEntry(payTo.publicKey(), master, medium));
    expect(await checkSep53({ payTo: payTo.publicKey(), text, signature: signed, account })).toBe(
      "link_master_key_too_weak",
    );
  });

  it("lets an RPC error through, for the route to answer 503", async () => {
    const account = vi.fn(async () => {
      throw new Error("rpc down");
    });
    await expect(
      checkSep53({ payTo: payTo.publicKey(), text, signature: signed, account }),
    ).rejects.toThrow("rpc down");
  });
});
