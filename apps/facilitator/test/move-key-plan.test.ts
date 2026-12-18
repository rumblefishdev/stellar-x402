import { Keypair, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  BASE_RESERVE_STROOPS,
  FALLBACK_REFILL_STROOPS,
  MAX_SEQUENCE,
  STROOPS_PER_XLM,
  checkAfter,
  planMove,
  viewOf,
  type AccountView,
  type PlanInput,
} from "../src/move-key/plan.js";

const key = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n)).publicKey();
const OLD = key(1);
const NEW = key(2);
const THIEF = key(3);
const CH = [key(11), key(12), key(13)];

/** An account; by default its own key signs alone, with thresholds 0. */
function account(address: string, over: Partial<AccountView> = {}): AccountView {
  return {
    address,
    sequence: "7",
    balance: 100n * STROOPS_PER_XLM,
    minBalance: 2n * BASE_RESERVE_STROOPS,
    sellingLiabilities: 0n,
    masterWeight: 1,
    thresholds: { low: 0, medium: 0, high: 0 },
    signers: new Map(),
    subEntries: 0,
    sponsoring: 0,
    flags: 0,
    ...over,
  };
}

/** A channel as setup leaves it: master weight 0, the old key its only signer. */
const channel = (address: string, over: Partial<AccountView> = {}) =>
  account(address, {
    balance: 15_000_000n,
    minBalance: 3n * BASE_RESERVE_STROOPS,
    masterWeight: 0,
    signers: new Map([[OLD, 1]]),
    ...over,
  });

function input(over: Partial<PlanInput> = {}): PlanInput {
  return {
    oldKey: OLD,
    newKey: NEW,
    channels: CH,
    oldFeeAccount: account(OLD),
    newAccount: undefined,
    channelAccounts: new Map(CH.map((ch) => [ch, channel(ch)])),
    feePerOp: 100n,
    latestLedger: 1_000,
    ...over,
  };
}

describe("planMove", () => {
  it("moves intact from a fee account that can pay and that the old key signs alone", () => {
    const plan = planMove(input());

    expect(plan).toMatchObject({ mode: "intact", source: OLD, move: CH, lost: [], merge: true });
    expect(plan.problems).toEqual([]);
    expect(plan.why).toBeUndefined();
    expect(plan.create).toBeUndefined();
    // The create, two swaps per channel and the merge.
    expect(plan.feeStroops).toBe(8n * 100n);
  });

  it("stays intact when a thief added a signer but the old key still signs alone: the merge deletes it", () => {
    const plan = planMove(
      input({ oldFeeAccount: account(OLD, { signers: new Map([[THIEF, 1]]) }) }),
    );

    expect(plan.mode).toBe("intact");
  });

  // 0099 decision 31 (Stan's review of #395): a merge the chain refuses would fail every swap with
  // it, so the plan leaves it out and still moves the channels.
  it.each<[string, Partial<AccountView>, string]>([
    ["a trustline", { subEntries: 1 }, "1 trustlines, offers or data entries"],
    ["a sponsorship", { sponsoring: 2 }, "it sponsors 2 entries"],
    ["AUTH_IMMUTABLE", { flags: 4 }, "AUTH_IMMUTABLE"],
    ["a sequence past the next ledger's start", { sequence: String(1_001n << 32n) }, "too far"],
  ])("stays intact without the merge when the old fee account has %s", (_case, over, noMerge) => {
    const plan = planMove(input({ oldFeeAccount: account(OLD, over) }));

    expect(plan).toMatchObject({ mode: "intact", source: OLD, move: CH, merge: false });
    expect(plan.noMerge).toContain(noMerge);
    expect(plan.problems).toEqual([]);
    // The create and two swaps per channel, no merge.
    expect(plan.feeStroops).toBe(7n * 100n);
  });

  it("merges an old fee account whose only sub-entries are signers, and a sequence just short", () => {
    const plan = planMove(
      input({
        oldFeeAccount: account(OLD, {
          signers: new Map([[THIEF, 1]]),
          subEntries: 1,
          sequence: String((1_001n << 32n) - 2n),
        }),
      }),
    );

    expect(plan).toMatchObject({ mode: "intact", merge: true });
    expect(plan.noMerge).toBeUndefined();
  });

  it("goes fallback without the merge when the thief bumped the fee account's sequence to its maximum", () => {
    const plan = planMove(
      input({ oldFeeAccount: account(OLD, { sequence: String(MAX_SEQUENCE) }) }),
    );

    expect(plan).toMatchObject({ mode: "fallback", source: NEW, move: CH, merge: false });
    expect(plan.why).toContain("sequence number is at its maximum");
    expect(plan.noMerge).toContain("too far");
    expect(plan.create).toMatchObject({ address: NEW, amountXlm: "100" });
    expect(plan.problems).toEqual([]);
    // Two swaps per channel, no create (the outside wallet's) and no merge.
    expect(plan.feeStroops).toBe(6n * 100n);
  });

  it("stays intact, without the merge, one below the maximum sequence", () => {
    const plan = planMove(
      input({ oldFeeAccount: account(OLD, { sequence: String(MAX_SEQUENCE - 1n) }) }),
    );

    expect(plan).toMatchObject({ mode: "intact", source: OLD, merge: false });
    expect(plan.why).toBeUndefined();
    expect(plan.noMerge).toContain("too far");
  });

  it("leaves the merge out in fallback too, when the chain would refuse it", () => {
    const plan = planMove(
      input({
        oldFeeAccount: account(OLD, { balance: 2n * STROOPS_PER_XLM, subEntries: 1 }),
      }),
    );

    expect(plan).toMatchObject({ mode: "fallback", merge: false });
    expect(plan.noMerge).toContain("trustlines");
    expect(plan.feeStroops).toBe(6n * 100n);
  });

  it("says a move that already landed is why there is nothing to move", () => {
    const plan = planMove(
      input({
        oldFeeAccount: undefined,
        newAccount: account(NEW, { balance: FALLBACK_REFILL_STROOPS }),
        channelAccounts: new Map(
          CH.map((ch) => [ch, channel(ch, { signers: new Map([[NEW, 1]]) })]),
        ),
      }),
    );

    expect(plan.problems.join()).toContain(`if a move already landed, ${NEW} holds what it moved`);
  });

  it("goes fallback, merging, when the fee account can't pay above its reserve", () => {
    // 1 XLM for the create and 800 stroops of fee, above a 1 XLM reserve.
    const plan = planMove(
      input({ oldFeeAccount: account(OLD, { balance: 2n * STROOPS_PER_XLM + 799n }) }),
    );

    expect(plan).toMatchObject({ mode: "fallback", source: NEW, merge: true });
    expect(plan.why).toContain("can't pay");
    expect(plan.create).toEqual({ address: NEW, amountXlm: "100" });
    // No create: two swaps per channel and the merge.
    expect(plan.feeStroops).toBe(7n * 100n);
  });

  it("stays intact at exactly what the create and the fee need", () => {
    const plan = planMove(
      input({ oldFeeAccount: account(OLD, { balance: 2n * STROOPS_PER_XLM + 800n }) }),
    );

    expect(plan.mode).toBe("intact");
  });

  it("counts selling liabilities and sponsorships against what the fee account can spend", () => {
    const view = account(OLD, {
      balance: 3n * STROOPS_PER_XLM,
      sellingLiabilities: STROOPS_PER_XLM,
    });

    expect(planMove(input({ oldFeeAccount: view })).mode).toBe("fallback");
  });

  it("goes fallback without the merge when the thief raised the fee account's thresholds", () => {
    const plan = planMove(
      input({
        oldFeeAccount: account(OLD, {
          signers: new Map([[THIEF, 5]]),
          thresholds: { low: 0, medium: 0, high: 5 },
        }),
      }),
    );

    expect(plan).toMatchObject({ mode: "fallback", merge: false });
    expect(plan.why).toContain("can no longer sign");
    expect(plan.feeStroops).toBe(6n * 100n);
  });

  it("goes fallback without the merge when the fee account is gone", () => {
    const plan = planMove(input({ oldFeeAccount: undefined }));

    expect(plan).toMatchObject({
      mode: "fallback",
      merge: false,
      why: "the old fee account is gone",
    });
  });

  it("goes fallback from a new account that already exists, as after the outside wallet's create", () => {
    const plan = planMove(input({ newAccount: account(NEW) }));

    expect(plan).toMatchObject({ mode: "fallback", source: NEW, merge: true });
    expect(plan.create).toBeUndefined();
    expect(plan.problems).toEqual([]);
  });

  it("asks for the refill while the new account holds less than 100 XLM, and says what it holds", () => {
    const has = FALLBACK_REFILL_STROOPS - 1n;
    const plan = planMove(
      input({ oldFeeAccount: undefined, newAccount: account(NEW, { balance: has }) }),
    );

    expect(plan.create).toEqual({ address: NEW, amountXlm: "100", has });
  });

  it("refuses a new account that another key can sign", () => {
    const plan = planMove(input({ newAccount: account(NEW, { signers: new Map([[THIEF, 1]]) }) }));

    expect(plan.problems).toEqual([
      "the new key's account has other signers or thresholds the new key can't meet",
    ]);
  });

  it("leaves out lost channels: gone, another signer, or thresholds the old key can't meet", () => {
    const plan = planMove(
      input({
        channelAccounts: new Map<string, AccountView | undefined>([
          [CH[0]!, undefined],
          [
            CH[1]!,
            channel(CH[1]!, {
              signers: new Map([
                [OLD, 1],
                [THIEF, 1],
              ]),
            }),
          ],
          [CH[2]!, channel(CH[2]!, { thresholds: { low: 0, medium: 0, high: 2 } })],
        ]),
      }),
    );

    expect(plan.move).toEqual([]);
    expect(plan.lost).toEqual([
      { channel: CH[0], reason: "missing" },
      { channel: CH[1], reason: "other-signers", others: [THIEF] },
      { channel: CH[2], reason: "old-key-cant-sign" },
    ]);
    // The merge alone still saves the fee account.
    expect(plan).toMatchObject({ mode: "intact", merge: true, problems: [] });
  });

  it("counts a channel's own master key as another signer", () => {
    const plan = planMove(
      input({ channelAccounts: new Map(CH.map((ch) => [ch, channel(ch, { masterWeight: 1 })])) }),
    );

    expect(plan.lost.map((l) => l.others)).toEqual(CH.map((ch) => [ch]));
  });

  it("ignores a signer at weight 0", () => {
    const plan = planMove(
      input({
        channelAccounts: new Map(
          CH.map((ch) => [
            ch,
            channel(ch, {
              signers: new Map([
                [OLD, 1],
                [THIEF, 0],
              ]),
            }),
          ]),
        ),
      }),
    );

    expect(plan.move).toEqual(CH);
  });

  it("stops at more than 49 channels to move", () => {
    const many = Array.from({ length: 50 }, (_, i) => key(100 + i));
    const plan = planMove(
      input({ channels: many, channelAccounts: new Map(many.map((ch) => [ch, channel(ch)])) }),
    );

    expect(plan.problems).toEqual(["50 channels to move, over the 49 one transaction holds"]);
  });

  it("stops when nothing is left to move", () => {
    const plan = planMove(
      input({
        oldFeeAccount: undefined,
        channelAccounts: new Map(CH.map((ch) => [ch, undefined])),
      }),
    );

    expect(plan.problems).toEqual([
      "nothing to move: no channel the old key alone signs, and no old fee account to merge",
    ]);
  });

  it("stops when a key's own account is listed in CHANNELS, or the keys are the same", () => {
    expect(planMove(input({ channels: [...CH, NEW] })).problems).toContain(
      "the new key's account is listed in CHANNELS",
    );
    expect(planMove(input({ channels: [...CH, OLD] })).problems).toContain(
      "the old key's account is listed in CHANNELS",
    );
    expect(planMove(input({ newKey: OLD })).problems).toContain("the new key is the old one");
  });
});

describe("checkAfter", () => {
  const plan = planMove(input());
  const passing = new Map(CH.map((ch) => [ch, undefined]));

  it("passes once the channels sign with the new key, the fee account is merged and the new key signs alone", () => {
    expect(
      checkAfter({
        plan,
        oldKey: OLD,
        newKey: NEW,
        oldFeeAccount: undefined,
        newAccount: account(NEW),
        channelProblems: passing,
      }),
    ).toEqual([]);
  });

  it("names each failure", () => {
    expect(
      checkAfter({
        plan,
        oldKey: OLD,
        newKey: NEW,
        oldFeeAccount: account(OLD),
        newAccount: account(NEW, { masterWeight: 0, signers: new Map([[THIEF, 1]]) }),
        channelProblems: new Map([[CH[0]!, "extra-signer"]]),
      }),
    ).toEqual([
      `channel ${CH[0]}: extra-signer`,
      "the old fee account still exists",
      "the new key alone can't sign the new account",
      `the new account has other signers: ${THIEF}`,
    ]);
  });

  it("names a missing new account", () => {
    expect(
      checkAfter({
        plan,
        oldKey: OLD,
        newKey: NEW,
        oldFeeAccount: undefined,
        newAccount: undefined,
        channelProblems: passing,
      }),
    ).toEqual(["the new key's account doesn't exist"]);
  });

  it("doesn't ask for the old fee account to be gone when it wasn't merged", () => {
    const unmerged = planMove(
      input({
        oldFeeAccount: account(OLD, {
          signers: new Map([[THIEF, 5]]),
          thresholds: { low: 0, medium: 0, high: 5 },
        }),
        newAccount: account(NEW),
      }),
    );

    expect(
      checkAfter({
        plan: unmerged,
        oldKey: OLD,
        newKey: NEW,
        oldFeeAccount: account(OLD),
        newAccount: account(NEW),
        channelProblems: passing,
      }),
    ).toEqual([]);
  });
});

describe("viewOf", () => {
  it("reads the reserve, sponsorships, liabilities, thresholds and signers from the entry", () => {
    const entry = new xdr.AccountEntry({
      accountId: Keypair.fromPublicKey(OLD).xdrPublicKey(),
      balance: xdr.Int64.fromString("123456789"),
      seqNum: xdr.Int64.fromString("42"),
      numSubEntries: 3,
      inflationDest: null,
      flags: 4,
      homeDomain: "",
      thresholds: Buffer.from([1, 2, 3, 4]),
      signers: [
        new xdr.Signer({
          key: xdr.SignerKey.signerKeyTypeEd25519(Keypair.fromPublicKey(THIEF).rawPublicKey()),
          weight: 5,
        }),
      ],
      ext: new xdr.AccountEntryExt(
        1,
        new xdr.AccountEntryExtensionV1({
          liabilities: new xdr.Liabilities({
            buying: xdr.Int64.fromString("0"),
            selling: xdr.Int64.fromString("700"),
          }),
          ext: new xdr.AccountEntryExtensionV1Ext(
            2,
            new xdr.AccountEntryExtensionV2({
              numSponsored: 1,
              numSponsoring: 2,
              signerSponsoringIDs: [null as unknown as xdr.SponsorshipDescriptor],
              ext: new xdr.AccountEntryExtensionV2Ext(0),
            }),
          ),
        }),
      ),
    });

    const view = viewOf(entry);

    expect(view).toMatchObject({
      address: OLD,
      sequence: "42",
      balance: 123456789n,
      // 2 + 3 entries + 2 sponsoring - 1 sponsored, at 0.5 XLM each.
      minBalance: 6n * BASE_RESERVE_STROOPS,
      sellingLiabilities: 700n,
      masterWeight: 1,
      thresholds: { low: 2, medium: 3, high: 4 },
      subEntries: 3,
      sponsoring: 2,
      flags: 4,
    });
    expect([...view.signers]).toEqual([[THIEF, 5]]);
  });
});
