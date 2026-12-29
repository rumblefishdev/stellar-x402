import { Address, StrKey, xdr, type rpc } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FallbackRpc,
  SettlementSubmitter,
  type SorobanRpc,
  type SubmitOptions,
  type SubmitterOptions,
} from "../src/index.js";
import { keypairSigner } from "./testing.js";
import { FakeRpc, channels, facilitator } from "./fake-rpc.js";

const PASSPHRASE = "Test SDF Network ; September 2015";
const FIRST_LEDGER = 100;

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

/** What is wrong with an RPC; a test changes it while it runs. */
type Fault =
  | "hangs"
  | "answers errors"
  /** Keeps answering from the ledger it had; still passes sends on. */
  | "is frozen"
  /** Says it accepted a send, and never passes it on. */
  | "loses sends";

/** Payments through RPCs a, b and c of one network that closes a ledger every 5 s. */
function setup(opts: Partial<SubmitterOptions> = {}) {
  const network = new FakeRpc(
    Object.fromEntries([
      [facilitator.publicKey(), 500n],
      ...channels.map((c, i) => [c, BigInt(1000 * (i + 1))]),
    ]),
  );
  setInterval(() => void network.getLatestLedger(), 5_000);
  const faults: Record<string, Fault | undefined> = {};
  const sends: { rpc: string; ledger: number; at: number; envelope: string }[] = [];
  const statusQuestions: { hash: string; ledger: number }[] = [];
  const ledgerQuestions: number[] = [];
  let onSend = () => {};

  const endpoint = (name: string) => {
    const reply = async <T>(answer: () => Promise<T>): Promise<T> => {
      if (faults[name] === "hangs") return new Promise<never>(() => {});
      if (faults[name] === "answers errors") throw new Error(`${name} is down`);
      return answer();
    };
    const known = () => (faults[name] === "is frozen" ? FIRST_LEDGER : network.ledger);
    const rpc: SorobanRpc = {
      getLedgerEntries: (...keys) => reply(() => network.getLedgerEntries(...keys)),
      simulateTransaction: () => reply(() => network.simulateTransaction()),
      getLatestLedger: () => {
        ledgerQuestions.push(Date.now());
        return reply(async () => ({ sequence: known(), closeTime: String(network.closeTime) }));
      },
      getTransaction: (hash) => {
        statusQuestions.push({ hash, ledger: network.ledger });
        return reply(async () => {
          const answer = await network.getTransaction(hash);
          if (known() === network.ledger) return answer;
          const missing = { ...answer, status: "NOT_FOUND", latestLedger: known() };
          return missing as rpc.Api.GetMissingTransactionResponse;
        });
      },
      sendTransaction: async (tx) => {
        const envelope = tx.toXDR();
        sends.push({ rpc: name, ledger: network.ledger, at: Date.now(), envelope });
        const answer = await reply(async () => {
          if (faults[name] !== "loses sends") return network.sendTransaction(tx);
          const hash = Buffer.from(tx.hash()).toString("hex");
          const status = "PENDING" as const;
          return { hash, status, latestLedger: network.ledger, latestLedgerCloseTime: 0 };
        });
        onSend();
        return answer;
      },
    };
    return { name, rpc };
  };

  const submitter = new SettlementSubmitter({
    rpc: new FallbackRpc([endpoint("a"), endpoint("b"), endpoint("c")], {
      askNextAfterMs: 500,
      timeoutMs: 10_000,
      readTimeoutMs: 5_000,
    }),
    networkPassphrase: PASSPHRASE,
    signer: keypairSigner(facilitator),
    channels,
    inclusionFee: 100,
    ...opts,
  });
  /** One payment, with ten more minutes after it for anything sent too late to show. */
  const settle = async (options: SubmitOptions) => {
    const result = submitter.submit(call(), options);
    await vi.advanceTimersByTimeAsync(600_000);
    return result;
  };
  return {
    network,
    faults,
    sends,
    statusQuestions,
    ledgerQuestions,
    submitter,
    settle,
    afterSend: (run: () => void) => {
      onSend = run;
    },
  };
}

const route = (sends: { rpc: string; ledger: number }[]) =>
  sends.map(({ rpc, ledger }) => `${rpc} at ${ledger}`);

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe("an accepted payment that no ledger includes yet", () => {
  it("is sent again after every ledger, each time through the next RPC, until it is found", async () => {
    const { network, sends, settle } = setup();
    network.stalled = true;
    setTimeout(() => {
      network.stalled = false;
    }, 17_000);
    const signed: string[] = [];
    const result = await settle({
      maxLedger: FIRST_LEDGER + 60,
      onSigned: (hash) => void signed.push(hash),
    });
    // Included in 104, so nothing is sent from then on.
    expect(result).toMatchObject({ status: "success", ledger: 104 });
    expect(route(sends)).toEqual(["a at 100", "b at 101", "c at 102", "a at 103"]);
    expect(new Set(sends.map((s) => s.envelope)).size).toBe(1);
    expect(signed).toEqual([result.hash]);
  });

  it("reaches the third RPC when the first two lost it", async () => {
    const { faults, sends, settle } = setup();
    faults.a = "loses sends";
    faults.b = "loses sends";
    const result = await settle({ maxLedger: FIRST_LEDGER + 60 });
    expect(result).toMatchObject({ status: "success", ledger: 103 });
    expect(route(sends)).toEqual(["a at 100", "b at 101", "c at 102"]);
  });

  it("goes on from the RPC that took it, not from the silent one asked first", async () => {
    const { faults, sends, settle, network } = setup();
    faults.b = "loses sends";
    // `a` answers the simulation, so the send goes there first, and falls silent then.
    const simulate = network.simulateTransaction.bind(network);
    network.simulateTransaction = async () => {
      const answer = await simulate();
      faults.a = "hangs";
      return answer;
    };
    const result = await settle({ maxLedger: FIRST_LEDGER + 60 });
    expect(result).toMatchObject({ status: "success", ledger: 102 });
    expect(route(sends)).toEqual(["a at 100", "b at 100", "c at 101"]);
  });

  // A ledger bound is inclusive: once 104 closed, a payment bound to 104 has no ledger left.
  it("is not sent once its last ledger closed", async () => {
    const { network, sends, settle } = setup();
    network.stalled = true;
    const result = await settle({ maxLedger: FIRST_LEDGER + 4 });
    expect(result.status).toBe("expired");
    expect(route(sends)).toEqual(["a at 100", "b at 101", "c at 102", "a at 103"]);
  });

  it("is not sent once its time bound passed", async () => {
    const { network, sends, settle } = setup({ timeoutSeconds: 18 });
    network.stalled = true;
    const began = Date.now();
    const result = await settle({});
    expect(result.status).toBe("expired");
    expect(route(sends).slice(0, 3)).toEqual(["a at 100", "b at 101", "c at 102"]);
    expect(sends.at(-1)!.at).toBeLessThanOrEqual(began + 18_000);
  });
});

describe("the questions while payments wait", () => {
  it("are one shared ledger question a second, and one status question per payment and ledger", async () => {
    const { network, submitter, statusQuestions, ledgerQuestions } = setup();
    network.stalled = true;
    const signed: string[] = [];
    const options = {
      maxLedger: FIRST_LEDGER + 60,
      onSigned: (hash: string) => void signed.push(hash),
    };
    const results = Promise.all(channels.map(() => submitter.submit(call(), options)));
    // From the middle of one ledger to the middle of another, two ledgers later.
    await vi.advanceTimersByTimeAsync(7_500);
    ledgerQuestions.length = 0;
    statusQuestions.length = 0;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(signed).toHaveLength(3);
    for (const hash of signed)
      expect(statusQuestions.filter((q) => q.hash === hash).map((q) => q.ledger)).toEqual([
        102, 103,
      ]);
    // After a round of status checks the question starts over, so one moment can hold it twice.
    const moments = [...new Set(ledgerQuestions)];
    const gaps = moments.slice(1).map((at, i) => at - moments[i]!);
    expect(gaps).toEqual(Array(9).fill(1000));
    network.stalled = false;
    await vi.advanceTimersByTimeAsync(60_000);
    for (const { status } of await results) expect(status).toBe("success");
  });
});

describe("a payment the network has, while one RPC is broken", () => {
  // Nothing tells a frozen RPC from a healthy one until another names a newer ledger, so there the
  // answer may stay open; it may not be a false one.
  it.each<{ fault: Fault; ends: string[] }>([
    { fault: "hangs", ends: ["success"] },
    { fault: "answers errors", ends: ["success"] },
    { fault: "loses sends", ends: ["success"] },
    { fault: "is frozen", ends: ["success", "pending"] },
  ])("is never reported failed or expired: the RPC that got it $fault", async ({ fault, ends }) => {
    const { network, faults, settle, afterSend } = setup();
    if (fault === "loses sends") faults.a = fault;
    afterSend(() => {
      faults.a = fault;
    });
    const result = await settle({ maxLedger: FIRST_LEDGER + 8 });
    expect(ends).toContain(result.status);
    expect(network.sequences.get(result.channel)).toBe(1001n);
  });
});
