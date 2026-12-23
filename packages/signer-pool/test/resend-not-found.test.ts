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

  override async sendTransaction(tx: Transaction | FeeBumpTransaction) {
    const hash = Buffer.from(tx.hash()).toString("hex");
    this.sends.push({
      hash,
      envelope: tx.toXDR(),
      notFound: this.notFound.get(hash)?.length ?? 0,
      ledger: this.ledger,
      closeTime: this.closeTime,
    });
    try {
      return await super.sendTransaction(tx);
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

const maxTimeOf = (fake: FakeRpc) =>
  Number((fake.sent[0] as FeeBumpTransaction).innerTransaction.timeBounds!.maxTime);

describe("an accepted envelope that stays NOT_FOUND", () => {
  it("is sent again, byte for byte, on every 5th NOT_FOUND, until it lands", async () => {
    const { fake, submit, signed, retries } = setup();
    fake.stalled = true;
    fake.onSend = (count) => {
      if (count === 4) fake.stalled = false;
    };
    const res = await submit({ maxLedger: fake.ledger + 60 });

    expect(res).toMatchObject({ status: "success", attempts: [{ hash: res.hash, sent: "yes" }] });
    expect(fake.sends.map((s) => s.notFound)).toEqual([0, 5, 10, 15]);
    expect(new Set(fake.sends.map((s) => s.envelope)).size).toBe(1);
    expect(new Set(fake.sends.map((s) => s.hash))).toEqual(new Set([res.hash]));
    expect(signed).toEqual([res.hash]);
    expect(retries()).toEqual(
      Array(3).fill({
        type: "send-retry",
        reason: "not-found",
        channel: channels[0],
        hash: res.hash,
      }),
    );
  });

  it("lands by the resend when the network lost the first one", async () => {
    const { fake, submit } = setup();
    const sendTransaction = fake.sendTransaction.bind(fake);
    let lost: string | undefined;
    fake.sendTransaction = async (tx) => {
      if (lost !== undefined) return sendTransaction(tx);
      // Accepted, then forgotten: no ledger will include it.
      lost = tx.toXDR();
      const hash = Buffer.from(tx.hash()).toString("hex");
      return { hash, status: "PENDING", latestLedger: 0, latestLedgerCloseTime: 0 };
    };
    const res = await submit({ maxLedger: fake.ledger + 60 });
    expect(res.status).toBe("success");
    expect(fake.sends).toMatchObject([{ envelope: lost, hash: res.hash, notFound: 5 }]);
  });

  it("is sent once when it lands before the 5th NOT_FOUND", async () => {
    const { fake, submit, retries } = setup();
    fake.stalled = true;
    fake.onNotFound = (count) => {
      if (count === 4) fake.stalled = false;
    };
    const res = await submit({ maxLedger: fake.ledger + 60 });
    expect(res.status).toBe("success");
    expect(fake.notFound.get(res.hash!)).toHaveLength(4);
    expect(fake.sends).toHaveLength(1);
    expect(retries()).toEqual([]);
  });

  it("doesn't count a status read that failed", async () => {
    const { fake, submit } = setup();
    fake.stalled = true;
    fake.statusScript.push("THROW", "THROW", "THROW");
    fake.onSend = (count) => {
      if (count === 2) fake.stalled = false;
    };
    expect((await submit({ maxLedger: fake.ledger + 60 })).status).toBe("success");
    expect(fake.sends.map((s) => s.notFound)).toEqual([0, 5]);
  });

  it("counts each channel's envelope on its own", async () => {
    const { fake, submit, retries } = setup({}, 2);
    fake.stalled = true;
    fake.onSend = (count) => {
      if (count === 4) fake.stalled = false;
    };
    const options = { maxLedger: fake.ledger + 60 };
    const results = await Promise.all([submit(options), submit(options)]);
    for (const { status, hash, channel } of results) {
      expect(status).toBe("success");
      expect(fake.sends.filter((s) => s.hash === hash).map((s) => s.notFound)).toEqual([0, 5]);
      expect(retries().filter((e) => e.channel === channel)).toEqual([
        { type: "send-retry", reason: "not-found", channel, hash },
      ]);
    }
  });
});

describe("the bounds of a resend", () => {
  /** The ledger and close time of the 5th `NOT_FOUND`: the same in every run of the fake. */
  const fifthNotFound = async (opts: Partial<SubmitterOptions>, options: SubmitOptions) => {
    const { fake, submit } = setup(opts);
    fake.stalled = true;
    const { hash } = await submit(options);
    return { ...fake.notFound.get(hash!)![4]!, maxTime: maxTimeOf(fake) };
  };

  it.each([
    { left: 0, sends: 1 },
    { left: 1, sends: 2 },
  ])(
    "sends $sends time(s) when the 5th NOT_FOUND comes $left ledger(s) before maxLedger",
    async ({ left, sends }) => {
      const { ledger } = await fifthNotFound({}, { maxLedger: 160 });
      const { fake, submit, retries } = setup();
      fake.stalled = true;
      const res = await submit({ maxLedger: ledger + left });
      expect(res.status).toBe("expired");
      expect(fake.notFound.get(res.hash!)!.length).toBeGreaterThanOrEqual(5);
      expect(fake.sends).toHaveLength(sends);
      expect(retries()).toHaveLength(sends - 1);
    },
  );

  it.each([
    { when: "2 s after", seconds: -2, sends: 1 },
    { when: "3 s before", seconds: 3, sends: 2 },
  ])(
    "sends $sends time(s) when the 5th NOT_FOUND comes $when the time bound",
    async ({ seconds, sends }) => {
      const probe = await fifthNotFound({ timeoutSeconds: 100 }, {});
      const age = probe.closeTime - (probe.maxTime - 100);
      const { fake, submit, retries } = setup({ timeoutSeconds: age + seconds });
      fake.stalled = true;
      const res = await submit();
      expect(res.status).toBe("expired");
      expect(fake.notFound.get(res.hash!)!.length).toBeGreaterThanOrEqual(5);
      expect(fake.sends).toHaveLength(sends);
      expect(retries()).toHaveLength(sends - 1);
    },
  );

  it("keeps resending up to a far bound, and never past it", async () => {
    const { fake, submit } = setup();
    fake.stalled = true;
    const maxLedger = fake.ledger + 42;
    const res = await submit({ maxLedger });
    expect(res.status).toBe("expired");
    expect(fake.sends.map((s) => s.notFound)).toEqual([0, 5, 10, 15, 20, 25, 30, 35, 40]);
    for (const { ledger } of fake.sends) expect(ledger).toBeLessThan(maxLedger);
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
    // Nothing between the 5th NOT_FOUND and the landing: the refused resend isn't repeated early.
    expect(fake.sends.map((s) => s.notFound)).toEqual([0, 5]);
    expect(signed).toEqual([res.hash]);
    expect(retries()).toEqual([
      { type: "send-retry", reason: "not-found", channel: channels[0], hash: res.hash },
    ]);
  });

  it.each(answers)("%s every time: it expires at its bound, not before", async (answer) => {
    const { fake, submit } = setup();
    fake.stalled = true;
    fake.sendScript.push("PENDING", ...Array<typeof answer>(20).fill(answer));
    const maxLedger = fake.ledger + 22;
    const res = await submit({ maxLedger });
    expect(res).toMatchObject({ status: "expired", attempts: [{ hash: res.hash, sent: "yes" }] });
    expect(res.errorCode).toBeUndefined();
    expect(fake.ledger).toBeGreaterThanOrEqual(maxLedger);
    expect(fake.sends.map((s) => s.notFound)).toEqual([0, 5, 10, 15, 20]);
  });

  it("txBadSeq, because it landed and the status read lags: success by the hash, no new envelope", async () => {
    const { fake, submit, signed } = setup();
    fake.hideUntil = 6;
    const res = await submit({ maxLedger: fake.ledger + 60 });
    expect(res).toMatchObject({ status: "success", attempts: [{ hash: res.hash, sent: "yes" }] });
    expect(fake.sends.map((s) => s.notFound)).toEqual([0, 5]);
    expect(new Set(fake.sends.map((s) => s.hash))).toEqual(new Set([res.hash]));
    expect(signed).toEqual([res.hash]);
    expect(fake.sequences.get(channels[0]!)).toBe(1001n);
  });
});
