import {
  Address,
  type FeeBumpTransaction,
  Keypair,
  Networks,
  SorobanDataBuilder,
  StrKey,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { FallbackRpc, SettlementSubmitter, type SubmitterEvent } from "../src/index.js";
import { accountEntry, failedResult, keypairSigner, result } from "./testing.js";

// Random faults on a simulated network: one chain, and two to four RPCs that each see it late and
// fail in their own way for a while. `FakeRpc` is one RPC that is never behind, so it can't show
// what happens when two of them disagree. The seed decides everything, so a failure repeats.

const FAULTS = [
  "hangs",
  "fails",
  "is slow",
  "is frozen",
  "hangs on sends",
  "fails sends",
  "fails reads",
  "takes a send and loses the reply",
  "accepts a send and drops it",
  "is busy",
] as const;
type Fault = (typeof FAULTS)[number];

interface Ledger {
  sequence: number;
  closedAt: number;
  /** Each channel's sequence number after this ledger. */
  numbers: Map<string, bigint>;
}
interface Sent {
  hash: string;
  source: string;
  number: bigint;
  maxLedger: number;
  /** The last ledger a queue keeps it for: stellar-core drops it after 4. */
  keptUntil: number;
}
interface Payment {
  id: number;
  status: string;
  hash?: string;
}

const MINUTE = 60_000;
/** Payments and faults start in this window. */
const WINDOW = 3 * MINUTE;
const PAYMENTS = 24;
const facilitator = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const channels = Array.from({ length: 6 }, (_, i) =>
  Keypair.fromRawEd25519Seed(Buffer.alloc(32, i + 2)).publicKey(),
);
const func = xdr.HostFunction.hostFunctionTypeInvokeContract(
  new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(StrKey.encodeContract(Buffer.alloc(32, 7))).toScAddress(),
    functionName: "transfer",
    args: [],
  }),
);

/** Mulberry32: a small generator that gives the same numbers for the same seed. */
function randomFrom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const hashOf = (tx: FeeBumpTransaction) => Buffer.from(tx.hash()).toString("hex");

/** Runs 24 payments through the faults of `seed`, and returns what each was told and what landed. */
async function simulate(seed: number, options: { oneHealthy: boolean; thefts: number }) {
  const random = randomFrom(seed);
  const between = (low: number, high: number) => low + random() * (high - low);
  const oneOf = <T>(values: readonly T[]) => values[Math.floor(random() * values.length)]!;
  const start = Date.now();

  const chain: Ledger[] = [
    { sequence: 1000, closedAt: start, numbers: new Map(channels.map((c) => [c, 1000n])) },
  ];
  const newest = () => chain.at(-1)!;
  const queue = new Map<string, Sent>();
  const landed = new Map<string, { ledger: number; ok: boolean }>();
  /** The numbers our envelopes were sent with, and the ones the thief used. */
  const ourNumbers = new Set<string>();
  const stolen: { channel: string; number: bigint }[] = [];
  const thefts: string[] = [];

  function closeLedger() {
    const sequence = newest().sequence + 1;
    const numbers = new Map(newest().numbers);
    for (const channel of thefts.splice(0)) {
      const number = numbers.get(channel)! + 1n;
      numbers.set(channel, number);
      stolen.push({ channel, number });
    }
    for (const [hash, tx] of queue) {
      if (sequence > tx.keptUntil) queue.delete(hash);
      // About a third of healthy transactions miss the first ledger (testnet, 2026-12-29).
      else if (random() < 0.7 && sequence < tx.maxLedger) {
        if (tx.number !== numbers.get(tx.source)! + 1n) continue;
        numbers.set(tx.source, tx.number);
        landed.set(hash, { ledger: sequence, ok: random() > 0.03 });
        queue.delete(hash);
      }
    }
    chain.push({ sequence, closedAt: Date.now(), numbers });
    setTimeout(closeLedger, between(4500, 6000));
  }
  setTimeout(closeLedger, 5000);

  function endpoint(name: string, healthy: boolean) {
    const lag = healthy ? between(0, 1000) : oneOf([0, 1500, 3000, 6000, 12_000]);
    const latency = healthy ? between(20, 250) : between(20, 600);
    const faults = Array.from({ length: healthy ? 0 : 4 }, () => {
      const from = start + between(0, WINDOW);
      return { fault: oneOf(FAULTS), from, to: from + between(3000, 2 * MINUTE) };
    });
    const ownQueue = new Map<string, Sent>();
    const refusedUntil = new Map<string, number>();

    const now = (...kinds: Fault[]) =>
      faults.find(
        ({ fault, from, to }) => kinds.includes(fault) && Date.now() >= from && Date.now() < to,
      );
    /** The newest ledger this RPC has seen. */
    function seen(): Ledger {
      const seenAt = (now("is frozen")?.from ?? Date.now()) - lag;
      return chain.findLast(({ closedAt }) => closedAt <= seenAt) ?? chain[0]!;
    }
    async function read<T>(answer: () => T): Promise<T> {
      if (now("hangs")) return new Promise(() => {});
      await sleep(now("is slow") ? between(400, 11_000) : latency);
      if (now("fails", "fails reads")) throw new Error("429");
      return answer();
    }
    async function send(tx: FeeBumpTransaction) {
      if (now("hangs", "hangs on sends")) return new Promise(() => {});
      await sleep(now("is slow") ? between(400, 11_000) : latency);
      if (now("fails", "fails sends")) throw new Error("429");
      const answer = take(tx);
      if (now("takes a send and loses the reply")) throw new Error("ECONNRESET");
      return answer;
    }
    /** What stellar-core answers to a send. */
    function take(tx: FeeBumpTransaction) {
      const { sequence, closedAt, numbers } = seen();
      const { source, sequence: number, ledgerBounds } = tx.innerTransaction;
      const hash = hashOf(tx);
      const base = { hash, latestLedger: sequence, latestLedgerCloseTime: closedAt / 1000 };
      ourNumbers.add(`${source} ${number}`);
      for (const [old, { source, number, keptUntil }] of ownQueue)
        if (sequence > keptUntil || numbers.get(source)! >= number) {
          ownQueue.delete(old);
          refusedUntil.set(old, sequence + 10);
        }
      if (ownQueue.has(hash)) return { ...base, status: "DUPLICATE" };
      const applied = landed.get(hash)?.ledger ?? Infinity;
      if (
        now("is busy") ||
        sequence < (refusedUntil.get(hash) ?? 0) ||
        (applied <= sequence && sequence < applied + 10) ||
        [...ownQueue.values()].some((other) => other.source === source)
      )
        return { ...base, status: "TRY_AGAIN_LATER" };
      const maxLedger = ledgerBounds!.maxLedger;
      if (sequence + 1 >= maxLedger)
        return { ...base, status: "ERROR", errorResult: result("txTooLate") };
      if (BigInt(number) !== numbers.get(source)! + 1n)
        return { ...base, status: "ERROR", errorResult: result("txBadSeq", true) };
      const sent = { hash, source, number: BigInt(number), maxLedger, keptUntil: sequence + 4 };
      ownQueue.set(hash, sent);
      if (!now("accepts a send and drops it"))
        queue.set(hash, { ...sent, keptUntil: newest().sequence + 4 });
      return { ...base, status: "PENDING" };
    }

    const calls = {
      sendTransaction: send,
      getLatestLedger: () =>
        read(() => ({ sequence: seen().sequence, closeTime: String(seen().closedAt / 1000) })),
      getLedgerEntries: (key: xdr.LedgerKey) =>
        read(() => {
          const { accountId } = xdr.expectUnionVariant(key, "account").account;
          const address = StrKey.encodeEd25519PublicKey(accountId.ed25519.toBytes());
          const { sequence, numbers } = seen();
          return {
            latestLedger: sequence,
            entries: [accountEntry(accountId, numbers.get(address)!)],
          };
        }),
      simulateTransaction: () =>
        read(() =>
          rpc.parseRawSimulation({
            id: "1",
            latestLedger: seen().sequence,
            minResourceFee: "40000",
            transactionData: new SorobanDataBuilder()
              .setResourceFee(40_000)
              .build()
              .toXDR("base64"),
            results: [{ auth: [], xdr: xdr.ScVal.scvVoid().toXDR("base64") }],
          }),
        ),
      getTransaction: (hash: string) =>
        read(() => {
          const { sequence, closedAt } = seen();
          const base = {
            latestLedger: sequence,
            latestLedgerCloseTime: closedAt / 1000,
            oldestLedger: 1,
          };
          const found = landed.get(hash);
          if (!found || found.ledger > sequence) return { ...base, status: "NOT_FOUND" };
          return {
            ...base,
            status: found.ok ? "SUCCESS" : "FAILED",
            ledger: found.ledger,
            resultXdr: found.ok ? result("txSuccess") : failedResult("invokeHostFunctionTrapped"),
          };
        }),
    };
    return { name, rpc: calls as never };
  }

  const count = oneOf([2, 3, 4]);
  const healthy = options.oneHealthy ? Math.floor(random() * count) : -1;
  const events: SubmitterEvent[] = [];
  const pool = new SettlementSubmitter({
    // As the facilitator sets it.
    rpc: new FallbackRpc(
      Array.from({ length: count }, (_, i) => endpoint(`rpc-${i}`, i === healthy)),
      { timeoutMs: 10_000, askNextAfterMs: 500, maxLedgerAgeSeconds: 15 },
    ),
    networkPassphrase: Networks.TESTNET,
    signer: keypairSigner(facilitator),
    channels,
    inclusionFee: 100,
    onEvent: (event) => void events.push(event),
  });
  for (let i = 0; i < options.thefts; i++)
    setTimeout(() => thefts.push(oneOf(channels)), between(0, WINDOW));

  const signed = new Map<number, string[]>();
  async function pay(id: number): Promise<Payment> {
    try {
      const { status, hash } = await pool.submit(
        { func, auth: [] },
        {
          maxLedger: newest().sequence + 66,
          onSigned: async (hash) => void signed.set(id, [...(signed.get(id) ?? []), hash]),
        },
      );
      return { id, status, hash };
    } catch (error) {
      return { id, status: (error as Error).name };
    }
  }
  const all = Promise.all(
    Array.from({ length: PAYMENTS }, async (_, id) => {
      await sleep(between(0, WINDOW));
      return pay(id);
    }),
  );
  // Long after the last bound: every payment has its final answer.
  await vi.advanceTimersByTimeAsync(WINDOW + 25 * MINUTE);
  // One more payment on every channel shows that each one works again.
  const after = Promise.all(channels.map((_, i) => pay(PAYMENTS + i)));
  await vi.advanceTimersByTimeAsync(10 * MINUTE);

  const resolved = new Map<string | undefined, string>();
  for (const event of events)
    if (event.type === "resolved") resolved.set(event.result.hash, event.result.status);
  const payments = [...(await all), ...(await after)].map(({ id, status, hash }) => ({
    id,
    status: status === "pending" ? (resolved.get(hash) ?? "pending") : status,
    landed: (signed.get(id) ?? []).flatMap((envelope) => landed.get(envelope) ?? []),
  }));
  const alarms = events.filter((event) => event.type === "sequence-resync");
  const unnoticed = stolen.filter(
    ({ channel, number }) =>
      ourNumbers.has(`${channel} ${number}`) &&
      !alarms.some(
        (alarm) =>
          alarm.channel === channel && alarm.sequence <= number && number <= alarm.accountSequence,
      ),
  );
  return { payments, alarms, unnoticed };
}

beforeEach(() => void vi.useFakeTimers({ now: 1_800_000_000_000 }));
afterEach(() => void vi.useRealTimers());

const seeds = (count: number) => Array.from({ length: count }, (_, i) => i + 1);

/** What must hold whatever the RPCs do. */
function expectTruth(payments: Awaited<ReturnType<typeof simulate>>["payments"]) {
  for (const { id, status, landed } of payments) {
    const where = `payment ${id}, answered ${status}`;
    expect(landed.length, `${where}: envelopes that landed`).toBeLessThanOrEqual(1);
    if (landed.length === 0) expect(["success", "failed", "pending"], where).not.toContain(status);
    else expect(status, where).toBe(landed[0]!.ok ? "success" : "failed");
  }
}

it.each(seeds(20))("settles every payment while one RPC works, seed %i", async (seed) => {
  const { payments, alarms } = await simulate(seed, { oneHealthy: true, thefts: 0 });
  expectTruth(payments);
  for (const { id, landed } of payments) expect(landed.length, `payment ${id}`).toBe(1);
  expect(alarms).toEqual([]);
});

it.each(seeds(20))("answers the truth when every RPC fails at times, seed %i", async (seed) => {
  const { payments, alarms } = await simulate(seed, { oneHealthy: false, thefts: 0 });
  expectTruth(payments);
  expect(alarms).toEqual([]);
});

it.each(seeds(20))("reports every used number that met a payment, seed %i", async (seed) => {
  const { payments, unnoticed } = await simulate(seed, { oneHealthy: false, thefts: 5 });
  expectTruth(payments);
  expect(unnoticed).toEqual([]);
});
