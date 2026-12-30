import {
  Address,
  StrKey,
  xdr,
  type FeeBumpTransaction,
  type Transaction,
} from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FallbackRpc,
  SettlementSubmitter,
  type SorobanRpc,
  type SubmitterEvent,
} from "../src/index.js";
import { keypairSigner } from "./testing.js";
import { FakeRpc, channels, facilitator } from "./fake-rpc.js";

const PASSPHRASE = "Test SDF Network ; September 2015";
const LIMITS = { askNextAfterMs: 500, timeoutMs: 10_000 };

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("a send over several RPCs", () => {
  /** An answer after so many ms, an error at once, or silence. */
  type Behaviour = number | "fails" | "silent";

  /** Sends one envelope over a, b and c: who answered first, and who got what when. */
  async function send(behaviours: Behaviour[]) {
    const envelope = { signed: "envelope" } as unknown as Transaction;
    const began = Date.now();
    const asked: string[] = [];
    const envelopes: unknown[] = [];
    const rpc = new FallbackRpc(
      behaviours.map((behaviour, i) => {
        const name = "abc"[i]!;
        const sendTransaction = async (tx: unknown) => {
          asked.push(`${name} at ${Date.now() - began}`);
          envelopes.push(tx);
          if (behaviour === "fails") throw new Error(`${name} failed`);
          if (behaviour === "silent") return new Promise<never>(() => {});
          await new Promise((resolve) => setTimeout(resolve, behaviour));
          return { status: "PENDING", hash: `from ${name}`, latestLedger: 100 };
        };
        return { name, rpc: { sendTransaction } as unknown as SorobanRpc };
      }),
      LIMITS,
    );
    const answer = rpc.sendTransaction(envelope).then(
      ({ hash }) => hash,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(30_000);
    // The network includes one envelope once, however many RPCs it came through.
    for (const sent of envelopes) expect(sent).toBe(envelope);
    return { answer: await answer, asked };
  }

  it("goes to one RPC when that one answers in time", async () => {
    expect(await send([499, 0, 0])).toEqual({ answer: "from a", asked: ["a at 0"] });
  });

  it("goes to one more RPC per threshold of silence", async () => {
    expect(await send(["silent", "silent", 70])).toEqual({
      answer: "from c",
      asked: ["a at 0", "b at 500", "c at 1000"],
    });
  });

  it("goes to the next RPC at once after an error", async () => {
    expect(await send(["fails", "fails", 70])).toEqual({
      answer: "from c",
      asked: ["a at 0", "b at 0", "c at 0"],
    });
  });

  it("returns the first answer, also when it is the slow first RPC's", async () => {
    expect(await send([520, 70, 0])).toEqual({ answer: "from a", asked: ["a at 0", "b at 500"] });
  });

  it("tells of every RPC that failed it, and goes on when that listener throws", async () => {
    const failed: string[] = [];
    const endpoint = (name: string, sendTransaction: () => Promise<unknown>) => ({
      name,
      rpc: { sendTransaction } as unknown as SorobanRpc,
    });
    const rpc = new FallbackRpc(
      [
        endpoint("a", () => new Promise(() => {})),
        endpoint("b", async () => Promise.reject(new Error("b failed"))),
        endpoint("c", async () => ({ status: "PENDING", latestLedger: 100 })),
      ],
      {
        ...LIMITS,
        onSendFailure: (name, error) => {
          failed.push(`${name}: ${(error as Error).message}`);
          throw new Error("the listener broke");
        },
      },
    );
    const sent = rpc.sendTransaction({} as unknown as Transaction);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await sent).toMatchObject({ status: "PENDING", endpoint: "c" });
    expect(failed).toEqual(["b: b failed", "a: no answer within 10000 ms"]);
  });

  // Whatever the second one says, the first may have taken the envelope: the send says so at once.
  it.each([
    { status: "ERROR", first: "silent", ms: 510 },
    { status: "TRY_AGAIN_LATER", first: "silent", ms: 510 },
    { status: "ERROR", first: "fails", ms: 10 },
  ])("is uncertain when the first RPC $first and the next answers $status", async (row) => {
    const first = async () => {
      if (row.first === "fails") throw new Error("a failed");
      return new Promise<never>(() => {});
    };
    const second = async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { status: row.status, latestLedger: 100 };
    };
    const rpc = new FallbackRpc(
      [
        { name: "a", rpc: { sendTransaction: first } as unknown as SorobanRpc },
        { name: "b", rpc: { sendTransaction: second } as unknown as SorobanRpc },
      ],
      LIMITS,
    );
    const began = Date.now();
    const sent = rpc
      .sendTransaction({} as unknown as Transaction)
      .then((answer) => ({ ...answer, ms: Date.now() - began }));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await sent).toMatchObject({
      status: row.status,
      endpoint: "b",
      uncertain: true,
      ms: row.ms,
    });
  });
});

describe("a payment one RPC refused while another may have taken it", () => {
  /**
   * Submits one payment through a and b, two RPCs of one network that closes a ledger every 5 s.
   * The network answers sends by `script`, in the order they come. With `faultsStay` a silent or
   * busy RPC stays so for the whole payment, and no RPC tells whether the payment landed.
   */
  async function submit(
    script: FakeRpc["sendScript"],
    {
      aStaysSilent = false,
      aIsSlow = false,
      busy = "",
      sequenceIsOld = false,
      landsBeforeB = false,
      faultsStay = false,
    } = {},
  ) {
    const events: SubmitterEvent[] = [];
    const network = new FakeRpc({ [facilitator.publicKey()]: 500n, [channels[0]!]: 1000n });
    network.sendScript = script;
    if (faultsStay) network.statusScript = Array(1_000).fill("THROW");
    setInterval(() => void network.getLatestLedger(), 5_000);
    const sends: string[] = [];
    const endpoint = (name: string) => {
      const sendTransaction = async (tx: Transaction | FeeBumpTransaction) => {
        sends.push(name);
        const first = sends.length === 1;
        if (first && sequenceIsOld) network.sequences.set(channels[0]!, 1001n);
        try {
          if ((sends.length <= 2 || faultsStay) && name === busy)
            network.sendScript = ["TRY_AGAIN_LATER"];
          const answer = await network.sendTransaction(tx);
          if (first && aIsSlow) await new Promise((resolve) => setTimeout(resolve, 600));
          const silent = aStaysSilent && (first || (faultsStay && name === "a"));
          return silent ? await new Promise<never>(() => {}) : answer;
        } finally {
          if (first && landsBeforeB) await network.getLatestLedger();
        }
      };
      const rpc: SorobanRpc = {
        getLedgerEntries: (...keys) => network.getLedgerEntries(...keys),
        simulateTransaction: () => network.simulateTransaction(),
        getTransaction: (hash) => network.getTransaction(hash),
        getLatestLedger: async () => ({
          sequence: network.ledger,
          closeTime: String(network.closeTime),
        }),
        sendTransaction,
      };
      return { name, rpc };
    };
    const submitter = new SettlementSubmitter({
      rpc: new FallbackRpc([endpoint("a"), endpoint("b")], LIMITS),
      networkPassphrase: PASSPHRASE,
      signer: keypairSigner(facilitator),
      channels: channels.slice(0, 1),
      inclusionFee: 100,
      onEvent: (event) => void events.push(event),
    });
    const contract = Address.fromString(StrKey.encodeContract(Buffer.alloc(32, 7)));
    const func = xdr.HostFunction.hostFunctionTypeInvokeContract(
      new xdr.InvokeContractArgs({
        contractAddress: contract.toScAddress(),
        functionName: "settle_upto",
        args: [],
      }),
    );
    const signed: string[] = [];
    const result = submitter.submit(
      { func, auth: [] },
      {
        maxLedger: network.ledger + 20,
        onSigned: (hash) => void signed.push(hash),
      },
    );
    const began = Date.now();
    let ms = 0;
    void result.then(() => (ms = Date.now() - began));
    await vi.advanceTimersByTimeAsync(300_000);
    return { result: await result, ms, signed, sends, events };
  }

  it.each([
    { first: "failed", refusal: "ERROR_INSUFFICIENT_FEE" },
    { first: "failed", refusal: "ERROR_TOO_LATE" },
    { first: "is silent", refusal: "ERROR_INSUFFICIENT_FEE" },
    { first: "is silent", refusal: "ERROR_TOO_LATE" },
  ] as const)("is settled by its hash: the first RPC $first, the next: $refusal", async (row) => {
    const aStaysSilent = row.first === "is silent";
    const taken = aStaysSilent ? "PENDING" : "ACCEPT_THEN_THROW";
    const { result, signed, sends } = await submit([taken, row.refusal], { aStaysSilent });
    expect(sends.slice(0, 2)).toEqual(["a", "b"]);
    expect(result).toMatchObject({ status: "success", hash: signed[0] });
    expect(signed).toHaveLength(1);
  });

  // The next RPC answers TRY_AGAIN_LATER for ten ledgers, since the payment has landed. Taken at its
  // word, that kept a paid settlement open for a minute.
  it("ends at the next ledger when it landed before the next RPC got it", async () => {
    const { result, ms, signed, sends } = await submit(["ACCEPT_THEN_THROW"], {
      landsBeforeB: true,
    });
    expect(sends).toEqual(["a", "b"]);
    expect(ms).toBeLessThan(6_000);
    expect(result).toMatchObject({ status: "success", hash: signed[0] });
    expect(signed).toHaveLength(1);
  });

  it("signs a new envelope at once when the channel's number was used and no other RPC got it", async () => {
    const { result, ms, signed, events } = await submit([], { sequenceIsOld: true });
    expect(result).toMatchObject({ status: "success", hash: signed[1] });
    expect(signed).toHaveLength(2);
    expect(ms).toBeLessThan(6_000);
    expect(events.filter(({ type }) => type === "sequence-resync")).toEqual([
      {
        type: "sequence-resync",
        channel: channels[0],
        hash: signed[0],
        rpc: "a",
        sequence: 1001n,
        accountSequence: 1001n,
      },
    ]);
  });

  // The account is still one below the envelope's number, so it is the RPC that is behind.
  it("sends the same envelope through the next RPC when the one that refused it is behind", async () => {
    const { result, ms, signed, sends, events } = await submit(["ERROR_BAD_SEQ"]);
    expect(sends).toEqual(["a", "b"]);
    expect(signed).toHaveLength(1);
    expect(result).toMatchObject({ status: "success", hash: signed[0] });
    expect(ms).toBeLessThan(11_000);
    expect(events.map(({ type }) => type)).not.toContain("sequence-resync");
  });

  // The slow RPC may have taken it, so no second envelope is signed: the hash decides, here only at
  // the ledger bound, since the number really is used.
  it.each([
    { first: "is busy", aIsBusy: true },
    { first: "refuses", aIsBusy: false },
  ])("signs no second envelope when the slow RPC $first after the refusal", async ({ aIsBusy }) => {
    const { result, signed, sends, events } = await submit([], {
      aIsSlow: true,
      busy: aIsBusy ? "a" : "b",
      sequenceIsOld: true,
    });
    expect(sends.slice(0, 2)).toEqual(["a", "b"]);
    expect(signed).toHaveLength(1);
    expect(result).toMatchObject({ status: "expired", hash: signed[0] });
    expect(events.filter(({ type }) => type === "sequence-resync")).toEqual([
      {
        type: "sequence-resync",
        channel: channels[0],
        hash: signed[0],
        sequence: 1001n,
        accountSequence: 1001n,
      },
    ]);
  });

  // Recorded as never sent, it would count as dead, and its payer could be asked to pay again.
  it("may have been sent when a silent RPC took it and the other one stays busy", async () => {
    const { result, signed } = await submit([], {
      aStaysSilent: true,
      busy: "b",
      faultsStay: true,
    });
    expect(result).toMatchObject({
      status: "pending",
      attempts: [{ hash: signed[0], sent: "unknown" }],
    });
  });

  it("goes to the next RPC in the next ledger when the first one is busy", async () => {
    const { result, sends } = await submit([], { busy: "a" });
    expect(sends.slice(0, 2)).toEqual(["a", "b"]);
    expect(result).toMatchObject({ status: "success" });
  });

  it("is rejected when the only RPC that got it refused it", async () => {
    const { result, sends } = await submit(["ERROR_INSUFFICIENT_FEE"]);
    expect(result).toMatchObject({ status: "rejected", errorCode: "txInsufficientFee" });
    expect(sends).toEqual(["a"]);
  });
});
