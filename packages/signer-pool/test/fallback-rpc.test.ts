import { Keypair, xdr } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FallbackRpc,
  RpcTimeoutError,
  RpcUnavailableError,
  readAccountEntry,
  type FallbackRpcOptions,
  type SorobanRpc,
} from "../src/index.js";
import { accountEntry, channels, ledgerEntries } from "./fake-rpc.js";

/** An endpoint whose every method fails, hangs or answers, as configured. */
function endpoint(behaviour: "ok" | "fail" | "hang", calls: string[] = []): SorobanRpc {
  const answer = (name: string, value: unknown) => () => {
    calls.push(name);
    if (behaviour === "fail") return Promise.reject(new Error(`${name} failed`));
    if (behaviour === "hang") return new Promise(() => {});
    return Promise.resolve(value);
  };
  return {
    getLedgerEntries: answer("getLedgerEntries", { entries: [], latestLedger: 1 }),
    simulateTransaction: answer("simulateTransaction", { latestLedger: 1 }),
    sendTransaction: answer("sendTransaction", { status: "PENDING" }),
    getTransaction: answer("getTransaction", { latestLedger: 1 }),
    getLatestLedger: answer("getLatestLedger", { sequence: 1 }),
  } as unknown as SorobanRpc;
}

describe("FallbackRpc", () => {
  it("moves to the next endpoint on failure and stays there", async () => {
    const a: string[] = [];
    const b: string[] = [];
    const switches: string[] = [];
    const rpc = new FallbackRpc(
      [
        { name: "a", rpc: endpoint("fail", a) },
        { name: "b", rpc: endpoint("ok", b) },
      ],
      { onSwitch: (from, to) => switches.push(`${from}->${to}`) },
    );
    expect(await rpc.getLatestLedger()).toEqual({ sequence: 1 });
    expect(rpc.active).toBe("b");
    await rpc.getTransaction("h");
    expect(a).toEqual(["getLatestLedger"]);
    expect(b).toEqual(["getLatestLedger", "getTransaction"]);
    expect(switches).toEqual(["a->b"]);
  });

  it("treats a timeout as a failure", async () => {
    const rpc = new FallbackRpc(
      [
        { name: "slow", rpc: endpoint("hang") },
        { name: "fast", rpc: endpoint("ok") },
      ],
      { timeoutMs: 10 },
    );
    expect(await rpc.getLedgerEntries()).toEqual({ entries: [], latestLedger: 1 });
    expect(rpc.active).toBe("fast");
  });

  it("throws RpcUnavailableError with the first error and keeps the active endpoint when all fail", async () => {
    const rpc = new FallbackRpc([
      { name: "a", rpc: endpoint("fail") },
      { name: "b", rpc: endpoint("fail") },
    ]);
    const error = await rpc.getLedgerEntries().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcUnavailableError);
    expect((error as Error).cause).toEqual(new Error("getLedgerEntries failed"));
    expect(rpc.active).toBe("a");
  });

  it("passes a not-found answer on as an answer: the endpoint answered", async () => {
    const missing = {
      getLedgerEntries: async () => ledgerEntries(),
    } as unknown as SorobanRpc;
    const rpc = new FallbackRpc([
      { name: "a", rpc: missing },
      { name: "b", rpc: missing },
    ]);
    expect(await readAccountEntry(rpc, channels[0]!)).toBeUndefined();
    expect(rpc.active).toBe("a");
  });

  it("never asks the next endpoint after one answered that the account does not exist", async () => {
    const asked: string[] = [];
    const answering = (name: string, entry?: xdr.AccountEntry) =>
      ({
        getLedgerEntries: async () => {
          asked.push(name);
          return ledgerEntries(entry);
        },
      }) as unknown as SorobanRpc;
    const found = accountEntry(Keypair.fromPublicKey(channels[0]!).xdrAccountId(), 1n).val;
    const rpc = new FallbackRpc([
      { name: "a", rpc: answering("a") },
      { name: "b", rpc: answering("b", xdr.expectUnionVariant(found, "account").account) },
    ]);
    expect(await readAccountEntry(rpc, channels[0]!)).toBeUndefined();
    expect(asked).toEqual(["a"]);
  });

  it("names a JSON-RPC error answer when every endpoint gave one", async () => {
    const failing = {
      getLedgerEntries: async () => {
        throw { code: -32603, message: "could not query captive core" };
      },
    } as unknown as SorobanRpc;
    const rpc = new FallbackRpc([
      { name: "a", rpc: failing },
      { name: "b", rpc: failing },
    ]);
    const error = await rpc.getLedgerEntries().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcUnavailableError);
    expect((error as Error).message).toContain('"code":-32603');
  });

  it("wraps around to the first endpoint", async () => {
    const state = { a: "fail", b: "fail", c: "ok" };
    const ep = (k: keyof typeof state) =>
      ({
        getLatestLedger: async () => {
          if (state[k] === "fail") throw new Error(`${k} failed`);
          return { sequence: k.charCodeAt(0) };
        },
      }) as unknown as SorobanRpc;
    const rpc = new FallbackRpc([
      { name: "a", rpc: ep("a") },
      { name: "b", rpc: ep("b") },
      { name: "c", rpc: ep("c") },
    ]);
    await rpc.getLatestLedger();
    expect(rpc.active).toBe("c");
    Object.assign(state, { a: "ok", c: "fail" });
    expect(await rpc.getLatestLedger()).toEqual({ sequence: "a".charCodeAt(0) });
    expect(rpc.active).toBe("a");
  });

  it("reports timeouts as RpcTimeoutError, the cause once every endpoint timed out", async () => {
    const rpc = new FallbackRpc([{ name: "slow", rpc: endpoint("hang") }], { timeoutMs: 5 });
    const error = await rpc.getLatestLedger().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(RpcUnavailableError);
    expect((error as Error).cause).toBeInstanceOf(RpcTimeoutError);
  });
});

describe("a slow endpoint gets company, and the winner stays", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const LATE = 500;

  /** An answer after `ms`, an error after `ms`, or none. */
  type Behaviour = number | { failsAfter: number } | "hang";

  const after = <T>(ms: number, run: () => T) =>
    new Promise<T>((resolve, reject) =>
      setTimeout(() => {
        try {
          resolve(run());
        } catch (error) {
          reject(error as Error);
        }
      }, ms),
    );

  /** Endpoints a, b, c…, whose behaviour a test may change, with when each one was asked. */
  function setup(behaviours: Behaviour[], opts: FallbackRpcOptions = {}) {
    const started = Date.now();
    const asked: string[] = [];
    const switches: string[] = [];
    const answer = (i: number) => async () => {
      const name = "abc"[i]!;
      asked.push(`${name} at ${Date.now() - started}`);
      const behaviour = behaviours[i]!;
      if (behaviour === "hang") return new Promise<never>(() => {});
      if (typeof behaviour === "number")
        return after(behaviour, () => ({ from: name, latestLedger: 1 }));
      return after(behaviour.failsAfter, () => {
        throw new Error(`${name} failed`);
      });
    };
    const rpc = new FallbackRpc(
      behaviours.map((_, i) => ({
        name: "abc"[i]!,
        rpc: {
          getLedgerEntries: answer(i),
          getTransaction: answer(i),
          simulateTransaction: answer(i),
          sendTransaction: answer(i),
          getLatestLedger: answer(i),
        } as unknown as SorobanRpc,
      })),
      {
        askNextAfterMs: LATE,
        timeoutMs: 10_000,
        readTimeoutMs: 5_000,
        onSwitch: (from, to, error, by) =>
          switches.push(`${from}->${to} by ${by}: ${error === undefined ? "slow" : String(error)}`),
        ...opts,
      },
    );
    /** One read; the answer, or the error, with the time it took. */
    const read = async (
      method: "getLedgerEntries" | "simulateTransaction" = "getLedgerEntries",
    ) => {
      const began = Date.now();
      const call = (rpc[method] as () => Promise<unknown>)().then(
        (value) => ({ from: (value as { from: string }).from, ms: Date.now() - began }),
        (error: unknown) => ({ error, ms: Date.now() - began }),
      );
      await vi.advanceTimersByTimeAsync(30_000);
      return call;
    };
    return { rpc, asked, switches, read, behaviours };
  }

  it("asks only the default endpoint when it answers in time", async () => {
    const { asked, switches, read } = setup([LATE - 1, 10]);
    expect(await read()).toEqual({ from: "a", ms: LATE - 1 });
    expect(asked).toEqual(["a at 0"]);
    expect(switches).toEqual([]);
  });

  it("asks the next one after the threshold, and keeps the one that answered first", async () => {
    const { rpc, asked, switches, read } = setup(["hang", 70]);
    expect(await read()).toEqual({ from: "b", ms: LATE + 70 });
    expect(asked).toEqual(["a at 0", `b at ${LATE}`]);
    expect(switches).toEqual(["a->b by getLedgerEntries: slow"]);
    expect(rpc.active).toBe("b");
    // The next call doesn't touch the hung one.
    expect(await read()).toEqual({ from: "b", ms: 70 });
    expect(asked).toHaveLength(3);
  });

  it("still takes the default's answer when it comes before the next one's", async () => {
    const { rpc, asked, switches, read } = setup([LATE + 20, 70]);
    expect(await read()).toEqual({ from: "a", ms: LATE + 20 });
    expect(asked).toHaveLength(2);
    expect(rpc.active).toBe("a");
    expect(switches).toEqual([]);
  });

  it("asks one more endpoint per threshold, never all at once", async () => {
    const { asked, read } = setup(["hang", "hang", 70]);
    expect(await read()).toEqual({ from: "c", ms: 2 * LATE + 70 });
    expect(asked).toEqual(["a at 0", `b at ${LATE}`, `c at ${2 * LATE}`]);
  });

  it("asks the next one at once after an error", async () => {
    const { asked, switches, read } = setup([{ failsAfter: 30 }, { failsAfter: 40 }, 70]);
    expect(await read()).toEqual({ from: "c", ms: 140 });
    expect(asked).toEqual(["a at 0", "b at 30", "c at 70"]);
    expect(switches).toEqual(["a->c by getLedgerEntries: Error: a failed"]);
  });

  it("waits for a slow default after the next one failed", async () => {
    const { rpc, read } = setup([3_000, { failsAfter: 10 }]);
    expect(await read()).toEqual({ from: "a", ms: 3_000 });
    expect(rpc.active).toBe("a");
  });

  it("never goes back by itself: a recovered endpoint is asked once the winner is late", async () => {
    const { rpc, asked, read, behaviours } = setup(["hang", 70]);
    await read();
    behaviours[0] = 10;
    await vi.advanceTimersByTimeAsync(3_600_000);
    asked.length = 0;
    expect(await read()).toMatchObject({ from: "b" });
    expect(asked).toHaveLength(1);
    behaviours[1] = "hang";
    expect(await read()).toEqual({ from: "a", ms: LATE + 10 });
    expect(rpc.active).toBe("a");
  });

  it("gives each endpoint its own time limit, then throws with every failure", async () => {
    const { rpc, read, switches } = setup(["hang", { failsAfter: 10 }]);
    const { error, ms } = (await read()) as { error: RpcUnavailableError; ms: number };
    expect(ms).toBe(5_000);
    expect(error).toBeInstanceOf(RpcUnavailableError);
    // In the order they came: b failed while a was still awaited.
    expect(error.cause).toEqual(new Error("b failed"));
    expect(error.failures).toEqual([
      { name: "b", error: new Error("b failed") },
      { name: "a", error: expect.any(RpcTimeoutError) },
    ]);
    expect(rpc.active).toBe("a");
    expect(switches).toEqual([]);
    expect(await read("simulateTransaction")).toMatchObject({ ms: 10_000 });
  });

  it("moves calls once for calls that find the same endpoint hung", async () => {
    const { rpc, switches, read } = setup(["hang", 70, 10]);
    await Promise.all([read(), read(), read()]);
    expect(switches).toHaveLength(1);
    expect(rpc.active).toBe("b");
  });

  it("leaves calls alone when they moved away and back while this one waited", async () => {
    const { rpc, switches, behaviours } = setup(["hang", 5_000]);
    const first = rpc.getLedgerEntries(); // b, asked after 0.5 s, answers it at 5.5 s
    await vi.advanceTimersByTimeAsync(1_000);
    behaviours[0] = { failsAfter: 1 };
    behaviours[1] = 10;
    await Promise.all([rpc.getTransaction("hash"), vi.advanceTimersByTimeAsync(100)]);
    expect(rpc.active).toBe("b");
    behaviours[0] = 10;
    behaviours[1] = { failsAfter: 1 };
    await Promise.all([rpc.getTransaction("hash"), vi.advanceTimersByTimeAsync(100)]);
    expect(rpc.active).toBe("a");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await first).toMatchObject({ from: "b" });
    expect(rpc.active).toBe("a");
    expect(switches).toHaveLength(2);
  });

  it("leaves calls where another call moved them while this one waited", async () => {
    const { rpc, switches, behaviours } = setup([4_000, "hang", 70]);
    // The first read waits for a's late answer; the second finds a failing and moves calls to c.
    const first = rpc.getLedgerEntries();
    behaviours[0] = { failsAfter: 1 };
    behaviours[1] = { failsAfter: 1 };
    const second = rpc.getTransaction("hash");
    behaviours[2] = 70;
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all([first, second]);
    expect(rpc.active).toBe("c");
    expect(switches).toHaveLength(1);
  });

  it("sends through the endpoint after the named one, and moves no call for it", async () => {
    const { rpc, asked } = setup([10, 10]);
    const send = async (after?: string) => {
      const sent = rpc.sendTransaction({} as never, after);
      await vi.advanceTimersByTimeAsync(10);
      return (await sent).endpoint;
    };
    expect(await send()).toBe("a");
    expect(await send("a")).toBe("b");
    expect(rpc.active).toBe("a");
    expect(await send("b")).toBe("a");
    expect(asked).toHaveLength(3);
  });

  it("moves no call for a send that failed or was late", async () => {
    const { rpc, switches } = setup([{ failsAfter: 1 }, 10]);
    const failed = rpc.sendTransaction({} as never);
    await vi.advanceTimersByTimeAsync(100);
    expect(await failed).toMatchObject({ endpoint: "b", uncertain: true });
    expect(rpc.active).toBe("a");
    expect(switches).toEqual([]);
  });

  it("goes on to the next endpoint when a send is answered from an old ledger", async () => {
    const node = (ledger: number) =>
      ({
        getLedgerEntries: async () => ({ entries: [], latestLedger: ledger }),
        sendTransaction: async () => ({ status: "ERROR", latestLedger: ledger }),
      }) as unknown as SorobanRpc;
    const rpc = new FallbackRpc([
      { name: "current", rpc: node(100) },
      { name: "frozen", rpc: node(60) },
    ]);
    await rpc.getLedgerEntries();
    expect(await rpc.sendTransaction({} as never, "current")).toMatchObject({
      endpoint: "current",
      uncertain: true,
    });
  });

  it("sends through the only endpoint again when that is the one named", async () => {
    const { rpc } = setup([10]);
    const sent = rpc.sendTransaction({} as never, "a");
    await vi.advanceTimersByTimeAsync(10);
    expect((await sent).endpoint).toBe("a");
  });

  it("keeps the answer when onSwitch throws", async () => {
    const { rpc, read } = setup([{ failsAfter: 1 }, 10], {
      onSwitch: () => {
        throw new Error("logger down");
      },
    });
    expect(await read()).toMatchObject({ from: "b" });
    expect(rpc.active).toBe("b");
  });
});
