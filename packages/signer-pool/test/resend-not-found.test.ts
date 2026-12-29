import { Address, FeeBumpTransaction, StrKey, xdr, type Transaction } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  SettlementSubmitter,
  type SubmitOptions,
  type SubmitterEvent,
  type SubmitterOptions,
} from "../src/index.js";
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

interface Send {
  hash: string;
  envelope: string;
  /** The endpoint it was asked to go on from. */
  after?: string;
  /** How many status reads of this hash had answered `NOT_FOUND` when it was sent. */
  notFound: number;
  ledger: number;
  closeTime: number;
}

/** A `FakeRpc` that records every send, and every `NOT_FOUND` with the ledger it came at. */
class RecordingRpc extends FakeRpc {
  readonly sends: Send[] = [];
  readonly notFound = new Map<string, { ledger: number; closeTime: number }[]>();
  /** Answers `NOT_FOUND` for a transaction that landed, until this many were given for it. */
  hideUntil = 0;
  /** Runs after each `NOT_FOUND`, with how many its hash has had. */
  onNotFound: (count: number) => void = () => {};
  /** Runs after each send, with how many there were. */
  onSend: (count: number) => void = () => {};

  /** Closes a ledger only once the reads and sends of the last one are done, as 5 s would. */
  override async getLatestLedger() {
    await new Promise((resolve) => setImmediate(resolve));
    return super.getLatestLedger();
  }

  override async sendTransaction(tx: Transaction | FeeBumpTransaction, after?: string) {
    const hash = Buffer.from(tx.hash()).toString("hex");
    this.sends.push({
      hash,
      envelope: tx.toXDR(),
      after,
      notFound: this.notFound.get(hash)?.length ?? 0,
      ledger: this.ledger,
      closeTime: this.closeTime,
    });
    try {
      return { ...(await super.sendTransaction(tx)), endpoint: "a" };
    } finally {
      this.onSend(this.sends.length);
    }
  }

  override async getTransaction(hash: string) {
    const answer = await super.getTransaction(hash);
    const seen = this.notFound.get(hash) ?? [];
    if (answer.status !== "NOT_FOUND" && seen.length >= this.hideUntil) return answer;
    seen.push({ ledger: this.ledger, closeTime: this.closeTime });
    this.notFound.set(hash, seen);
    this.onNotFound(seen.length);
    return { ...answer, status: "NOT_FOUND" } as typeof answer;
  }
}

function setup(opts: Partial<SubmitterOptions> = {}, n = 1) {
  const fake = new RecordingRpc(
    Object.fromEntries([
      [facilitator.publicKey(), 500n],
      ...channels.map((c, i) => [c, BigInt(1000 * (i + 1))]),
    ]),
  );
  const events: SubmitterEvent[] = [];
  const submitter = new SettlementSubmitter({
    rpc: fake,
    networkPassphrase: PASSPHRASE,
    signer: keypairSigner(facilitator),
    channels: channels.slice(0, n),
    inclusionFee: 100,
    now: () => fake.closeTime * 1000,
    sleep: async () => {},
    onEvent: (e) => events.push(e),
    ...opts,
  });
  const signed: string[] = [];
  const submit = (options: SubmitOptions = {}) =>
    submitter.submit(call(), { onSigned: (hash) => void signed.push(hash), ...options });
  const retries = () => events.filter((e) => e.type === "send-retry");
  return { fake, submit, signed, retries };
}

// The fake closes a ledger every 5 s, and each one gets a status read.
describe("an accepted envelope that stays NOT_FOUND", () => {
  it("lands by the resend when the RPC that took it lost it", async () => {
    const { fake, submit } = setup();
    const sendTransaction = fake.sendTransaction.bind(fake);
    let lost: string | undefined;
    fake.sendTransaction = async (tx, after) => {
      if (lost !== undefined) return sendTransaction(tx, after);
      // Accepted, then forgotten: no ledger will include it.
      lost = tx.toXDR();
      const hash = Buffer.from(tx.hash()).toString("hex");
      return { hash, status: "PENDING", latestLedger: 0, latestLedgerCloseTime: 0, endpoint: "a" };
    };
    const res = await submit({ maxLedger: fake.ledger + 60 });
    expect(res.status).toBe("success");
    expect(fake.sends).toMatchObject([{ envelope: lost, hash: res.hash, after: "a" }]);
  });

  it("waits for a NOT_FOUND: a status read that failed says nothing", async () => {
    const { fake, submit } = setup();
    fake.stalled = true;
    fake.statusScript.push("THROW", "THROW", "THROW");
    fake.onSend = (count) => {
      if (count === 2) fake.stalled = false;
    };
    expect((await submit({ maxLedger: fake.ledger + 60 })).status).toBe("success");
    const [first, second] = fake.sends;
    expect(first!.notFound).toBe(0);
    expect(second!.notFound).toBe(1);
    expect(second!.closeTime - first!.closeTime).toBe(20);
  });

  it("is sent again on its own channel only", async () => {
    const { fake, submit, retries } = setup({}, 2);
    fake.stalled = true;
    fake.onSend = (count) => {
      if (count === 4) fake.stalled = false;
    };
    const options = { maxLedger: fake.ledger + 60 };
    const results = await Promise.all([submit(options), submit(options)]);
    for (const { status, hash, channel } of results) {
      expect(status).toBe("success");
      expect(fake.sends.filter((s) => s.hash === hash)).toHaveLength(2);
      expect(retries().filter((e) => e.channel === channel)).toEqual([
        { type: "send-retry", reason: "not-found", channel, hash },
      ]);
    }
  });
});

describe("a resend that isn't accepted", () => {
  const answers = ["THROW", "TRY_AGAIN_LATER", "ERROR_INSUFFICIENT_FEE", "ERROR_TOO_LATE"] as const;

  it.each(answers)("%s: the envelope can still land", async (answer) => {
    const { fake, submit, signed, retries } = setup();
    fake.stalled = true;
    fake.sendScript.push("PENDING", answer);
    fake.onNotFound = (count) => {
      if (count === 7) fake.stalled = false;
    };
    const res = await submit({ maxLedger: fake.ledger + 60 });
    expect(res).toMatchObject({ status: "success", attempts: [{ hash: res.hash, sent: "yes" }] });
    expect(res.errorCode).toBeUndefined();
    // Once per ledger without it: seven, and the first send.
    expect(fake.sends).toHaveLength(8);
    expect(signed).toEqual([res.hash]);
    expect(retries()).toHaveLength(7);
  });

  it.each(answers)("%s: it expires at its bound, not before", async (answer) => {
    const { fake, submit } = setup();
    fake.stalled = true;
    fake.sendScript.push("PENDING", answer);
    const maxLedger = fake.ledger + 22;
    const res = await submit({ maxLedger });
    expect(res).toMatchObject({ status: "expired", attempts: [{ hash: res.hash, sent: "yes" }] });
    expect(res.errorCode).toBeUndefined();
    expect(fake.ledger).toBeGreaterThanOrEqual(maxLedger);
    expect(Math.max(...fake.sends.map((s) => s.ledger))).toBeLessThan(maxLedger);
  });

  it("txBadSeq, because it landed and the status read lags: success by the hash, no new envelope", async () => {
    const { fake, submit, signed } = setup();
    fake.hideUntil = 6;
    const res = await submit({ maxLedger: fake.ledger + 60 });
    expect(res).toMatchObject({ status: "success", attempts: [{ hash: res.hash, sent: "yes" }] });
    expect(new Set(fake.sends.map((s) => s.hash))).toEqual(new Set([res.hash]));
    expect(signed).toEqual([res.hash]);
    expect(fake.sequences.get(channels[0]!)).toBe(1001n);
  });
});
