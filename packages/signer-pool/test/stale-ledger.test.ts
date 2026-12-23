import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FallbackRpc,
  RpcTimeoutError,
  RpcUnavailableError,
  StaleLedgerError,
  type FallbackRpcOptions,
  type SorobanRpc,
} from "../src/index.js";

const NOW_SECONDS = 1_800_000_000;
const MAX_AGE = 15;

/** What an endpoint does now; a test changes it while it runs. */
interface EndpointState {
  mode: "ok" | "fail" | "hang";
  /** How long ago its newest ledger closed; `undefined` leaves `closeTime` out of the answer. */
  ageSeconds: number | undefined;
  ledger: number;
  /** The methods called on it, in order. */
  calls: string[];
}

const fresh = (): EndpointState => ({ mode: "ok", ageSeconds: 3, ledger: 100, calls: [] });
const frozen = (): EndpointState => ({ ...fresh(), ageSeconds: 60 });

function endpoint(name: string, state: EndpointState) {
  const method = (method: string, value: () => unknown) => async () => {
    state.calls.push(method);
    if (state.mode === "fail") throw new Error(`${name} is down`);
    if (state.mode === "hang") return new Promise<never>(() => {});
    return value();
  };
  const rpc = {
    getLatestLedger: method("getLatestLedger", () => ({
      id: name,
      sequence: state.ledger,
      ...(state.ageSeconds !== undefined && {
        closeTime: String(NOW_SECONDS - state.ageSeconds),
      }),
    })),
    getLedgerEntries: method("getLedgerEntries", () => `entries from ${name}`),
    getTransaction: method("getTransaction", () => `transaction from ${name}`),
    simulateTransaction: method("simulateTransaction", () => `simulation from ${name}`),
    sendTransaction: method("sendTransaction", () => `sent by ${name}`),
  } as unknown as SorobanRpc;
  return { name, rpc };
}

/** A `FallbackRpc` over endpoints named a, b, c…, on a clock that stands still at `NOW_SECONDS`. */
function setup(states: EndpointState[], opts: FallbackRpcOptions = {}) {
  const switches: { from: string; to: string; error: unknown; by: string }[] = [];
  const rpc = new FallbackRpc(
    states.map((state, i) => endpoint("abc"[i]!, state)),
    {
      now: () => NOW_SECONDS * 1000,
      onSwitch: (from, to, error, by) => switches.push({ from, to, error, by }),
      ...opts,
    },
  );
  return { rpc, switches };
}

describe("maxLedgerAgeSeconds", () => {
  it.each([2, 3])(
    "answers the same call from the next endpoint when the first is frozen (%i endpoints)",
    async (count) => {
      const states = [frozen(), ...Array.from({ length: count - 1 }, fresh)];
      const { rpc, switches } = setup(states, { maxLedgerAgeSeconds: MAX_AGE });

      expect(await rpc.getLatestLedger()).toMatchObject({ id: "b" });
      expect(rpc.active).toBe("b");
      expect(switches).toEqual([
        { from: "a", to: "b", error: expect.any(StaleLedgerError), by: "getLatestLedger" },
      ]);

      // Later calls start on `b`, whatever they read.
      expect(await rpc.getLedgerEntries()).toBe("entries from b");
      expect(await rpc.getLatestLedger()).toMatchObject({ id: "b" });
      expect(states[0]!.calls).toEqual(["getLatestLedger"]);
    },
  );

  it("passes two frozen endpoints for the third", async () => {
    const { rpc, switches } = setup([frozen(), frozen(), fresh()], {
      maxLedgerAgeSeconds: MAX_AGE,
    });
    expect(await rpc.getLatestLedger()).toMatchObject({ id: "c" });
    expect(rpc.active).toBe("c");
    expect(switches.at(-1)).toMatchObject({ to: "c", by: "getLatestLedger" });
    for (const { error } of switches) expect(error).toBeInstanceOf(StaleLedgerError);
  });

  it("moves from a second endpoint that freezes later to the third", async () => {
    const [a, b, c] = [frozen(), fresh(), fresh()];
    const { rpc } = setup([a, b, c], { maxLedgerAgeSeconds: MAX_AGE });
    await rpc.getLatestLedger();
    expect(rpc.active).toBe("b");
    b.ageSeconds = 60;
    expect(await rpc.getLatestLedger()).toMatchObject({ id: "c" });
    expect(rpc.active).toBe("c");
  });

  it.each([
    { age: 0, millis: 0, answeredBy: "a" },
    { age: 15, millis: 0, answeredBy: "a" },
    { age: 15, millis: 1, answeredBy: "b" },
    { age: 16, millis: 0, answeredBy: "b" },
  ])(
    "with a ledger closed $age s and $millis ms ago, $answeredBy answers",
    async ({ age, millis, answeredBy }) => {
      const { rpc } = setup([{ ...fresh(), ageSeconds: age }, fresh()], {
        maxLedgerAgeSeconds: MAX_AGE,
        now: () => NOW_SECONDS * 1000 + millis,
      });
      expect(await rpc.getLatestLedger()).toMatchObject({ id: answeredBy });
      expect(rpc.active).toBe(answeredBy);
    },
  );

  it.each([2, 3])(
    "throws RpcUnavailableError and keeps the active endpoint when all %i are frozen",
    async (count) => {
      const { rpc, switches } = setup(Array.from({ length: count }, frozen), {
        maxLedgerAgeSeconds: MAX_AGE,
      });
      const error = await rpc.getLatestLedger().catch((e: unknown) => e);
      expect(error).toBeInstanceOf(RpcUnavailableError);
      expect((error as Error).cause).toBeInstanceOf(StaleLedgerError);
      expect(rpc.active).toBe("a");
      expect(switches).toEqual([]);
    },
  );

  it.each([
    ["an old closeTime", 86_400],
    ["no closeTime", undefined],
  ])("checks nothing without the option: %s is an answer", async (_, ageSeconds) => {
    const { rpc, switches } = setup([{ ...fresh(), ageSeconds }, fresh()]);
    expect(await rpc.getLatestLedger()).toMatchObject({ id: "a" });
    expect(rpc.active).toBe("a");
    expect(switches).toEqual([]);
  });

  describe("with failback", () => {
    /** Calls have left `a`, which is healthy again, for `b`; no probe is due yet. */
    const onFallback = (states: EndpointState[]) => {
      const clock = { ms: NOW_SECONDS * 1000 };
      const { rpc } = setup(states, {
        maxLedgerAgeSeconds: MAX_AGE,
        failback: { intervalMs: 10_000, maxLagLedgers: 2 },
        now: () => clock.ms,
      });
      rpc.markFailed(0, rpc.begin().token, new Error("timeout"), "verify");
      expect(rpc.active).toBe("b");
      return { rpc, clock };
    };

    it("answers from a healthy first endpoint, and returns to it, when the fallback freezes", async () => {
      const [a, b] = [fresh(), fresh()];
      const { rpc } = onFallback([a, b]);
      b.ageSeconds = 60;
      b.ledger = 88; // frozen while the network went on
      expect(await rpc.getLatestLedger()).toMatchObject({ id: "a" });
      await vi.waitFor(() => expect(rpc.active).toBe("a"));
      expect(await rpc.getLedgerEntries()).toBe("entries from a");
    });

    it("stays on the fallback while the first endpoint's own ledger is too old", async () => {
      // The same sequence as `b`, so only the age tells that `a` is frozen.
      const [a, b] = [frozen(), fresh()];
      const { rpc, clock } = onFallback([a, b]);
      clock.ms += 10_000;
      rpc.begin();
      await vi.waitFor(() => expect(a.calls).toContain("getLatestLedger"));
      await new Promise((resolve) => setTimeout(resolve, 5));
      expect(rpc.active).toBe("b");
    });
  });
});

describe("readTimeoutMs", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  const READS = ["getLatestLedger", "getLedgerEntries", "getTransaction"] as const;
  type Method = (typeof READS)[number] | "simulateTransaction" | "sendTransaction";

  /** Calls `method` with the first endpoint hanging, and says when, and how, the call ended. */
  const hang = (method: Method, opts: FallbackRpcOptions) => {
    const states = [{ ...fresh(), mode: "hang" as const }, fresh()];
    const { rpc, switches } = setup(states, opts);
    const outcome: { value?: unknown; error?: unknown } = {};
    void (rpc[method] as (arg?: unknown) => Promise<unknown>)("argument").then(
      (value) => (outcome.value = value),
      (error: unknown) => (outcome.error = error),
    );
    return { rpc, states, switches, outcome };
  };

  it.each(READS)("bounds %s, which the next endpoint then answers", async (method) => {
    const { rpc, outcome, switches } = hang(method, { readTimeoutMs: 2_000, timeoutMs: 10_000 });
    await vi.advanceTimersByTimeAsync(1_999);
    expect(outcome).toEqual({});
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome.value).toBeDefined();
    expect(rpc.active).toBe("b");
    expect(switches).toMatchObject([{ error: expect.any(RpcTimeoutError), by: method }]);
  });

  it.each(READS)("leaves %s to timeoutMs when unset", async (method) => {
    const { outcome } = hang(method, { timeoutMs: 10_000 });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(outcome).toEqual({});
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome.value).toBeDefined();
  });

  it("leaves simulateTransaction to timeoutMs", async () => {
    const { outcome } = hang("simulateTransaction", { readTimeoutMs: 2_000, timeoutMs: 10_000 });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(outcome).toEqual({});
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome.value).toBe("simulation from b");
  });

  it("leaves sendTransaction to timeoutMs, and never sends on another endpoint", async () => {
    const { outcome, states } = hang("sendTransaction", {
      readTimeoutMs: 2_000,
      timeoutMs: 10_000,
    });
    await vi.advanceTimersByTimeAsync(9_999);
    expect(outcome).toEqual({});
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome.error).toBeInstanceOf(RpcTimeoutError);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(states.map((s) => s.calls)).toEqual([["sendTransaction"], []]);
  });

  it("never sends on another endpoint after a send that failed", async () => {
    const states = [{ ...fresh(), mode: "fail" as const }, fresh(), fresh()];
    const { rpc } = setup(states, { readTimeoutMs: 2_000, timeoutMs: 10_000 });
    await expect(rpc.sendTransaction({} as never)).rejects.toThrow("a is down");
    expect(states.map((s) => s.calls)).toEqual([["sendTransaction"], [], []]);
  });
});
