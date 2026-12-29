import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FallbackRpc, RpcUnavailableError, type SorobanRpc } from "../src/index.js";

const ASK_NEXT_AFTER_MS = 500;
const NEWEST = 110;

/** What an RPC does now; a test changes it while it runs. */
interface RpcState {
  mode: "ok" | "fail" | "hang";
  /** The newest ledger it knows, which each of its answers names. */
  ledger: number;
  delayMs: number;
}

const QUESTIONS = [
  "simulateTransaction",
  "getLedgerEntries",
  "getTransaction",
  "getLatestLedger",
] as const;
type Question = (typeof QUESTIONS)[number];

/** A `FallbackRpc` over a, b and c, all at the newest ledger, with every request they get. */
function setup() {
  const [a, b, c] = ["a", "b", "c"].map((): RpcState => ({
    mode: "ok",
    ledger: NEWEST,
    delayMs: 0,
  }));
  const states = { a: a!, b: b!, c: c! };
  const requests: { rpc: string; method: string; at: number }[] = [];
  let began = Date.now();
  const endpoint = (name: string, state: RpcState) => {
    const answer = (method: Question) => async () => {
      requests.push({ rpc: name, method, at: Date.now() - began });
      const { mode, ledger, delayMs } = state;
      if (mode === "fail") throw new Error(`${name} is down`);
      if (mode === "hang") return new Promise<never>(() => {});
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      if (method === "getLatestLedger")
        return { from: name, sequence: ledger, closeTime: String(Math.floor(Date.now() / 1000)) };
      return { from: name, latestLedger: ledger };
    };
    const rpc = Object.fromEntries(QUESTIONS.map((q) => [q, answer(q)])) as unknown as SorobanRpc;
    return { name, rpc };
  };
  const rpc = new FallbackRpc(
    [endpoint("a", states.a), endpoint("b", states.b), endpoint("c", states.c)],
    { askNextAfterMs: ASK_NEXT_AFTER_MS, timeoutMs: 10_000, readTimeoutMs: 5_000 },
  );
  /** Asks one question: who answered, or the error, and which RPCs were asked when. */
  const ask = async (question: Question) => {
    requests.length = 0;
    began = Date.now();
    const answer = (rpc[question] as () => Promise<unknown>)().then(
      (value) => (value as { from: string }).from,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(30_000);
    return { answer: await answer, asked: requests.map(({ rpc, at }) => `${rpc} at ${at}`) };
  };
  return { ...states, ask, requests };
}

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

describe.each(QUESTIONS)("%s", (question) => {
  it("asks one more RPC per threshold of silence, and takes the first answer", async () => {
    const { a, b, ask } = setup();
    a.mode = "hang";
    b.mode = "hang";
    expect(await ask(question)).toEqual({
      answer: "c",
      asked: ["a at 0", "b at 500", "c at 1000"],
    });
  });

  it("asks the next RPC at once after an error", async () => {
    const { a, ask } = setup();
    a.mode = "fail";
    expect(await ask(question)).toEqual({ answer: "b", asked: ["a at 0", "b at 0"] });
  });

  it("asks the next RPC at once after an answer 4 ledgers behind, also the first RPC's", async () => {
    const { a, ask } = setup();
    // The answer that names the newest ledger; then `a` falls behind it.
    await ask("getLatestLedger");
    a.ledger = NEWEST - 4;
    expect(await ask(question)).toEqual({ answer: "b", asked: ["a at 0", "b at 0"] });
  });

  // RPCs a few seconds apart are healthy: the network closes a ledger about every 5 s.
  it("takes an answer exactly 3 ledgers behind", async () => {
    const { a, ask } = setup();
    await ask("getLatestLedger");
    a.ledger = NEWEST - 3;
    expect(await ask(question)).toEqual({ answer: "a", asked: ["a at 0"] });
  });

  it("rejects when every RPC answers from old data or fails", async () => {
    const { a, b, c, ask } = setup();
    await ask("getLatestLedger");
    a.ledger = NEWEST - 4;
    b.mode = "fail";
    c.ledger = NEWEST - 50;
    const { answer, asked } = await ask(question);
    expect(answer).toBeInstanceOf(RpcUnavailableError);
    expect(asked).toEqual(["a at 0", "b at 0", "c at 0"]);
  });
});

describe("the newest ledger any RPC has named", () => {
  it("passes over an old answer from the RPC asked after a silent one", async () => {
    const { a, b, ask } = setup();
    await ask("getLatestLedger");
    a.mode = "hang";
    b.ledger = NEWEST - 4;
    expect(await ask("getTransaction")).toEqual({
      answer: "c",
      asked: ["a at 0", "b at 500", "c at 500"],
    });
  });

  it("is learned from any answer, not only from the latest-ledger question", async () => {
    const { a, ask } = setup();
    await ask("getTransaction");
    a.ledger = NEWEST - 4;
    expect(await ask("getLedgerEntries")).toMatchObject({ answer: "b" });
  });

  it("stays the newest after an older answer that counted", async () => {
    const { a, ask } = setup();
    await ask("getLatestLedger");
    a.ledger = NEWEST - 3;
    expect(await ask("getTransaction")).toMatchObject({ answer: "a" });
    a.ledger = NEWEST - 4;
    expect(await ask("getTransaction")).toMatchObject({ answer: "b" });
  });

  it("is learned from an answer that came too late to win", async () => {
    const { a, b, c, ask } = setup();
    b.ledger = NEWEST - 4;
    c.ledger = NEWEST - 4;
    a.delayMs = 2_000;
    // `b` wins while `a`, still working, is the only one that knows the newest ledger.
    expect(await ask("getTransaction")).toMatchObject({ answer: "b" });
    a.delayMs = 0;
    expect(await ask("getTransaction")).toMatchObject({ answer: "a" });
  });

  it("costs no request of its own", async () => {
    const { a, ask, requests } = setup();
    await ask("getTransaction");
    a.ledger = NEWEST - 4;
    await ask("getTransaction");
    expect(requests.map(({ rpc, method }) => `${rpc} ${method}`)).toEqual([
      "a getTransaction",
      "b getTransaction",
    ]);
  });
});
