// UptoProxy on testnet (task 0004). Settlements go through SettlementSubmitter: a channel is the
// transaction source and the facilitator pays the fee bump. The receiver authorizer (here the
// facilitator's key) signs its own address-credential entry for the actual amount, as a resource
// server does in self-managed mode; the pool refuses source-account entries.
// Rejections are checked in the submitter's enforcing simulation against live testnet state, so
// they have no transaction hash.
//
// Run from the repo root: pnpm contracts:e2e. Results go to results/testnet-results.json.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Address,
  type Keypair,
  authorizeEntry,
  nativeToScVal,
  type xdr,
} from "@stellar/stellar-sdk";
import { type ContractCall, SettlementSubmitter } from "@stellar-x402/signer-pool";
import { keypairSigner } from "@stellar-x402/signer-pool/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  PASSPHRASE,
  RPC_URL,
  type TxReport,
  contractTtls,
  readContract,
  server,
  tokenBalance,
  txReport,
  xlmBalance,
} from "../src/chain.js";
import {
  type UptoTerms,
  checkClientAuth,
  clientSign,
  clientSignDirect,
  contractFn,
  expectedClientInvocation,
  newTerms,
  settleCall,
  signSimulatedEntry,
  unsignedEntry,
} from "../src/upto.js";
import { type TokenKind, type World, deployFreshInstance, prepareWorld } from "../src/world.js";

const RESULTS = join(dirname(fileURLToPath(import.meta.url)), "../results/testnet-results.json");
const MAX = 1_000_000n; // 0.1 of a 7-decimal token
// The contract's own TTL targets (lib.rs, task 0035), in ledgers.
const TTL_EXTEND_TO = 518_400;
const TTL_MIN_EXTENSION = 120;
const TTL_MAX_EXTENSION = 720;
// The contract's cap on allowance_expiration_ledger, in ledgers past the current one (lib.rs).
const MAX_ALLOWANCE_LEDGERS = 17_280;
// The payment window: newTerms sets deadline = now + 900 s, as a seller's maxTimeoutSeconds would.
// The allowance (and the signature, spec §3.1) expires with it: the deadline in ledgers, plus a
// margin for the estimate. The facilitator refuses expiries further out than the window.
const WINDOW_SECONDS = 900;
const LEDGER_SECONDS = 5;
const MARGIN_LEDGERS = 12;
const MAX_WINDOW_LEDGERS = Math.ceil(WINDOW_SECONDS / LEDGER_SECONDS) + 2 * MARGIN_LEDGERS;
// E2E_TOKENS=sac,sep41 runs a subset; a full run (the default) covers all three.
const TOKENS = (process.env.E2E_TOKENS?.split(",") ?? ["usdc", "sac", "sep41"]) as TokenKind[];

interface ScenarioResult {
  token: TokenKind | "all";
  scenario: string;
  expected: string;
  outcome: string;
  pass: boolean;
  transactions: TxReport[];
  /** Simulation error for a rejection, first matching line. */
  error?: string;
  /** Allowance the proxy keeps after a settlement (`max_amount - actual_amount`). */
  leftoverAllowance?: string;
}

let world: World;
let submitter: SettlementSubmitter;
let otherSubmitter: SettlementSubmitter;
/** A recent ledger and its unix time, to convert deadlines to ledgers; refreshed before each test. */
let anchorLedger: number;
let anchorTime: number;
let clientXlmBefore: bigint;
const results: ScenarioResult[] = [];
/** The last successful settlement per token, replayed by the replay scenarios. */
const settled = new Map<TokenKind, { terms: UptoTerms; auth: xdr.SorobanAuthorizationEntry }>();

beforeAll(async () => {
  world = await prepareWorld({ needUsdc: TOKENS.includes("usdc") });
  // The facilitator's default bid (0010).
  const options = {
    rpc: server,
    networkPassphrase: PASSPHRASE,
    timeoutSeconds: 60,
    inclusionFee: 10_000,
  };
  submitter = new SettlementSubmitter({
    ...options,
    signer: keypairSigner(world.facilitator),
    channels: world.channels,
  });
  otherSubmitter = new SettlementSubmitter({
    ...options,
    signer: keypairSigner(world.otherFacilitator),
    channels: world.otherChannels,
  });
  // Taken after setup, which pays the client's trustline fees: the check covers settlements.
  clientXlmBefore = await xlmBalance(world.client.publicKey());
});

afterAll(() => {
  if (!world) return;
  const report = {
    runAt: new Date().toISOString(),
    network: "stellar:testnet",
    rpc: RPC_URL,
    proxy: world.proxy,
    testToken: world.testToken,
    tokens: world.tokens,
    /** The tokens this run covered; a subset run (E2E_TOKENS) leaves the others out. */
    tokensRun: TOKENS,
    accounts: {
      receiverAuthorizer: world.facilitator.publicKey(),
      otherFacilitator: world.otherFacilitator.publicKey(),
      client: world.client.publicKey(),
      seller: world.seller.publicKey(),
      channels: world.channels,
      otherChannels: world.otherChannels,
    },
    passed: results.filter((r) => r.pass).length,
    failed: results.filter((r) => !r.pass).length,
    scenarios: results,
  };
  writeFileSync(
    RESULTS,
    `${JSON.stringify(report, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`,
  );
});

/** The ledger expected to close at `unix`, estimated from the run's start at 5 s a ledger. */
const ledgerAt = (unix: number) => anchorLedger + Math.ceil((unix - anchorTime) / LEDGER_SECONDS);

// Re-anchor before every test: an estimate from the run's start drifts when ledgers close slower
// than 5 s, and the facilitator's window has only a few ledgers of slack.
beforeEach(async () => {
  anchorLedger = (await server.getLatestLedger()).sequence;
  anchorTime = Math.floor(Date.now() / 1000);
});

/**
 * Payment terms whose allowance expires with the deadline. A deadline in the past still gets a
 * future expiry, so the contract's own deadline check is what refuses it, not the signature.
 */
const terms = (kind: TokenKind, overrides: Partial<UptoTerms> = {}): UptoTerms => {
  const t = newTerms(
    {
      proxy: world.proxy.contractId,
      token: world.tokens[kind],
      from: world.client.publicKey(),
      to: world.seller.publicKey(),
      receiverAuthorizer: world.facilitator.publicKey(),
      maxAmount: MAX,
      allowanceExpirationLedger: 0,
    },
    overrides,
  );
  if (overrides.allowanceExpirationLedger !== undefined) return t;
  const now = Math.floor(Date.now() / 1000);
  const until = Math.max(ledgerAt(Number(t.deadline)), ledgerAt(now));
  return { ...t, allowanceExpirationLedger: until + MARGIN_LEDGERS };
};

/**
 * The facilitator's window for `t`, against the current ledger: the allowance may end no later
 * than the window and no earlier than the deadline's ledger, both with a margin.
 */
const facilitatorWindow = async (t: UptoTerms) => {
  const latestLedger = (await server.getLatestLedger()).sequence;
  const secondsLeft = Number(t.deadline) - Math.floor(Date.now() / 1000);
  return {
    latestLedger,
    maxLedgers: MAX_WINDOW_LEDGERS,
    minLedger: latestLedger + Math.floor(secondsLeft / LEDGER_SECONDS) - MARGIN_LEDGERS,
  };
};

/** Runs `body`, recording its outcome whether it passes or throws. */
async function scenario(
  token: TokenKind | "all",
  name: string,
  expected: string,
  body: (r: ScenarioResult) => Promise<void>,
) {
  const r: ScenarioResult = {
    token,
    scenario: name,
    expected,
    outcome: "",
    pass: false,
    transactions: [],
  };
  results.push(r);
  try {
    await body(r);
    r.pass = true;
  } catch (error) {
    r.outcome ||= `failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`;
    throw error;
  }
}

const balances = async (t: UptoTerms) => {
  const src = world.facilitator.publicKey();
  return {
    client: await tokenBalance(t.token, t.from, src),
    seller: await tokenBalance(t.token, t.to, src),
  };
};

const allowanceOf = async (t: UptoTerms) =>
  BigInt(
    (await readContract(
      t.token,
      "allowance",
      [Address.fromString(t.from).toScVal(), Address.fromString(t.proxy).toScVal()],
      t.receiverAuthorizer,
    )) as bigint,
  );

/**
 * Checks what a successful settlement must leave on chain, except the balances: the
 * delegated-bump shape, the event and, unless another settlement from the same payer may have run
 * after it, the leftover allowance.
 */
async function checkSettled(
  r: ScenarioResult,
  t: UptoTerms,
  hash: string,
  actual: bigint,
  { allowance = true, payer = world.facilitator.publicKey(), channels = world.channels } = {},
): Promise<TxReport> {
  const tx = await txReport(hash, t.proxy);
  r.transactions.push(tx);

  // Delegated-bump shape: the submitting facilitator pays, a channel provides the sequence number.
  // The pool sets no operation source.
  expect(tx.feeSource).toBe(payer);
  expect(tx.opSource).toBeUndefined();
  expect(channels).toContain(tx.txSource);
  expect([tx.feeSource, tx.txSource, tx.opSource]).not.toContain(t.from);

  expect(tx.events).toHaveLength(1);
  const [event] = tx.events as { topics: unknown[]; data: Record<string, unknown> }[];
  expect(event!.topics).toEqual(["upto_settled", t.token, t.from, t.to]);
  expect(event!.data.receiver_authorizer).toBe(t.receiverAuthorizer);
  expect(BigInt(event!.data.max_amount as bigint)).toBe(t.maxAmount);
  expect(BigInt(event!.data.actual_amount as bigint)).toBe(actual);

  if (allowance) {
    const left = await allowanceOf(t);
    expect(left).toBe(t.maxAmount - actual);
    r.leftoverAllowance = String(left);
  }
  return tx;
}

/** Submits through the pool and checks everything a successful settlement must leave on chain. */
/**
 * Who settles: the receiver authorizer that signs its entry, the submitter that sends it, and the
 * fee payer and channels `checkSettled` expects. Defaults to the facilitator-delegated shape.
 */
interface Settler {
  authorizer?: Keypair;
  via?: SettlementSubmitter;
  payer?: string;
  channels?: string[];
}

async function settleAndCheck(
  r: ScenarioResult,
  t: UptoTerms,
  auth: xdr.SorobanAuthorizationEntry,
  actual: bigint,
  {
    authorizer = world.facilitator,
    via = submitter,
    payer = world.facilitator.publicKey(),
    channels = world.channels,
  }: Settler = {},
): Promise<TxReport> {
  checkClientAuth(auth, t, await facilitatorWindow(t));
  const before = await balances(t);
  const result = await via.submit(await settleCall(auth, t, actual, authorizer));
  expect(result.status, `submit ${result.hash}: ${result.errorCode ?? ""}`).toBe("success");
  const tx = await checkSettled(r, t, result.hash!, actual, { payer, channels });
  const after = await balances(t);
  expect(before.client - after.client).toBe(actual);
  expect(after.seller - before.seller).toBe(actual);
  return tx;
}

/** Expects the submitter's enforcing simulation to refuse `call` with `error`. */
async function expectRefused(
  r: ScenarioResult,
  call: ContractCall,
  error: RegExp,
  via: SettlementSubmitter = submitter,
) {
  const outcome = await via.submit(call).then(
    (result) => ({ sent: result }),
    (thrown: unknown) => ({ thrown }),
  );
  if ("sent" in outcome) {
    throw new Error(`expected a refusal, but it was submitted: ${JSON.stringify(outcome.sent)}`);
  }
  const message = outcome.thrown instanceof Error ? outcome.thrown.message : String(outcome.thrown);
  r.error = message.split("\n").find((line) => error.test(line)) ?? message.split("\n")[0];
  expect(message).toMatch(error);
  r.outcome = "rejected in simulation";
}

const CONTRACT = (code: number) => new RegExp(`Error\\(Contract, #${code}\\)`);
/** The entry's own nonce was already consumed by the first settlement. */
const REPLAYED = /Error\(Auth, ExistingValue\)/;
/** A signed tree that doesn't match the call, or a facilitator that didn't authorize it. */
const AUTH_MISMATCH = /Error\(Auth, InvalidAction\)/;

describe.each(TOKENS)("UptoProxy on testnet with %s", (kind) => {
  for (const [name, fraction] of [
    ["settles below the ceiling", 4n],
    ["settles at the ceiling", 1n],
  ] as const) {
    it(name, () =>
      scenario(kind, name, "success", async (r) => {
        const t = terms(kind);
        const auth = await clientSign(t, world.client);
        await settleAndCheck(r, t, auth, MAX / fraction);
        settled.set(kind, { terms: t, auth });
        r.outcome = "success";
      }),
    );
  }

  it("settles zero", () =>
    scenario(kind, "settles zero", "success, no transfer, event emitted", async (r) => {
      const t = terms(kind);
      await settleAndCheck(r, t, await clientSign(t, world.client), 0n);
      r.outcome = "success";
    }));

  it("rejects an amount over the ceiling", () =>
    scenario(kind, "rejects an amount over the ceiling", "AmountExceedsMax (#2)", async (r) => {
      const t = terms(kind);
      const auth = await clientSign(t, world.client);
      await expectRefused(r, await settleCall(auth, t, MAX + 1n, world.facilitator), CONTRACT(2));
    }));

  it("rejects a replayed auth entry", () =>
    scenario(kind, "rejects a replayed auth entry", "Error(Auth, ExistingValue)", async (r) => {
      const last = settled.get(kind);
      if (!last) throw new Error("no earlier settlement to replay");
      await expectRefused(
        r,
        await settleCall(last.auth, last.terms, 1n, world.facilitator),
        REPLAYED,
      );
    }));

  // The x402 nonce is a payment ID: single use is Soroban's auth nonce (the replay scenario above).
  // A new signature over the same terms is a second payment and settles.
  it("settles a reused payment ID under a new signature", () =>
    scenario(kind, "settles a reused payment ID under a new signature", "success", async (r) => {
      const last = settled.get(kind);
      if (!last) throw new Error("no earlier settlement to reuse");
      // Fresh terms with the earlier payment ID, so a slow run can't push it past its deadline.
      const t = terms(kind, { nonce: last.terms.nonce });
      await settleAndCheck(r, t, await clientSign(t, world.client), 1n);
      r.outcome = "success";
    }));

  // Self-managed mode: the seller's own account is the receiver authorizer. It signs its entry for
  // the actual amount without simulation, and the other facilitator, which never saw the payment
  // before, relays it through its own channel and fee bump.
  it("settles a self-managed payment relayed by another facilitator", () =>
    scenario(
      kind,
      "settles a self-managed payment relayed by another facilitator",
      "success, the seller's key authorizes, the other facilitator pays",
      async (r) => {
        const t = terms(kind, { receiverAuthorizer: world.seller.publicKey() });
        await settleAndCheck(r, t, await clientSign(t, world.client), MAX / 4n, {
          authorizer: world.seller,
          via: otherSubmitter,
          payer: world.otherFacilitator.publicKey(),
          channels: world.otherChannels,
        });
        r.outcome = "success";
      },
    ));

  it("rejects a settlement before valid_after", () =>
    scenario(kind, "rejects a settlement before valid_after", "NotYetValid (#4)", async (r) => {
      const now = BigInt(Math.floor(Date.now() / 1000));
      const t = terms(kind, { validAfter: now + 3600n, deadline: now + 7200n });
      const auth = await clientSignDirect(t, world.client);
      await expectRefused(r, await settleCall(auth, t, 1n, world.facilitator), CONTRACT(4));
    }));

  it("rejects a settlement after the deadline", () =>
    scenario(kind, "rejects a settlement after the deadline", "Expired (#5)", async (r) => {
      const now = BigInt(Math.floor(Date.now() / 1000));
      const t = terms(kind, { validAfter: now - 7200n, deadline: now - 3600n });
      const auth = await clientSignDirect(t, world.client);
      await expectRefused(r, await settleCall(auth, t, 1n, world.facilitator), CONTRACT(5));
    }));

  it("rejects an allowance expiry beyond the contract's cap", () =>
    scenario(
      kind,
      "rejects an allowance expiry beyond the contract's cap",
      "InvalidAllowanceExpiration (#6)",
      async (r) => {
        // Past the facilitator's window too; this checks the contract's own defence.
        const latest = (await server.getLatestLedger()).sequence;
        const t = terms(kind, { allowanceExpirationLedger: latest + MAX_ALLOWANCE_LEDGERS + 100 });
        const auth = await clientSignDirect(t, world.client);
        await expectRefused(r, await settleCall(auth, t, 1n, world.facilitator), CONTRACT(6));
      },
    ));

  it("rejects a different facilitator", () =>
    scenario(kind, "rejects a different facilitator", "Error(Auth, InvalidAction)", async (r) => {
      const t = terms(kind);
      const auth = await clientSign(t, world.client);
      // The other facilitator signs for itself; the call still names the bound authorizer.
      const call = await settleCall(auth, t, 1n, world.otherFacilitator);
      await expectRefused(r, call, AUTH_MISMATCH, otherSubmitter);
    }));

  // The facilitator case is sent by the other facilitator, with its own authorization, so only
  // the client's signature can refuse it.
  type Via = () => [SettlementSubmitter, Keypair];
  const ours: Via = () => [submitter, world.facilitator];
  const tampers: [string, (t: UptoTerms) => Partial<UptoTerms>, Via][] = [
    ["recipient", (t) => ({ to: t.receiverAuthorizer }), ours],
    ["token", () => ({ token: world.tokens[kind === "sac" ? "sep41" : "sac"] }), ours],
    ["ceiling", (t) => ({ maxAmount: t.maxAmount * 2n }), ours],
    ["nonce", () => ({ nonce: Buffer.alloc(32, 9) }), ours],
    [
      "facilitator",
      () => ({ receiverAuthorizer: world.otherFacilitator.publicKey() }),
      () => [otherSubmitter, world.otherFacilitator],
    ],
  ];
  for (const [field, change, via] of tampers) {
    const name = `rejects a changed ${field}`;
    it(name, () =>
      scenario(kind, name, "Error(Auth, InvalidAction)", async (r) => {
        const t = terms(kind);
        const auth = await clientSign(t, world.client);
        const tampered = { ...t, ...change(t) };
        expect(() => checkClientAuth(auth, tampered)).toThrow();
        const [sender, authorizer] = via();
        const call = await settleCall(auth, t, 1n, authorizer, tampered);
        await expectRefused(r, call, AUTH_MISMATCH, sender);
      }),
    );
  }

  it("settles two authorizations one after the other", () =>
    scenario(kind, "settles two authorizations one after the other", "both success", async (r) => {
      const [a, b] = [terms(kind), terms(kind)];
      const [authA, authB] = [await clientSign(a, world.client), await clientSign(b, world.client)];
      const first = await settleAndCheck(r, a, authA, 1_000n);
      const second = await settleAndCheck(r, b, authB, 2_000n);
      expect(second.ledger).toBeGreaterThan(first.ledger);
      r.outcome = `success in ledgers ${first.ledger} and ${second.ledger}`;
    }));

  it("settles two authorizations in the same ledger", () =>
    scenario(
      kind,
      "settles two authorizations in the same ledger",
      "both success, one ledger",
      async (r) => {
        // Two parallel submits can straddle a ledger close, so try a few times.
        for (let attempt = 1; ; attempt++) {
          const [a, b] = [terms(kind), terms(kind)];
          const [authA, authB] = [
            await clientSign(a, world.client),
            await clientSign(b, world.client),
          ];
          checkClientAuth(authA, a, await facilitatorWindow(a));
          checkClientAuth(authB, b, await facilitatorWindow(b));
          // Both are signed before either is sent, so each balance check would see the other's
          // transfer; check the pair as a whole instead.
          const before = await balances(a);
          const [ra, rb] = await Promise.all([
            submitter.submit(await settleCall(authA, a, 3_000n, world.facilitator)),
            submitter.submit(await settleCall(authB, b, 4_000n, world.facilitator)),
          ]);
          expect([ra.status, rb.status]).toEqual(["success", "success"]);
          // Which `approve` ran last is unknown, so the allowance is checked for the pair.
          const txs = [
            await checkSettled(r, a, ra.hash!, 3_000n, { allowance: false }),
            await checkSettled(r, b, rb.hash!, 4_000n, { allowance: false }),
          ];
          const left = await allowanceOf(a);
          expect([MAX - 3_000n, MAX - 4_000n]).toContain(left);
          r.leftoverAllowance = String(left);
          const after = await balances(a);
          expect(before.client - after.client).toBe(7_000n);
          expect(after.seller - before.seller).toBe(7_000n);
          expect(new Set(txs.map((tx) => tx.txSource)).size).toBe(2);
          if (txs[0]!.ledger === txs[1]!.ledger) {
            r.outcome = `success, both in ledger ${txs[0]!.ledger} (attempt ${attempt})`;
            return;
          }
          if (attempt === 3) {
            throw new Error(`3 attempts, none landed both settlements in one ledger`);
          }
        }
      },
    ));
});

describe("client and facilitator checks", () => {
  const kind = TOKENS[0]!;

  it("client refuses to sign a tree that differs from the terms", () =>
    scenario(
      "all",
      "client refuses a simulated tree that differs from the terms",
      "not signed",
      async (r) => {
        const t = terms(kind);
        // What a lying RPC could return: the payer's whole ceiling sent to the facilitator.
        const transfer = contractFn(t.token, "transfer", [
          Address.fromString(t.from).toScVal(),
          Address.fromString(t.receiverAuthorizer).toScVal(),
          nativeToScVal(t.maxAmount, { type: "i128" }),
        ]);
        await expect(
          signSimulatedEntry(unsignedEntry(t.from, transfer), t, world.client),
        ).rejects.toThrow(/does not match the payment terms/);
        const honest = unsignedEntry(t.from, expectedClientInvocation(t));
        await expect(signSimulatedEntry(honest, t, world.client)).resolves.toBeDefined();
        r.outcome = "forged tree refused, honest tree signed";
      },
    ));

  it("facilitator refuses an allowance that outlives the window", () =>
    scenario(
      "all",
      "facilitator refuses an allowance that outlives the window",
      "refused before settlement",
      async (r) => {
        const latest = (await server.getLatestLedger()).sequence;
        const far = terms(kind, { allowanceExpirationLedger: latest + 100_000 });
        const auth = await clientSignDirect(far, world.client);
        const window = await facilitatorWindow(far);
        expect(() => checkClientAuth(auth, far, window)).toThrow(/ledgers past/);
        r.outcome = `refused: ${latest + 100_000} is over ${window.maxLedgers} ledgers ahead`;
      },
    ));

  it("facilitator refuses an allowance that ends before the deadline", () =>
    scenario(
      "all",
      "facilitator refuses an allowance that ends before the deadline",
      "refused before settlement",
      async (r) => {
        // A 15-minute deadline with an allowance 2 ledgers long: verify would pass, the seller
        // would serve, and the settlement would fail with Expired (#5).
        const latest = (await server.getLatestLedger()).sequence;
        const short = terms(kind, { allowanceExpirationLedger: latest + 2 });
        const auth = await clientSignDirect(short, world.client);
        const window = await facilitatorWindow(short);
        expect(() => checkClientAuth(auth, short, window)).toThrow(/ends before the deadline/);
        r.outcome = `refused: ${latest + 2} is before ledger ${window.minLedger}`;
      },
    ));

  it("facilitator refuses a signature that expires apart from the allowance", () =>
    scenario(
      "all",
      "facilitator refuses a signature expiry that differs from the allowance",
      "refused before settlement",
      async (r) => {
        const t = terms(kind);
        // The right tree, signed to expire one ledger after the allowance.
        const entry = unsignedEntry(t.from, expectedClientInvocation(t));
        const auth = await authorizeEntry(
          entry,
          world.client,
          t.allowanceExpirationLedger + 1,
          PASSPHRASE,
        );
        expect(() => checkClientAuth(auth, t)).toThrow(/signature expiry differs/);
        r.outcome = "refused";
      },
    ));
});

describe("availability", () => {
  // The main proxy sits at the network's maximum TTL from the deploy script, above the contract's
  // own target, so its settlements never extend it. A fresh instance of the same WASM starts at
  // the network's minimum TTL and shows the self-extension: each settlement adds exactly the cap
  // to the instance. The code entry is shared with the main proxy and already above the target,
  // so it doesn't move.
  it("a fresh proxy extends its own instance on every settlement", () =>
    scenario(
      "all",
      "fresh proxy extends its instance by the cap per settlement",
      `instance +${TTL_MAX_EXTENSION} ledgers per settlement, code unchanged`,
      async (r) => {
        const proxy = deployFreshInstance(world.proxy.wasmHash);
        const liveUntil = async () => {
          const t = await contractTtls(proxy, world.proxy.wasmHash);
          return { instance: t.latest + t.instance, code: t.latest + t.code, ttl: t.instance };
        };
        const start = await liveUntil();
        expect(start.ttl).toBeLessThan(TTL_EXTEND_TO - TTL_MAX_EXTENSION);
        let last = start;
        for (let i = 0; i < 2; i++) {
          const t = terms(TOKENS[0]!, { proxy });
          await settleAndCheck(r, t, await clientSign(t, world.client), 1n);
          const now = await liveUntil();
          expect(now.instance).toBe(last.instance + TTL_MAX_EXTENSION);
          expect(now.code).toBe(start.code);
          last = now;
        }
        r.outcome =
          `${proxy}: instance live until ${start.instance} → ${last.instance} ` +
          `after 2 settlements, code unchanged at ${start.code}`;
      },
    ));

  // After a full run the main proxy's TTL is at least the contract's own target, less the skip
  // window, because the deploy script set it to the network maximum. With EXTEND_TTL=0 the proxy
  // starts at the network minimum (120,960 ledgers) and a run's settlements add only about 16,000,
  // so the check is skipped.
  it.skipIf(process.env.EXTEND_TTL === "0")("keeps the proxy's instance and code alive", () =>
    scenario(
      "all",
      "proxy instance and code stay alive",
      `TTL >= ${TTL_EXTEND_TO - TTL_MIN_EXTENSION} ledgers`,
      async (r) => {
        const t = await contractTtls(world.proxy.contractId, world.proxy.wasmHash);
        expect(t.instance).toBeGreaterThanOrEqual(TTL_EXTEND_TO - TTL_MIN_EXTENSION);
        expect(t.code).toBeGreaterThanOrEqual(TTL_EXTEND_TO - TTL_MIN_EXTENSION);
        r.outcome = `instance ${t.instance}, code ${t.code} ledgers left at ledger ${t.latest}`;
      },
    ),
  );
});

describe("fees", () => {
  it("never charges the client", () =>
    scenario("all", "client pays no settlement fee", "client XLM balance unchanged", async (r) => {
      const after = await xlmBalance(world.client.publicKey());
      expect(after).toBe(clientXlmBefore);
      r.outcome = `client XLM unchanged at ${after} stroops`;
    }));
});
