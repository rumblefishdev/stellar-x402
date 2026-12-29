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
  /** How long each answer takes; none by default. */
  delayMs?: number;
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
    if (state.delayMs !== undefined)
      await new Promise((resolve) => setTimeout(resolve, state.delayMs));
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

  it("answers from a healthy first endpoint, and moves every call there, when the second freezes", async () => {
    const [a, b] = [frozen(), fresh()];
    const { rpc } = setup([a, b], { maxLedgerAgeSeconds: MAX_AGE });
    await rpc.getLatestLedger();
    expect(rpc.active).toBe("b");
    Object.assign(a, fresh());
    b.ageSeconds = 60;
    expect(await rpc.getLatestLedger()).toMatchObject({ id: "a" });
    expect(await rpc.getLedgerEntries()).toBe("entries from a");
  });
});

describe("an answer from another endpoint than the one in use", () => {
  beforeEach(() => void vi.useFakeTimers({ now: NOW_SECONDS * 1000 }));
  afterEach(() => void vi.useRealTimers());

  const READS = ["getLedgerEntries", "getTransaction", "simulateTransaction"] as const;
  const read = (rpc: FallbackRpc, method: (typeof READS)[number]) =>
    (rpc[method] as (arg: unknown) => Promise<unknown>)("argument");
  const OPTS = { maxLedgerAgeSeconds: MAX_AGE, askNextAfterMs: 500, timeoutMs: 10_000 };

  it.each(READS)("%s: a frozen one never wins over a slow healthy one", async (method) => {
    const states = [fresh(), frozen()];
    const { rpc, switches } = setup(states, OPTS);
    const healthy = states[0]!;
    healthy.delayMs = 700;
    const answer = read(rpc, method);
    await vi.advanceTimersByTimeAsync(700);
    expect(await answer).toMatch(/ from a$/);
    expect(states[1]!.calls).toContain(method);
    expect(rpc.active).toBe("a");
    expect(switches).toEqual([]);
  });

  it.each(READS)("%s: a frozen one is passed for the third after a failure", async (method) => {
    const { rpc } = setup([{ ...fresh(), mode: "fail" }, frozen(), fresh()], OPTS);
    expect(await read(rpc, method)).toMatch(/ from c$/);
    expect(rpc.active).toBe("c");
  });

  it.each(READS)("%s: no answer at all when the only other one is frozen", async (method) => {
    const { rpc } = setup([{ ...fresh(), mode: "fail" }, frozen()], OPTS);
    await expect(read(rpc, method)).rejects.toBeInstanceOf(RpcUnavailableError);
    expect(rpc.active).toBe("a");
  });

  it("asks for its ledger at the same time as the question, so neither waits for the other", async () => {
    const states = [
      { ...fresh(), mode: "fail" as const },
      { ...fresh(), delayMs: 100 },
    ];
    const { rpc } = setup(states, OPTS);
    const answer = rpc.simulateTransaction("argument" as never);
    await vi.advanceTimersByTimeAsync(100);
    expect(await answer).toBe("simulation from b");
  });

  it("asks the one in use for no ledger", async () => {
    const states = [fresh(), fresh()];
    const { rpc } = setup(states, OPTS);
    await rpc.simulateTransaction("argument" as never);
    expect(states.map(({ calls }) => calls)).toEqual([["simulateTransaction"], []]);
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

describe("checkAll", () => {
  it("asks every endpoint, names each one's ledger or failure, and moves no calls", async () => {
    const states = [{ ...fresh(), mode: "fail" as const }, frozen(), { ...fresh(), ledger: 102 }];
    const { rpc, switches } = setup(states, { maxLedgerAgeSeconds: 15 });
    expect(await rpc.checkAll()).toEqual([
      { name: "a", error: new Error("a is down") },
      { name: "b", error: expect.any(StaleLedgerError) },
      { name: "c", sequence: 102 },
    ]);
    expect(states.map(({ calls }) => calls)).toEqual(states.map(() => ["getLatestLedger"]));
    expect(rpc.active).toBe("a");
    expect(switches).toEqual([]);
  });

  it("gives up on an endpoint that hangs after readTimeoutMs", async () => {
    const { rpc } = setup([{ ...fresh(), mode: "hang" }, fresh()], { readTimeoutMs: 20 });
    expect(await rpc.checkAll()).toEqual([
      { name: "a", error: expect.any(RpcTimeoutError) },
      { name: "b", sequence: 100 },
    ]);
  });
});
