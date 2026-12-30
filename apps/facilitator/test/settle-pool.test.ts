import {
  FeeBumpTransaction,
  Keypair,
  StrKey,
  Transaction,
  nativeToScVal,
  xdr,
  type rpc,
} from "@stellar/stellar-sdk";
import type { SorobanRpc, SubmitterEvent } from "@stellar-x402/signer-pool";
import { FakeRpc } from "@stellar-x402/signer-pool/testing";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { getUsdcAddress } from "@x402/stellar";
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { openBaoSigner } from "../src/adapters/openbao-signer.js";
import { parseConfig, type Config, type Env } from "../src/config.js";
import { jsonLogger, rpcEndpointName } from "../src/logger.js";
import { LINK_VERIFIER } from "../src/links/c-proof.js";
import { buildChecks, buildSettlement, compose } from "../src/main.js";
import { buildRpc } from "../src/rpc.js";
import { prometheusMetrics, type MetricIssue } from "../src/adapters/prometheus-metrics.js";
import { memoryMetrics, type ProcessMetrics } from "../src/metrics.js";
import type { LeaseFence, SettlementStore, SpendScope } from "../src/ports/index.js";
import { feeSettings } from "../src/settlement/fees.js";
import { SETTLE_REASONS } from "../src/settlement/reasons.js";
import { createSettler, keyOf } from "../src/settlement/settle.js";
import type { UpstreamSeams } from "../src/settlement/upstream.js";
import { start } from "../src/start.js";
import { payerScope } from "../src/spend/limits.js";
import { BREAKERS } from "../src/spend/policy.js";
import { registeredKey } from "./api-key.js";
import { testDatabase } from "./database.js";
import { transferPayload, usedNonces } from "./payment.js";

// A pass-through spy: every test settles through the real settler; one reads what
// `buildSettlement` gave it (0015, review of #391).
vi.mock("../src/settlement/settle.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/settlement/settle.js")>();
  return { ...real, createSettler: vi.fn(real.createSettler) };
});
import { holdLease, settlement } from "./port-contracts.js";
import { startSeller } from "./seller.js";
import { fakeOpenBao, signerEnv } from "./fake-openbao.js";

/**
 * `main()`'s `/settle` wiring with the real pool on `FakeRpc`: `/settle`'s checks, the pool's fee
 * settings and the settle budget. Upstream verify is a stub; its wiring has its own tests.
 */

const facilitator = Keypair.random();
const openbao = await fakeOpenBao(facilitator);
afterAll(openbao.close);
const channel = Keypair.random().publicKey();
const asset = StrKey.encodeContract(Buffer.alloc(32, 7));
const payer = Keypair.random().publicKey();
const payTo = Keypair.random().publicKey();
type MemoryMetrics = ReturnType<typeof memoryMetrics>;

const MAX_FEE = 250_000;
/** The fee `FakeRpc` charges every transaction it includes. */
const FEE_CHARGED = 41_000n;
/** The fee account's float (ADR 0013): 100 XLM. */
const FLOAT = 1_000_000_000n;
const BID = 1_000;

/** The API key's owner, which `/settle` hands the settler. */
const caller = { owner: "operator:acme" };

const requirements: PaymentRequirements = {
  scheme: "exact",
  network: "stellar:testnet",
  asset,
  amount: "1000",
  payTo,
  maxTimeoutSeconds: 60,
  extra: {},
};

/** `FakeRpc` whose simulation emits the payment's transfer, for the balance-change check. */
class PaymentRpc extends FakeRpc {
  /** The token whose transfer the simulation emits. */
  token = asset;
  /** Delay before an account read answers, to slow a settlement before it signs. */
  accountDelayMs = 0;
  /** While set, an account read waits for it: a test holds a settlement before it signs. */
  accountHold: Promise<void> | undefined;
  /** Account reads begun: a test waits for one before acting on a held settlement. */
  accountReads = 0;

  override async getLedgerEntries(
    ...keys: Parameters<FakeRpc["getLedgerEntries"]>
  ): Promise<rpc.Api.GetLedgerEntriesResponse> {
    this.accountReads++;
    if (this.accountDelayMs) await new Promise((r) => setTimeout(r, this.accountDelayMs));
    await this.accountHold;
    return super.getLedgerEntries(...keys);
  }

  override async simulateTransaction(
    ...args: Parameters<FakeRpc["simulateTransaction"]>
  ): Promise<rpc.Api.SimulateTransactionResponse> {
    const sim = await super.simulateTransaction(...args);
    const topics = [
      xdr.ScVal.scvSymbol("transfer"),
      nativeToScVal(payer, { type: "address" }),
      nativeToScVal(payTo, { type: "address" }),
    ];
    const event = new xdr.DiagnosticEvent({
      inSuccessfulContractCall: true,
      event: new xdr.ContractEvent({
        ext: xdr.ExtensionPoint.v0(),
        contractId: new xdr.ContractId(StrKey.decodeContract(this.token)),
        type: xdr.ContractEventType.contract,
        body: xdr.ContractEventBody.v0(
          new xdr.ContractEventV0({ topics, data: nativeToScVal(1000n, { type: "i128" }) }),
        ),
      }),
    });
    return {
      ...sim,
      events: [event],
      transactionData: usedNonces(args[0] as Transaction),
    } as rpc.Api.SimulateTransactionResponse;
  }
}

/**
 * `PaymentRpc` whose payer's balance covers `covers` payments: a simulation sees the payments
 * applied so far, as the network's does, and a payment applied past them fails on chain, with the
 * facilitator's fee paid.
 */
class BalanceRpc extends PaymentRpc {
  applied = 0;
  failedOnChain = 0;

  constructor(
    accounts: Record<string, bigint>,
    readonly covers: number,
  ) {
    super(accounts);
    this.apply = () => {
      if (this.applied < this.covers) {
        this.applied++;
        return true;
      }
      this.failedOnChain++;
      return false;
    };
  }

  override async simulateTransaction(
    ...args: Parameters<FakeRpc["simulateTransaction"]>
  ): Promise<rpc.Api.SimulateTransactionResponse> {
    if (this.applied >= this.covers)
      return {
        id: "1",
        latestLedger: this.ledger,
        error: "HostError: balance is not sufficient to spend",
        events: [],
        _parsed: true,
      } satisfies rpc.Api.SimulateTransactionErrorResponse;
    return super.simulateTransaction(...args);
  }
}

/** From 1000, so a generated nonce never meets a small one a test passes itself (`"8"`). */
let nonces = 1_000;
/**
 * A `transfer` from the payer, with its one auth entry valid to `expiration` and, unless given, a
 * nonce of its own: the spend policy's `onFinal` runs after a test's answer, and a late release
 * from the test before would refuse a reservation under the same key.
 */
function payload(
  expiration: number,
  extensions?: Record<string, unknown>,
  nonce: string = String(++nonces),
): PaymentPayload {
  return transferPayload({ payer, payTo, requirements }, expiration, extensions, nonce);
}

/**
 * `rpc` gives the shared client's endpoints: each RPC URL is `fake` unless it returns another
 * client for that URL; `rpcTimeoutMs` is how long a call may take on one.
 */
const db = testDatabase();
beforeEach(db.empty);
/** The lease `/settle` sends under, taken again for every test (0071). */
let fence: LeaseFence | undefined;
beforeEach(async () => {
  fence = await holdLease(db.stores().settlements);
});

function setup(
  env: Partial<Env> = {},
  seams?: UpstreamSeams,
  rpc: {
    endpoint?: (url: string) => SorobanRpc | undefined;
    timeoutMs?: number;
    /** The fake every URL reaches unless `endpoint` names another; one channel by default. */
    fake?: PaymentRpc;
  } = {},
) {
  const config = parseConfig({
    ...signerEnv(facilitator.publicKey(), openbao.socketPath),
    DATABASE_URL: db.urlFor(db.schema),
    CLIENT_IP: "socket",
    RPC_URLS: "http://127.0.0.1:9",
    SEARCH_MODEL_URL: "http://127.0.0.1:9",
    CHANNELS: channel,
    MAX_FEE_STROOPS: String(MAX_FEE),
    INCLUSION_FEE_STROOPS: String(BID),
    ...env,
  });
  const fake = rpc.fake ?? new PaymentRpc({ [channel]: 1_000n });
  const upstreamLogger = { warn: vi.fn(), info: vi.fn() };
  // The shared client, as `main()` builds it (AD-3).
  const shared = buildRpc(
    config,
    upstreamLogger,
    (url) => rpc.endpoint?.(url) ?? fake,
    rpc.timeoutMs,
  );
  const fees = feeSettings(config.fees);
  const checks = buildChecks(
    config,
    shared,
    fees,
    upstreamLogger,
    memoryMetrics().for({ network: config.network }),
    seams ?? { makeScheme: () => ({ verify: async () => ({ isValid: true, payer }) }) },
    { linkOf: async () => undefined },
  );
  const store = db.stores().settlements;
  const lines: string[] = [];
  const { settle, submitter, drain } = buildSettlement(config, {
    rpc: shared,
    fees,
    checks,
    store,
    payToOwners: db.stores().payToOwners,
    hooks: {
      beforeSubmit: async () => ({ allow: true }),
      onFinal: async () => {},
      onSuccess: async () => {},
      listingOf: () => undefined,
    },
    logger: jsonLogger("warn", (line) => lines.push(line)),
    metrics: memoryMetrics(),
    signer: openBaoSigner({
      ...config.signer,
      network: config.network,
      logger: { info: vi.fn(), error: vi.fn() },
      metrics: memoryMetrics(),
    }),
    sleep: async () => {},
    lease: () => fence,
  });
  /** The pool's `onEvent`, as it reports a submission it answered `pending` ending. */
  const emit = (event: SubmitterEvent) =>
    (submitter as unknown as { emit(event: SubmitterEvent): void }).emit(event);
  return { settle, fake, upstreamLogger, store, lines, emit, drain };
}

describe("main()'s /settle wiring, with a hung RPC_URLS[0]", () => {
  const RPC_URLS = "https://rpc-a.example,https://rpc-b.example";
  const rpc = (i: number) => rpcEndpointName(RPC_URLS.split(",")[i]!, i);
  /** `RPC_URLS[0]` accepts the call and never answers; `RPC_URLS[1]` answers. */
  const hungFirst: UpstreamSeams = {
    makeScheme: (_signer, options) => ({
      verify: () =>
        options.rpcConfig?.url === "https://rpc-a.example"
          ? new Promise(() => {})
          : Promise.resolve({ isValid: true, payer }),
    }),
  };

  it("settles through RPC_URLS[1] while RPC_URLS[0] still hangs, and logs the switch", async () => {
    const { settle, fake, upstreamLogger } = setup({ RPC_URLS }, hungFirst);
    const { response } = await settle(payload(fake.ledger + 30), requirements);
    expect(response).toMatchObject({ success: true, payer });
    expect(fake.sent).toHaveLength(1);
    expect(upstreamLogger.warn).toHaveBeenCalledWith(
      "rpc_failover",
      expect.objectContaining({ from: rpc(0), to: rpc(1), reason: "slow" }),
    );
  });

  it("answers the retryable timeout and sends nothing when the budget ends before any RPC answers", async () => {
    const { settle, fake } = setup(
      { RPC_URLS, SETTLE_BUDGET_MS: "1000" },
      { makeScheme: () => ({ verify: () => new Promise(() => {}) }), timeoutMs: 2_000 },
    );
    const started = Date.now();
    const { response } = await settle(payload(fake.ledger + 30), requirements);
    expect(response).toMatchObject({ success: false, errorReason: SETTLE_REASONS.timeout });
    expect(fake.sent).toHaveLength(0);
    // About the 1 s budget, not a hang: 2 s over it is room for a loaded machine, not a measure.
    // The timeout above already shows the budget ended first.
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});

describe("main()'s /settle wiring, under a stale lease token (0071)", () => {
  it("stores nothing and sends nothing through the real pool", async () => {
    const { settle, fake, store } = setup();
    // Another process took the lease since this one's keeper read it.
    const current = fence!;
    fence = { name: current.name, token: "00000000-0000-4000-8000-000000000071" };
    const pay = payload(fake.ledger + 30);
    const { response } = await settle(pay, requirements);
    expect(response).toMatchObject({ success: false, errorReason: SETTLE_REASONS.leaseLost });
    expect(fake.sent).toHaveLength(0);
    const record = await store.get(keyOf(pay, "stellar:testnet")!);
    expect(record).toMatchObject({ state: "rejected", hashes: [] });
  });

  it("answers the sent hash a txBadSeq refused when the rebuild is fenced, and doesn't reopen", async () => {
    const { settle, fake, store } = setup();
    await settle(payload(fake.ledger + 30), requirements);
    // Another sender used the channel, so the next envelope is refused with txBadSeq.
    fake.sequences.set(channel, 5000n);
    // The takeover comes between the refused send and its rebuild.
    const send = fake.sendTransaction.bind(fake);
    vi.spyOn(fake, "sendTransaction").mockImplementation(async (tx) => {
      const sent = await send(tx);
      fence = { name: fence!.name, token: "00000000-0000-4000-8000-000000000071" };
      return sent;
    });
    const pay = payload(fake.ledger + 30, undefined, "8");
    const { response } = await settle(pay, requirements);
    expect(fake.sent).toHaveLength(2);
    const refused = Buffer.from(fake.sent[1]!.hash()).toString("hex");
    expect(response).toMatchObject({
      success: false,
      errorReason: SETTLE_REASONS.leaseLost,
      transaction: refused,
    });
    expect(response.extra).toEqual({ retryable: false, expirationLedger: expect.any(Number) });
    expect(await store.get(keyOf(pay, "stellar:testnet")!)).toMatchObject({
      state: "rejected",
      hashes: [refused],
    });
    const repeat = await settle(pay, requirements);
    expect(repeat.response).toMatchObject({
      errorReason: SETTLE_REASONS.leaseLost,
      transaction: refused,
    });
    expect(fake.sent).toHaveLength(2);
  });
});

describe("main()'s /settle wiring, with RPC_URLS[0] hung for every client (AD-3)", () => {
  const RPC_URLS = "https://rpc-a.example,https://rpc-b.example";
  const HANG_MS = 1_200;
  /** One wait fits, with room for the store's writes; two don't. */
  const BUDGET_MS = 2_000;
  /** Every call to RPC_URLS[0], upstream's and the shared client's, never answers. */
  const hung = new Proxy({} as SorobanRpc, { get: () => () => new Promise(() => {}) });
  const run = () =>
    setup(
      { RPC_URLS, SETTLE_BUDGET_MS: String(BUDGET_MS) },
      {
        makeScheme: (_signer, options) => ({
          verify: () =>
            options.rpcConfig?.url === "https://rpc-a.example"
              ? new Promise(() => {})
              : Promise.resolve({ isValid: true, payer }),
        }),
        timeoutMs: HANG_MS,
      },
      {
        endpoint: (url) => (url === "https://rpc-a.example" ? hung : undefined),
        timeoutMs: HANG_MS,
      },
    );

  // Two waits for the hung URL (upstream's, then the AD-22 read's) would outlast the budget.
  it("waits for it once, so the first /settle fits the budget", async () => {
    const { settle, fake, upstreamLogger } = run();
    const started = Date.now();
    const { response } = await settle(payload(fake.ledger + 30), requirements);
    expect(response).toMatchObject({ success: true, payer });
    expect(fake.sent).toHaveLength(1);
    // The success shows it fit the budget; this bound only catches a hang, with 2 s of room
    // over one wait for a loaded machine.
    expect(Date.now() - started).toBeLessThan(HANG_MS + 2_000);
    expect(
      upstreamLogger.warn.mock.calls.filter(([event]) => event === "rpc_failover"),
    ).toHaveLength(1);
  });
});

describe("main()'s /settle wiring, with the real pool", () => {
  it("settles through the pool with the hash it sent", async () => {
    const { settle, fake } = setup();
    const { response } = await settle(payload(fake.ledger + 30), requirements);
    expect(response).toMatchObject({ success: true, payer });
    expect(fake.sent.map((tx) => Buffer.from(tx.hash()).toString("hex"))).toContain(
      response.transaction,
    );
  });

  it("logs a channel's number that someone else used, and settles with the next one", async () => {
    const { settle, fake, lines } = setup();
    await settle(payload(fake.ledger + 30), requirements);
    const refusedNumber = fake.sequences.get(channel)! + 1n;
    fake.sequences.set(channel, 5000n);
    const pay = payload(fake.ledger + 30, undefined, "8");
    expect((await settle(pay, requirements)).response).toMatchObject({ success: true });
    const refused = lines.map((line) => JSON.parse(line) as { event: string });
    expect(refused.filter(({ event }) => event === "channel_sequence_refused")).toMatchObject([
      {
        level: "warn",
        network: "stellar:testnet",
        channel,
        transaction: Buffer.from(fake.sent[1]!.hash()).toString("hex"),
        rpc: expect.stringMatching(/^RPC_URLS\[0\]#/),
        sequence: refusedNumber.toString(),
        accountSequence: "5000",
      },
    ]);
  });

  it("stores why an included settlement failed, from the pool's result", async () => {
    const { settle, fake, store } = setup();
    fake.failOnChain = true;
    fake.failure = { opCode: "invokeHostFunctionResourceLimitExceeded" };
    const { response } = await settle(payload(fake.ledger + 30), requirements);
    expect(response).toMatchObject({ success: false, errorReason: SETTLE_REASONS.failed });
    const record = await store.findByHash(response.transaction);
    expect(record).toMatchObject({
      state: "failed",
      failure: { opCode: "invokeHostFunctionResourceLimitExceeded" },
    });
  });

  it("settles a burst from one balance one at a time and fails none on chain", async () => {
    // Four channels, so nothing but the claim keeps the payments apart; the balance covers two.
    // Simulated at once, all four would pass and two would fail on chain at the facilitator's fee.
    const channels = [channel, ...Array.from({ length: 3 }, () => Keypair.random().publicKey())];
    const fake = new BalanceRpc(Object.fromEntries(channels.map((c) => [c, 1_000n])), 2);
    const { settle } = setup({ CHANNELS: channels.join(",") }, undefined, { fake });
    const answers = await Promise.all(
      ["1", "2", "3", "4"].map(
        async (nonce) =>
          (
            await settle(
              transferPayload({ payer, payTo, requirements }, fake.ledger + 30, undefined, nonce),
              requirements,
            )
          ).response,
      ),
    );
    expect(answers.filter((answer) => answer.success)).toHaveLength(2);
    // Refused at the re-simulation, before anything was signed: no fee.
    expect(answers.filter((answer) => !answer.success)).toEqual([
      expect.objectContaining({ errorReason: SETTLE_REASONS.simulation, transaction: "" }),
      expect.objectContaining({ errorReason: SETTLE_REASONS.simulation, transaction: "" }),
    ]);
    expect(fake.failedOnChain).toBe(0);
    expect(fake.sent).toHaveLength(2);
  });

  it.each([
    ["sealed", () => (openbao.status = 503)],
    ["signing with another key", () => (openbao.key = Keypair.random())],
  ])("sends nothing and says to repeat when OpenBao is %s (0036)", async (_name, broken) => {
    const { settle, fake } = setup();
    broken();
    try {
      const { response } = await settle(payload(fake.ledger + 30), requirements);
      expect(response).toMatchObject({
        success: false,
        errorReason: SETTLE_REASONS.transactionSigning,
        extra: { retryable: true },
      });
      expect(fake.sent).toHaveLength(0);
    } finally {
      openbao.status = undefined;
      openbao.key = facilitator;
    }
  });

  it("answers the sent hash a txBadSeq refused when signing its rebuild fails, and doesn't reopen (0036)", async () => {
    const { settle, fake, store } = setup();
    await settle(payload(fake.ledger + 30), requirements);
    // Another sender used the channel, so the next envelope is refused with txBadSeq.
    fake.sequences.set(channel, 5000n);
    // OpenBao seals between the refused send and its rebuild.
    const send = fake.sendTransaction.bind(fake);
    vi.spyOn(fake, "sendTransaction").mockImplementation(async (tx) => {
      const sent = await send(tx);
      openbao.status = 503;
      return sent;
    });
    const pay = payload(fake.ledger + 30, undefined, "8");
    try {
      const { response } = await settle(pay, requirements);
      expect(fake.sent).toHaveLength(2);
      const refused = Buffer.from(fake.sent[1]!.hash()).toString("hex");
      expect(response).toMatchObject({
        success: false,
        errorReason: SETTLE_REASONS.transactionSigning,
        transaction: refused,
      });
      expect(response.extra).toEqual({ retryable: false, expirationLedger: expect.any(Number) });
      expect(await store.get(keyOf(pay, "stellar:testnet")!)).toMatchObject({
        state: "rejected",
        hashes: [refused],
      });
      openbao.status = undefined;
      const repeat = await settle(pay, requirements);
      expect(repeat.response).toMatchObject({
        errorReason: SETTLE_REASONS.transactionSigning,
        transaction: refused,
      });
      expect(fake.sent).toHaveLength(2);
    } finally {
      openbao.status = undefined;
    }
  });

  it("rechecks the auth expiry at the pool's floor of 2 ledgers, not MIN_VALIDITY_LEDGERS", async () => {
    // `/verify` would refuse 12 ledgers against a minimum of 20.
    const { settle, fake } = setup({ MIN_VALIDITY_LEDGERS: "20" });
    const { response } = await settle(payload(fake.ledger + 12), requirements);
    expect(response).toMatchObject({ success: true });
  });

  it("gives /settle upto, with UPTO_MAX_FEE_STROOPS as its ceiling, while UPTO_VERIFY is on (0015)", () => {
    // Without it, /settle would refuse every upto payment with unsupported_scheme, or settle
    // one under MAX_FEE_STROOPS; no other test builds /settle with UPTO_VERIFY on.
    setup({ UPTO_VERIFY: "true", UPTO_MAX_FEE_STROOPS: "480000" });
    const given = vi.mocked(createSettler).mock.lastCall![0];
    expect(given.upto).toMatchObject({ maxFeeStroops: 480_000n });
    expect(given.upto?.proxy).toMatch(/^C/);
    expect(given.maxFeeStroops).toBe(BigInt(MAX_FEE));

    setup();
    expect(vi.mocked(createSettler).mock.lastCall![0].upto).toBeUndefined();
  });

  it("gives the pool the configured fee ceiling (AD-10)", async () => {
    const { settle, fake } = setup();
    // Twice the bid plus this is one stroop above the ceiling.
    fake.resourceFee = MAX_FEE - 2 * BID + 1;
    const { response } = await settle(payload(fake.ledger + 30), requirements);
    expect(response).toMatchObject({ success: false, errorReason: SETTLE_REASONS.fee });
    expect(fake.sent).toHaveLength(0);
  });

  it("bounds a call by SETTLE_BUDGET_MS, not SETTLE_TIMEOUT_MS", async () => {
    const { settle, fake } = setup({ SETTLE_TIMEOUT_MS: "1000", SETTLE_BUDGET_MS: "5000" });
    fake.accountDelayMs = 1_500;
    const { response } = await settle(payload(fake.ledger + 30), requirements);
    expect(response).toMatchObject({ success: true });
  });

  it("ends a call at SETTLE_BUDGET_MS when it is shorter than the default", async () => {
    // 1.2 s: neither the 30 s default nor SETTLE_TIMEOUT_MS, so neither can stand in for it.
    const { settle, fake, drain } = setup({ SETTLE_TIMEOUT_MS: "1000", SETTLE_BUDGET_MS: "1200" });
    let release!: () => void;
    fake.accountHold = new Promise((resolve) => (release = resolve));
    const started = Date.now();
    const { response } = await settle(payload(fake.ledger + 30), requirements);
    expect(response).toMatchObject({ success: false, errorReason: SETTLE_REASONS.timeout });
    // Not before the 1.2 s budget, so SETTLE_TIMEOUT_MS didn't end it; and about the budget, not
    // the 30 s default: 2 s over it is room for a loaded machine, not a measure.
    expect(Date.now() - started).toBeGreaterThanOrEqual(1_200);
    expect(Date.now() - started).toBeLessThan(3_200);
    // The call goes on past its answer: left running, it writes into the next test's record.
    release();
    await drain();
  });
});

describe("main()'s composition (compose)", () => {
  /**
   * The graph `main()` serves; it takes the lease as `start()` does, unless `lease: false`. With
   * `network`, the config is parsed as testnet's and given that network after: `parseConfig` takes
   * only https RPC URLs on pubnet.
   */
  async function composed(
    env: Record<string, string> = {},
    opts: {
      lease?: boolean;
      metrics?: ProcessMetrics;
      network?: Config["network"];
      /** Upstream's verify; accepts every payment by default. */
      upstreamVerify?: () => Promise<{ isValid: boolean; invalidReason?: string; payer?: string }>;
    } = {},
  ) {
    const parsed = parseConfig({
      ...signerEnv(facilitator.publicKey(), openbao.socketPath),
      DATABASE_URL: db.urlFor(db.schema),
      CLIENT_IP: "socket",
      RPC_URLS: "http://127.0.0.1:9",
      SEARCH_MODEL_URL: "http://127.0.0.1:9",
      CHANNELS: channel,
      MAX_FEE_STROOPS: String(MAX_FEE),
      ...env,
    });
    const config = opts.network ? { ...parsed, network: opts.network } : parsed;
    // The fee account holds the float (ADR 0013), well above the floor.
    const fake = new PaymentRpc({ [channel]: 1_000n, [facilitator.publicKey()]: 1n });
    fake.balances.set(facilitator.publicKey(), FLOAT);
    const { deps, cataloger, metrics } = compose(config, {
      logger: jsonLogger("error", () => {}),
      stores: db.stores(),
      rpc: fake,
      seams: {
        makeScheme: () => ({
          verify: opts.upstreamVerify ?? (async () => ({ isValid: true, payer })),
        }),
      },
      sleep: async () => {},
      ...(opts.metrics && { metrics: opts.metrics }),
    });
    // `start()` reads the balance and takes the lease first.
    await deps.floor!.runOnce();
    if (opts.lease !== false) await deps.lease!.runOnce();
    // Without `opts.metrics`, `compose()` counts in memory.
    return { deps, cataloger, metrics: metrics as MemoryMetrics, fake };
  }

  /** The Prometheus writer `main()` builds, its issues captured, and its samples parsed. */
  function capturedPrometheus() {
    const issues: MetricIssue[] = [];
    const metrics = prometheusMetrics({
      networks: ["stellar:testnet"],
      onIssue: (issue) => void issues.push(issue),
    });
    /** A metric's samples above 0: each one's labels and value. */
    const samplesOf = (name: string) =>
      metrics
        .render()
        .split("\n")
        .flatMap((line) => {
          const m = /^(\w+)(?:\{(.*)\})? (\S+)$/.exec(line);
          if (!m || m[1] !== name || Number(m[3]) === 0) return [];
          const labels = Object.fromEntries(
            [...(m[2] ?? "").matchAll(/(\w+)="([^"]*)"/g)].map(([, k, v]) => [k, v]),
          );
          return [{ labels, value: Number(m[3]) }];
        });
    return { metrics, issues, samplesOf };
  }

  it("writes a settle's settlement_outcomes_total with network and result, and no issue (0027)", async () => {
    const seller = await startSeller((url) => ({
      x402Version: 2,
      resource: { url },
      accepts: [requirements],
      extensions: { bazaar },
    }));
    onTestFinished(() => void seller.server.close());
    const prom = capturedPrometheus();
    const { deps, cataloger, fake } = await composed(
      { CATALOG_LIST_LOCAL: "true" },
      { metrics: prom.metrics },
    );
    const local = {
      ...payload(fake.ledger + 30, { bazaar }),
      resource: { url: `${seller.url}/users/42` },
    } as PaymentPayload;
    const settled = await deps.settle(local, requirements, undefined, caller);
    expect(settled.response).toMatchObject({ success: true });
    settled.afterResponse!();
    await cataloger.drain();
    expect(prom.samplesOf("settlement_outcomes_total")).toEqual([
      {
        labels: expect.objectContaining({ network: "stellar:testnet", result: "success" }),
        value: 1,
      },
    ]);
    // A network-scoped metric written through the root would carry `network="other"` and report
    // `missing-label`; the catalog's series, process-scoped, carries no `network`.
    expect(prom.issues).toEqual([]);
    const [attempt] = prom.samplesOf("catalog_attempts_total");
    // `reason` has open values, so it stays in the app line, not a label (0139 step 4).
    expect(attempt?.labels).toEqual({ origin: "settle", stage: "seller", outcome: "refreshed" });
    expect(attempt?.labels).not.toHaveProperty("network");
    expect(prom.samplesOf("lease_changes_total")[0]?.labels).toMatchObject({
      network: "stellar:testnet",
    });
  });

  it("gives the network-scoped parts one network child and discovery and HTTP the root (0027)", async () => {
    const seller = await startSeller((url) => ({
      x402Version: 2,
      resource: { url },
      accepts: [requirements],
      extensions: { bazaar },
    }));
    onTestFinished(() => void seller.server.close());
    const root = memoryMetrics();
    const scope = vi.spyOn(root, "for");
    const { deps, cataloger, metrics, fake } = await composed(
      { CATALOG_LIST_LOCAL: "true" },
      { metrics: root },
    );
    expect(scope.mock.calls).toEqual([[{ network: "stellar:testnet" }]]);
    expect(metrics).toBe(root);
    expect(deps.metrics).toBe(root);
    const local = {
      ...payload(fake.ledger + 30, { bazaar }),
      resource: { url: `${seller.url}/users/42` },
    } as PaymentPayload;
    const settled = await deps.settle(local, requirements, undefined, caller);
    expect(settled.response).toMatchObject({ success: true });
    settled.afterResponse!();
    await cataloger.drain();
    const labels = { result: "success", reason: "success", replay: "false" };
    expect(root.value("settlement_outcomes_total", { ...labels, network: "stellar:testnet" })).toBe(
      1,
    );
    expect(root.value("settlement_outcomes_total", labels)).toBe(0);
    expect(root.value("lease_changes_total", { held: "true", network: "stellar:testnet" })).toBe(1);
    expect(
      root.value("catalog_attempts_total", {
        origin: "settle",
        stage: "seller",
        outcome: "refreshed",
        reason: "inserted",
      }),
    ).toBe(1);
  });

  // `createApp` serves `/links/*` only with `deps.links`; every route test injects its own, so
  // without this one a `compose()` that dropped it would ship both routes as 404s (task 0015
  // slice 5, review of PR 1).
  it("gives the link routes an account reader", async () => {
    const { deps } = await composed();
    expect(deps.links?.account).toBeTypeOf("function");
  });

  // Without it a testnet `C…` payTo is refused `link_payto_not_supported`, and every route test
  // still passes, since each injects its own (slice 5 PR 2 review).
  it("gives the link routes testnet's link verifier, or the override in its place", async () => {
    expect((await composed()).deps.links?.contracts?.verifier).toBe(
      LINK_VERIFIER["stellar:testnet"],
    );
    const override = StrKey.encodeContract(Buffer.alloc(32, 7));
    expect(
      (await composed({ LINK_VERIFIER_CONTRACT_ID: override })).deps.links?.contracts?.verifier,
    ).toBe(override);
  });

  it("counts in memory without opts.metrics", async () => {
    const { deps, metrics, fake } = await composed();
    const settled = await deps.settle(payload(fake.ledger + 30), requirements, undefined, caller);
    expect(settled.response).toMatchObject({ success: true });
    expect(
      metrics.value("settlement_outcomes_total", {
        result: "success",
        reason: "success",
        replay: "false",
        network: "stellar:testnet",
      }),
    ).toBe(1);
  });
  /** Posts `body` to the app's `route` with the `authorization` header; the JSON answer. */
  const post = async (
    app: { port: number },
    route: string,
    body: unknown,
    authorization: { authorization: string },
  ) => {
    const response = await fetch(`http://127.0.0.1:${app.port}${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...authorization },
      body: JSON.stringify(body),
    });
    return response.json();
  };
  const request = (pay: PaymentPayload) => ({
    x402Version: 2,
    paymentPayload: pay,
    paymentRequirements: requirements,
  });
  const bazaar = { info: { input: { type: "http", method: "GET" } }, routeTemplate: "/users/:id" };

  it("sends nothing from a process without the lease (0025 decision 22, 0071)", async () => {
    const { deps, fake } = await composed({}, { lease: false });
    const settled = await deps.settle(payload(fake.ledger + 30), requirements, undefined, caller);
    expect(settled.response).toMatchObject({ errorReason: SETTLE_REASONS.leaseLost });
    expect(fake.sent).toHaveLength(0);
  });

  it.each([
    [{}, { status: "rejected", rejectedReason: "resource_not_public" }, 0],
    [{ CATALOG_LIST_LOCAL: "true" }, { status: "processing" }, 1],
  ] as const)(
    "settles a local resource and lists it from the seller's 402 only with %j (0054, 0063)",
    async (env, header, listed) => {
      const seller = await startSeller((url) => ({
        x402Version: 2,
        resource: { url },
        accepts: [requirements],
        extensions: { bazaar },
      }));
      try {
        const { deps, cataloger, fake } = await composed(env);
        const local = {
          ...payload(fake.ledger + 30, { bazaar }),
          resource: { url: `${seller.url}/users/42` },
        } as PaymentPayload;
        const settled = await deps.settle(local, requirements, undefined, caller);
        expect(settled.response).toMatchObject({ success: true });
        expect(deps.extensionResponses(settled.record!)).toEqual({ bazaar: header });
        // The header came before any request to the seller.
        expect(seller.requests).toEqual([]);
        settled.afterResponse!();
        await cataloger.drain();
        const { items } = await deps.stores.catalog.list({ limit: 10, offset: 0 }, Date.now());
        expect(items).toHaveLength(listed);
        // The listing's 402, then, once it is listed, its host's stellar.toml proof (0070).
        expect(seller.requests.map((request) => request.url)).toEqual(
          listed ? ["/users/42", "/.well-known/stellar.toml"] : [],
        );
      } finally {
        seller.server.close();
      }
    },
  );

  it("waits on close() for a settlement answered pending until it lands, then releases the lease (0025)", async () => {
    const { deps, fake } = await composed({
      SETTLE_BUDGET_MS: "1000",
      PORT: "0",
      LISTEN_HOST: "127.0.0.1",
    });
    // A ledger read takes a round trip, as on a real RPC: `FakeRpc` closes a ledger on every
    // read, so without one the pool's wait for the status never yields to the budget's timer.
    const getLatestLedger = fake.getLatestLedger.bind(fake);
    fake.getLatestLedger = async () => {
      await new Promise((r) => setTimeout(r, 20));
      return getLatestLedger();
    };
    // The network includes the transaction, but no status read answers until `land()`.
    let land!: () => void;
    const landed = new Promise<void>((resolve) => (land = resolve));
    const getTransaction = fake.getTransaction.bind(fake);
    fake.getTransaction = async (hash) => {
      await landed;
      return getTransaction(hash);
    };
    const app = await start(deps);
    const pay = payload(fake.ledger + 30);
    const key = keyOf(pay, "stellar:testnet")!;
    // The record's state when the lease is given up: the drain must have finished it by then.
    const releaseLease = deps.lease!.release;
    let stateAtRelease: string | undefined;
    const release = vi.spyOn(deps.lease!, "release").mockImplementation(async () => {
      stateAtRelease = (await deps.stores.settlements.get(key))?.state;
      await releaseLease();
    });
    expect((await deps.settle(pay, requirements, undefined, caller)).response).toMatchObject({
      success: false,
      errorReason: SETTLE_REASONS.pending,
    });
    let closed = false;
    const closing = app.close().then(() => (closed = true));
    await new Promise((r) => setTimeout(r, 300));
    expect(closed).toBe(false);
    expect(release).not.toHaveBeenCalled();
    land();
    await closing;
    expect(stateAtRelease).toBe("success");
  });

  it("refuses a /settle over the free plan's shared budget and sends nothing (0107)", async () => {
    // The smallest budget the config takes holds one ceiling; another account's settlement filled it.
    const { deps, fake, metrics } = await composed({
      SPEND_FREE_STROOPS: String(MAX_FEE),
      PORT: "0",
      LISTEN_HOST: "127.0.0.1",
    });
    await deps.stores.spend.reserve({
      id: "earlier",
      amount: BigInt(MAX_FEE),
      limits: [{ scope: "free", maxStroops: BigInt(MAX_FEE), windowMs: 86_400_000 }],
      now: Date.now(),
    });
    const app = await start(deps);
    try {
      const key = await registeredKey(deps.stores);
      expect(await post(app, "/settle", request(payload(fake.ledger + 30)), key)).toMatchObject({
        success: false,
        errorReason: SETTLE_REASONS.spendLimitFree,
      });
      expect(fake.sent).toHaveLength(0);
      expect(
        metrics.value("spend_refused_total", {
          reason: SETTLE_REASONS.spendLimitFree,
          network: "stellar:testnet",
        }),
      ).toBe(1);
    } finally {
      await app.close();
    }
  });

  /** Each scope's sum over the default window, now. */
  const usedIn = (deps: Awaited<ReturnType<typeof composed>>["deps"], scopes: string[]) =>
    Promise.all(
      scopes.map((scope) => deps.stores.spend.used(scope as SpendScope, 86_400_000, Date.now())),
    );

  it("settles a keyed USDC payment past full payer, payTo and asset budgets, and counts nothing in them (0107)", async () => {
    const usdc = getUsdcAddress("stellar:testnet");
    const known = { ...requirements, asset: usdc };
    // One ceiling in each budget of keyless traffic, and each already full.
    const { deps, fake } = await composed({
      SPEND_PER_PAYER_STROOPS: String(MAX_FEE),
      SPEND_PER_PAY_TO_STROOPS: String(MAX_FEE),
      SPEND_PER_ASSET_STROOPS: String(MAX_FEE),
    });
    fake.token = usdc;
    const keyless: SpendScope[] = [`payer:${payer}`, `payTo:${payTo}`, `asset:${usdc}`];
    await deps.stores.spend.reserve({
      id: "earlier",
      amount: BigInt(MAX_FEE),
      limits: keyless.map((scope) => ({
        scope,
        maxStroops: BigInt(MAX_FEE),
        windowMs: 86_400_000,
      })),
      now: Date.now(),
    });
    const pay = transferPayload(
      { payer, payTo, requirements: known },
      fake.ledger + 30,
      undefined,
      String(++nonces),
    );
    expect((await deps.settle(pay, known, undefined, caller)).response).toMatchObject({
      success: true,
    });
    const counted = [`account:${caller.owner}`, "free", "global"];
    await vi.waitFor(async () => {
      expect(await usedIn(deps, counted)).toEqual(counted.map(() => FEE_CHARGED));
    });
    expect(await usedIn(deps, keyless)).toEqual(keyless.map(() => BigInt(MAX_FEE)));
  });

  // 0157, from Oskar's review of #236: reverting any of `plans`, `accountPlans` or `keyed` in
  // `main.ts` passed the whole suite. Both networks require a key.
  describe.each(["stellar:testnet", "stellar:pubnet"] as const)("on %s (0107)", (network) => {
    const OWNER = "discord:412345678901234567";
    const keyedRequirements = { ...requirements, network };
    /** `ACCOUNT_PLANS` unlike the defaults: one free payment a month, where the default is 1,000. */
    const PLANS = "free:1:20000000,basic:10:25000000";
    const keyed = () => composed({ ACCOUNT_PLANS: PLANS }, { network });
    /** A payment sent to `/settle` with a key of `owner`'s, or with no caller at all. */
    const pay = (
      { deps, fake }: Awaited<ReturnType<typeof composed>>,
      owner: string | null = OWNER,
    ) =>
      deps.settle(
        transferPayload(
          { payer, payTo, requirements: keyedRequirements },
          fake.ledger + 30,
          undefined,
          String(++nonces),
        ),
        keyedRequirements,
        undefined,
        owner === null ? undefined : { owner },
      );

    it("links a contract payTo only where a link verifier exists: not on mainnet yet", async () => {
      const { deps } = await keyed();
      expect(deps.links?.account).toBeTypeOf("function");
      expect(deps.links?.contracts === undefined).toBe(network === "stellar:pubnet");
    });

    it("counts a keyed settlement in its account, free and global alone (criterion 1)", async () => {
      const graph = await keyed();
      expect((await pay(graph)).response).toMatchObject({ success: true, network });
      // Reserved at the ceiling, then lowered to the fee charged once the record is final (0024).
      const counted = [`account:${OWNER}`, "free", "global"];
      // The budgets of keyless traffic, which another key's payments could fill.
      const keyless = [
        `payer:${payer}/${asset}`,
        `payTo:${payTo}/${asset}`,
        `asset:${asset}`,
        "tier:other",
      ];
      await vi.waitFor(async () => {
        expect(await usedIn(graph.deps, counted)).toEqual(counted.map(() => FEE_CHARGED));
      });
      expect(await usedIn(graph.deps, keyless)).toEqual(keyless.map(() => 0n));
    });

    it("holds an account to the quota ACCOUNT_PLANS names, and to the plan of its registry row", async () => {
      const graph = await keyed();
      expect((await pay(graph)).response).toMatchObject({ success: true });
      // The config's `free` allows one payment a month, not the default's 1,000.
      expect((await pay(graph)).response).toMatchObject({
        success: false,
        errorReason: SETTLE_REASONS.quotaExhausted,
      });
      expect(graph.fake.sent).toHaveLength(1);

      // The operator's `keys plan`: the row is read from the registry with the next settlement.
      await graph.deps.stores.accountPlans.setPlan({
        owner: OWNER,
        plan: "basic",
        now: Date.now(),
        setBy: "operator:test",
      });
      expect((await pay(graph)).response).toMatchObject({ success: true });
      // Another account is still on the config's `free`, with a month of its own.
      expect((await pay(graph, "discord:2")).response).toMatchObject({ success: true });
      expect((await pay(graph, "discord:2")).response).toMatchObject({
        success: false,
        errorReason: SETTLE_REASONS.quotaExhausted,
      });
    });

    it("refuses a settlement without a caller, which would count in no account", async () => {
      const graph = await keyed();
      expect((await pay(graph, null)).response).toMatchObject({
        success: false,
        errorReason: SETTLE_REASONS.refused,
      });
      expect(graph.fake.sent).toHaveLength(0);
      expect(await usedIn(graph.deps, ["global"])).toEqual([0n]);
    });
  });

  it("refuses a /settle while the fee account is below the floor (0024)", async () => {
    const { deps, fake } = await composed();
    fake.balances.set(facilitator.publicKey(), 1n);
    await deps.floor!.runOnce();
    const settled = await deps.settle(payload(fake.ledger + 30), requirements, undefined, caller);
    expect(settled.response).toMatchObject({
      success: false,
      errorReason: SETTLE_REASONS.facilitatorUnderfunded,
    });
    expect(fake.sent).toHaveLength(0);
  });

  it("refuses /verify while the payer's breaker is open, and answers upstream's verdict when the store fails (0024)", async () => {
    const { deps, fake, metrics } = await composed({ PORT: "0", LISTEN_HOST: "127.0.0.1" });
    const app = await start(deps);
    try {
      const key = await registeredKey(deps.stores);
      const body = request(payload(fake.ledger + 30));
      await deps.stores.spend.openBreaker(
        payerScope(payer, asset, "other"),
        Date.now(),
        BREAKERS.payer.backoff,
      );
      expect(await post(app, "/verify", body, key)).toMatchObject({
        isValid: false,
        invalidReason: SETTLE_REASONS.breakerOpenPayer,
        payer,
      });
      // `/verify` spends nothing, and `/settle` checks the breakers again, failing closed.
      vi.spyOn(deps.stores.spend, "breakersOpen").mockRejectedValue(new Error("store down"));
      expect(await post(app, "/verify", body, key)).toMatchObject({ isValid: true });
      expect(
        metrics.value("spend_store_failures_total", { op: "breaker", network: "stellar:testnet" }),
      ).toBe(1);
    } finally {
      await app.close();
    }
  });

  // 0157, from the review of #210: dropping `verifyWithRefusals` from `main.ts` passed the suite.
  it("records a refusal of the checks, and answers a repeat of the payment from it (0086)", async () => {
    const invalidReason = "invalid_exact_stellar_payload_simulation_failed";
    const upstreamVerify = vi.fn(async () => ({ isValid: false, invalidReason, payer }));
    const { deps, fake } = await composed({}, { upstreamVerify });
    const p = payload(fake.ledger + 30);

    expect(await deps.verify(p, requirements)).toMatchObject({ isValid: false, invalidReason });
    expect(await deps.stores.settlements.get(keyOf(p, "stellar:testnet")!)).toMatchObject({
      state: "refused",
      errorReason: invalidReason,
    });
    // The repeat gets the stored refusal without the checks, and so does `/settle`.
    expect(await deps.verify(p, requirements)).toMatchObject({ isValid: false, invalidReason });
    expect((await deps.settle(p, requirements, undefined, caller)).response).toMatchObject({
      success: false,
      errorReason: invalidReason,
    });
    expect(upstreamVerify).toHaveBeenCalledTimes(1);
    expect(fake.sent).toHaveLength(0);
  });

  it("bids the default 1,000 stroops when INCLUSION_FEE_STROOPS is unset (AD-10)", async () => {
    const { deps, fake } = await composed();
    const p = payload(fake.ledger + 30);
    expect(await deps.verify(p, requirements)).toMatchObject({ isValid: true });
    expect((await deps.settle(p, requirements, undefined, caller)).response).toMatchObject({
      success: true,
    });
    // The fee bump pays the bid once more than the inner transaction (CAP-15).
    const bump = fake.sent[0] as FeeBumpTransaction;
    expect(Number(bump.fee) - Number(bump.innerTransaction.fee)).toBe(1_000);
  });
});

describe("main()'s pool events (0019)", () => {
  const HASH = "c".repeat(64);
  const resolvedSuccess: SubmitterEvent = {
    type: "resolved",
    result: {
      status: "success",
      hash: HASH,
      channel,
      ledger: 101,
      feeCharged: 41_000n,
      attempts: [{ hash: HASH, sent: "yes" }],
    },
  };

  async function pendingRecord(store: SettlementStore) {
    const s = settlement("1");
    await store.claim(s);
    await store.addHash(s.key, HASH, await holdLease(store), 0, { maxTime: 1 });
    await store.transition(s.key, "signed", { state: "pending", updatedAt: 0 });
    return s.key;
  }

  it("refuses a call that has signed nothing when the drain starts, and closes its record (0025)", async () => {
    const { settle, fake, store, drain } = setup();
    // Holds the call in its channel's sequence read, before anything is signed.
    let release!: () => void;
    fake.accountHold = new Promise((resolve) => (release = resolve));
    const pay = payload(fake.ledger + 30);
    const settling = settle(pay, requirements);
    await vi.waitFor(() => expect(fake.accountReads).toBeGreaterThan(0));
    const draining = drain();
    release();
    await draining;
    expect((await settling).response).toMatchObject({
      success: false,
      errorReason: SETTLE_REASONS.shuttingDown,
      transaction: "",
    });
    expect(fake.sent).toHaveLength(0);
    expect(await store.get(keyOf(pay, "stellar:testnet")!)).toMatchObject({
      state: "rejected",
      errorReason: SETTLE_REASONS.shuttingDown,
      hashes: [],
    });
  });

  it("reads the answer's ledger from the checks' RPC: one ledger left says to wait, not repeat (0073)", async () => {
    // The retry answer asks the same shared client the checks read; at one ledger left the pool
    // can't use the auth entry, so `retryable` is false while the entry may still land.
    const { settle, fake, drain } = setup();
    let release!: () => void;
    fake.accountHold = new Promise((resolve) => (release = resolve));
    const expiration = fake.ledger + 30;
    // A nonce of its own: a call an earlier test left running writes onto nonce 7's record (0084).
    const pay = payload(expiration, undefined, "8");
    const settling = settle(pay, requirements);
    await vi.waitFor(() => expect(fake.accountReads).toBeGreaterThan(0));
    const draining = drain();
    release();
    await draining;
    expect((await settling).response).toMatchObject({
      errorReason: SETTLE_REASONS.shuttingDown,
      extra: { retryable: true, expirationLedger: expiration },
    });
    // The next read closes a ledger: it answers `expiration - 1`.
    fake.ledger = expiration - 2;
    expect((await settle(pay, requirements)).response).toMatchObject({
      errorReason: SETTLE_REASONS.shuttingDown,
      errorMessage: expect.stringContaining(`may still land in ledger ${expiration}`),
      extra: { retryable: false, expirationLedger: expiration },
    });
  });

  it("finishes a pending record when the pool resolves its submission", async () => {
    const { store, emit } = setup();
    const key = await pendingRecord(store);
    emit(resolvedSuccess);
    await vi.waitFor(async () => expect((await store.get(key))?.state).toBe("success"));
    expect(await store.get(key)).toMatchObject({ ledger: 101, channel });
    expect((await store.attempts(key))[0]?.state).toBe("landed");
  });

  it("logs a store that fails to finish it, for the next sweep", async () => {
    const { store, lines, emit } = setup();
    const key = await pendingRecord(store);
    vi.spyOn(store, "transition").mockRejectedValue(new Error("store down"));
    emit(resolvedSuccess);
    await vi.waitFor(() =>
      expect(lines.some((line) => line.includes('"settlement_resolve_failed"'))).toBe(true),
    );
    expect((await store.get(key))?.state).toBe("pending");
  });
});
