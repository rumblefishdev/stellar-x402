import {
  Address,
  StrKey,
  xdr,
  type FeeBumpTransaction,
  type Transaction,
} from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FallbackRpc, SettlementSubmitter, type SorobanRpc } from "../src/index.js";
import { keypairSigner } from "./testing.js";
import { FakeRpc, channels, facilitator } from "./fake-rpc.js";

const PASSPHRASE = "Test SDF Network ; September 2015";
const LIMITS = { askNextAfterMs: 500, timeoutMs: 10_000, readTimeoutMs: 5_000 };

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

  describe("when the faster RPC refuses the envelope", () => {
    type Late = "refuses" | "takes it" | "had it" | "is busy" | "fails" | "never answers";

    /** The last RPC refuses at once; those asked before it were silent for 0.5 s, then do `late`. */
    async function refusedByLast(...late: Late[]) {
      const answers = [...late, "refuses" as const];
      const asked: string[] = [];
      const rpc = new FallbackRpc(
        answers.map((answer, i) => {
          const name = "abc"[i]!;
          const sendTransaction = async () => {
            asked.push(name);
            if (answer === "never answers") return new Promise<never>(() => {});
            const last = i === answers.length - 1;
            await new Promise((resolve) => setTimeout(resolve, last ? 10 : 1_200 - i * 500));
            if (answer === "fails") throw new Error(`${name} failed`);
            const status = {
              refuses: "ERROR",
              "takes it": "PENDING",
              "had it": "DUPLICATE",
              "is busy": "TRY_AGAIN_LATER",
            };
            return { status: status[answer], latestLedger: 100 };
          };
          return { name, rpc: { sendTransaction } as unknown as SorobanRpc };
        }),
        LIMITS,
      );
      const began = Date.now();
      const sent = rpc
        .sendTransaction({} as unknown as Transaction)
        .then(({ status, endpoint, uncertain }) => ({
          status,
          endpoint,
          uncertain,
          ms: Date.now() - began,
        }));
      await vi.advanceTimersByTimeAsync(30_000);
      return { ...(await sent), asked: asked.join("") };
    }

    it.each<[string, Late[], object]>([
      ["both refuse", ["refuses"], { status: "ERROR", endpoint: "b", uncertain: false, ms: 1_200 }],
      [
        "all three refuse",
        ["refuses", "refuses"],
        { status: "ERROR", uncertain: false, ms: 1_200 },
      ],
      ["the slow one is busy", ["is busy"], { status: "ERROR", uncertain: false, ms: 1_200 }],
      [
        "one is busy, one hangs",
        ["is busy", "never answers"],
        { status: "ERROR", uncertain: true },
      ],
      ["one took it, another is busy", ["takes it", "is busy"], { status: "PENDING" }],
      ["the slow one had it", ["had it"], { status: "DUPLICATE", endpoint: "a" }],
      ["the slow one took it", ["takes it"], { status: "PENDING", endpoint: "a", ms: 1_200 }],
      ["the slow one fails", ["fails"], { status: "ERROR", uncertain: true, ms: 1_200 }],
      ["the slow one hangs", ["never answers"], { status: "ERROR", uncertain: true, ms: 10_000 }],
    ])("%s", async (_, late, expected) => {
      const sent = await refusedByLast(...late);
      expect(sent).toMatchObject(expected);
      expect(sent.asked).toBe("abc".slice(0, late.length + 1));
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
    const signedAt: number[] = [];
    const result = submitter.submit(
      { func, auth: [] },
      {
        maxLedger: network.ledger + 20,
        onSigned: (hash) => void (signed.push(hash), signedAt.push(Date.now())),
      },
    );
    await vi.advanceTimersByTimeAsync(300_000);
    return { result: await result, signed, signedAt, sends };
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

  // The next RPC sees the sequence number used, by this very payment: a second envelope would pay
  // twice.
  it("signs no second envelope when it landed before the next RPC got it", async () => {
    const { result, signed, sends } = await submit(["ACCEPT_THEN_THROW"], { landsBeforeB: true });
    expect(sends.slice(0, 2)).toEqual(["a", "b"]);
    expect(result).toMatchObject({ status: "success", hash: signed[0] });
    expect(signed).toHaveLength(1);
  });

  it("sends the same envelope through the next RPC when one is behind and refuses its number", async () => {
    const { result, signed, sends } = await submit(["ERROR_BAD_SEQ"]);
    expect(sends).toEqual(["a", "b"]);
    expect(result).toMatchObject({ status: "success", hash: signed[0] });
    expect(signed).toHaveLength(1);
  });

  it("signs a new envelope once two sends were refused for its number", async () => {
    const { result, signed, sends } = await submit(["ERROR_BAD_SEQ", "ERROR_BAD_SEQ"]);
    expect(sends.slice(0, 2)).toEqual(["a", "b"]);
    expect(result).toMatchObject({ status: "success", hash: signed[1] });
    expect(signed).toHaveLength(2);
  });

  // One RPC refuses the old sequence, the other is busy: a new envelope is signed in both orders.
  it.each([
    { first: "is busy", aIsBusy: true },
    { first: "refuses", aIsBusy: false },
  ])("signs a new envelope when the slow RPC $first", async ({ aIsBusy }) => {
    const { result, signed, signedAt, sends } = await submit([], {
      aIsSlow: true,
      busy: aIsBusy ? "a" : "b",
      sequenceIsOld: true,
    });
    expect(sends.slice(0, 2)).toEqual(["a", "b"]);
    expect(signed).toHaveLength(2);
    // After the second refusal, one ledger later.
    expect(signedAt[1]! - signedAt[0]!).toBeLessThan(6_000);
    expect(result).toMatchObject({ status: "success", hash: signed[1] });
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
