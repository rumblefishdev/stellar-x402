import {
  Account,
  Address,
  Asset,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  xdr,
  rpc,
} from "@stellar/stellar-sdk";
import {
  PostgresAccountPlanStore,
  PostgresAccountUsageReader,
  apiKeyHash,
  newApiKey,
  parseAccountPlans,
} from "@stellar-x402/api-keys";
import { STELLAR_NETWORKS } from "@stellar-x402/config";
import {
  FallbackRpc,
  FeeLimitError,
  LedgerBoundError,
  NoChannelsError,
  QueueTimeoutError,
  ShutdownError,
  RpcTimeoutError,
  RpcUnavailableError,
  SignedHookError,
  SigningError,
  SimulationCheckError,
  SimulationError,
  SourceAccountAuthError,
  failureCause,
  type FailureCause,
  type SorobanRpc,
  type SubmitOptions,
  type SubmitResult,
} from "@stellar-x402/signer-pool";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { jsonLogger } from "../src/logger.js";
import { memoryMetrics } from "../src/metrics.js";
import {
  LEASE_SKEW_MARGIN_MS,
  LeaseFencedError,
  type LeaseFence,
  type SettlementKey,
  type SettlementStore,
} from "../src/ports/index.js";
import type { SettlementHooks } from "../src/settlement/hooks.js";
import { createLeaseKeeper } from "../src/settlement/lease.js";
import {
  NONCE_CONSUMED_REASON,
  NONCE_CONSUMED_SETTLE_REASON,
} from "../src/settlement/nonce-used.js";
import { createReconciler } from "../src/settlement/reconcile.js";
import { createRecords } from "../src/settlement/records.js";
import { SETTLE_REASONS, UPTO_SETTLE_REASONS } from "../src/settlement/reasons.js";
import {
  LeaseLostError,
  OutOfTimeError,
  PayerNotAuthorizedError,
  REFUSAL_HORIZON_LEDGERS,
  UPTO_NOT_SETTLED_REASON,
  createSettler,
  expectTransfer,
  fingerprintOf,
  reasonFor,
  reopenedLabels,
  type SettlerDeps,
  type Submitter,
} from "../src/settlement/settle.js";
import {
  PAYER_AUTH_REASON,
  PAY_TO_BALANCE_MISSING,
  PAY_TO_BALANCE_MISSING_MESSAGE,
  UpstreamTimeoutError,
  createChecker,
  payerNonce,
  type Check,
} from "../src/settlement/verify.js";
import {
  AuthEntryRefusedError,
  receiverEntry,
  receiverEntryProblem,
  type AuthEntrySigner,
} from "../src/settlement/receiver-entry.js";
import { settleArgs } from "../src/settlement/simulate-upto.js";
import {
  UPTO_REASONS,
  addressCredentials,
  clientInvocation,
  type UptoTerms,
  type VerifiedUpto,
} from "../src/settlement/verify-upto.js";
import { createSpendPolicy } from "../src/spend/policy.js";
import { testDatabase } from "./database.js";
import measured from "./fixtures/nonce-consumed-elsewhere.json" with { type: "json" };
import { holdLease } from "./port-contracts.js";
import { settlementChanges } from "./upto-ledger.js";

const network = STELLAR_NETWORKS.testnet;
const asset = StrKey.encodeContract(Buffer.alloc(32, 7));
const payer = Keypair.random().publicKey();
const payTo = Keypair.random().publicKey();
const CURRENT = 1_000;
const EXPIRATION = 1_012;
const HASH = "a".repeat(64);
/** The bounds the pool gives `onSigned` with each hash. */
const BOUNDS = { maxTime: 1_700_000_060, maxLedger: 1_000 };
const ACCEPTED_PAY_TO = Keypair.random().publicKey();

const requirements: PaymentRequirements = {
  scheme: "exact",
  network,
  asset,
  amount: "1000",
  payTo,
  maxTimeoutSeconds: 60,
  extra: {},
};

function authEntry(address: string, nonce: string) {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(address).toScAddress(),
        nonce: xdr.Int64.fromString(nonce),
        signatureExpirationLedger: EXPIRATION,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(asset).toScAddress(),
          functionName: "transfer",
          args: [],
        }),
      ),
      subInvocations: [],
    }),
  });
}

function transaction(auth = [authEntry(payer, nonce)]) {
  return (
    new TransactionBuilder(new Account(payer, "1"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.invokeContractFunction({
          contract: asset,
          function: "transfer",
          args: [
            nativeToScVal(payer, { type: "address" }),
            nativeToScVal(payTo, { type: "address" }),
            nativeToScVal(1000n, { type: "i128" }),
          ],
          auth,
        }),
      )
      // Fixed time bounds: the same arguments build the same transaction, so the same fingerprint.
      .setTimebounds(0, 2_000_000_000)
      .build()
  );
}

const payload = (auth?: xdr.SorobanAuthorizationEntry[]): PaymentPayload => ({
  x402Version: 2,
  // Differs from the requirements in amount, asset and payTo, so the tests see which one the
  // settler uses.
  accepted: {
    ...requirements,
    amount: "1",
    asset: StrKey.encodeContract(Buffer.alloc(32, 8)),
    payTo: ACCEPTED_PAY_TO,
  },
  payload: { transaction: transaction(auth).toXDR() },
});

/** A check that accepts any payload with one payer entry: the `/verify` checks have their own tests. */
const passing: Check = async (p) => {
  const tx = TransactionBuilder.fromXDR(
    (p.payload as { transaction: string }).transaction,
    Networks.TESTNET,
  ) as ReturnType<typeof transaction>;
  const nonce = payerNonce({ transaction: tx, payer });
  if (nonce === undefined) {
    return { response: { isValid: false, invalidReason: PAYER_AUTH_REASON, payer } };
  }
  return {
    response: { isValid: true, payer },
    verified: {
      transaction: tx,
      payer,
      nonce,
      expirationLedger: EXPIRATION,
      currentLedger: CURRENT,
    },
  };
};

/** A diagnostic contract event from `contract`. */
const event = (
  topics: xdr.ScVal[],
  data: xdr.ScVal = nativeToScVal(1000n, { type: "i128" }),
  contract = asset,
) =>
  new xdr.DiagnosticEvent({
    inSuccessfulContractCall: true,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: new xdr.ContractId(StrKey.decodeContract(contract)),
      type: xdr.ContractEventType.contract,
      body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data })),
    }),
  });
const transferEvent = (from = payer, to = payTo, data?: xdr.ScVal, contract?: string) =>
  event(
    [
      xdr.ScVal.scvSymbol("transfer"),
      nativeToScVal(from, { type: "address" }),
      nativeToScVal(to, { type: "address" }),
    ],
    data,
    contract,
  );
/** The footprint key the host writes when the payer's auth entry with `ofNonce` is used. */
const payerNonceKey = (ofNonce: string) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(payer).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyNonce(
        new xdr.ScNonceKey({ nonce: xdr.Int64.fromString(ofNonce) }),
      ),
      durability: xdr.ContractDataDurability.temporary,
    }),
  );
/** A simulation of the payment with `ofNonce` that emits `events`. */
const simOf = (ofNonce: string, ...events: xdr.DiagnosticEvent[]) =>
  ({
    events,
    transactionData: new SorobanDataBuilder().setFootprint([], [payerNonceKey(ofNonce)]),
  }) as unknown as rpc.Api.SimulateTransactionSuccessResponse;
/** A simulation of this test's payment that emits `events`. */
const sim = (...events: xdr.DiagnosticEvent[]) => simOf(nonce, ...events);

type Behaviour = (opts: SubmitOptions) => Promise<SubmitResult>;

/** The pool's answer for a call it signed as `hash`. */
const result = (status: SubmitResult["status"] = "success", hash = HASH): SubmitResult => ({
  status,
  hash,
  channel: "GCHANNEL",
  ledger: status === "success" || status === "failed" ? CURRENT + 1 : undefined,
  feeCharged: 41_000n,
  attempts: [{ hash, sent: "yes" }],
});

/** Signs (stores the hash through `onSigned`), then answers with `status`. */
const landing =
  (status: SubmitResult["status"] = "success", hash = HASH): Behaviour =>
  async (opts) => {
    await opts.onSigned?.(hash, BOUNDS);
    return result(status, hash);
  };

const db = testDatabase();
beforeEach(db.empty);
/** The lease `/settle` sends under, taken again for every test (0071). */
let fence: LeaseFence | undefined;
beforeEach(async () => {
  fence = await holdLease(db.stores().settlements);
});

/**
 * A `/settle` budget for the cases where it runs out, on real time: the claim and the hash's
 * write, each a few database round trips, fit in it on a loaded machine. 1 s is the least the
 * config takes (`SETTLE_BUDGET_MS`).
 */
const BUDGET_MS = 1_000;
/** The store's grace past the budget, as in production. */
const STORE_GRACE_MS = 1_000;

function setup(behaviour: Behaviour = landing(), overrides: Partial<SettlerDeps> = {}) {
  const order: string[] = [];
  const store = db.stores().settlements;
  const submit = vi.fn<Submitter["submit"]>(async (_call, opts = {}) => {
    order.push("submit");
    return behaviour(opts);
  });
  const hooks = {
    beforeSubmit: vi.fn<SettlementHooks["beforeSubmit"]>(async () => {
      order.push("beforeSubmit");
      return { allow: true };
    }),
    onFinal: vi.fn<SettlementHooks["onFinal"]>(async () => {}),
    onSuccess: vi.fn<SettlementHooks["onSuccess"]>(async () => {}),
    listingOf: vi.fn<SettlementHooks["listingOf"]>(() => undefined),
  };
  const lines: string[] = [];
  const metrics = memoryMetrics();
  const settle = createSettler({
    storeGraceMs: STORE_GRACE_MS,
    network,
    check: passing,
    store,
    submitter: { submit },
    hooks,
    logger: jsonLogger("debug", (line) => lines.push(line)),
    metrics,
    maxFeeStroops: 250_000n,
    settleTimeoutMs: 2_000,
    budgetMs: 5_000,
    pollMs: 5,
    latestLedger: async () => CURRENT,
    nonceUsed: async () => false,
    lease: () => fence,
    ...overrides,
  });
  return { settle, store, submit, hooks, order, lines, metrics };
}

/** From 1000, so a nonce counted here never meets a small one a test passes itself. */
let nonces = 1_000;
/** A nonce no other payment in this file has. */
const nextNonce = () => String(++nonces);
/**
 * This test's payment's nonce and its record's key, new for every test: a call an earlier test left
 * running writes onto its own record, never onto this test's (0084).
 */
let nonce: string;
let key: SettlementKey;
beforeEach(() => {
  nonce = nextNonce();
  key = `${network}:${payer}:${nonce}`;
});
/** What an answer that ended a payment adds while its auth entry can still land (0082). */
const untilExpiry = {
  errorMessage:
    `the auth entry may still land in ledger ${EXPIRATION}: ` +
    `sign a new payment once that ledger has closed`,
  extra: { retryable: false, expirationLedger: EXPIRATION },
};
const alreadySettled = {
  success: false,
  errorReason: SETTLE_REASONS.alreadySettled,
  errorMessage: "this payment's success was already answered",
  payer,
  transaction: HASH,
  network,
};
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// ---- `upto` (task 0015, slice 3): self-managed settlements through the same path as `exact`.

const uptoProxy = StrKey.encodeContract(Buffer.alloc(32, 3));
const uptoClient = Keypair.random().publicKey();
const uptoSeller = Keypair.random().publicKey();
const feeAccount = Keypair.random().publicKey();
const UPTO_MAX = 1000n;
/** XLM's SAC: the pool's check reads its balances from the account entries. */
const uptoAsset = Asset.native().contractId(Networks.TESTNET);

const uptoTerms = (receiverAuthorizer = uptoSeller): UptoTerms => ({
  token: uptoAsset,
  from: uptoClient,
  to: payTo,
  receiverAuthorizer,
  maxAmount: UPTO_MAX,
  paymentId: Buffer.alloc(32, 1),
  validAfter: 1_699_999_990n,
  deadline: 1_700_000_300n,
  allowanceExpirationLedger: EXPIRATION,
});

/**
 * The client's entry (unsigned: the checks are faked), with its own nonce; `v2` gives it
 * `AddressV2` credentials (CAP-71).
 */
const uptoEntry = (ofNonce: string, t = uptoTerms(), v2 = false) => {
  const credentials = new xdr.SorobanAddressCredentials({
    address: new Address(t.from).toScAddress(),
    nonce: xdr.Int64.fromString(ofNonce),
    signatureExpirationLedger: EXPIRATION,
    signature: xdr.ScVal.scvVoid(),
  });
  return new xdr.SorobanAuthorizationEntry({
    credentials: v2
      ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(credentials)
      : xdr.SorobanCredentials.sorobanCredentialsAddress(credentials),
    rootInvocation: clientInvocation(uptoProxy, t),
  });
};

/** The seller's entry for `settle_upto` with `actual`, under its own nonce. */
const sellerEntry = (actual: bigint, t = uptoTerms(), sellerNonce = "7") =>
  new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(t.receiverAuthorizer).toScAddress(),
        nonce: xdr.Int64.fromString(sellerNonce),
        signatureExpirationLedger: EXPIRATION,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(uptoProxy).toScAddress(),
          functionName: "settle_upto",
          args: settleArgs(t, actual),
        }),
      ),
      subInvocations: [],
    }),
  });

const uptoRequirements = (
  amount: bigint,
  receiverAuthorizer = uptoSeller,
): PaymentRequirements => ({
  scheme: "upto",
  network,
  asset: uptoAsset,
  amount: amount.toString(),
  payTo,
  maxTimeoutSeconds: 300,
  extra: { areFeesSponsored: true, receiverAuthorizer },
});

const uptoPayload = (ofNonce: string, actual: bigint, sellerNonce = "7"): PaymentPayload => ({
  x402Version: 2,
  accepted: uptoRequirements(UPTO_MAX),
  payload: {
    authorization: uptoEntry(ofNonce).toXDR("base64"),
    receiverAuthorization: sellerEntry(actual, uptoTerms(), sellerNonce).toXDR("base64"),
  },
});

/**
 * `checkUpto`'s settle phase passing, with what it read, bounded by `maxLedger`, the earlier of
 * the two entries' expiries: the checks have their own tests.
 */
const uptoPassingUntil =
  (maxLedger: number): Check =>
  async (p, r, _trace, phase) => {
    const body = p.payload as { authorization: string; receiverAuthorization: string };
    const entry = xdr.SorobanAuthorizationEntry.fromXDR(body.authorization, "base64");
    const upto: VerifiedUpto = {
      entry,
      terms: uptoTerms(),
      payer: uptoClient,
      nonce: xdr
        .expectUnionVariant(entry.credentials, "sorobanCredentialsAddress")
        .address.nonce.toString(),
      delegated: false,
      currentLedger: CURRENT,
      maxLedger,
      ...(phase === "settle" && {
        actual: BigInt(r.amount),
        receiver: xdr.SorobanAuthorizationEntry.fromXDR(body.receiverAuthorization, "base64"),
      }),
    };
    return { response: { isValid: true, payer: uptoClient }, upto };
  };
const uptoPassing = uptoPassingUntil(EXPIRATION);
/** The pool's simulation of the settlement at `amount`, as the RPC returns its writes. */
const uptoSim = (amount: bigint) =>
  ({
    stateChanges: settlementChanges(uptoTerms(), uptoProxy, amount),
  }) as unknown as rpc.Api.SimulateTransactionSuccessResponse;

/**
 * A clock that runs, set 10 minutes before the fixture's deadline: the retry advice reads the
 * deadline against it (second review of #391).
 */
const UPTO_CLOCK_SHIFT = Date.now() - (Number(uptoTerms().deadline) - 600) * 1000;
/** The seller that owns `payTo` (ADR 0018), and its link. */
const SELLER_OWNER = "operator:seller";
const payToOwners = {
  linkOf: async (p: string) =>
    p === payTo
      ? { payTo, owner: SELLER_OWNER, proof: "operator" as const, linkedAt: 0 }
      : undefined,
};
/** A self-managed settlement never signs: a call to this fails the test. */
const neverSigns = {
  signAuthEntry: vi.fn(async () => {
    throw new Error("a self-managed settlement must not sign");
  }),
};
const uptoDeps = {
  upto: {
    proxy: uptoProxy,
    receiverAuthorizers: [feeAccount],
    maxFeeStroops: 500_000n,
    payToOwners,
    signer: neverSigns,
    maxValidityLedgers: 66,
  },
  now: () => Date.now() - UPTO_CLOCK_SHIFT,
};

describe("createSettler, facilitator-delegated upto (0015 slice 4)", () => {
  let uptoKey: SettlementKey;
  beforeEach(() => {
    uptoKey = `${network}:upto:${uptoClient}:${nonce}`;
  });
  const delegatedTerms = () => uptoTerms(feeAccount);
  const delegatedPayload = (ofNonce: string, v2 = false): PaymentPayload => ({
    x402Version: 2,
    accepted: uptoRequirements(UPTO_MAX, feeAccount),
    payload: { authorization: uptoEntry(ofNonce, delegatedTerms(), v2).toXDR("base64") },
  });
  const delegated = (amount: bigint) => uptoRequirements(amount, feeAccount);
  /** `checkUpto`'s settle phase passing a delegated payment: no seller entry (slice 4). */
  const delegatedPassing: Check = async (p, r, _trace, phase) => {
    const body = p.payload as { authorization: string };
    const entry = xdr.SorobanAuthorizationEntry.fromXDR(body.authorization, "base64");
    const upto: VerifiedUpto = {
      entry,
      terms: delegatedTerms(),
      payer: uptoClient,
      nonce: addressCredentials(entry)!.nonce.toString(),
      delegated: true,
      currentLedger: CURRENT,
      maxLedger: EXPIRATION,
      ...(phase === "settle" && { actual: BigInt(r.amount) }),
    };
    return { response: { isValid: true, payer: uptoClient }, upto };
  };
  /** A signer that signs as the adapter does, as far as these tests look: the expiry is set. */
  const signing = () =>
    vi.fn<AuthEntrySigner["signAuthEntry"]>(async (entry, { expirationLedger }) => {
      const signed = xdr.SorobanAuthorizationEntry.fromXDR(entry.toXDR());
      Object.assign(
        xdr.expectUnionVariant(signed.credentials, "sorobanCredentialsAddress").address,
        { signatureExpirationLedger: expirationLedger },
      );
      Object.assign(
        xdr.expectUnionVariant(signed.credentials, "sorobanCredentialsAddress").address,
        { signature: xdr.ScVal.scvVec([]) },
      );
      return signed;
    });
  const delegatedDeps = (
    signAuthEntry: AuthEntrySigner["signAuthEntry"] = signing(),
    maxValidityLedgers = 66,
  ) => ({
    upto: { ...uptoDeps.upto, signer: { signAuthEntry }, maxValidityLedgers },
    now: uptoDeps.now,
  });
  const owner = { owner: SELLER_OWNER };

  it.each([
    ["no caller", undefined, 300n],
    ["the client's own zero, with its own key", { owner: "discord:412345678901234567" }, 0n],
    ["a stranger at the ceiling", { owner: "operator:stranger" }, UPTO_MAX],
  ])(
    "refuses %s before any check or record, so the seller's own call settles after it",
    async (_name, caller, amount) => {
      const check = vi.fn(delegatedPassing);
      const signAuthEntry = signing();
      const { settle, store, submit } = setup(landing(), {
        check,
        ...delegatedDeps(signAuthEntry),
      });
      const answer = await settle(delegatedPayload(nonce), delegated(amount), undefined, caller);
      expect(answer.response).toMatchObject({
        success: false,
        errorReason: UPTO_SETTLE_REASONS.notPayToOwner,
        transaction: "",
      });
      expect(check).not.toHaveBeenCalled();
      expect(signAuthEntry).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
      expect(await store.get(uptoKey)).toBeUndefined();
      // The payTo's owner settles the same entry at its own amount.
      const own = await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
      expect(own.response).toMatchObject({ success: true, transaction: HASH, amount: "300" });
    },
  );

  // `/verify` accepts a client entry with `AddressV2` credentials, so `/settle` must settle one:
  // the signer's own shape check ran on V1 only, and refused every `/settle` (review of #393,
  // decision 4).
  it("settles a client entry with AddressV2 credentials through the signer's shape check", async () => {
    const signAuthEntry = vi.fn<AuthEntrySigner["signAuthEntry"]>(
      async (entry, { clientEntry, expirationLedger }) => {
        const problem = receiverEntryProblem(
          feeAccount,
          uptoProxy,
          entry,
          clientEntry,
          expirationLedger,
        );
        if (problem) throw new Error(problem);
        return signing()(entry, { clientEntry, expirationLedger, networkPassphrase: "" });
      },
    );
    const { settle, submit } = setup(landing(), {
      check: delegatedPassing,
      ...delegatedDeps(signAuthEntry),
    });
    const answer = await settle(delegatedPayload(nonce, true), delegated(300n), undefined, owner);
    expect(answer.response).toMatchObject({ success: true, transaction: HASH, amount: "300" });
    expect(submit.mock.calls[0]![0].auth[0]!.toXDR("base64")).toBe(
      uptoEntry(nonce, delegatedTerms(), true).toXDR("base64"),
    );
  });

  // The link's read is bounded by the call's budget, as the record's lookup is, so a store that
  // fails or hangs is the route's 500 in time, with nothing checked or recorded (review of #393,
  // decision 8).
  it.each([
    ["fails", () => Promise.reject(new Error("store down")), "store down"],
    ["hangs", () => new Promise<never>(() => {}), OutOfTimeError],
  ] as const)(
    "throws, for the route's 500, within the budget when the link's read %s",
    async (_name, linkOf, error) => {
      const check = vi.fn(delegatedPassing);
      const deps = delegatedDeps();
      const { settle, store, submit } = setup(landing(), {
        check,
        ...deps,
        upto: { ...deps.upto, payToOwners: { linkOf } },
        budgetMs: BUDGET_MS,
      });
      const started = Date.now();
      await expect(
        settle(delegatedPayload(nonce), delegated(300n), undefined, owner),
      ).rejects.toThrow(error);
      expect(Date.now() - started).toBeLessThan(BUDGET_MS + 500);
      expect(check).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
      expect(await store.get(uptoKey)).toBeUndefined();
    },
  );

  // The owner check runs before the record's lookup (slice 3 decision 2): a stranger gets no
  // stored answer and can't reopen the payment (review of #393, decision 11).
  it("refuses a stranger before the lookup: no stored answer, no reopen", async () => {
    const signAuthEntry = signing();
    signAuthEntry.mockRejectedValueOnce(new Error("OpenBao sealed"));
    const { settle, store, submit } = setup(landing(), {
      check: delegatedPassing,
      ...delegatedDeps(signAuthEntry),
    });
    // The owner's call ends with nothing sent, a record that reopens.
    await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    expect(await store.get(uptoKey)).toMatchObject({ state: "rejected", reopened: 0 });
    const stranger = await settle(delegatedPayload(nonce), delegated(300n), undefined, {
      owner: "operator:stranger",
    });
    expect(stranger.response).toMatchObject({
      success: false,
      errorReason: UPTO_SETTLE_REASONS.notPayToOwner,
      transaction: "",
    });
    expect(stranger.response.errorMessage).not.toMatch(/repeat/);
    expect(await store.get(uptoKey)).toMatchObject({ state: "rejected", reopened: 0 });
    expect(submit).not.toHaveBeenCalled();
  });

  it("refuses a stranger a settled payment's stored answer", async () => {
    const { settle } = setup(landing(), { check: delegatedPassing, ...delegatedDeps() });
    await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    const stranger = await settle(delegatedPayload(nonce), delegated(300n), undefined, {
      owner: "operator:stranger",
    });
    expect(stranger.response).toMatchObject({
      success: false,
      errorReason: UPTO_SETTLE_REASONS.notPayToOwner,
      transaction: "",
    });
  });

  it("refuses a payTo nobody linked, even for a registered key", async () => {
    const { settle, submit } = setup(landing(), { check: delegatedPassing, ...delegatedDeps() });
    const elsewhere = { ...delegated(300n), payTo: Keypair.random().publicKey() };
    const answer = await settle(delegatedPayload(nonce), elsewhere, undefined, owner);
    expect(answer.response).toMatchObject({ errorReason: UPTO_SETTLE_REASONS.notPayToOwner });
    expect(submit).not.toHaveBeenCalled();
  });

  it("refuses an operator's link off testnet, however it got into the table (decision 2)", async () => {
    const pubnet = STELLAR_NETWORKS.pubnet;
    const check = vi.fn(delegatedPassing);
    const { settle, submit } = setup(landing(), {
      check,
      ...delegatedDeps(),
      network: pubnet,
    });
    const answer = await settle(
      { ...delegatedPayload(nonce), accepted: { ...delegated(UPTO_MAX), network: pubnet } },
      { ...delegated(300n), network: pubnet },
      undefined,
      owner,
    );
    expect(answer.response).toMatchObject({
      success: false,
      errorReason: UPTO_SETTLE_REASONS.notPayToOwner,
      errorMessage: expect.stringContaining("counts on testnet only"),
    });
    expect(check).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  it("settles the owner's call: signs the fee account's entry after the claim and beforeSubmit", async () => {
    const signAuthEntry = signing();
    const { settle, store, submit, hooks } = setup(landing(), {
      check: delegatedPassing,
      ...delegatedDeps(signAuthEntry),
    });
    const answer = await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    expect(answer.response).toEqual({
      success: true,
      transaction: HASH,
      network,
      payer: uptoClient,
      amount: "300",
    });
    expect(signAuthEntry).toHaveBeenCalledOnce();
    expect(hooks.beforeSubmit.mock.invocationCallOrder[0]).toBeLessThan(
      signAuthEntry.mock.invocationCallOrder[0]!,
    );
    expect(signAuthEntry.mock.invocationCallOrder[0]).toBeLessThan(
      submit.mock.invocationCallOrder[0]!,
    );
    // The fee account's unsigned entry for exactly this call, bounded by the client's expiry.
    const [unsigned, opts] = signAuthEntry.mock.calls[0]!;
    expect(
      Address.fromScAddress(
        xdr.expectUnionVariant(unsigned.credentials, "sorobanCredentialsAddress").address.address,
      ).toString(),
    ).toBe(feeAccount);
    expect(unsigned.rootInvocation.toXDR("base64")).toBe(
      receiverEntry(uptoProxy, delegatedTerms(), 300n, 1n).rootInvocation.toXDR("base64"),
    );
    expect(opts).toMatchObject({
      expirationLedger: EXPIRATION,
      networkPassphrase: Networks.TESTNET,
    });
    expect(opts.clientEntry.toXDR("base64")).toBe(
      uptoEntry(nonce, delegatedTerms()).toXDR("base64"),
    );
    // The pool gets the client's entry and the signed one, and the same bound.
    const [call, submitted] = submit.mock.calls[0]!;
    expect(call.auth).toHaveLength(2);
    expect(call.auth[0]!.toXDR("base64")).toBe(uptoEntry(nonce, delegatedTerms()).toXDR("base64"));
    expect(
      xdr.expectUnionVariant(call.auth[1]!.credentials, "sorobanCredentialsAddress").address
        .signatureExpirationLedger,
    ).toBe(EXPIRATION);
    expect(submitted).toMatchObject({ maxFeeStroops: 500_000, maxLedger: EXPIRATION });
    // `settle_upto` at the actual amount, not the maximum, and the pool's own simulation judged by
    // its writes at 300 (review of #393, decision 11).
    expect(
      xdr
        .expectUnionVariant(call.func, "hostFunctionTypeInvokeContract")
        .invokeContract.args[5]!.toXDR("base64"),
    ).toBe(nativeToScVal(300n, { type: "i128" }).toXDR("base64"));
    const delegatedSim = (amount: bigint) =>
      ({
        stateChanges: settlementChanges(delegatedTerms(), uptoProxy, amount),
      }) as unknown as rpc.Api.SimulateTransactionSuccessResponse;
    expect(() => submitted!.checkSimulation!(delegatedSim(300n))).not.toThrow();
    expect(() => submitted!.checkSimulation!(delegatedSim(UPTO_MAX))).toThrow();
    expect(hooks.beforeSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ key: uptoKey, amount: 300n, caller: owner }),
    );
    expect(await store.get(uptoKey)).toMatchObject({ state: "success", hashes: [HASH] });
  });

  it("bounds the entry and the transaction by latest + MAX_VALIDITY_LEDGERS when that comes first", async () => {
    const signAuthEntry = signing();
    const latestLedger = vi.fn(async () => CURRENT);
    const { settle, submit } = setup(landing(), {
      check: delegatedPassing,
      latestLedger,
      ...delegatedDeps(signAuthEntry, 5),
    });
    await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    expect(signAuthEntry.mock.calls[0]![1].expirationLedger).toBe(CURRENT + 5);
    expect(submit.mock.calls[0]![1]).toMatchObject({ maxLedger: CURRENT + 5 });
    expect(latestLedger).toHaveBeenCalled();
  });

  it("sends nothing when the fee account can't sign, and the same payment reopens", async () => {
    const signAuthEntry = signing();
    signAuthEntry.mockRejectedValueOnce(new Error("OpenBao sealed"));
    const { settle, store, submit } = setup(landing(), {
      check: delegatedPassing,
      ...delegatedDeps(signAuthEntry),
    });
    const first = await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    expect(first.response).toMatchObject({
      success: false,
      errorReason: SETTLE_REASONS.transactionSigning,
      transaction: "",
    });
    expect(submit).not.toHaveBeenCalled();
    expect(await store.get(uptoKey)).toMatchObject({
      state: "rejected",
      errorReason: SETTLE_REASONS.transactionSigning,
      hashes: [],
    });
    const again = await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    expect(again.response).toMatchObject({ success: true, transaction: HASH });
    expect(signAuthEntry).toHaveBeenCalledTimes(2);
  });

  // A refused shape is a bug of ours or an attack: its own final reason and metric, never the
  // retryable signing failure OpenBao being down gives (review of #393, decision 3).
  it("ends the payment for good when the signer refuses the entry's shape", async () => {
    const signAuthEntry = signing();
    signAuthEntry.mockRejectedValue(new AuthEntryRefusedError("refused to sign the entry: x"));
    const { settle, store, submit, metrics } = setup(landing(), {
      check: delegatedPassing,
      ...delegatedDeps(signAuthEntry),
    });
    const first = await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    expect(first.response).toMatchObject({
      success: false,
      errorReason: UPTO_SETTLE_REASONS.receiverEntryRefused,
      transaction: "",
    });
    expect(first.response.extra?.retryable).toBeUndefined();
    expect(metrics.value("upto_receiver_entry_refused_total")).toBe(1);
    expect(submit).not.toHaveBeenCalled();
    expect(await store.get(uptoKey)).toMatchObject({
      state: "rejected",
      errorReason: UPTO_SETTLE_REASONS.receiverEntryRefused,
    });
    // A repeat gets the same answer: the record doesn't reopen, and nothing is signed again. The
    // store isn't even asked to reopen it: `reopenable` keeps the final reasons out on its own.
    const reopen = vi.spyOn(store, "reopen");
    const again = await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    expect(reopen).not.toHaveBeenCalled();
    expect(again.response).toMatchObject({
      errorReason: UPTO_SETTLE_REASONS.receiverEntryRefused,
    });
    expect(signAuthEntry).toHaveBeenCalledOnce();
    expect(await store.get(uptoKey)).toMatchObject({ reopened: 0 });
  });

  it("sends nothing when fewer than 2 ledgers are left of the bound", async () => {
    const signAuthEntry = signing();
    const { settle, submit } = setup(landing(), {
      check: delegatedPassing,
      latestLedger: async () => EXPIRATION - 1,
      ...delegatedDeps(signAuthEntry),
    });
    const answer = await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    expect(answer.response).toMatchObject({
      success: false,
      errorReason: UPTO_SETTLE_REASONS.ledgerBound,
    });
    expect(signAuthEntry).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });

  // The other side of that limit: exactly 2 ledgers left is enough (review of #393, decision 11).
  it("signs and sends when exactly 2 ledgers are left of the bound", async () => {
    const signAuthEntry = signing();
    const { settle, submit } = setup(landing(), {
      check: delegatedPassing,
      latestLedger: async () => EXPIRATION - 2,
      ...delegatedDeps(signAuthEntry),
    });
    await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    expect(signAuthEntry).toHaveBeenCalledOnce();
    expect(signAuthEntry.mock.calls[0]![1]).toMatchObject({ expirationLedger: EXPIRATION });
    expect(submit).toHaveBeenCalledOnce();
  });

  it("sends nothing when the ledger read before signing fails, and the same payment reopens", async () => {
    const signAuthEntry = signing();
    let failing = true;
    const { settle, store, submit } = setup(landing(), {
      check: delegatedPassing,
      latestLedger: async () => {
        if (failing) throw new Error("socket hang up");
        return CURRENT;
      },
      ...delegatedDeps(signAuthEntry),
    });
    const first = await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    expect(first.response).toMatchObject({
      success: false,
      errorReason: SETTLE_REASONS.rpcUnavailable,
      transaction: "",
    });
    expect(signAuthEntry).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    expect(await store.get(uptoKey)).toMatchObject({
      state: "rejected",
      errorReason: SETTLE_REASONS.rpcUnavailable,
    });
    failing = false;
    const again = await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    expect(again.response).toMatchObject({ success: true, transaction: HASH });
  });

  it("sends nothing once the budget ran out while the fee account signed", async () => {
    const signAuthEntry = signing();
    const sign = signAuthEntry.getMockImplementation()!;
    signAuthEntry.mockImplementationOnce(async (entry, opts) => {
      await new Promise((resolve) => setTimeout(resolve, BUDGET_MS + 200));
      return sign(entry, opts);
    });
    const { settle, store, submit } = setup(landing(), {
      check: delegatedPassing,
      budgetMs: BUDGET_MS,
      ...delegatedDeps(signAuthEntry),
    });
    const answer = await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    expect(answer.response).toMatchObject({ success: false, transaction: "" });
    await vi.waitFor(() => expect(signAuthEntry).toHaveBeenCalledOnce());
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(submit).not.toHaveBeenCalled();
    expect(await store.get(uptoKey)).toMatchObject({ state: "rejected", hashes: [] });
  });

  it("stops the wait for a channel at the shared bound when it comes before the client's expiry", async () => {
    // The settler's clock before the terms' deadline, which now bounds the wait too.
    const before = (Number(uptoTerms().deadline) - 300) * 1000;
    const { settle, submit } = setup(landing(), {
      check: delegatedPassing,
      budgetMs: 600_000,
      ledgerMs: 1_000,
      ...delegatedDeps(signing(), 3),
      now: () => before,
    });
    await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    const { deadline, maxLedger } = submit.mock.calls[0]![1]!;
    expect(maxLedger).toBe(CURRENT + 3);
    // 3 ledgers to the bound at an assumed 1 s each, not the client's 12.
    expect(deadline! - before).toBeGreaterThanOrEqual(3_000);
    expect(deadline! - before).toBeLessThan(4_000);
  });

  it("reopens a payment whose envelope expired unlanded, signing a new entry, keeping the old hash (step 4)", async () => {
    const signAuthEntry = signing();
    let first = true;
    const behaviour: Behaviour = async (opts) => {
      const hash = first ? "ab".repeat(32) : HASH;
      const status = first ? "expired" : "success";
      first = false;
      await opts.onSigned?.(hash, BOUNDS);
      return result(status, hash);
    };
    const { settle, store, submit } = setup(behaviour, {
      check: delegatedPassing,
      ...delegatedDeps(signAuthEntry),
    });
    const missed = await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    expect(missed.response).toMatchObject({
      success: false,
      errorReason: SETTLE_REASONS.expired,
      transaction: "ab".repeat(32),
      extra: { retryable: true, expirationLedger: EXPIRATION },
    });
    expect(missed.response.errorMessage).toMatch(
      /^the transaction expired without landing: repeat the same payment/,
    );
    expect(await store.get(uptoKey)).toMatchObject({ state: "expired" });
    const again = await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    expect(again.response).toMatchObject({ success: true, transaction: HASH, amount: "300" });
    expect(submit).toHaveBeenCalledTimes(2);
    expect(signAuthEntry).toHaveBeenCalledTimes(2);
    expect(await store.get(uptoKey)).toMatchObject({
      state: "success",
      hashes: ["ab".repeat(32), HASH],
      reopened: 1,
    });
  });

  it("reopens after txBadSeq and a rebuild that failed to sign, and the repeat settles (review of #393)", async () => {
    // The first envelope was sent and refused with `txBadSeq`; the rebuild's signing failed (OpenBao
    // sealed), so the pool throws with that envelope as the last, `sent: "yes"`, attempt.
    let first = true;
    const behaviour: Behaviour = async (opts) => {
      if (!first) return landing()(opts);
      first = false;
      await opts.onSigned?.("ab".repeat(32), BOUNDS);
      throw Object.assign(new SigningError("transaction", "OpenBao is sealed"), {
        attempts: [{ hash: "ab".repeat(32), sent: "yes" }],
      });
    };
    const { settle, store, submit } = setup(behaviour, {
      check: delegatedPassing,
      ...delegatedDeps(),
    });
    const failed = await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    expect(failed.response).toMatchObject({
      success: false,
      errorReason: SETTLE_REASONS.transactionSigning,
      extra: { retryable: true },
    });
    expect((await store.attempts(uptoKey)).map((a) => [a.state, a.errorCode])).toEqual([
      ["dead", "txBadSeq"],
    ]);
    // The same payment, repeated as advised, reopens and settles with a new envelope.
    const again = await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    expect(again.response).toMatchObject({ success: true, transaction: HASH, amount: "300" });
    expect(submit).toHaveBeenCalledTimes(2);
    expect(await store.get(uptoKey)).toMatchObject({
      state: "success",
      hashes: ["ab".repeat(32), HASH],
      reopened: 1,
    });
  });

  it("ends a reopened claim left unsigned at its budget, not answering pending with its old dead hash (review of #393)", async () => {
    const { settle, store } = setup(landing("expired", "ab".repeat(32)), {
      check: delegatedPassing,
      ...delegatedDeps(),
    });
    await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    // Another call reopened it 300 ms before its budget ends and hasn't signed yet: `claimed`,
    // keeping the dead hash of the envelope that expired.
    const expired = (await store.get(uptoKey))!;
    const reopenedAt = uptoDeps.now() - 5_000 + 300;
    await store.reopen(uptoKey, expired.fingerprint, [], reopenedAt, true);
    expect(await store.get(uptoKey)).toMatchObject({ state: "claimed", hashes: ["ab".repeat(32)] });
    const started = Date.now();
    const repeat = await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    // The repeat waits for that call's budget only, not `settleTimeoutMs` (2 s) as if the dead
    // hash were in flight, then ends the claim as one with no hash: a timeout the same payment
    // reopens from, never `settlement_pending` on a hash that can't land.
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(repeat.response).toMatchObject({
      success: false,
      errorReason: SETTLE_REASONS.timeout,
      errorMessage: expect.stringMatching(/^the earlier transaction can't land/),
      extra: { retryable: true },
    });
    expect(await store.get(uptoKey)).toMatchObject({
      state: "rejected",
      errorReason: SETTLE_REASONS.timeout,
    });
  });

  it("counts a reopened claim that ran out of budget unsigned as signed=false (review of #393)", async () => {
    const { settle, hooks, metrics } = setup(landing("expired", "ab".repeat(32)), {
      check: delegatedPassing,
      ...delegatedDeps(),
      budgetMs: BUDGET_MS,
    });
    await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    // The repeat reopens it, and its spend hook holds past the budget: nothing new is signed.
    hooks.beforeSubmit.mockImplementation(() => new Promise(() => {}));
    const repeat = await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    expect(repeat.response).toMatchObject({ errorReason: SETTLE_REASONS.timeout });
    expect(metrics.value("settlement_budget_exhausted_total", { signed: "false" })).toBe(1);
    expect(metrics.value("settlement_budget_exhausted_total", { signed: "true" })).toBe(0);
  });

  it("doesn't reopen an expired payment once the checks read its nonce as used", async () => {
    let used = false;
    const check: Check = async (p, r, trace, phase) =>
      used
        ? {
            response: {
              isValid: false,
              invalidReason: UPTO_REASONS.nonceUsed,
              payer: uptoClient,
            },
          }
        : delegatedPassing(p, r, trace, phase);
    const { settle, store, submit } = setup(landing("expired", "ab".repeat(32)), {
      check,
      ...delegatedDeps(),
    });
    await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    used = true;
    const again = await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
    expect(again.response).toMatchObject({ success: false, errorReason: UPTO_REASONS.nonceUsed });
    expect(submit).toHaveBeenCalledOnce();
    expect(await store.get(uptoKey)).toMatchObject({ state: "expired", reopened: 0 });
  });

  // The nonce read is what keeps a reopen from settling twice: a read that fails or hangs never
  // reopens, and the payment stays as it was until a read answers (review of #393, decision 2).
  it.each([
    [
      "fails",
      async () => {
        throw new RpcUnavailableError("every RPC endpoint failed");
      },
      SETTLE_REASONS.rpcUnavailable,
    ],
    ["hangs", () => new Promise<never>(() => {}), SETTLE_REASONS.timeout],
  ] as const)(
    "doesn't reopen an expired payment while the checks' nonce read %s, and does once it answers",
    async (_name, nonceRead, reason) => {
      let reading = true;
      let expiredOnce = false;
      // The checks before the reopen read the nonce: the first settlement's run reads none.
      const check: Check = async (p, r, trace, phase) =>
        reading && phase === "settle" && expiredOnce
          ? nonceRead()
          : delegatedPassing(p, r, trace, phase);
      const behaviour: Behaviour = async (opts) => {
        const hash = expiredOnce ? HASH : "ab".repeat(32);
        const status = expiredOnce ? "success" : "expired";
        expiredOnce = true;
        await opts.onSigned?.(hash, BOUNDS);
        return result(status, hash);
      };
      const { settle, store, submit } = setup(behaviour, {
        check,
        budgetMs: BUDGET_MS,
        ...delegatedDeps(),
      });
      await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
      const blind = await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
      expect(blind.response).toMatchObject({ success: false, errorReason: reason });
      expect(submit).toHaveBeenCalledOnce();
      expect(await store.get(uptoKey)).toMatchObject({ state: "expired", reopened: 0 });
      reading = false;
      const again = await settle(delegatedPayload(nonce), delegated(300n), undefined, owner);
      expect(again.response).toMatchObject({ success: true, transaction: HASH, amount: "300" });
      expect(await store.get(uptoKey)).toMatchObject({ state: "success", reopened: 1 });
    },
  );

  it("records the owner's zero as settled, signing and sending nothing", async () => {
    const signAuthEntry = signing();
    const { settle, submit } = setup(landing(), {
      check: delegatedPassing,
      ...delegatedDeps(signAuthEntry),
    });
    const answer = await settle(delegatedPayload(nonce), delegated(0n), undefined, owner);
    expect(answer.response).toMatchObject({ success: true, transaction: "", amount: "0" });
    expect(signAuthEntry).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
  });
});

describe("createSettler, upto (0015 slice 3)", () => {
  let uptoKey: SettlementKey;
  beforeEach(() => {
    uptoKey = `${network}:upto:${uptoClient}:${nonce}`;
  });

  it("settles a self-managed payment through the pool at the actual amount, under upto's ceiling", async () => {
    const check = vi.fn(uptoPassing);
    const { settle, store, submit, hooks } = setup(landing(), { check, ...uptoDeps });
    const answer = await settle(uptoPayload(nonce, 300n), uptoRequirements(300n));
    expect(answer.response).toEqual({
      success: true,
      transaction: HASH,
      network,
      payer: uptoClient,
      amount: "300",
    });
    expect(check.mock.calls[0]![3]).toBe("settle");
    // The client's entry and the seller's, unchanged, on settle_upto with the actual amount.
    const [call, opts] = submit.mock.calls[0]!;
    expect(call.auth.map((a) => a.toXDR("base64"))).toEqual([
      uptoEntry(nonce).toXDR("base64"),
      sellerEntry(300n).toXDR("base64"),
    ]);
    const invoked = xdr.expectUnionVariant(
      call.func,
      "hostFunctionTypeInvokeContract",
    ).invokeContract;
    expect(Address.fromScAddress(invoked.contractAddress).toString()).toBe(uptoProxy);
    expect(invoked.functionName.toString()).toBe("settle_upto");
    expect(invoked.args.map((a) => a.toXDR("base64"))).toEqual(
      settleArgs(uptoTerms(), 300n).map((a) => a.toXDR("base64")),
    );
    expect(opts).toMatchObject({ maxFeeStroops: 500_000, maxLedger: EXPIRATION });
    // The pool's own simulation is judged by upto's writes at the actual amount, not the
    // maximum's, nor exact's transfer event.
    expect(() => opts!.checkSimulation!(uptoSim(300n))).not.toThrow();
    expect(() => opts!.checkSimulation!(uptoSim(UPTO_MAX))).toThrow("allowance keeps");
    expect(() => opts!.checkSimulation!(sim(transferEvent()))).toThrow("no state changes");
    expect(hooks.beforeSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ key: uptoKey, amount: 300n, maxFeeStroops: 500_000n }),
    );
    expect(await store.get(uptoKey)).toMatchObject({ state: "success", hashes: [HASH] });
  });

  it("bounds the pool by the seller's entry when it expires before the client's", async () => {
    const { settle, submit } = setup(landing(), {
      check: uptoPassingUntil(EXPIRATION - 5),
      ...uptoDeps,
    });
    await settle(uptoPayload(nonce, 300n), uptoRequirements(300n));
    expect(submit.mock.calls[0]![1]).toMatchObject({ maxLedger: EXPIRATION - 5 });
  });

  it("bounds the envelope and the channel wait by the proxy's deadline (review of #391)", async () => {
    // Past the deadline settle_upto fails on chain with Expired, the fee paid: the envelope ends
    // there, and a call still waiting for a channel then stops.
    const deadlineMs = Number(uptoTerms().deadline) * 1000;
    const { settle, submit } = setup(landing(), {
      check: uptoPassing,
      ...uptoDeps,
      now: () => deadlineMs - 1_000,
    });
    await settle(uptoPayload(nonce, 300n), uptoRequirements(300n));
    expect(submit.mock.calls[0]![1]).toMatchObject({
      maxLedger: EXPIRATION,
      maxTime: Number(uptoTerms().deadline),
      deadline: deadlineMs,
    });
  });

  it("reopens a self-managed payment whose envelope expired unlanded (step 4)", async () => {
    let first = true;
    const behaviour: Behaviour = async (opts) => {
      const hash = first ? "cd".repeat(32) : HASH;
      const status = first ? "expired" : "success";
      first = false;
      await opts.onSigned?.(hash, BOUNDS);
      return result(status, hash);
    };
    const { settle, store } = setup(behaviour, { check: uptoPassing, ...uptoDeps });
    await settle(uptoPayload(nonce, 300n), uptoRequirements(300n));
    const again = await settle(uptoPayload(nonce, 300n), uptoRequirements(300n));
    expect(again.response).toMatchObject({ success: true, transaction: HASH });
    expect(await store.get(uptoKey)).toMatchObject({ hashes: ["cd".repeat(32), HASH] });
  });

  it("answers a repeat with another amount upto's nonce_used, once one has settled", async () => {
    const { settle, submit } = setup(landing(), { check: uptoPassing, ...uptoDeps });
    await settle(uptoPayload(nonce, 300n), uptoRequirements(300n));
    const again = await settle(uptoPayload(nonce, 1000n), uptoRequirements(1000n));
    // No advice: neither a repeat nor a new payment settles another amount of this one.
    expect(again.response).toEqual({
      success: false,
      errorReason: UPTO_SETTLE_REASONS.nonceUsed,
      errorMessage: "this payer's nonce was already used for a different payment",
      payer: uptoClient,
      transaction: HASH,
      network,
    });
    expect(submit).toHaveBeenCalledOnce();
  });

  it("answers the same payment with a re-signed seller entry as a repeat (decision 10)", async () => {
    const { settle, submit } = setup(landing(), { check: uptoPassing, ...uptoDeps });
    await settle(uptoPayload(nonce, 300n), uptoRequirements(300n));
    const again = await settle(uptoPayload(nonce, 300n, "8"), uptoRequirements(300n));
    expect(again.response).toMatchObject({
      success: false,
      errorReason: SETTLE_REASONS.alreadySettled,
      transaction: HASH,
    });
    expect(submit).toHaveBeenCalledOnce();
  });

  it("records a zero amount as settled and sends nothing, with no beforeSubmit", async () => {
    const { settle, store, submit, hooks } = setup(landing(), { check: uptoPassing, ...uptoDeps });
    const answer = await settle(uptoPayload(nonce, 0n), uptoRequirements(0n));
    expect(answer.response).toEqual({
      success: true,
      transaction: "",
      network,
      payer: uptoClient,
      amount: "0",
    });
    expect(submit).not.toHaveBeenCalled();
    expect(hooks.beforeSubmit).not.toHaveBeenCalled();
    expect(await store.get(uptoKey)).toMatchObject({ state: "success", hashes: [] });
    // The same entry at a higher amount is refused here: the record is what stops it.
    const higher = await settle(uptoPayload(nonce, 1000n), uptoRequirements(1000n));
    expect(higher.response).toMatchObject({
      success: false,
      errorReason: UPTO_SETTLE_REASONS.nonceUsed,
    });
    // The same zero again gets the success once only (AD-6).
    const repeat = await settle(uptoPayload(nonce, 0n), uptoRequirements(0n));
    expect(repeat.response).toMatchObject({
      success: false,
      errorReason: SETTLE_REASONS.alreadySettled,
    });
    expect(submit).not.toHaveBeenCalled();
  });

  it("writes no row for a refusal, so the seller's corrected call settles (decision 7)", async () => {
    let wrong = true;
    const check: Check = async (p, r, trace, phase) =>
      wrong
        ? {
            response: {
              isValid: false,
              invalidReason: UPTO_REASONS.settlementExceedsAmount,
              invalidMessage: "the actual amount 1001 is above the signed maximum 1000",
              payer: uptoClient,
            },
          }
        : uptoPassing(p, r, trace, phase);
    const { settle, store, submit } = setup(landing(), { check, ...uptoDeps });
    const refusedAnswer = await settle(uptoPayload(nonce, 1001n), uptoRequirements(1001n));
    expect(refusedAnswer.response).toEqual({
      success: false,
      errorReason: UPTO_REASONS.settlementExceedsAmount,
      errorMessage: "the actual amount 1001 is above the signed maximum 1000",
      payer: uptoClient,
      transaction: "",
      network,
    });
    expect(await store.get(uptoKey)).toBeUndefined();
    wrong = false;
    const fixed = await settle(uptoPayload(nonce, 1000n), uptoRequirements(1000n));
    expect(fixed.response).toMatchObject({ success: true, amount: "1000" });
    expect(submit).toHaveBeenCalledOnce();
  });

  it("runs the checks again before a reopen, as for exact", async () => {
    const check = vi.fn(uptoPassing);
    let first = true;
    const behaviour: Behaviour = async (opts) => {
      if (first) {
        first = false;
        throw Object.assign(new NoChannelsError("x"), { attempts: [] });
      }
      return landing()(opts);
    };
    const { settle, store } = setup(behaviour, { check, ...uptoDeps });
    const unsent = await settle(uptoPayload(nonce, 300n), uptoRequirements(300n));
    expect(unsent.response).toMatchObject({ errorReason: SETTLE_REASONS.noChannels });
    expect(await store.get(uptoKey)).toMatchObject({ state: "rejected", hashes: [] });
    const reopened = await settle(uptoPayload(nonce, 300n), uptoRequirements(300n));
    expect(reopened.response).toMatchObject({ success: true, amount: "300" });
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("answers a zero amount whose record can't be written recordWrite, and the repeat settles", async () => {
    let clock = 1_000_000;
    const { settle, store, hooks } = setup(landing(), {
      check: uptoPassing,
      ...uptoDeps,
      budgetMs: BUDGET_MS,
      now: () => clock,
    });
    const write = vi.spyOn(store, "transition").mockRejectedValue(new Error("store down"));
    const failed = await settle(uptoPayload(nonce, 0n), uptoRequirements(0n));
    expect(failed.response).toMatchObject({
      success: false,
      errorReason: SETTLE_REASONS.recordWrite,
      extra: { retryable: true },
    });
    // Nothing was sent and the claim has no hash: the same payment reopens (review of #391).
    expect(failed.response.errorMessage).toMatch(/^nothing was sent: repeat the same payment/);
    expect(hooks.onSuccess).not.toHaveBeenCalled();
    // No success without the record: the claim stays, with no hash.
    expect(await store.get(uptoKey)).toMatchObject({ state: "claimed", hashes: [] });
    write.mockRestore();
    // Past the first call's budget a repeat ends the claim, and the next one reopens it.
    clock += 10 * BUDGET_MS;
    const ended = await settle(uptoPayload(nonce, 0n), uptoRequirements(0n));
    expect(ended.response).toMatchObject({ success: false, errorReason: SETTLE_REASONS.timeout });
    const settled = await settle(uptoPayload(nonce, 0n), uptoRequirements(0n));
    expect(settled.response).toEqual({
      success: true,
      transaction: "",
      network,
      payer: uptoClient,
      amount: "0",
    });
  });

  it.each([
    [
      "the pool's check of its simulation",
      new SimulationCheckError("x"),
      UPTO_SETTLE_REASONS.balanceChanges,
    ],
    ["the pool's fee ceiling", new FeeLimitError("x"), UPTO_SETTLE_REASONS.fee],
  ])("names a refusal by %s with upto's code, closing the record", async (_, error, reason) => {
    const { settle, store } = setup(
      async () => {
        throw Object.assign(error, { attempts: [] });
      },
      { check: uptoPassing, ...uptoDeps },
    );
    const answer = await settle(uptoPayload(nonce, 300n), uptoRequirements(300n));
    expect(answer.response).toMatchObject({ success: false, errorReason: reason });
    expect(await store.get(uptoKey)).toMatchObject({
      state: "rejected",
      errorReason: reason,
      hashes: [],
    });
  });

  it.each([
    [
      "past the proxy's deadline",
      60,
      /^the payment's deadline 1700000300 has passed: sign a new payment/,
    ],
    [
      "too close to the deadline to settle by",
      -5,
      /^nothing was sent, and the payment's deadline 1700000300 is too close to settle by here/,
    ],
  ])("doesn't advise a repeat %s (second review of #391)", async (_, afterDeadline, message) => {
    const { settle } = setup(
      async () => {
        throw Object.assign(new NoChannelsError("x"), { attempts: [] });
      },
      {
        check: uptoPassing,
        ...uptoDeps,
        now: () => (Number(uptoTerms().deadline) + afterDeadline) * 1000,
      },
    );
    const answer = await settle(uptoPayload(nonce, 300n), uptoRequirements(300n));
    expect(answer.response).toMatchObject({
      success: false,
      errorReason: SETTLE_REASONS.noChannels,
      extra: { retryable: false, expirationLedger: EXPIRATION },
    });
    expect(answer.response.errorMessage).toMatch(message);
  });

  it.each([SETTLE_REASONS.spendLimitPayer, SETTLE_REASONS.breakerOpenPayer])(
    "reopens a payment %s refused after the claim, unlike exact (second review of #391)",
    async (reason) => {
      // The seller has served by now: a budget or a breaker that frees up must not leave it
      // unpaid while the client's entry is still valid.
      const { settle, store, hooks, submit } = setup(landing(), {
        check: uptoPassing,
        ...uptoDeps,
      });
      hooks.beforeSubmit.mockResolvedValueOnce({ allow: false, errorReason: reason });
      const first = await settle(uptoPayload(nonce, 300n), uptoRequirements(300n));
      expect(first.response).toMatchObject({
        errorReason: reason,
        extra: { retryable: true, expirationLedger: EXPIRATION },
      });
      expect(first.response.errorMessage).toMatch(/^nothing was sent: repeat the same payment/);
      expect(await store.get(uptoKey)).toMatchObject({ state: "rejected", reopened: 0 });
      const second = await settle(uptoPayload(nonce, 300n), uptoRequirements(300n));
      expect(second.response).toMatchObject({ success: true, amount: "300" });
      expect(await store.get(uptoKey)).toMatchObject({ state: "success", reopened: 1 });
      expect(submit).toHaveBeenCalledOnce();
    },
  );

  it("reopens a payment whose pool simulation failed once the client's balance is back (second review of #391)", async () => {
    // Another payment drained the client's balance while this one waited, then the client
    // topped up: the repeat simulates again and settles.
    let first = true;
    const behaviour: Behaviour = async (opts) => {
      if (first) {
        first = false;
        throw Object.assign(new SimulationError("HostError: Error(Contract, #10)"), {
          attempts: [],
        });
      }
      return landing()(opts);
    };
    const { settle, store } = setup(behaviour, { check: uptoPassing, ...uptoDeps });
    const failed = await settle(uptoPayload(nonce, 300n), uptoRequirements(300n));
    expect(failed.response).toMatchObject({
      errorReason: UPTO_SETTLE_REASONS.simulation,
      extra: { retryable: true },
    });
    expect(await store.get(uptoKey)).toMatchObject({ state: "rejected", hashes: [] });
    const settled = await settle(uptoPayload(nonce, 300n), uptoRequirements(300n));
    expect(settled.response).toMatchObject({ success: true, amount: "300" });
  });

  it("never reopens an upto payment whose nonce another transaction used (second review of #391)", async () => {
    // Nothing can settle it: the answer gives no advice to repeat (0141).
    const nonceUsed = vi.fn(async () => true);
    const { settle, submit } = setup(
      async () => {
        throw Object.assign(new SimulationError("HostError: Error(Auth, ExistingValue)"), {
          attempts: [],
        });
      },
      { check: uptoPassing, ...uptoDeps, nonceUsed },
    );
    const used = await settle(uptoPayload(nonce, 300n), uptoRequirements(300n));
    expect(used.response).toEqual({
      success: false,
      errorReason: NONCE_CONSUMED_SETTLE_REASON,
      payer: uptoClient,
      network,
      transaction: "",
    });
    expect((await settle(uptoPayload(nonce, 300n), uptoRequirements(300n))).response).toMatchObject(
      { errorReason: NONCE_CONSUMED_SETTLE_REASON },
    );
    expect(submit).toHaveBeenCalledOnce();
  });

  // The envelope's bound may have been the seller's own expiry, so the advice asks for a new entry,
  // not the same one, which would be refused again (review of #393, point 12).
  it("advises a new seller entry after an envelope that expired unlanded, and the re-signed payment settles", async () => {
    let first = true;
    const behaviour: Behaviour = async (opts) => {
      const hash = first ? "ab".repeat(32) : HASH;
      const status = first ? "expired" : "success";
      first = false;
      await opts.onSigned?.(hash, BOUNDS);
      return result(status, hash);
    };
    const { settle, store } = setup(behaviour, { check: uptoPassing, ...uptoDeps });
    const missed = await settle(uptoPayload(nonce, 300n), uptoRequirements(300n));
    expect(missed.response).toMatchObject({
      success: false,
      errorReason: SETTLE_REASONS.expired,
      extra: { retryable: true, expirationLedger: EXPIRATION },
    });
    expect(missed.response.errorMessage).toMatch(
      /^the transaction expired without landing: sign the receiver authorization again with a later expiry and repeat the payment/,
    );
    const resigned = await settle(uptoPayload(nonce, 300n, "8"), uptoRequirements(300n));
    expect(resigned.response).toMatchObject({ success: true, transaction: HASH, amount: "300" });
    expect(await store.get(uptoKey)).toMatchObject({ state: "success", reopened: 1 });
  });

  it("reopens a bound that came too close once the seller signs its entry again (decision 10)", async () => {
    let first = true;
    const behaviour: Behaviour = async (opts) => {
      if (first) {
        first = false;
        throw Object.assign(new LedgerBoundError("x"), { attempts: [] });
      }
      return landing()(opts);
    };
    const { settle, store, submit } = setup(behaviour, { check: uptoPassing, ...uptoDeps });
    const late = await settle(uptoPayload(nonce, 300n), uptoRequirements(300n));
    expect(late.response).toMatchObject({
      success: false,
      errorReason: UPTO_SETTLE_REASONS.ledgerBound,
      extra: { retryable: true, expirationLedger: EXPIRATION },
    });
    // The same seller entry would be refused again (review of #391).
    expect(late.response.errorMessage).toMatch(
      /^nothing was sent: sign the receiver authorization again with a later expiry and repeat the payment/,
    );
    expect(await store.get(uptoKey)).toMatchObject({ state: "rejected", hashes: [] });
    // The seller's new entry, under a new nonce: the same payment, so it reopens.
    const resigned = await settle(uptoPayload(nonce, 300n, "8"), uptoRequirements(300n));
    expect(resigned.response).toMatchObject({ success: true, amount: "300" });
    expect(submit.mock.calls[1]![0].auth[1]!.toXDR("base64")).toBe(
      sellerEntry(300n, uptoTerms(), "8").toXDR("base64"),
    );
  });
});

describe("reasonFor", () => {
  it("names a payer whose auth was never used, behind the pool's wrapper", () => {
    const error = new SimulationCheckError("x", { cause: new PayerNotAuthorizedError("y") });
    expect(reasonFor(error)).toBe(SETTLE_REASONS.payerNotAuthorized);
  });

  it("keeps a plain check failure as a balance change", () => {
    expect(reasonFor(new SimulationCheckError("x"))).toBe(SETTLE_REASONS.balanceChanges);
  });
});

describe("reopenedLabels (0027)", () => {
  it("carries the reason the record closed with", () => {
    expect(reopenedLabels(SETTLE_REASONS.noChannelInTime)).toEqual({
      reason: SETTLE_REASONS.noChannelInTime,
    });
  });

  it("leaves reason out when it is empty", () => {
    expect(reopenedLabels("")).toEqual({});
    expect(reopenedLabels(undefined)).toEqual({});
  });
});

describe("createSettler", () => {
  it("hands beforeSubmit the request's caller (0105)", async () => {
    const { settle, hooks } = setup();
    await settle(payload(), requirements, undefined, { owner: "operator:acme" });
    expect(hooks.beforeSubmit).toHaveBeenCalledTimes(1);
    expect(hooks.beforeSubmit.mock.calls[0]![0].caller).toEqual({ owner: "operator:acme" });
  });

  it("hands beforeSubmit no caller for a request without one (0105)", async () => {
    const { settle, hooks } = setup();
    await settle(payload(), requirements);
    expect(hooks.beforeSubmit).toHaveBeenCalledTimes(1);
    expect(hooks.beforeSubmit.mock.calls[0]![0]).not.toHaveProperty("caller");
  });

  it("claims, runs beforeSubmit, submits the client's call bounded by its auth, and answers success", async () => {
    const { settle, store, submit, hooks, order } = setup();
    const p = payload();
    const settled = await settle(p, requirements);

    expect(settled.response).toEqual({ success: true, transaction: HASH, network, payer });
    expect(order).toEqual(["beforeSubmit", "submit"]);
    expect(hooks.beforeSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ key, payer, payTo, asset, amount: 1000n, maxFeeStroops: 250_000n }),
    );
    // The hook's deadline is the settle budget's end: 5 s after the call started.
    const context = hooks.beforeSubmit.mock.calls[0]![0];
    expect(context.deadline - context.now).toBeGreaterThan(0);
    expect(context.deadline - context.now).toBeLessThanOrEqual(5_000);

    const [call, opts] = submit.mock.calls[0]!;
    const op = transaction().operations[0] as Operation.InvokeHostFunction;
    expect(call.func.toXDR("base64")).toBe(op.func.toXDR("base64"));
    expect(call.auth.map((entry) => entry.toXDR("base64"))).toEqual(
      op.auth!.map((entry) => entry.toXDR("base64")),
    );
    expect(opts?.maxLedger).toBe(EXPIRATION);
    expect(opts?.deadline).toBeGreaterThan(Date.now());
    // The balance-change check is built from the requirements, not from `accepted`.
    expect(() => opts?.checkSimulation?.(sim(transferEvent()))).not.toThrow();
    expect(() => opts?.checkSimulation?.(sim())).toThrow();
    expect(() => opts?.checkSimulation?.(sim(transferEvent(payer, p.accepted.payTo)))).toThrow();

    const record = await store.get(key);
    expect(record).toMatchObject({ state: "success", hashes: [HASH], ledger: CURRENT + 1 });
    expect(settled.record).toEqual(record);
    expect(hooks.onFinal).toHaveBeenCalledTimes(1);
    // `onSuccess` waits for the route to send the response.
    expect(hooks.onSuccess).not.toHaveBeenCalled();
    settled.afterResponse!();
    expect(hooks.onSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ key, state: "success", hashes: [HASH] }),
      "settle",
    );
  });

  it("answers and stores the hash that landed when someone else's fee bump carried ours (0087)", async () => {
    const THEIRS = "d".repeat(64);
    const { settle, store, lines, metrics } = setup(async (opts) => {
      await opts.onSigned?.(HASH, BOUNDS, "e".repeat(64));
      return {
        ...result("success", THEIRS),
        feeCharged: 0n,
        rewrap: { of: HASH, feeSource: "GRIVAL" },
        attempts: [{ hash: HASH, sent: "yes" }],
      };
    });
    const settled = await settle(payload(), requirements);
    expect(settled.response).toEqual({ success: true, transaction: THEIRS, network, payer });
    expect(await store.get(key)).toMatchObject({
      state: "success",
      feeCharged: 0n,
      hashes: [HASH, THEIRS],
    });
    expect((await store.attempts(key)).map((a) => [a.hash, a.state, a.innerHash])).toEqual([
      [HASH, "dead", "e".repeat(64)],
      [THEIRS, "landed", "e".repeat(64)],
    ]);
    expect(lines.filter((line) => line.includes('"settlement_rewrapped"'))).toHaveLength(1);
    expect(metrics.value("settlement_rewrapped_total", { state: "success" })).toBe(1);
    // A repeat answers with it too.
    const repeat = await settle(payload(), requirements);
    expect(repeat.response).toMatchObject({ transaction: THEIRS });
  });

  it("records a rewrap that landed and failed as failed under their hash, logged once (0087)", async () => {
    const THEIRS = "d".repeat(64);
    const { settle, store, lines, metrics } = setup(async (opts) => {
      await opts.onSigned?.(HASH, BOUNDS, "e".repeat(64));
      return {
        ...result("failed", THEIRS),
        feeCharged: 0n,
        rewrap: { of: HASH, feeSource: "GRIVAL" },
        attempts: [{ hash: HASH, sent: "yes" }],
      };
    });
    await settle(payload(), requirements);
    expect(await store.get(key)).toMatchObject({
      state: "failed",
      feeCharged: 0n,
      hashes: [HASH, THEIRS],
    });
    expect(lines.filter((line) => line.includes('"settlement_rewrapped"'))).toHaveLength(1);
    expect(metrics.value("settlement_rewrapped_total", { state: "failed" })).toBe(1);
  });

  it("doesn't log a rewrap whose record another writer finished first (0087)", async () => {
    const THEIRS = "d".repeat(64);
    const { settle, store, lines } = setup(async (opts) => {
      await opts.onSigned?.(HASH, BOUNDS, "e".repeat(64));
      // A sweep finished it meanwhile, and logged it then.
      await store.transition(key, "signed", {
        state: "success",
        feeCharged: 0n,
        updatedAt: Date.now(),
        attempts: [
          { hash: HASH, state: "dead" },
          { hash: THEIRS, state: "landed", rewrapOf: HASH },
        ],
      });
      return {
        ...result("success", THEIRS),
        feeCharged: 0n,
        rewrap: { of: HASH, feeSource: "GRIVAL" },
        attempts: [{ hash: HASH, sent: "yes" }],
      };
    });
    await settle(payload(), requirements);
    expect((await store.get(key))?.state).toBe("success");
    expect(lines.some((line) => line.includes('"settlement_rewrapped"'))).toBe(false);
  });

  it("submits once for concurrent calls with one settlement key, and answers success once, to whichever marks it", async () => {
    // A repeat may mark the success before the submitting call does (see `respond`).
    const { settle, submit, hooks, metrics } = setup(async (opts) => {
      await delay(20);
      return landing()(opts);
    });
    const p = payload();
    const answers = await Promise.all(Array.from({ length: 5 }, () => settle(p, requirements)));

    expect(submit).toHaveBeenCalledTimes(1);
    const successes = answers.filter(({ response }) => response.success);
    expect(successes).toHaveLength(1);
    expect(successes[0]!.record?.state).toBe("success");
    for (const answer of answers.filter(({ response }) => !response.success)) {
      expect(answer.response).toEqual(alreadySettled);
      expect(answer.record).toBeUndefined();
    }
    // The four repeats, whichever call marked the success.
    expect(answers.filter((answer) => answer.replay)).toHaveLength(4);
    expect(answers.filter((answer) => answer.afterResponse)).toHaveLength(1);
    expect(hooks.onFinal).toHaveBeenCalledTimes(1);
    expect(metrics.value("settlement_already_settled_total")).toBe(4);
  });

  it("answers a repeat after the success with already_settled and the hash, without submitting", async () => {
    const { settle, submit } = setup();
    const first = await settle(payload(), requirements);
    expect(first.response.success).toBe(true);
    const repeat = await settle(payload(), requirements);
    expect(repeat.response).toEqual(alreadySettled);
    expect(repeat.record).toBeUndefined();
    expect(repeat.afterResponse).toBeUndefined();
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("keeps the success for the client's retry when the call that settled lost its client", async () => {
    const { settle } = setup(async (opts) => {
      await delay(20);
      return landing()(opts);
    });
    const gone = new AbortController();
    const first = settle(payload(), requirements, gone.signal);
    gone.abort();
    expect((await first).response.success).toBe(true);
    expect((await settle(payload(), requirements)).response).toMatchObject({ success: true });
    expect((await settle(payload(), requirements)).response).toEqual(alreadySettled);
  });

  it("answers a known settlement from its record without rerunning the checks, which fail once it landed", async () => {
    // On chain, a landed payment's nonce is used, so upstream's simulation of it fails.
    let landed = false;
    const check = vi.fn<Check>(async (p, r) =>
      landed
        ? {
            response: {
              isValid: false,
              invalidReason: "invalid_exact_stellar_payload_simulation_failed",
            },
          }
        : passing(p, r),
    );
    const { settle } = setup(landing(), { check });
    await settle(payload(), requirements);
    landed = true;

    expect((await settle(payload(), requirements)).response).toEqual(alreadySettled);
    const other = { ...requirements, extra: { merchant: "another" } };
    expect((await settle({ ...payload(), accepted: other }, other)).response).toMatchObject({
      errorReason: SETTLE_REASONS.nonceUsed,
    });
    expect(check).toHaveBeenCalledTimes(1);
  });

  it("waits within the settle timeout for a pending record, then answers its outcome", async () => {
    let land!: () => void;
    const landed = new Promise<void>((resolve) => (land = resolve));
    const { settle, store, submit } = setup(async (opts) => {
      await opts.onSigned?.(HASH, BOUNDS);
      await landed;
      return result();
    });
    const first = settle(payload(), requirements);
    await vi.waitFor(async () => expect((await store.get(key))?.state).toBe("signed"));
    const reads = vi.spyOn(store, "get");
    const repeat = settle(payload(), requirements);
    // The repeat polls the signed record, then the transaction lands.
    await vi.waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(1));
    land();
    const answers = [(await repeat).response, (await first).response];
    expect(answers.filter((response) => response.success)).toHaveLength(1);
    expect(answers).toContainEqual(alreadySettled);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("gives the success to the retry after a settlement_pending answer: pending doesn't use it up", async () => {
    let land!: () => void;
    const lands = new Promise<void>((resolve) => (land = resolve));
    const { settle, store } = setup(
      async (opts) => {
        await opts.onSigned?.(HASH, BOUNDS);
        await lands;
        return result();
      },
      { budgetMs: BUDGET_MS, settleTimeoutMs: BUDGET_MS },
    );
    const first = await settle(payload(), requirements);
    expect(first.response).toMatchObject({ errorReason: SETTLE_REASONS.pending });
    land();
    await settle.drain();
    expect((await store.get(key))?.state).toBe("success");
    // Only the first call runs out of budget: the retries read what it stored.
    const patient = setup();
    const retry = await patient.settle(payload(), requirements);
    expect(retry.response).toEqual({ success: true, transaction: HASH, network, payer });
    expect(retry.record?.state).toBe("success");
    expect((await patient.settle(payload(), requirements)).response).toEqual(alreadySettled);
  });

  it("shares one store read per poll among the repeats of a key, and stops a repeat whose client left", async () => {
    let land!: (landed: SubmitResult) => void;
    const { settle, store } = setup(
      async (opts) => {
        await opts.onSigned?.(HASH, BOUNDS);
        return new Promise<SubmitResult>((resolve) => (land = resolve));
      },
      { settleTimeoutMs: 100, budgetMs: 10_000, pollMs: 10 },
    );
    const first = settle(payload(), requirements);
    await vi.waitFor(async () => expect((await store.get(key))?.state).toBe("signed"));
    const get = vi.spyOn(store, "get");
    const repeats = Array.from({ length: 50 }, () => settle(payload(), requirements));
    await Promise.all(repeats);
    // 50 initial lookups, then one shared read per 10 ms poll. Unshared, each repeat would read
    // once per poll: about 50 more per 10 ms, some 500 over the 100 ms wait. The bound leaves a
    // loaded runner room, as PostgreSQL spreads the initial lookups and so the polling window.
    expect(get.mock.calls.length).toBeLessThan(50 + 100);

    // A repeat whose client left stops. Its settle timeout and budget are a minute, and the
    // record stays signed, so only the abort can end its wait.
    const patient = setup(landing(), { settleTimeoutMs: 60_000, budgetMs: 60_000, pollMs: 10 });
    const gone = new AbortController();
    const reads = vi.spyOn(patient.store, "get");
    const left = patient.settle(payload(), requirements, gone.signal);
    // Its lookup, then a poll: it is waiting.
    await vi.waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(1));
    gone.abort();
    expect((await left).response).toMatchObject({
      errorReason: SETTLE_REASONS.pending,
      transaction: HASH,
    });
    expect((await store.get(key))?.state).toBe("signed");

    // The first call ends inside this test: left running, its budget would end the next test's
    // claim on the same key 10 s later.
    land(result("success"));
    await first;
  });

  it("answers settlement_pending to a repeat once the settle timeout runs out", async () => {
    let answer!: (pending: SubmitResult) => void;
    const { settle } = setup(
      async (opts) => {
        await opts.onSigned?.(HASH, BOUNDS);
        return new Promise<SubmitResult>((resolve) => (answer = resolve));
      },
      { settleTimeoutMs: 30, budgetMs: BUDGET_MS },
    );
    const first = await settle(payload(), requirements);
    expect(first.response).toMatchObject({
      success: false,
      errorReason: "settlement_pending",
      transaction: HASH,
    });
    // Only the first call runs out of budget: the repeat reads what it stored.
    const repeat = setup(landing(), { settleTimeoutMs: 30 });
    expect((await repeat.settle(payload(), requirements)).response).toMatchObject({
      errorReason: "settlement_pending",
      transaction: HASH,
    });
    // The pool still waits for the network: its answer ends the first call.
    answer(result("pending"));
    await settle.drain();
  });

  it("refuses a repeat with different requirements, never with the outcome but with the hash", async () => {
    const { settle, submit, metrics } = setup();
    await settle(payload(), requirements);
    // The same payload: only the requirements differ, so they must be in the fingerprint.
    const other = { ...requirements, extra: { merchant: "another" } };
    const answer = await settle(payload(), other);
    expect(answer.response).toEqual({
      success: false,
      errorReason: SETTLE_REASONS.nonceUsed,
      errorMessage: "this payer's nonce was already used for a different payment",
      payer,
      // So a payment that landed can be reconciled on chain.
      transaction: HASH,
      network,
    });
    expect(answer.record).toBeUndefined();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(metrics.value("settlement_nonce_reuse_total")).toBe(1);
  });

  it.each([
    ["no auth entry for the payer", [authEntry(Keypair.random().publicKey(), "1")]],
    ["two auth entries for the payer", [authEntry(payer, "1"), authEntry(payer, "2")]],
  ])("answers the checks' rejection of a payload with %s, without claiming", async (_, auth) => {
    const { settle, store, submit } = setup();
    const answer = await settle(payload(auth), requirements);
    expect(answer.response).toMatchObject({
      success: false,
      errorReason: SETTLE_REASONS.payerAuth,
    });
    expect(submit).not.toHaveBeenCalled();
    expect(await store.listNonFinal(network)).toEqual([]);
  });

  it("answers a failed check with its reason and records it refused, without claiming (0086)", async () => {
    const check: Check = async () => ({
      response: {
        isValid: false,
        invalidReason: "invalid_exact_stellar_payload_wrong_amount",
        invalidMessage: "what the check found",
        payer,
      },
    });
    const { settle, submit, store } = setup(landing(), { check });
    expect((await settle(payload(), requirements)).response).toMatchObject({
      success: false,
      errorReason: "invalid_exact_stellar_payload_wrong_amount",
      errorMessage: `${untilExpiry.errorMessage}; what the check found`,
      extra: untilExpiry.extra,
      payer,
    });
    expect(submit).not.toHaveBeenCalled();
    expect(await store.get(key)).toMatchObject({
      state: "refused",
      errorReason: "invalid_exact_stellar_payload_wrong_amount",
      errorMessage: "what the check found",
      hashes: [],
      reopened: 0,
    });
    // It holds no slot: no record is left open.
    expect(await store.listNonFinal(network)).toEqual([]);
  });

  it("records nothing for an auth entry past the horizon, and still gives the ended advice (0156)", async () => {
    const check: Check = async () => ({
      response: {
        isValid: false,
        invalidReason: "invalid_exact_stellar_payload_wrong_amount",
        invalidMessage: "what the check found",
        payer,
      },
    });
    const ledgersLeft = REFUSAL_HORIZON_LEDGERS + 1;
    const { settle, submit, store, lines } = setup(landing(), {
      check,
      latestLedger: async () => EXPIRATION - ledgersLeft,
    });
    lines.length = 0;
    expect((await settle(payload(), requirements)).response).toMatchObject({
      success: false,
      errorReason: "invalid_exact_stellar_payload_wrong_amount",
      errorMessage: `${untilExpiry.errorMessage}; what the check found`,
      extra: untilExpiry.extra,
      payer,
    });
    expect(submit).not.toHaveBeenCalled();
    expect(await store.get(key)).toBeUndefined();
    expect(lines.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        event: "settlement_refusal_unrecorded",
        settlementKey: key,
        expirationLedger: EXPIRATION,
        ledgersLeft,
      }),
    );
  });

  it.each([
    ["exactly at the horizon is recorded", REFUSAL_HORIZON_LEDGERS, "refused"],
    ["one past it is not", REFUSAL_HORIZON_LEDGERS + 1, undefined],
  ] as const)("an auth entry %s, with one ledger read (0156)", async (_, ledgersLeft, state) => {
    const check: Check = async () => ({
      response: { isValid: false, invalidReason: "invalid_exact_stellar_payload_x", payer },
    });
    const latestLedger = vi.fn(async () => EXPIRATION - ledgersLeft);
    const { settle, store } = setup(landing(), { check, latestLedger });
    await settle(payload(), requirements);
    expect((await store.get(key))?.state).toBe(state);
    expect(latestLedger).toHaveBeenCalledTimes(1);
  });

  it("records the refusal when the ledger can't be read, as before 0156", async () => {
    const check: Check = async () => ({
      response: { isValid: false, invalidReason: "invalid_exact_stellar_payload_x", payer },
    });
    const { settle, store } = setup(landing(), {
      check,
      latestLedger: () => Promise.reject(new Error("down")),
    });
    await settle(payload(), requirements);
    expect(await store.get(key)).toMatchObject({ state: "refused" });
  });

  it("answers settlement_pending with the hash when the pool reports pending, and stays open", async () => {
    const { settle, store, hooks } = setup(landing("pending"));
    const answer = await settle(payload(), requirements);
    expect(answer.response).toEqual({
      success: false,
      errorReason: "settlement_pending",
      transaction: HASH,
      network,
      payer,
    });
    expect((await store.get(key))?.state).toBe("pending");
    expect(hooks.onFinal).not.toHaveBeenCalled();
  });

  it.each([
    ["failed", "settle_exact_stellar_transaction_failed"],
    ["rejected", "settle_exact_stellar_transaction_submission_failed"],
    ["expired", "settle_exact_stellar_transaction_expired"],
  ] as const)("records a %s result as final with a fixed reason", async (status, reason) => {
    const { settle, store, hooks } = setup(landing(status));
    expect((await settle(payload(), requirements)).response).toEqual({
      success: false,
      errorReason: reason,
      payer,
      transaction: HASH,
      network,
      // `expired` comes only once the auth entry has (0082 decision 1).
      ...(status !== "expired" && untilExpiry),
    });
    expect(await store.get(key)).toMatchObject({ state: status, errorReason: reason });
    expect(hooks.onFinal).toHaveBeenCalledTimes(1);
  });

  describe("when another transaction used the payer's nonce first (0141)", () => {
    /** The payer's nonce entry is on chain: another transaction used the nonce (decision 11). */
    const entry = { nonceUsed: async () => true };
    /** What our transaction's failure says when the nonce was used: the host's error, in the token's frame. */
    const usedNonce: FailureCause = {
      opCode: "invokeHostFunctionTrapped",
      error: { type: "sceAuth", code: "scecExistingValue" },
      contract: asset,
    };
    const failedOnUsedNonce: Behaviour = async (opts) => {
      await opts.onSigned?.(HASH, BOUNDS);
      return { ...result("failed"), failure: usedNonce };
    };
    const consumed = {
      success: false,
      errorReason: NONCE_CONSUMED_SETTLE_REASON,
      payer,
      network,
    };

    it("answers its own reason for our failed transaction, without advice to sign again", async () => {
      const { settle, store, hooks } = setup(failedOnUsedNonce, entry);
      expect((await settle(payload(), requirements)).response).toEqual({
        ...consumed,
        transaction: HASH,
      });
      expect(await store.get(key)).toMatchObject({
        state: "failed",
        errorReason: NONCE_CONSUMED_SETTLE_REASON,
        feeCharged: 41_000n,
      });
      expect(hooks.onFinal).toHaveBeenCalledTimes(1);
      expect(hooks.onSuccess).not.toHaveBeenCalled();
    });

    it.each(measured.cases.map((c) => [c.case, c] as const))(
      "answers it when, on testnet, %s",
      async (_name, c) => {
        // The failure the pool reads from our failed transaction, as testnet answered it.
        const failure = failureCause({
          status: "FAILED",
          resultXdr: xdr.TransactionResult.fromXDR(c.resultXdr, "base64"),
          diagnosticEventsXdr: c.diagnosticEventsXdr.map((e) =>
            xdr.DiagnosticEvent.fromXDR(e, "base64"),
          ),
        } as unknown as rpc.Api.GetFailedTransactionResponse);
        // Its payer's nonce entry was on chain: the front-run wrote it.
        const { settle } = setup(async (opts) => {
          await opts.onSigned?.(HASH, BOUNDS);
          return { ...result("failed"), failure };
        }, entry);
        expect((await settle(payload(), requirements)).response).toEqual({
          ...consumed,
          transaction: HASH,
        });
      },
    );

    it("tells it from the nonce entry when the RPC gives no error event (0141 decision 5)", async () => {
      const nonceUsed = vi.fn(async () => true);
      const { settle } = setup(
        async (opts) => {
          await opts.onSigned?.(HASH, BOUNDS);
          return { ...result("failed"), failure: { opCode: "invokeHostFunctionTrapped" } };
        },
        { nonceUsed },
      );
      expect((await settle(payload(), requirements)).response).toEqual({
        ...consumed,
        transaction: HASH,
      });
      expect(nonceUsed).toHaveBeenCalledWith(payer, nonce);
    });

    it("keeps …_transaction_failed when the RPC gives no error event and the nonce is unused", async () => {
      const nonceUsed = vi.fn(async () => false);
      const { settle } = setup(
        async (opts) => {
          await opts.onSigned?.(HASH, BOUNDS);
          return { ...result("failed"), failure: { opCode: "invokeHostFunctionTrapped" } };
        },
        { nonceUsed },
      );
      expect((await settle(payload(), requirements)).response).toMatchObject({
        success: false,
        errorReason: SETTLE_REASONS.failed,
      });
      expect(nonceUsed).toHaveBeenCalledWith(payer, nonce);
    });

    it("keeps …_transaction_failed when the error names a used nonce but the payer's entry is absent (0141 decision 11)", async () => {
      const nonceUsed = vi.fn(async () => false);
      const { settle } = setup(failedOnUsedNonce, { nonceUsed });
      expect((await settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.failed,
      });
      expect(nonceUsed).toHaveBeenCalledWith(payer, nonce);
    });

    it("logs and counts it with the fee our transaction was charged", async () => {
      const { settle, lines, metrics } = setup(failedOnUsedNonce, entry);
      await settle(payload(), requirements);
      expect(lines.map((line) => JSON.parse(line))).toContainEqual(
        expect.objectContaining({
          event: "settlement_nonce_consumed_elsewhere",
          network,
          settlementKey: key,
          transaction: HASH,
          feeCharged: "41000",
        }),
      );
      expect(metrics.value("settlement_nonce_consumed_elsewhere_total", { window: "settle" })).toBe(
        1,
      );
    });

    it("answers it from the pool's result when the store fails to record it", async () => {
      const { settle, store } = setup(failedOnUsedNonce, entry);
      vi.spyOn(store, "transition").mockRejectedValue(new Error("store down"));
      const settled = await settle(payload(), requirements);
      // `toEqual`: no `extra`, so no wait before "sign a new payment".
      expect(settled.response).toEqual({ ...consumed, transaction: HASH });
      expect(settled.record).toBeUndefined();
    });

    it("answers a repeat of the payload the same way", async () => {
      const { settle } = setup(failedOnUsedNonce, entry);
      await settle(payload(), requirements);
      expect((await settle(payload(), requirements)).response).toEqual({
        ...consumed,
        transaction: HASH,
      });
    });

    it("keeps …_transaction_failed for the same error in the payer's own contract", async () => {
      // A C-account wallet's own nested auth: the payment's nonce entry is absent.
      const { settle } = setup(
        async (opts) => {
          await opts.onSigned?.(HASH, BOUNDS);
          return { ...result("failed"), failure: { ...usedNonce, contract: payer } };
        },
        { nonceUsed: async () => false },
      );
      expect((await settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.failed,
        ...untilExpiry,
      });
    });

    it("answers its own reason when the pool's simulation failed on a used nonce", async () => {
      const nonceUsed = vi.fn(async () => true);
      const { settle, store, submit } = setup(
        async () => {
          throw new SimulationError("HostError: Error(Auth, ExistingValue)");
        },
        { nonceUsed },
      );
      expect((await settle(payload(), requirements)).response).toEqual({
        ...consumed,
        transaction: "",
      });
      expect(nonceUsed).toHaveBeenCalledWith(payer, nonce);
      expect(submit).toHaveBeenCalledOnce();
      expect(await store.get(key)).toMatchObject({
        state: "rejected",
        errorReason: NONCE_CONSUMED_SETTLE_REASON,
      });
    });

    it("answers its own reason when the pool's simulation failed at the bound on a used nonce (second review of #391)", async () => {
      // A simulation that fails within 2 ledgers of the bound ends as the bound (review of #391,
      // decision 1). The nonce is still read, or a payment that landed elsewhere would be told
      // to pay again.
      const nonceUsed = vi.fn(async () => true);
      const { settle, store } = setup(
        async () => {
          throw new LedgerBoundError("HostError: Error(Auth, ExistingValue)");
        },
        { nonceUsed },
      );
      expect((await settle(payload(), requirements)).response).toEqual({
        ...consumed,
        transaction: "",
      });
      expect(nonceUsed).toHaveBeenCalledWith(payer, nonce);
      expect(await store.get(key)).toMatchObject({
        state: "rejected",
        errorReason: NONCE_CONSUMED_SETTLE_REASON,
      });
    });

    it("doesn't read the nonce after any other refusal", async () => {
      const nonceUsed = vi.fn(async () => true);
      const { settle } = setup(
        async () => {
          throw new FeeLimitError("x");
        },
        { nonceUsed },
      );
      expect((await settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.fee,
      });
      expect(nonceUsed).not.toHaveBeenCalled();
    });
  });

  it("keeps …_record_write_failed when addHash fails for a reason other than the lease", async () => {
    let sent = false;
    const { settle, store } = setup(async (opts) => {
      const signed = await Promise.resolve(opts.onSigned!(HASH, BOUNDS)).then(
        () => undefined,
        (error: unknown) => error,
      );
      if (signed === undefined) {
        sent = true;
        return result("success");
      }
      throw Object.assign(new SignedHookError("onSigned failed", { cause: signed }), {
        attempts: [{ hash: HASH, sent: "no" }],
      });
    });
    vi.spyOn(store, "addHash").mockRejectedValue(new Error("store down"));
    const { response } = await settle(payload(), requirements);
    expect(sent).toBe(false);
    expect(response).toMatchObject({ errorReason: SETTLE_REASONS.recordWrite, ...untilExpiry });
  });

  it.each([
    [new SimulationError("x"), "settle_exact_stellar_simulation_failed"],
    [new SimulationCheckError("x"), "settle_exact_stellar_unexpected_balance_changes"],
    [new FeeLimitError("x"), "settle_exact_stellar_fee_exceeds_maximum"],
    [new LedgerBoundError("x"), "settle_exact_stellar_signature_expiration_too_soon"],
    [new SignedHookError("x"), "settle_exact_stellar_record_write_failed"],
    [
      new SignedHookError("x", { cause: new Error("store down") }),
      "settle_exact_stellar_record_write_failed",
    ],
    [new SignedHookError("x", { cause: new LeaseLostError() }), "settle_exact_stellar_lease_lost"],
    [
      new SignedHookError("x", { cause: new LeaseFencedError("stellar:testnet:channels") }),
      "settle_exact_stellar_lease_lost",
    ],
    [new SigningError("transaction", "x"), "settle_exact_stellar_transaction_signing_failed"],
    [new SigningError("fee-bump", "x"), "settle_exact_stellar_fee_bump_signing_failed"],
    [new QueueTimeoutError("x"), "settle_exact_stellar_no_channel_in_time"],
    [new NoChannelsError("x"), "settle_exact_stellar_no_channels"],
    [new ShutdownError("x"), "settle_exact_stellar_shutting_down"],
    [new RpcTimeoutError("x"), "settle_exact_stellar_rpc_unavailable"],
    [new RpcUnavailableError("x"), "settle_exact_stellar_rpc_unavailable"],
    [new SourceAccountAuthError("x"), "invalid_exact_stellar_payload_unsupported_credential_type"],
    [new Error("rpc down"), "unexpected_settle_error"],
  ])("maps a thrown %s to a fixed reason and ends the record", async (error, reason) => {
    const { settle, store, hooks, metrics } = setup(async () => {
      throw error;
    });
    // Nothing was sent, so the auth entry can still land: repeat it, don't sign again (0073).
    // Written out, not read from `UNSENT_REASONS`, so a reason dropped from it fails here.
    const unsent = [
      "settle_exact_stellar_transaction_signing_failed",
      "settle_exact_stellar_fee_bump_signing_failed",
      "settle_exact_stellar_no_channel_in_time",
      "settle_exact_stellar_no_channels",
      "settle_exact_stellar_shutting_down",
      "settle_exact_stellar_rpc_unavailable",
      "settle_exact_stellar_lease_lost",
    ].includes(reason);
    // Refused after the claim: the auth entry can still land too, but this one never reopens (0082).
    const ended = [
      "settle_exact_stellar_simulation_failed",
      "settle_exact_stellar_unexpected_balance_changes",
      "invalid_exact_stellar_payload_unsupported_credential_type",
      "settle_exact_stellar_fee_exceeds_maximum",
      "settle_exact_stellar_signature_expiration_too_soon",
      "settle_exact_stellar_record_write_failed",
      "unexpected_settle_error",
    ].includes(reason);
    expect((await settle(payload(), requirements)).response).toEqual({
      success: false,
      errorReason: reason,
      payer,
      transaction: "",
      network,
      ...(unsent && {
        errorMessage:
          `nothing was sent: repeat the same payment while the latest ledger is at most ` +
          `${EXPIRATION - 2}; once the network is past ledger ${EXPIRATION}, sign a new payment instead`,
        extra: { retryable: true, expirationLedger: EXPIRATION },
      }),
      ...(ended && untilExpiry),
    });
    expect(await store.get(key)).toMatchObject({ state: "rejected", errorReason: reason });
    expect(hooks.onFinal).toHaveBeenCalledTimes(1);
    expect(metrics.value("settlement_submit_failures_total")).toBe(
      reason === SETTLE_REASONS.unexpected ? 1 : 0,
    );
  });

  it("drains a submission that runs on after its budget answer, with its record write (0025)", async () => {
    let land!: () => void;
    const landed = new Promise<void>((resolve) => (land = resolve));
    // Real time, with a budget a slow database's write of the hash fits in: `drain` waits for writes
    // that outlive the fake clock.
    const { settle, store } = setup(
      async (opts) => {
        await opts.onSigned?.(HASH, BOUNDS);
        await landed;
        return result("success");
      },
      { budgetMs: BUDGET_MS },
    );
    expect((await settle(payload(), requirements)).response).toMatchObject({
      errorReason: SETTLE_REASONS.pending,
    });
    let drained = false;
    const draining = settle.drain().then(() => (drained = true));
    await delay(20);
    expect(drained).toBe(false);
    land();
    await draining;
    expect(await store.get(key)).toMatchObject({ state: "success" });
  });

  it("warns and counts a fee refusal by /settle's own re-check, also a drift from /verify", async () => {
    const reason = "invalid_exact_stellar_payload_fee_exceeds_maximum";
    const check: Check = async () => ({
      response: { isValid: false, invalidReason: reason, payer },
    });
    const { settle, lines, metrics } = setup(landing(), { check });
    expect((await settle(payload(), requirements)).response).toMatchObject({
      errorReason: reason,
    });
    expect(lines.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        event: "settlement_refused_after_verify",
        errorReason: reason,
        stage: "check",
      }),
    );
    expect(metrics.value("settlement_refused_after_verify_total", { reason, stage: "check" })).toBe(
      1,
    );
  });

  it("answers payTo's missing balance from its re-check with nothing signed, a fee refusal too (0107)", async () => {
    // The real checks, over a SAC and a C-address payTo whose balance entry isn't there.
    const check = createChecker({
      network,
      metrics: memoryMetrics().for({ network }),
      logger: { warn: () => {} },
      upstream: {
        verify: async () => ({
          answer: {
            isValid: false,
            invalidReason: "invalid_exact_stellar_payload_fee_exceeds_maximum",
            invalidMessage: "simulation-derived fee 302000 stroops exceeds ceiling 250000 stroops",
            payer,
          },
          currentLedger: CURRENT,
        }),
      },
      facilitator: Keypair.random().publicKey(),
      channels: [Keypair.random().publicKey()],
      minValidityLedgers: 2,
      maxValidityLedgers: 66,
      missingTrustline: async () => undefined,
      nonceUsed: async () => false,
      assets: { kind: async () => "sac" },
      rpc: { getLedgerEntries: async () => ({ entries: [], latestLedger: CURRENT }) },
    });
    const { settle, submit, hooks, metrics } = setup(landing(), { check });
    const toContract = { ...requirements, payTo: StrKey.encodeContract(Buffer.alloc(32, 9)) };
    const expected = {
      success: false,
      errorReason: PAY_TO_BALANCE_MISSING,
      errorMessage: `${untilExpiry.errorMessage}; ${PAY_TO_BALANCE_MISSING_MESSAGE}`,
      extra: untilExpiry.extra,
    };
    const first = await settle(payload(), toContract);
    expect(first.response).toMatchObject(expected);
    // Upstream's message, with the fee, for the `settled` log only.
    expect(first.upstreamMessage).toBe(
      "simulation-derived fee 302000 stroops exceeds ceiling 250000 stroops",
    );
    expect(JSON.stringify(first.response)).not.toContain("302000");
    // A repeat answers from the record.
    expect((await settle(payload(), toContract)).response).toMatchObject(expected);
    expect(hooks.beforeSubmit).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    // The fee went over the ceiling, as for upstream's own code.
    expect(
      metrics.value("settlement_refused_after_verify_total", {
        reason: PAY_TO_BALANCE_MISSING,
        stage: "check",
      }),
    ).toBe(1);
  });

  it("refuses a stellar:testnet payment on mainnet's settler with invalid_network, with nothing claimed or sent (0126)", async () => {
    // Mainnet's own process behind the router, with its real checks: a testnet payment sent to it
    // by mistake is refused there, whatever the router did.
    const pubnet = STELLAR_NETWORKS.pubnet;
    const upstream = {
      verify: vi.fn(async () => ({ answer: { isValid: true, payer }, currentLedger: CURRENT })),
    };
    const check = createChecker({
      network: pubnet,
      metrics: memoryMetrics().for({ network: pubnet }),
      logger: { warn: () => {} },
      upstream,
      facilitator: Keypair.random().publicKey(),
      channels: [Keypair.random().publicKey()],
      minValidityLedgers: 2,
      maxValidityLedgers: 66,
      missingTrustline: async () => undefined,
      nonceUsed: async () => false,
      assets: { kind: async () => "sac" },
      rpc: { getLedgerEntries: async () => ({ entries: [], latestLedger: CURRENT }) },
    });
    const { settle, store, submit, hooks } = setup(landing(), { network: pubnet, check });
    const answer = await settle(payload(), requirements);
    expect(answer.response).toEqual({
      success: false,
      errorReason: "invalid_network",
      errorMessage: "this facilitator serves stellar:pubnet",
      transaction: "",
      network: pubnet,
    });
    expect(upstream.verify).not.toHaveBeenCalled();
    expect(hooks.beforeSubmit).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    // No record under either network's key: nothing was claimed for this payment.
    expect(answer.record).toBeUndefined();
    expect(await store.get(key)).toBeUndefined();
    expect(await store.get(`${pubnet}:${payer}:${nonce}`)).toBeUndefined();
  });

  it("refuses an upto payment before any check or record while UPTO_VERIFY is off (0015)", async () => {
    const check = vi.fn(passing);
    const { settle, store, submit, hooks, metrics } = setup(landing(), { check });
    const answer = await settle(payload(), { ...requirements, scheme: "upto" });
    expect(answer.response).toEqual({
      success: false,
      errorReason: UPTO_NOT_SETTLED_REASON,
      errorMessage: "this facilitator doesn't settle upto payments",
      transaction: "",
      network,
    });
    expect(check).not.toHaveBeenCalled();
    expect(hooks.beforeSubmit).not.toHaveBeenCalled();
    expect(submit).not.toHaveBeenCalled();
    // Nothing recorded, so the same payment can settle once upto does.
    expect(answer.record).toBeUndefined();
    expect(await store.get(key)).toBeUndefined();
    expect(
      metrics.value("settlement_outcomes_total", {
        result: "error",
        reason: UPTO_NOT_SETTLED_REASON,
        replay: "false",
      }),
    ).toBe(1);
  });

  it("warns and counts a fee or ledger refusal, which means the pool disagreed with /verify", async () => {
    for (const [error, reason] of [
      [new FeeLimitError("x"), "settle_exact_stellar_fee_exceeds_maximum"],
      [new LedgerBoundError("x"), "settle_exact_stellar_signature_expiration_too_soon"],
    ] as const) {
      // Each case settles the same payment, so each starts on empty stores.
      await db.empty();
      fence = await holdLease(db.stores().settlements);
      const { settle, lines, metrics } = setup(async () => {
        throw error;
      });
      await settle(payload(), requirements);
      expect(lines.map((line) => JSON.parse(line))).toContainEqual(
        expect.objectContaining({
          level: "warn",
          event: "settlement_refused_after_verify",
          errorReason: reason,
        }),
      );
      expect(
        metrics.value("settlement_refused_after_verify_total", { reason, stage: "pool" }),
      ).toBe(1);
    }
    // Other refusals are not a drift between the two.
    await db.empty();
    fence = await holdLease(db.stores().settlements);
    const { settle, lines } = setup(async () => {
      throw new SimulationError("x");
    });
    await settle(payload(), requirements);
    expect(lines.join("")).not.toContain("settlement_refused_after_verify");
  });

  it("passes the payer on only as a string, through the real /verify checks", async () => {
    // Upstream reads `payer` from `from` before any signature check; the client picks its type.
    const check = createChecker({
      network,
      metrics: memoryMetrics().for({ network }),
      logger: { warn: () => {} },
      upstream: {
        verify: async () => ({
          answer: {
            isValid: false,
            invalidReason: "invalid_exact_stellar_payload_wrong_recipient",
            payer: 5 as unknown as string,
          },
          currentLedger: CURRENT,
        }),
      },
      facilitator: Keypair.random().publicKey(),
      channels: [Keypair.random().publicKey()],
      minValidityLedgers: 2,
      maxValidityLedgers: 66,
      missingTrustline: async () => undefined,
      nonceUsed: async () => false,
      assets: { kind: async () => "wasm" },
      rpc: { getLedgerEntries: async () => ({ entries: [], latestLedger: CURRENT }) },
    });
    const { settle, submit } = setup(landing(), { check });
    const { response } = await settle(payload(), requirements);
    expect(response).toEqual({
      success: false,
      errorReason: "invalid_exact_stellar_payload_wrong_recipient",
      transaction: "",
      network,
      ...untilExpiry,
    });
    // As the route sends it: `payer` is left out, not a number.
    expect(JSON.parse(JSON.stringify(response))).not.toHaveProperty("payer");
    expect(submit).not.toHaveBeenCalled();
  });

  it("keeps the record open and answers pending when a thrown send may have reached the network", async () => {
    const { settle, store, hooks, metrics } = setup(async (opts) => {
      await opts.onSigned?.(HASH, BOUNDS);
      throw Object.assign(new SignedHookError("x"), {
        attempts: [{ hash: HASH, sent: "unknown" }],
      });
    });
    expect((await settle(payload(), requirements)).response).toMatchObject({
      errorReason: "settlement_pending",
      transaction: HASH,
    });
    expect((await store.get(key))?.state).toBe("pending");
    expect(hooks.onFinal).not.toHaveBeenCalled();
    expect(metrics.value("settlement_uncertain_total")).toBe(1);
  });

  it("keeps the record open after an unexpected error that follows a send the network answered", async () => {
    // `sent: "yes"` may be an accepted send: nothing says this one won't land.
    const { settle, store, hooks } = setup(async (opts) => {
      await opts.onSigned?.(HASH, BOUNDS);
      throw Object.assign(new Error("bug after the send"), {
        attempts: [{ hash: HASH, sent: "yes" }],
      });
    });
    expect((await settle(payload(), requirements)).response).toMatchObject({
      errorReason: SETTLE_REASONS.pending,
      transaction: HASH,
    });
    expect((await store.get(key))?.state).toBe("pending");
    expect(hooks.onFinal).not.toHaveBeenCalled();
  });

  it("ends the record on a classified error after a refused send: the pool knows it won't land", async () => {
    // A txBadSeq refusal, then the rebuild's simulation fails.
    const { settle, store } = setup(async (opts) => {
      await opts.onSigned?.(HASH, BOUNDS);
      throw Object.assign(new SimulationError("rebuild failed"), {
        attempts: [{ hash: HASH, sent: "yes" }],
      });
    });
    expect((await settle(payload(), requirements)).response).toMatchObject({
      errorReason: SETTLE_REASONS.simulation,
    });
    expect((await store.get(key))?.state).toBe("rejected");
    // The refused envelope is dead, not `sent`: a reopen needs every attempt dead.
    expect((await store.attempts(key)).map((a) => [a.hash, a.state, a.errorCode])).toEqual([
      [HASH, "dead", "txBadSeq"],
    ]);
  });

  /** As the pool does: a hook that throws means this envelope is not sent. */
  const signedThen = (onSigned: () => void) => async (opts: SubmitOptions) => {
    onSigned();
    const signed = await Promise.resolve(opts.onSigned!(HASH, BOUNDS)).then(
      () => undefined,
      (error: unknown) => error,
    );
    if (signed === undefined) return result("success");
    throw Object.assign(new SignedHookError("onSigned failed", { cause: signed }), {
      attempts: [{ hash: HASH, sent: "no" }],
    });
  };

  it("sends nothing once the lease is lost after the request came in (0025 decision 22, 0071)", async () => {
    let held = true;
    const { settle, store } = setup(
      // E.g. a DB failover during the wait for a channel: the next renewal fails.
      signedThen(() => (held = false)),
      { lease: () => (held ? fence : undefined) },
    );
    const { response } = await settle(payload(), requirements);
    expect(response).toMatchObject({
      errorReason: SETTLE_REASONS.leaseLost,
      extra: { retryable: true },
    });
    expect(response).toMatchObject({ transaction: "" });
    // Nothing was stored, so the identical payload can reopen it (0073).
    expect(await store.get(key)).toMatchObject({
      state: "rejected",
      errorReason: SETTLE_REASONS.leaseLost,
      hashes: [],
    });
  });

  it("sends nothing when the lease is lost while its hash is stored, and answers it with the hash (0071)", async () => {
    let reads = 0;
    let sent = false;
    const { settle, store } = setup(
      async (opts) => {
        const signed = await Promise.resolve(opts.onSigned!(HASH, BOUNDS)).then(
          () => undefined,
          (error: unknown) => error,
        );
        if (signed === undefined) {
          sent = true;
          return result("success");
        }
        throw Object.assign(new SignedHookError("onSigned failed", { cause: signed }), {
          attempts: [{ hash: HASH, sent: "no" }],
        });
      },
      // Held as the hash is written, gone by the re-check: its expiry passed during the write.
      { lease: () => (reads++ === 0 ? fence : undefined) },
    );
    const { response } = await settle(payload(), requirements);
    expect(sent).toBe(false);
    // A record with a hash never reopens: sign a new payment, after the expiry (0082 decision 2).
    expect(response).toMatchObject({
      errorReason: SETTLE_REASONS.leaseLost,
      transaction: HASH,
      ...untilExpiry,
    });
    expect(await store.get(key)).toMatchObject({
      state: "rejected",
      errorReason: SETTLE_REASONS.leaseLost,
      hashes: [HASH],
    });
  });

  it("sends nothing when the lease was acquired again while its hash was stored (0071 decision 1)", async () => {
    let reads = 0;
    const { settle, store } = setup(
      signedThen(() => {}),
      {
        lease: () => (reads++ === 0 ? fence : { name: fence!.name, token: "a-later-acquire" }),
      },
    );
    expect((await settle(payload(), requirements)).response).toMatchObject({
      errorReason: SETTLE_REASONS.leaseLost,
    });
    expect(await store.get(key)).toMatchObject({ state: "rejected", hashes: [HASH] });
  });

  it("stores nothing and sends nothing once another process took the lease (0071)", async () => {
    const { settle, store, lines, metrics } = setup(
      // A stale holder: its keeper still has the token another process's acquire replaced.
      signedThen(() => {}),
      { lease: () => ({ name: fence!.name, token: "00000000-0000-4000-8000-000000000071" }) },
    );
    const { response } = await settle(payload(), requirements);
    expect(response).toMatchObject({
      errorReason: SETTLE_REASONS.leaseLost,
      extra: { retryable: true },
    });
    expect(await store.get(key)).toMatchObject({
      state: "rejected",
      errorReason: SETTLE_REASONS.leaseLost,
      hashes: [],
    });
    expect(lines.some((line) => line.includes('"settlement_lease_fenced"'))).toBe(true);
    expect(metrics.value("settlement_lease_fenced_total")).toBe(1);
  });

  it("sends nothing for a call whose process froze past its lease while another took it (0071)", async () => {
    const store = db.stores().settlements;
    // The keepers run on real time, so the lease really expires: past its TTL and the skew
    // margin another holder may take it.
    const TTL = 1_000;
    const process = (holder: string) =>
      createLeaseKeeper({
        store,
        network,
        ttlMs: TTL,
        logger: jsonLogger("error"),
        metrics: memoryMetrics(),
        holder,
      });
    const first = process("first");
    const second = process("second");
    await first.runOnce();
    await second.runOnce();
    expect([first.held(), second.held()]).toEqual([true, false]);
    // The first process freezes after its lease check, before the hash's write reaches the store.
    let thaw!: () => void;
    const frozen = new Promise<void>((resolve) => (thaw = resolve));
    let froze!: () => void;
    const atWrite = new Promise<void>((resolve) => (froze = resolve));
    const addHash = store.addHash.bind(store);
    vi.spyOn(store, "addHash").mockImplementation(async (...args) => {
      froze();
      await frozen;
      return addHash(...args);
    });
    const { settle } = setup(
      signedThen(() => {}),
      // A budget the freeze can't outlast: the call ends on the lease alone.
      { store, lease: first.current, budgetMs: 60_000 },
    );
    const settling = settle(payload(), requirements);
    await atWrite;
    await vi.waitFor(
      async () => {
        await second.runOnce();
        expect(second.held()).toBe(true);
      },
      { timeout: TTL + LEASE_SKEW_MARGIN_MS + 3_000, interval: 100 },
    );
    thaw();
    expect((await settling).response).toMatchObject({ errorReason: SETTLE_REASONS.leaseLost });
    expect(await store.get(key)).toMatchObject({ state: "rejected", hashes: [] });
  }, 15_000);

  it("settles a payment fenced on a stale lease once the identical payload comes back (0071)", async () => {
    let stale = true;
    const { settle, store } = setup(
      signedThen(() => {}),
      {
        lease: () =>
          stale ? { name: fence!.name, token: "00000000-0000-4000-8000-000000000071" } : fence,
      },
    );
    expect((await settle(payload(), requirements)).response).toMatchObject({
      errorReason: SETTLE_REASONS.leaseLost,
    });
    // The retry reaches a process that holds the lease.
    stale = false;
    expect((await settle(payload(), requirements)).response).toMatchObject({
      success: true,
      transaction: HASH,
    });
    expect(await store.get(key)).toMatchObject({ state: "success", hashes: [HASH], reopened: 1 });
  });

  it("answers pending with the hash of a send that may have reached the network, even when the store fails", async () => {
    const { settle, store } = setup(async (opts) => {
      await opts.onSigned?.(HASH, BOUNDS);
      throw Object.assign(new Error("connection reset"), {
        attempts: [{ hash: HASH, sent: "unknown" }],
      });
    });
    vi.spyOn(store, "transition").mockRejectedValue(new Error("store down"));
    expect((await settle(payload(), requirements)).response).toEqual({
      success: false,
      errorReason: SETTLE_REASONS.pending,
      payer,
      transaction: HASH,
      network,
    });
  });

  it("ends the record with the hook's reason when beforeSubmit refuses, without onFinal", async () => {
    const { settle, store, submit, hooks } = setup();
    hooks.beforeSubmit.mockResolvedValueOnce({
      allow: false,
      errorReason: "spend_budget_exceeded",
    });
    expect((await settle(payload(), requirements)).response).toMatchObject({
      success: false,
      errorReason: "spend_budget_exceeded",
    });
    expect(submit).not.toHaveBeenCalled();
    expect(await store.get(key)).toMatchObject({
      state: "rejected",
      errorReason: "spend_budget_exceeded",
    });
    expect(hooks.onFinal).not.toHaveBeenCalled();
  });

  it("answers a beforeSubmit refusal even when the store can't record it", async () => {
    const { settle, store, hooks, lines } = setup();
    hooks.beforeSubmit.mockResolvedValueOnce({ allow: false, errorReason: "over_budget" });
    vi.spyOn(store, "transition").mockRejectedValueOnce(new Error("store down"));
    expect((await settle(payload(), requirements)).response).toMatchObject({
      success: false,
      errorReason: "over_budget",
    });
    expect(lines.join("")).toContain("settlement_record_failed");
  });

  it("answers with the pool's result when the store fails to record it", async () => {
    const { settle, store } = setup();
    vi.spyOn(store, "transition").mockRejectedValue(new Error("store down"));
    // The repeat lookup and `advance`'s read work; reading the record back after the failed
    // write doesn't.
    const get = store.get.bind(store);
    vi.spyOn(store, "get")
      .mockImplementationOnce(get)
      .mockImplementationOnce(get)
      .mockRejectedValue(new Error("store down"));
    const settled = await settle(payload(), requirements);
    expect(settled.response).toEqual({ success: true, transaction: HASH, network, payer });
    // The record as it would have been stored, for the EXTENSION-RESPONSES header (0031).
    expect(settled.record).toMatchObject({ key, state: "success", hashes: [HASH] });
    expect(settled.afterResponse).toBeUndefined();
  });

  it("treats a beforeSubmit that throws as a refusal, and logs the key", async () => {
    const { settle, submit, hooks, metrics, lines } = setup();
    hooks.beforeSubmit.mockRejectedValueOnce(new Error("store down"));
    expect((await settle(payload(), requirements)).response).toMatchObject({
      errorReason: SETTLE_REASONS.refused,
    });
    expect(submit).not.toHaveBeenCalled();
    expect(metrics.value("settlement_hook_failures_total", { hook: "beforeSubmit" })).toBe(1);
    expect(lines.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({ event: "settlement_hook_failed", network, settlementKey: key }),
    );
  });

  it("keeps a success answer when onFinal or onSuccess fails, and counts the failure", async () => {
    const { settle, hooks, metrics, lines } = setup();
    hooks.onFinal.mockRejectedValueOnce(new Error("spend store down"));
    hooks.onSuccess.mockImplementationOnce(() => {
      throw new Error("sync throw");
    });
    const answer = await settle(payload(), requirements);
    expect(answer.response.success).toBe(true);
    answer.afterResponse!();
    await vi.waitFor(() =>
      expect(metrics.value("settlement_hook_failures_total", { hook: "onFinal" })).toBe(1),
    );
    expect(metrics.value("settlement_hook_failures_total", { hook: "onSuccess" })).toBe(1);
    expect(lines.join("")).toContain("settlement_hook_failed");
  });

  it("answers rpc_unavailable when every RPC endpoint refuses the connection", async () => {
    const refusing = {
      getLedgerEntries: async () => {
        throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), {
          code: "ECONNREFUSED",
        });
      },
    } as unknown as SorobanRpc;
    const rpc = new FallbackRpc([
      { name: "a", rpc: refusing },
      { name: "b", rpc: refusing },
    ]);
    // What the pool's sequence read passes on from `FallbackRpc`.
    const error = await rpc.getLedgerEntries().catch((e: unknown) => e);
    const { settle } = setup(async () => {
      throw error;
    });
    expect((await settle(payload(), requirements)).response).toMatchObject({
      errorReason: SETTLE_REASONS.rpcUnavailable,
    });
  });

  it("counts every answer by its outcome: result success or error (0027)", async () => {
    // `result` is the outcome's only dimension: without it the series is written as `other`.
    const { settle, metrics } = setup();
    await settle(payload(), requirements);
    await settle(payload(), requirements);
    expect(
      metrics.value("settlement_outcomes_total", {
        result: "success",
        reason: "success",
        replay: "false",
      }),
    ).toBe(1);
    expect(
      metrics.value("settlement_outcomes_total", {
        result: "error",
        reason: SETTLE_REASONS.alreadySettled,
        replay: "true",
      }),
    ).toBe(1);
  });

  describe("one settlement per payer and asset at a time (0024)", () => {
    /** The payer's next payment in the same asset, landing as `HASH_2`, and its record's key. */
    let nonce2: string;
    let key2: SettlementKey;
    beforeEach(() => {
      nonce2 = nextNonce();
      key2 = `${network}:${payer}:${nonce2}`;
    });
    const second = () => payload([authEntry(payer, nonce2)]);
    const HASH_2 = "b".repeat(64);

    /** The first call signs its hash, then holds until `land()`; later calls land at once. */
    function held() {
      let land!: () => void;
      const landed = new Promise<void>((resolve) => (land = resolve));
      let signed!: () => void;
      const isSigned = new Promise<void>((resolve) => (signed = resolve));
      let calls = 0;
      const behaviour: Behaviour = async (opts) => {
        if (calls++ > 0) return landing("success", HASH_2)(opts);
        await opts.onSigned?.(HASH, BOUNDS);
        signed();
        await landed;
        return result();
      };
      return { behaviour, land, isSigned };
    }

    it("waits for the blocker and settles once it is final", async () => {
      const { behaviour, land, isSigned } = held();
      const { settle, store, submit } = setup(behaviour);
      const first = settle(payload(), requirements);
      await isSigned;
      const reads = vi.spyOn(store, "get");
      const waiting = settle(second(), requirements);
      // Its claim was answered busy: it reads the blocker.
      await vi.waitFor(() => expect(reads).toHaveBeenCalledWith(key));
      // Still waiting: no record of its own, and nothing submitted for it.
      expect(await store.get(key2)).toBeUndefined();
      expect(submit).toHaveBeenCalledTimes(1);
      land();
      expect((await first).response).toMatchObject({ success: true, transaction: HASH });
      expect((await waiting).response).toEqual({
        success: true,
        transaction: HASH_2,
        network,
        payer,
      });
      expect(submit).toHaveBeenCalledTimes(2);
      expect(await store.get(key2)).toMatchObject({ state: "success", hashes: [HASH_2] });
    });

    it("claims again only once the blocker is final, not on each read of it", async () => {
      const { behaviour, land, isSigned } = held();
      const { settle, store } = setup(behaviour);
      const first = settle(payload(), requirements);
      await isSigned;
      const claims = vi.spyOn(store, "claim");
      const reads = vi.spyOn(store, "get");
      const claimsOfSecond = () => claims.mock.calls.filter(([s]) => s.key === key2).length;
      const waiting = settle(second(), requirements);
      // Several reads of the open blocker: the wait has gone round more than once.
      await vi.waitFor(() =>
        expect(reads.mock.calls.filter(([k]) => k === key).length).toBeGreaterThan(2),
      );
      // Only the claim that was answered busy.
      expect(claimsOfSecond()).toBe(1);
      land();
      await first;
      expect((await waiting).response).toMatchObject({ success: true, transaction: HASH_2 });
      expect(claimsOfSecond()).toBe(2);
    });

    it("reads the blocker again after a failed read, as no store failure of its own", async () => {
      const { behaviour, land, isSigned } = held();
      const { settle, store, lines } = setup(behaviour);
      const first = settle(payload(), requirements);
      await isSigned;
      const get = store.get.bind(store);
      let failed = 0;
      const reads = vi.spyOn(store, "get").mockImplementation(async (k) => {
        if (k === key && failed++ === 0) throw new Error("store down");
        return get(k);
      });
      const waiting = settle(second(), requirements);
      // The failed read was followed by more: the wait went on.
      await vi.waitFor(
        () => expect(reads.mock.calls.filter(([k]) => k === key).length).toBeGreaterThan(1),
        { timeout: 4_000 },
      );
      land();
      await first;
      expect((await waiting).response).toMatchObject({ success: true, transaction: HASH_2 });
      // The blocker is another payment's record: its failed read is no outage of this one's.
      expect(lines.some((line) => line.includes('"settlement_record_failed"'))).toBe(false);
    });

    /** Claims `payload()` and closes it with nothing sent, as a full channel set does. */
    async function closedUnsent(store: SettlementStore) {
      await store.claim({
        key,
        network,
        payer,
        nonce,
        fingerprint: fingerprintOf(payload(), requirements),
        paymentPayload: payload(),
        paymentRequirements: requirements,
        createdAt: Date.now(),
      });
      await store.transition(key, "claimed", {
        state: "rejected",
        errorReason: SETTLE_REASONS.noChannelInTime,
        updatedAt: Date.now(),
      });
    }

    it("makes a reopened payment wait for another of its payer and asset (0073)", async () => {
      const { behaviour, land, isSigned } = held();
      const { settle, store, submit } = setup(behaviour);
      await closedUnsent(store);
      const other = settle(second(), requirements);
      await isSigned;

      const reads = vi.spyOn(store, "get");
      const reopening = settle(payload(), requirements);
      // Its reopen was answered busy: it reads the blocker.
      await vi.waitFor(() => expect(reads).toHaveBeenCalledWith(key2));
      // Still closed, and nothing submitted for it: one balance, one settlement at a time.
      expect(await store.get(key)).toMatchObject({ state: "rejected", reopened: 0 });
      expect(submit).toHaveBeenCalledTimes(1);

      land();
      expect((await other).response).toMatchObject({ success: true, transaction: HASH });
      expect((await reopening).response).toMatchObject({ success: true, transaction: HASH_2 });
      expect(await store.get(key)).toMatchObject({ state: "success", reopened: 1 });
      expect(submit).toHaveBeenCalledTimes(2);
    });

    // The floor momentarily below, or the store timing out: nothing was sent and the auth entry
    // is still valid, so the identical payload reopens and settles once it recovers.
    it.each([SETTLE_REASONS.facilitatorUnderfunded, SETTLE_REASONS.spendStoreUnavailable])(
      "reopens a payment %s refused, instead of ending it (0024)",
      async (reason) => {
        const { settle, store, hooks } = setup();
        hooks.beforeSubmit.mockResolvedValueOnce({ allow: false, errorReason: reason });
        const first = await settle(payload(), requirements);
        expect(first.response).toMatchObject({
          errorReason: reason,
          extra: { retryable: true, expirationLedger: EXPIRATION },
        });
        expect(await store.get(key)).toMatchObject({ state: "rejected", reopened: 0 });
        const second = await settle(payload(), requirements);
        expect(second.response).toMatchObject({ success: true });
        expect(await store.get(key)).toMatchObject({ state: "success", reopened: 1 });
      },
    );

    // A budget or a breaker is a deliberate wait or cut-off: the payment ends, and the same
    // payload gets the same answer.
    it.each([SETTLE_REASONS.spendLimitPayer, SETTLE_REASONS.breakerOpenPayer])(
      "ends a payment %s refused (0024)",
      async (reason) => {
        const { settle, store, hooks, submit } = setup();
        hooks.beforeSubmit.mockResolvedValueOnce({ allow: false, errorReason: reason });
        const ended = { errorReason: reason, ...untilExpiry };
        expect((await settle(payload(), requirements)).response).toMatchObject(ended);
        expect((await settle(payload(), requirements)).response).toMatchObject(ended);
        expect(await store.get(key)).toMatchObject({ state: "rejected", reopened: 0 });
        expect(hooks.beforeSubmit).toHaveBeenCalledTimes(1);
        expect(submit).not.toHaveBeenCalled();
      },
    );

    it("answers payer_busy past the budget and leaves a closed record to reopen later", async () => {
      const { behaviour, land, isSigned } = held();
      const { settle, store, submit } = setup(behaviour, { budgetMs: BUDGET_MS });
      await closedUnsent(store);
      const other = settle(second(), requirements);
      await isSigned;

      const busy = await settle(payload(), requirements);
      expect(busy.response).toMatchObject({ errorReason: SETTLE_REASONS.payerBusy, payer });
      expect(await store.get(key)).toMatchObject({ state: "rejected", reopened: 0 });
      expect(submit).toHaveBeenCalledTimes(1);

      land();
      await other;
      await settle.drain();
      expect((await settle(payload(), requirements)).response).toMatchObject({ success: true });
      expect(await store.get(key)).toMatchObject({ state: "success", reopened: 1 });
    });

    it("answers payer_busy past the budget and writes no record", async () => {
      const { behaviour, land, isSigned } = held();
      const { settle, store, submit, metrics } = setup(behaviour, { budgetMs: BUDGET_MS });
      const first = settle(payload(), requirements);
      await isSigned;
      const busy = await settle(second(), requirements);
      expect(busy).toMatchObject({
        key: key2,
        response: {
          success: false,
          errorReason: SETTLE_REASONS.payerBusy,
          payer,
          transaction: "",
          network,
          // Nothing was recorded, signed or sent, so the same payment can be sent again (0024):
          // the answer is retryable, unlike an answer that ended the payment.
          extra: { retryable: true, expirationLedger: EXPIRATION },
        },
      });
      expect(await store.get(key2)).toBeUndefined();
      expect(submit).toHaveBeenCalledTimes(1);
      expect(
        metrics.value("settlement_outcomes_total", {
          result: "error",
          reason: SETTLE_REASONS.payerBusy,
          replay: "false",
        }),
      ).toBe(1);
      // The first lands; the same payment sent again then settles.
      land();
      await first;
      await settle.drain();
      expect((await settle(second(), requirements)).response).toMatchObject({
        success: true,
        transaction: HASH_2,
      });
    });
  });

  describe("when the store can't mark a success answered (ADR 0006)", () => {
    it("answers the success: the payment landed", async () => {
      const { settle, store, lines } = setup();
      vi.spyOn(store, "markSuccessAnswered").mockRejectedValue(new Error("store down"));
      const settled = await settle(payload(), requirements);
      expect(settled.response).toEqual({ success: true, transaction: HASH, network, payer });
      expect(settled.record).toMatchObject({ key, state: "success" });
      expect(lines.join("")).toContain("settlement_record_failed");
    });

    it("answers it once in this process, to concurrent and later repeats alike", async () => {
      const { settle, store } = setup();
      // The mark hangs: each caller waits at most the store's grace.
      vi.spyOn(store, "markSuccessAnswered").mockImplementation(() => new Promise(() => {}));
      const first = await settle(payload(), requirements);
      expect(first.response.success).toBe(true);
      const repeats = await Promise.all([1, 2, 3].map(() => settle(payload(), requirements)));
      expect(repeats.map(({ response }) => response)).toEqual([
        alreadySettled,
        alreadySettled,
        alreadySettled,
      ]);
    });

    it("answers a repeat already_settled from a record marked answered, though its own mark fails", async () => {
      const { settle, store } = setup();
      expect((await settle(payload(), requirements)).response.success).toBe(true);
      expect((await store.get(key))?.successAnsweredAt).toEqual(expect.any(Number));
      vi.spyOn(store, "markSuccessAnswered").mockRejectedValueOnce(new Error("connection reset"));
      // The record it reads already says the success was answered.
      expect((await settle(payload(), requirements)).response).toEqual(alreadySettled);
    });

    it("answers concurrent callers once while the mark is in flight", async () => {
      const { settle, store } = setup(async (opts) => {
        await delay(10);
        return landing()(opts);
      });
      vi.spyOn(store, "markSuccessAnswered").mockImplementation(() => new Promise(() => {}));
      const answers = await Promise.all([1, 2, 3].map(() => settle(payload(), requirements)));
      expect(answers.map(({ response }) => response.success).sort()).toEqual([false, false, true]);
    });

    it("answers a success from the pool's result once too, when the store failed to record it", async () => {
      const { settle, store } = setup();
      vi.spyOn(store, "transition").mockRejectedValue(new Error("store down"));
      expect((await settle(payload(), requirements)).response.success).toBe(true);
      // The record stays `signed` until 0019; say it turned `success` anyway.
      const get = store.get.bind(store);
      vi.spyOn(store, "get").mockImplementation(async (k) => {
        const record = await get(k);
        return record && { ...record, state: "success" };
      });
      vi.spyOn(store, "markSuccessAnswered").mockResolvedValue(true);
      expect((await settle(payload(), requirements)).response).toEqual(alreadySettled);
    });

    it("leaves a success from the pool's result to a repeat when the budget answer replaced it", async () => {
      let land!: () => void;
      const lands = new Promise<void>((resolve) => (land = resolve));
      const { settle, store } = setup(
        async (opts) => {
          await opts.onSigned?.(HASH, BOUNDS);
          await lands;
          return result();
        },
        { budgetMs: BUDGET_MS },
      );
      const transition = vi.spyOn(store, "transition");
      const answered = await settle(payload(), requirements);
      expect(answered.response).toMatchObject({
        errorReason: SETTLE_REASONS.pending,
        transaction: HASH,
      });
      // The success lands after the budget answer, and the store fails to record it.
      transition.mockRejectedValue(new Error("store down"));
      land();
      await settle.drain();
      expect(transition).toHaveBeenCalledWith(
        key,
        "signed",
        expect.objectContaining({ state: "success" }),
        undefined,
        0,
      );
      // The record turns `success` later (0019, or a write whose client timed out).
      const get = store.get.bind(store);
      vi.spyOn(store, "get").mockImplementation(async (k) => {
        const record = await get(k);
        return record && { ...record, state: "success" };
      });
      vi.spyOn(store, "markSuccessAnswered").mockResolvedValue(true);
      expect((await settle(payload(), requirements)).response).toEqual({
        success: true,
        transaction: HASH,
        network,
        payer,
      });
    });

    it("leaves a success that lands after the pool's pending result to a repeat", async () => {
      const { settle, store } = setup(async (opts) => {
        await opts.onSigned?.(HASH, BOUNDS);
        return result("pending");
      });
      vi.spyOn(store, "transition").mockRejectedValue(new Error("store down"));
      expect((await settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.pending,
        transaction: HASH,
      });
      await settle.drain();
      // The transaction lands and the record turns `success` later (0019).
      const get = store.get.bind(store);
      vi.spyOn(store, "get").mockImplementation(async (k) => {
        const record = await get(k);
        return record && { ...record, state: "success" };
      });
      vi.spyOn(store, "markSuccessAnswered").mockResolvedValue(true);
      expect((await settle(payload(), requirements)).response).toEqual({
        success: true,
        transaction: HASH,
        network,
        payer,
      });
    });

    it("leaves a success from the pool's result to a repeat when the client left before it", async () => {
      const gone = new AbortController();
      const { settle, store } = setup(async (opts) => {
        await opts.onSigned?.(HASH, BOUNDS);
        // The client leaves before the pool's success answers it.
        gone.abort();
        return result();
      });
      vi.spyOn(store, "transition").mockRejectedValue(new Error("store down"));
      await settle(payload(), requirements, gone.signal);
      await settle.drain();
      // The record turns `success` later (0019), and nobody was answered its success yet.
      const get = store.get.bind(store);
      vi.spyOn(store, "get").mockImplementation(async (k) => {
        const record = await get(k);
        return record && { ...record, state: "success" };
      });
      vi.spyOn(store, "markSuccessAnswered").mockResolvedValue(true);
      expect((await settle(payload(), requirements)).response).toEqual({
        success: true,
        transaction: HASH,
        network,
        payer,
      });
    });
  });

  it("answers pending with the hash of an uncertain send when the store fails, its reads too", async () => {
    const { settle, store } = setup(async (opts) => {
      await opts.onSigned?.(HASH, BOUNDS);
      throw Object.assign(new Error("connection reset"), {
        attempts: [{ hash: HASH, sent: "unknown" }],
      });
    });
    // The known-key lookup works; every read after the send doesn't.
    const get = store.get.bind(store);
    vi.spyOn(store, "get").mockImplementationOnce(get).mockRejectedValue(new Error("store down"));
    expect((await settle(payload(), requirements)).response).toEqual({
      success: false,
      errorReason: SETTLE_REASONS.pending,
      payer,
      transaction: HASH,
      network,
    });
  });

  it.each([
    ["failed", SETTLE_REASONS.failed],
    ["pending", SETTLE_REASONS.pending],
  ] as const)(
    "answers a %s result with its hash when the store fails to record it",
    async (status, errorReason) => {
      const { settle, store } = setup(landing(status));
      vi.spyOn(store, "transition").mockRejectedValue(new Error("store down"));
      const settled = await settle(payload(), requirements);
      expect(settled.response).toEqual({
        success: false,
        errorReason,
        payer,
        transaction: HASH,
        network,
        ...(status === "failed" && untilExpiry),
      });
      expect(settled.record).toBeUndefined();
    },
  );

  describe("a repeat while the store fails", () => {
    /** A first call that ends `pending` with the hash, then the store as `fail` sets it. */
    async function pendingThen(fail: (store: SettlementStore) => void) {
      const s = setup(landing("pending"), { settleTimeoutMs: 30 });
      await s.settle(payload(), requirements);
      const get = s.store.get.bind(s.store);
      const spy = vi.spyOn(s.store, "get").mockImplementationOnce(get);
      fail(s.store);
      return { ...s, spy };
    }

    it("keeps the last record when a poll's read fails, and logs it", async () => {
      const { settle, lines } = await pendingThen((store) =>
        vi.mocked(store.get).mockRejectedValue(new Error("store down")),
      );
      expect((await settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.pending,
        transaction: HASH,
      });
      expect(lines.join("")).toContain("settlement_record_failed");
    });

    it("answers within the settle timeout and the grace when a poll's read hangs", async () => {
      const { settle } = await pendingThen((store) =>
        vi.mocked(store.get).mockImplementation(() => new Promise(() => {})),
      );
      const answer = await Promise.race([
        settle(payload(), requirements).then(({ response }) => response),
        // The grace, with a second of room for a loaded machine.
        delay(STORE_GRACE_MS + 1_000).then(() => "hung"),
      ]);
      expect(answer).toMatchObject({ errorReason: SETTLE_REASONS.pending, transaction: HASH });
    });

    it("never says sign a new payment for an unsigned record it couldn't end", async () => {
      // The refusal couldn't be stored, so the record stays `claimed` with no hash.
      const s = setup(landing(), { budgetMs: BUDGET_MS });
      s.hooks.beforeSubmit.mockResolvedValueOnce({ allow: false, errorReason: "over_budget" });
      vi.spyOn(s.store, "transition").mockRejectedValue(new Error("store down"));
      await s.settle(payload(), requirements);
      // The repeat waits out the first call's budget on real time, then tries to end the record.
      // It can't either: the record may still be signed elsewhere.
      expect((await s.settle(payload(), requirements)).response).toMatchObject({
        success: false,
        errorReason: SETTLE_REASONS.pending,
        transaction: "",
      });
    });
  });

  describe("settle budget (ADR 0011)", () => {
    // The budget runs out on real time. A test that names the step it runs out in holds that step
    // until the answer is out, then lets it go and waits for the call to end (`drain`), so no
    // write of it reaches the next test's record.

    it("answers settlement_pending with the hash once the budget runs out after signing, and catalogs a late success", async () => {
      let land!: () => void;
      const lands = new Promise<void>((resolve) => (land = resolve));
      const { settle, store, hooks } = setup(
        async (opts) => {
          await opts.onSigned?.(HASH, BOUNDS);
          await lands;
          return result();
        },
        { budgetMs: BUDGET_MS },
      );
      expect((await settle(payload(), requirements)).response).toMatchObject({
        errorReason: "settlement_pending",
        transaction: HASH,
      });
      land();
      await settle.drain();
      expect((await store.get(key))?.state).toBe("success");
      // One origin for the one transition: both hooks say `resolved`.
      expect(hooks.onSuccess).toHaveBeenCalledWith(expect.anything(), "resolved");
      expect(hooks.onFinal).toHaveBeenCalledExactlyOnceWith(expect.anything(), "resolved");
    });

    it("runs onSuccess for a late result only when it is a success this call won", async () => {
      const cases = [
        ["a late failure", "failed", false],
        ["a late success another writer recorded first", "success", true],
        ["a late success this call recorded", "success", false],
      ] as const;
      for (const [name, late, lost] of cases) {
        await db.empty();
        fence = await holdLease(db.stores().settlements);
        let land!: () => void;
        const lands = new Promise<void>((resolve) => (land = resolve));
        const { settle, store, hooks } = setup(
          async (opts) => {
            await opts.onSigned?.(HASH, BOUNDS);
            await lands;
            return result(late);
          },
          { budgetMs: BUDGET_MS },
        );
        expect((await settle(payload(), requirements)).response, name).toMatchObject({
          errorReason: SETTLE_REASONS.pending,
          transaction: HASH,
        });
        // E.g. a reconciliation sweep, which runs its own hooks.
        if (lost)
          await store.transition(key, "signed", { state: "success", updatedAt: Date.now() });
        land();
        await settle.drain();
        if (late === "success" && !lost) {
          expect(hooks.onSuccess, name).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ key, state: "success", hashes: [HASH] }),
            "resolved",
          );
        } else {
          expect(hooks.onSuccess, name).not.toHaveBeenCalled();
        }
      }
      // Three real budgets in one test.
    }, 10_000);

    it("answers a success that lands as the budget runs out with the record, for the header", async () => {
      let answer!: (landed: SubmitResult) => void;
      const { settle, store } = setup(
        async (opts) => {
          await opts.onSigned?.(HASH, BOUNDS);
          return new Promise<SubmitResult>((resolve) => (answer = resolve));
        },
        { budgetMs: BUDGET_MS },
      );
      // The pool's success is recorded just as the budget's compare-and-set runs.
      const transition = store.transition.bind(store);
      vi.spyOn(store, "transition").mockImplementation(async (k, expected, update) => {
        if (expected === "claimed" && update.state === "rejected") {
          await transition(k, "signed", { state: "success", updatedAt: Date.now() });
        }
        return transition(k, expected, update);
      });
      const settled = await settle(payload(), requirements);
      expect(settled.response).toMatchObject({ success: true, transaction: HASH });
      expect(settled.record?.state).toBe("success");
      // The pool's own answer comes after the record turned final.
      answer(result());
      await settle.drain();
    });

    it("ends the record and answers a timeout when the budget runs out before anything was signed; with one ledger left the client waits for it, then signs a new payment", async () => {
      let ledger = CURRENT;
      let noChannel!: (error: Error) => void;
      const { settle, store, hooks, metrics } = setup(
        () => new Promise((_, reject) => (noChannel = reject)),
        { budgetMs: BUDGET_MS, latestLedger: async () => ledger },
      );
      expect((await settle(payload(), requirements)).response).toMatchObject({
        success: false,
        errorReason: SETTLE_REASONS.timeout,
        transaction: "",
        extra: { retryable: true, expirationLedger: EXPIRATION },
      });
      expect(await store.get(key)).toMatchObject({
        state: "rejected",
        errorReason: SETTLE_REASONS.timeout,
      });
      expect(hooks.onFinal).toHaveBeenCalledTimes(1);
      // With one ledger left, too few for the pool, a retry gets the same answer, now not
      // retryable: wait for ledger EXPIRATION to close, then sign again. The record stays final.
      ledger = EXPIRATION - 1;
      expect((await settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.timeout,
        errorMessage: expect.stringContaining("sign a new payment"),
        extra: { retryable: false, expirationLedger: EXPIRATION },
      });
      // The pool's wait for a channel ends at the deadline it was given: its late refusal
      // leaves the final record as it is.
      noChannel(new QueueTimeoutError("x"));
      await settle.drain();
      expect(hooks.onFinal).toHaveBeenCalledTimes(1);
      expect(metrics.value("settlement_budget_exhausted_total", { signed: "false" })).toBe(1);
    });

    it("never sends what it answered as timed out: the late onSigned rejects", async () => {
      let sign!: () => void;
      const signing = new Promise<void>((resolve) => (sign = resolve));
      let signed: unknown = "not called";
      const { settle, store } = setup(
        async (opts) => {
          await signing;
          signed = await Promise.resolve(opts.onSigned!(HASH, BOUNDS)).then(
            () => "stored",
            (error: unknown) => error,
          );
          // As the pool does: an envelope whose hook threw is not sent.
          throw Object.assign(new SignedHookError("onSigned failed", { cause: signed }), {
            attempts: [{ hash: HASH, sent: "no" }],
          });
        },
        { budgetMs: BUDGET_MS },
      );
      expect((await settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.timeout,
      });
      sign();
      await settle.drain();
      // The pool sends only after `onSigned` resolves; it rejects, so nothing is sent.
      expect(signed).toBeInstanceOf(Error);
      expect(await store.get(key)).toMatchObject({ state: "rejected", hashes: [] });
    });

    it("refuses to sign a record another writer ended, within the budget too", async () => {
      let sign!: () => void;
      const signing = new Promise<void>((resolve) => (sign = resolve));
      let signed: unknown = "not called";
      const { settle, store } = setup(
        async (opts) => {
          await signing;
          signed = await Promise.resolve(opts.onSigned!(HASH, BOUNDS)).then(
            () => "stored",
            (error: unknown) => error,
          );
          return result();
        },
        { budgetMs: 5_000 },
      );
      const settled = settle(payload(), requirements);
      await vi.waitFor(async () => expect((await store.get(key))?.state).toBe("claimed"));
      // E.g. a repeat past the budget on another instance (`endUnsigned`).
      await store.transition(key, "claimed", {
        state: "rejected",
        errorReason: SETTLE_REASONS.timeout,
        updatedAt: Date.now(),
      });
      sign();
      await settled;
      expect(signed).toBeInstanceOf(Error);
    });

    it("refuses a rebuild's new hash once the budget answer named the first", async () => {
      let rebuild!: () => void;
      let second: unknown = "not called";
      const { settle, store } = setup(
        async (opts) => {
          await opts.onSigned?.(HASH, BOUNDS);
          // `txBadSeq`: the pool rebuilds and signs a new envelope.
          await new Promise<void>((resolve) => (rebuild = resolve));
          second = await Promise.resolve(opts.onSigned!("b".repeat(64), BOUNDS)).then(
            () => "stored",
            (error: unknown) => error,
          );
          // As the pool does: the first envelope was refused, the rebuild's hook threw.
          throw Object.assign(new SignedHookError("onSigned failed", { cause: second }), {
            attempts: [
              { hash: HASH, sent: "yes" },
              { hash: "b".repeat(64), sent: "no" },
            ],
          });
        },
        { budgetMs: BUDGET_MS },
      );
      expect((await settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.pending,
        transaction: HASH,
      });
      rebuild();
      await settle.drain();
      expect(second).toBeInstanceOf(Error);
      expect((await store.get(key))?.hashes).toEqual([HASH]);
    });

    it("refuses a rebuild's hash whose write ended after the budget answer named the first", async () => {
      const second = "b".repeat(64);
      let rebuilt: unknown = "not called";
      const { settle, store } = setup(
        async (opts) => {
          await opts.onSigned?.(HASH, BOUNDS);
          // `txBadSeq`: the pool rebuilds and signs a new envelope before the budget ends.
          rebuilt = await Promise.resolve(opts.onSigned!(second, BOUNDS)).then(
            () => "sent",
            (error: unknown) => error,
          );
          return result("pending");
        },
        { budgetMs: BUDGET_MS },
      );
      // The second hash reaches the store only after the budget answer has read the first.
      let answered!: () => void;
      const budgetAnswer = new Promise<void>((resolve) => (answered = resolve));
      const addHash = store.addHash.bind(store);
      vi.spyOn(store, "addHash").mockImplementation(async (...args) => {
        if (args[1] === second) await budgetAnswer;
        return addHash(...args);
      });
      const { response } = await settle(payload(), requirements);
      answered();
      expect(response).toMatchObject({
        errorReason: SETTLE_REASONS.pending,
        transaction: HASH,
      });
      await settle.drain();
      // The seller tracks the first hash, so the second is not sent.
      expect(rebuilt).toBeInstanceOf(Error);
    });

    it("sends no named hash once the lease is lost while the budget answer reads the store", async () => {
      let held = true;
      let signed: unknown = "not called";
      const { settle, store } = setup(
        async (opts) => {
          signed = await Promise.resolve(opts.onSigned!(HASH, BOUNDS)).then(
            () => "sent",
            (error: unknown) => error,
          );
          // As the pool does: an envelope whose hook threw is not sent.
          throw Object.assign(new SignedHookError("onSigned failed", { cause: signed }), {
            attempts: [{ hash: HASH, sent: "no" }],
          });
        },
        { budgetMs: BUDGET_MS, lease: () => (held ? fence : undefined) },
      );
      // The hash is stored at once, but the store answers only after the budget answer started.
      let reply!: () => void;
      const replied = new Promise<void>((resolve) => (reply = resolve));
      let written = false;
      const addHash = store.addHash.bind(store);
      vi.spyOn(store, "addHash").mockImplementation(async (...args) => {
        const added = await addHash(...args);
        written = true;
        await replied;
        return added;
      });
      // The budget answer's read of the record is slow, and the lease lapses meanwhile.
      let reading!: () => void;
      const reads = new Promise<void>((resolve) => (reading = resolve));
      let open!: () => void;
      const opened = new Promise<void>((resolve) => (open = resolve));
      const get = store.get.bind(store);
      vi.spyOn(store, "get").mockImplementation(async (...args) => {
        if (written) {
          reading();
          await opened;
        }
        return get(...args);
      });
      const settled = settle(payload(), requirements);
      await reads;
      reply();
      held = false;
      open();
      expect((await settled).response).toMatchObject({
        errorReason: SETTLE_REASONS.pending,
        transaction: HASH,
      });
      await settle.drain();
      // Another process may hold the channel now (0025 decision 22): the hash is not sent.
      expect(signed).toBeInstanceOf(LeaseLostError);
    });

    it("sends the hash a store-failed budget answer named only if its write lands", async () => {
      for (const lands of [true, false]) {
        await db.empty();
        fence = await holdLease(db.stores().settlements);
        let signed: unknown = "not called";
        const { settle, store } = setup(
          async (opts) => {
            signed = await Promise.resolve(opts.onSigned!(HASH, BOUNDS)).then(
              () => "sent",
              (error: unknown) => error,
            );
            return result("pending");
          },
          { budgetMs: BUDGET_MS },
        );
        // The budget answer can't read the store, so it names the hash being written.
        vi.spyOn(store, "transition").mockRejectedValue(new Error("store down"));
        let answered!: () => void;
        const budgetAnswer = new Promise<void>((resolve) => (answered = resolve));
        const addHash = store.addHash.bind(store);
        vi.spyOn(store, "addHash").mockImplementation(async (...args) => {
          await budgetAnswer;
          return lands ? addHash(...args) : false;
        });
        const { response } = await settle(payload(), requirements);
        answered();
        expect(response).toMatchObject({
          errorReason: SETTLE_REASONS.pending,
          transaction: HASH,
        });
        await settle.drain();
        if (lands) expect(signed).toBe("sent");
        else expect(signed).toBeInstanceOf(Error);
      }
    });

    it("names no hash in a budget answer when the lease stopped the call before its write", async () => {
      let stop!: (error: Error) => void;
      const { settle, store } = setup(
        async (opts) => {
          await Promise.resolve(opts.onSigned?.(HASH, BOUNDS)).catch(() => {});
          return new Promise<SubmitResult>((_, reject) => (stop = reject));
        },
        { budgetMs: BUDGET_MS, lease: () => undefined },
      );
      vi.spyOn(store, "transition").mockRejectedValue(new Error("store down"));
      const { response } = await settle(payload(), requirements);
      expect(response).toMatchObject({ errorReason: SETTLE_REASONS.timeout, transaction: "" });
      stop(new SignedHookError("onSigned failed", { cause: new LeaseLostError() }));
      await settle.drain();
    });

    it("answers from what the call knows when the store fails as the budget runs out", async () => {
      for (const signs of [false, true]) {
        await db.empty();
        fence = await holdLease(db.stores().settlements);
        let stop!: (error: Error) => void;
        const { settle, store, lines } = setup(
          async (opts) => {
            if (signs) await opts.onSigned?.(HASH, BOUNDS);
            return new Promise<SubmitResult>((_, reject) => (stop = reject));
          },
          { budgetMs: BUDGET_MS },
        );
        vi.spyOn(store, "transition").mockRejectedValue(new Error("store down"));
        const { response } = await settle(payload(), requirements);
        expect(response).toMatchObject(
          signs
            ? { errorReason: SETTLE_REASONS.pending, transaction: HASH }
            : { errorReason: SETTLE_REASONS.timeout, transaction: "" },
        );
        expect(lines.join("")).toContain("settlement_record_failed");
        // The pool's wait ends: for a channel before signing, for the send's answer after.
        stop(
          signs
            ? Object.assign(new Error("connection reset"), {
                attempts: [{ hash: HASH, sent: "unknown" }],
              })
            : new QueueTimeoutError("x"),
        );
        await settle.drain();
      }
    });

    it("answers within the budget when the store or beforeSubmit doesn't answer", async () => {
      const hung = () => new Promise<never>(() => {});
      let allow = () => {};
      const cases: [string, (s: ReturnType<typeof setup>) => void][] = [
        ["beforeSubmit", (s) => s.hooks.beforeSubmit.mockImplementationOnce(hung)],
        [
          "the budget's write",
          (s) => {
            // The hook allows only once the budget's write has hung past the store's grace.
            s.hooks.beforeSubmit.mockImplementationOnce(
              () => new Promise((resolve) => (allow = () => resolve({ allow: true }))),
            );
            vi.spyOn(s.store, "transition").mockImplementation(hung);
          },
        ],
      ];
      for (const [name, hang] of cases) {
        await db.empty();
        fence = await holdLease(db.stores().settlements);
        const s = setup(landing(), { budgetMs: BUDGET_MS });
        hang(s);
        const started = Date.now();
        const { response } = await s.settle(payload(), requirements);
        // The budget, then at most the store's grace: not a hang. The last second is room for a
        // loaded machine's timers and database.
        expect(Date.now() - started, name).toBeLessThan(BUDGET_MS + STORE_GRACE_MS + 1_000);
        expect(response, name).toMatchObject({ errorReason: SETTLE_REASONS.timeout });
        expect(s.submit, name).not.toHaveBeenCalled();
        allow();
      }
    }, 10_000);

    it("answers a timeout without claiming when the checks outlast the budget", async () => {
      // E.g. upstream verify failing over across every RPC URL, then the ledger read.
      const slow: Check = () => new Promise(() => {});
      const { settle, store, submit } = setup(landing(), { budgetMs: BUDGET_MS, check: slow });
      expect((await settle(payload(), requirements)).response).toMatchObject({
        success: false,
        errorReason: SETTLE_REASONS.timeout,
      });
      expect(submit).not.toHaveBeenCalled();
      // Nothing is recorded, so the same payment can be sent again as it is.
      expect(await store.get(key)).toBeUndefined();
    });

    it.each([
      new UpstreamTimeoutError("upstream verify gave no answer within 10000 ms"),
      new RpcUnavailableError("every RPC endpoint failed"),
    ])(
      "answers rpc_unavailable without claiming when the checks' RPC gave no answer: $name",
      async (error) => {
        const check: Check = async () => {
          throw error;
        };
        const { settle, store, submit } = setup(landing(), { check });
        expect((await settle(payload(), requirements)).response).toMatchObject({
          success: false,
          errorReason: SETTLE_REASONS.rpcUnavailable,
        });
        expect(submit).not.toHaveBeenCalled();
        // Nothing is recorded, so the same payment can be sent again as it is.
        expect(await store.get(key)).toBeUndefined();
      },
    );

    it("answers a timeout without claiming when the checks end just as the budget does", async () => {
      // The checks hold the thread for a whole budget, so their answer is in before the budget's
      // timer can fire: they end in time, with no budget left.
      const check: Check = async (p, r) => {
        const end = Date.now() + BUDGET_MS;
        while (Date.now() < end);
        return passing(p, r);
      };
      const { settle, store } = setup(landing(), { budgetMs: BUDGET_MS, check });
      expect((await settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.timeout,
      });
      expect(await store.get(key)).toBeUndefined();
    });

    it("gives the claim at least the store's grace when the checks left almost no budget", async () => {
      // The checks hold the thread for all but the last fifth of the budget, counted from before
      // the call, so they end in time whatever the machine's load.
      let started = 0;
      const check: Check = async (p, r) => {
        const checked = passing(p, r);
        while (Date.now() < started + BUDGET_MS * 0.8);
        return checked;
      };
      const { settle, store } = setup(landing(), { budgetMs: BUDGET_MS, check });
      // The claim is stored at once, but answers only half a budget after the budget's end:
      // bounded by what was left, it would be a 500 that still lands.
      const claim = store.claim.bind(store);
      vi.spyOn(store, "claim").mockImplementation(async (settlement) => {
        const claimed = await claim(settlement);
        await delay(settlement.createdAt + BUDGET_MS * 1.5 - Date.now());
        return claimed;
      });
      started = Date.now();
      await expect(settle(payload(), requirements)).resolves.toBeDefined();
      expect(await store.get(key)).toBeDefined();
    });

    it("runs onFinal only after a beforeSubmit past the budget settles, so a late reservation is released", async () => {
      const order: string[] = [];
      let answer!: () => void;
      const { settle, hooks } = setup(landing(), { budgetMs: BUDGET_MS });
      hooks.beforeSubmit.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            answer = () => {
              order.push("reserved");
              resolve({ allow: true });
            };
          }),
      );
      hooks.onFinal.mockImplementation(async () => {
        order.push("onFinal");
      });
      expect((await settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.timeout,
      });
      // The budget's write is done: only the hook's answer may run onFinal now.
      expect(hooks.onFinal).not.toHaveBeenCalled();
      answer();
      await vi.waitFor(() => expect(order).toEqual(["reserved", "onFinal"]));
    });

    it("sends the hash whose write ended after the budget answer named it", async () => {
      let signed: unknown = "not called";
      const { settle, store } = setup(
        async (opts) => {
          signed = await Promise.resolve(opts.onSigned!(HASH, BOUNDS)).then(
            () => "stored",
            (error: unknown) => error,
          );
          // As the pool does once `onSigned` stored the hash: sent, not landed yet.
          return result("pending");
        },
        { budgetMs: BUDGET_MS },
      );
      // The hash is stored at once, but the store answers only after the budget answer.
      let answered!: () => void;
      const budgetAnswer = new Promise<void>((resolve) => (answered = resolve));
      const addHash = store.addHash.bind(store);
      vi.spyOn(store, "addHash").mockImplementation(async (...args) => {
        const added = await addHash(...args);
        await budgetAnswer;
        return added;
      });
      const { response } = await settle(payload(), requirements);
      answered();
      expect(response).toMatchObject({
        errorReason: SETTLE_REASONS.pending,
        transaction: HASH,
      });
      await settle.drain();
      expect(signed).toBe("stored");
    });

    it("ends a repeat's wait by its own budget, after a slow lookup", async () => {
      const { settle, store } = setup(landing("pending"), {
        budgetMs: BUDGET_MS,
        settleTimeoutMs: BUDGET_MS,
      });
      await settle(payload(), requirements);
      // The repeat's known-key lookup takes half its budget, and its first poll read answers only
      // once that budget has ended. The settle timeout, counted from the hash it saw after the
      // lookup, runs half a budget more: a wait bounded by it would poll again.
      const get = store.get.bind(store);
      let lookupAt = 0;
      let reads = 0;
      let readsPastBudget = 0;
      vi.spyOn(store, "get").mockImplementation(async (k) => {
        reads++;
        if (reads === 1) {
          lookupAt = Date.now();
          const [record] = await Promise.all([get(k), delay(BUDGET_MS / 2)]);
          return record;
        }
        if (reads > 2) {
          readsPastBudget++;
          return get(k);
        }
        const record = await get(k);
        // 10 ms more: a Node timer can fire 1 ms early, and the budget would not have ended yet.
        await delay(lookupAt + BUDGET_MS + 10 - Date.now());
        return record;
      });
      const started = Date.now();
      expect((await settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.pending,
      });
      // Its budget, not the settle timeout counted from the hash it saw after the lookup.
      expect(Date.now() - started).toBeGreaterThanOrEqual(BUDGET_MS);
      expect(readsPastBudget).toBe(0);
    });

    it("submits nothing when the checks and beforeSubmit used up the budget", async () => {
      const { settle, submit, store, hooks } = setup(landing(), { budgetMs: BUDGET_MS });
      // The hook holds the thread until its deadline, so it allows before the budget's timer can
      // fire, with no budget left.
      hooks.beforeSubmit.mockImplementationOnce(async ({ deadline }) => {
        while (Date.now() < deadline);
        return { allow: true };
      });
      expect((await settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.timeout,
      });
      expect(submit).not.toHaveBeenCalled();
      expect((await store.get(key))?.state).toBe("rejected");
    });

    it("counts a repeat's settle timeout from the hash it first sees, not from its start", async () => {
      // The first call signs only once the settle timeout from the repeat's start has passed, and
      // lands only once the repeat has seen its hash, so only a wrong count ends the repeat's
      // wait before the landing.
      const SETTLE_TIMEOUT_MS = 1_000;
      let sign!: () => void;
      const signing = new Promise<void>((resolve) => (sign = resolve));
      let land!: () => void;
      const landed = new Promise<void>((resolve) => (land = resolve));
      const { settle, store, submit } = setup(
        async (opts) => {
          await signing;
          await opts.onSigned?.(HASH, BOUNDS);
          await landed;
          return result("success");
        },
        { settleTimeoutMs: SETTLE_TIMEOUT_MS },
      );
      const first = settle(payload(), requirements);
      await vi.waitFor(async () => expect(await store.get(key)).toBeDefined());
      const get = store.get.bind(store);
      let sawHash!: () => void;
      const hashSeen = new Promise<void>((resolve) => (sawHash = resolve));
      const reads = vi.spyOn(store, "get").mockImplementation(async (k) => {
        const record = await get(k);
        if (record?.hashes.length) sawHash();
        return record;
      });
      const started = Date.now();
      const repeat = settle(payload(), requirements);
      // Past the settle timeout from its start: two more polls show it still waits, unsigned.
      await vi.waitFor(() => expect(Date.now() - started).toBeGreaterThan(SETTLE_TIMEOUT_MS), {
        timeout: SETTLE_TIMEOUT_MS + 1_000,
      });
      const polled = reads.mock.calls.length;
      await vi.waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(polled + 1));
      sign();
      await hashSeen;
      land();
      const answers = [(await repeat).response, (await first).response];
      expect(answers.filter((response) => response.success)).toHaveLength(1);
      expect(answers).toContainEqual(alreadySettled);
      expect(submit).toHaveBeenCalledTimes(1);
    });

    it("ends an unsigned record a repeat finds past the first call's budget, at once", async () => {
      // The refusal couldn't be stored, so the record stays `claimed` with no hash.
      const { settle, store, hooks } = setup(landing(), { budgetMs: BUDGET_MS });
      hooks.beforeSubmit.mockResolvedValueOnce({ allow: false, errorReason: "over_budget" });
      vi.spyOn(store, "transition").mockRejectedValueOnce(new Error("store down"));
      await settle(payload(), requirements);
      const claimed = await store.get(key);
      expect(claimed?.state).toBe("claimed");
      // Wait out the first call's budget.
      await delay(claimed!.createdAt + BUDGET_MS + 10 - Date.now());
      // Anchored on the claim, not on the repeat's own start: it answers without waiting its own
      // budget.
      const started = Date.now();
      expect((await settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.timeout,
      });
      expect(Date.now() - started).toBeLessThan(BUDGET_MS);
      expect(await store.get(key)).toMatchObject({
        state: "rejected",
        errorReason: SETTLE_REASONS.timeout,
      });
      expect(await store.addHash(key, HASH, await holdLease(store), Date.now())).toBe(false);
    });

    describe("a repeat that lost the claim to a call that started after it", () => {
      /**
       * The loser's checks hold the thread for all but the last tenth of its budget, so its claim
       * gets the store's grace. The claim waits past the loser's budget; only then does the winner
       * start, and claim first. The loser answers right after its claim loses: a few database
       * round trips into the winner's budget, which ends a whole budget after the winner started.
       */
      const race = (behaviour: Behaviour) => {
        const started = Date.now();
        let checkedAt = 0;
        let checks = 0;
        const lateFirst: Check = async (...args) => {
          const checked = passing(...args);
          if (checks++ === 0) {
            checkedAt = Date.now();
            while (Date.now() < started + BUDGET_MS * 0.9);
          }
          return checked;
        };
        const ctx = setup(behaviour, { budgetMs: BUDGET_MS, check: lateFirst });
        let loserWaits!: () => void;
        const loserWaiting = new Promise<void>((resolve) => (loserWaits = resolve));
        let winnerClaimed!: () => void;
        const winnersClaim = new Promise<void>((resolve) => (winnerClaimed = resolve));
        const claimInStore = ctx.store.claim.bind(ctx.store);
        let claims = 0;
        vi.spyOn(ctx.store, "claim").mockImplementation(async (settlement) => {
          if (claims++ > 0) {
            const claimed = await claimInStore(settlement);
            winnerClaimed();
            return claimed;
          }
          await delay(checkedAt + BUDGET_MS - Date.now());
          loserWaits();
          await winnersClaim;
          return claimInStore(settlement);
        });
        const loser = ctx.settle(payload(), requirements);
        const winner = loserWaiting.then(() => ctx.settle(payload(), requirements));
        return { ...ctx, loser, winner };
      };

      it("leaves the record to the winner while its budget runs: a late reservation is released after it", async () => {
        const order: string[] = [];
        let reserve!: () => void;
        const { hooks, loser, winner } = race(landing());
        hooks.beforeSubmit.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              reserve = () => {
                order.push("reserved");
                resolve({ allow: true });
              };
            }),
        );
        hooks.onFinal.mockImplementation(async () => {
          order.push("onFinal");
        });
        // Past its own budget, before the winner's ends, and with no hash.
        expect((await loser).response).toMatchObject({
          errorReason: SETTLE_REASONS.pending,
          errorMessage: "not signed yet: repeat the same payment",
          transaction: "",
        });
        expect(hooks.onFinal).not.toHaveBeenCalled();
        // The winner's budget runs out on real time while its hook still holds.
        expect((await winner).response).toMatchObject({ errorReason: SETTLE_REASONS.timeout });
        reserve();
        await vi.waitFor(() => expect(order).toEqual(["reserved", "onFinal"]));
      });

      it("lets the winner sign after the loser answered, while its own budget runs", async () => {
        const run = race(async (opts) => {
          await run.loser;
          return landing()(opts);
        });
        expect((await run.loser).response).toMatchObject({ errorReason: SETTLE_REASONS.pending });
        expect((await run.winner).response).toMatchObject({ success: true, transaction: HASH });
        expect(await run.store.get(key)).toMatchObject({ state: "success", hashes: [HASH] });
      });
    });

    it("stops the wait for a channel at the auth expiry when it comes before the budget", async () => {
      const { settle, submit } = setup(landing(), { budgetMs: 600_000, ledgerMs: 1_000 });
      const before = Date.now();
      await settle(payload(), requirements);
      const deadline = submit.mock.calls[0]![1]!.deadline!;
      // 12 ledgers left at an assumed 1 s each.
      expect(deadline - before).toBeGreaterThanOrEqual(12_000);
      expect(deadline - before).toBeLessThan(13_000);
    });
  });

  describe("a repeat of a payment nothing was sent for (0073)", () => {
    /** What the first call's late `onSigned` got: an error once a reopen took the record. */
    let late: unknown;
    beforeEach(() => {
      late = "not called";
    });
    /**
     * The first call's pool signing late, as the real pool does it: `onSigned`, and on its refusal
     * `submit()` rejects with `SignedHookError`, which reaches the call's own `finish`.
     */
    const lateSign = async (opts: SubmitOptions): Promise<SubmitResult> => {
      try {
        await opts.onSigned!(HASH, BOUNDS);
      } catch (error) {
        late = error;
        throw Object.assign(new SignedHookError(`onSigned failed, so ${HASH} was not sent`), {
          cause: error,
          attempts: [{ hash: HASH, sent: "no" }],
        });
      }
      late = "stored";
      // Only a test that fails stores the late hash: its call still ends, as a pending one.
      return result("pending");
    };

    /** The pool finds no channel in time once, then lands. */
    const noChannelThenLanding = (): Behaviour => {
      let calls = 0;
      return async (opts) => {
        if (calls++ === 0) throw new QueueTimeoutError("x");
        return landing()(opts);
      };
    };

    it("reopens the record for the identical payload while its auth entry is valid, and settles it once", async () => {
      const { settle, store, hooks, submit, lines, metrics } = setup(noChannelThenLanding());
      expect((await settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.noChannelInTime,
        extra: { retryable: true, expirationLedger: EXPIRATION },
      });

      const settled = await settle(payload(), requirements);
      expect(settled.response).toEqual({ success: true, transaction: HASH, network, payer });
      expect(settled.replay).toBeUndefined();
      expect(await store.get(key)).toMatchObject({
        state: "success",
        hashes: [HASH],
        reopened: 1,
      });
      expect(submit).toHaveBeenCalledTimes(2);
      expect(hooks.beforeSubmit.mock.calls.map(([context]) => context.reopened)).toEqual([0, 1]);
      expect(hooks.onFinal).toHaveBeenCalledTimes(2);
      expect(lines.map((line) => JSON.parse(line))).toContainEqual(
        expect.objectContaining({
          event: "settlement_reopened",
          settlementKey: key,
          errorReason: SETTLE_REASONS.noChannelInTime,
          reopened: 1,
        }),
      );
      expect(
        metrics.value("settlement_reopened_total", { reason: SETTLE_REASONS.noChannelInTime }),
      ).toBe(1);
      // Settled: a third call is a repeat of a success, never another reopen.
      expect((await settle(payload(), requirements)).response).toEqual(alreadySettled);
      expect(submit).toHaveBeenCalledTimes(2);
    });

    it("settles the identical payload once the signer is back, after it failed to sign (0036)", async () => {
      let calls = 0;
      const { settle, store, submit } = setup(async (opts) => {
        if (calls++ === 0) throw new SigningError("transaction", "OpenBao is sealed");
        return landing()(opts);
      });
      expect((await settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.transactionSigning,
        extra: { retryable: true, expirationLedger: EXPIRATION },
      });

      expect((await settle(payload(), requirements)).response).toEqual({
        success: true,
        transaction: HASH,
        network,
        payer,
      });
      expect(await store.get(key)).toMatchObject({ state: "success", reopened: 1 });
      expect(submit).toHaveBeenCalledTimes(2);
    });

    it("reopens once when the identical payload comes back twice at the same time", async () => {
      const { settle, store, submit, metrics } = setup(noChannelThenLanding());
      await settle(payload(), requirements);
      const answers = await Promise.all([
        settle(payload(), requirements),
        settle(payload(), requirements),
      ]);
      expect(
        metrics.value("settlement_reopened_total", { reason: SETTLE_REASONS.noChannelInTime }),
      ).toBe(1);
      expect(submit).toHaveBeenCalledTimes(2);
      expect(answers.filter(({ response }) => response.success)).toHaveLength(1);
      expect(await store.get(key)).toMatchObject({ state: "success", reopened: 1 });
    });

    it("never reopens a record claimed before 0073, and answers it as that release did (0073 decision 25)", async () => {
      // The release before 0073 answered "sign a new payment": a reopen now would let the old
      // payment land next to the new one. Its rows carry the migration's default, -1.
      const check = vi.fn<Check>(passing);
      const { settle, store, submit } = setup(noChannelThenLanding(), { check });
      const first = await settle(payload(), requirements);
      expect(first.response.extra).toMatchObject({ retryable: true });
      await db.pool.query("UPDATE settlements SET reopened = -1 WHERE key = $1", [key]);
      const answer = await settle(payload(), requirements);
      expect(answer.replay).toBe(true);
      expect(answer.response).toMatchObject({
        success: false,
        errorReason: SETTLE_REASONS.noChannelInTime,
      });
      expect(answer.response).not.toHaveProperty("extra.retryable");
      expect(submit).toHaveBeenCalledTimes(1);
      // Not even the checks a reopen runs first: it is answered from the record.
      expect(check).toHaveBeenCalledTimes(1);
      expect(await store.get(key)).toMatchObject({ state: "rejected", reopened: -1 });
    });

    it("reopens with exactly two ledgers left, the pool's floor", async () => {
      let ledger = CURRENT;
      const { settle, store } = setup(noChannelThenLanding(), { latestLedger: async () => ledger });
      ledger = EXPIRATION - 2;
      expect((await settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.noChannelInTime,
        extra: { retryable: true, expirationLedger: EXPIRATION },
      });
      expect((await settle(payload(), requirements)).response.success).toBe(true);
      expect(await store.get(key)).toMatchObject({ state: "success", reopened: 1 });
    });

    it("says to wait for the expiration ledger at one ledger left, and to sign again after it, without the checks or a reopen", async () => {
      let ledger = CURRENT;
      const check = vi.fn<Check>(passing);
      const { settle, store, submit } = setup(noChannelThenLanding(), {
        check,
        latestLedger: async () => ledger,
      });
      await settle(payload(), requirements);
      const answer = (errorMessage: string) => ({
        success: false,
        errorReason: SETTLE_REASONS.noChannelInTime,
        errorMessage,
        extra: { retryable: false, expirationLedger: EXPIRATION },
        payer,
        transaction: "",
        network,
      });
      // Too late for the pool, which needs two ledgers left, but valid in the expiration ledger.
      ledger = EXPIRATION - 1;
      const settled = await settle(payload(), requirements);
      expect(settled.response).toEqual(
        answer(
          `nothing was sent, and it is too late to settle here, but the auth entry may still ` +
            `land in ledger ${EXPIRATION}: once that ledger has closed, sign a new payment`,
        ),
      );
      expect(settled.replay).toBe(true);
      ledger = EXPIRATION;
      expect((await settle(payload(), requirements)).response).toEqual(
        answer(
          `nothing was sent, and the auth entry expired with ledger ${EXPIRATION}: sign a new payment`,
        ),
      );
      expect(check).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledTimes(1);
      expect(await store.get(key)).toMatchObject({ state: "rejected", reopened: 0 });
    });

    it("answers the stored outcome, still retryable, when the latest ledger can't be read", async () => {
      let down = false;
      const { settle, store, submit } = setup(noChannelThenLanding(), {
        latestLedger: async () => {
          if (down) throw new Error("rpc down");
          return CURRENT;
        },
      });
      await settle(payload(), requirements);
      down = true;
      expect((await settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.noChannelInTime,
        errorMessage:
          `nothing was sent: repeat the same payment; once the network is past ledger ` +
          `${EXPIRATION}, sign a new payment instead`,
        extra: { retryable: true, expirationLedger: EXPIRATION },
      });
      expect(submit).toHaveBeenCalledTimes(1);
      expect(await store.get(key)).toMatchObject({ state: "rejected", reopened: 0 });
    });

    it("marks a timeout the budget gave during the checks retryable, and records nothing", async () => {
      // Before the claim: nothing was sent and nothing stored, so the same payment may come back.
      const { settle, store, submit } = setup(landing(), {
        budgetMs: BUDGET_MS,
        check: () => new Promise(() => {}),
      });
      expect((await settle(payload(), requirements)).response).toMatchObject({
        success: false,
        errorReason: SETTLE_REASONS.timeout,
        transaction: "",
        errorMessage:
          `nothing was sent: repeat the same payment while the latest ledger is at most ` +
          `${EXPIRATION - 2}; once the network is past ledger ${EXPIRATION}, sign a new payment instead`,
        extra: { retryable: true, expirationLedger: EXPIRATION },
      });
      expect(submit).not.toHaveBeenCalled();
      expect(await store.get(key)).toBeUndefined();
    });

    it("answers within about a second, still retryable, when the latest ledger read never answers", async () => {
      // The answer's ledger read is bounded by 1 s of its own: a hung RPC can't hold the answer.
      const { settle } = setup(noChannelThenLanding(), {
        latestLedger: () => new Promise<number>(() => {}),
      });
      const started = Date.now();
      expect((await settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.noChannelInTime,
        errorMessage:
          `nothing was sent: repeat the same payment; once the network is past ledger ` +
          `${EXPIRATION}, sign a new payment instead`,
        extra: { retryable: true, expirationLedger: EXPIRATION },
      });
      const took = Date.now() - started;
      expect(took).toBeGreaterThanOrEqual(900);
      // About a second, not a hang: 2 s over it is room for a loaded machine, not a measure.
      expect(took).toBeLessThan(3_000);
    }, 5_000);

    it("still refuses a different payload on the same nonce", async () => {
      const { settle, store, submit } = setup(noChannelThenLanding());
      await settle(payload(), requirements);
      const other = { ...requirements, extra: { merchant: "another" } };
      expect((await settle({ ...payload(), accepted: other }, other)).response).toMatchObject({
        errorReason: SETTLE_REASONS.nonceUsed,
      });
      expect(submit).toHaveBeenCalledTimes(1);
      expect(await store.get(key)).toMatchObject({ state: "rejected", reopened: 0 });
    });

    it("answers the checks' refusal and moves the record to refused when the payment no longer passes them (0086)", async () => {
      let failing = false;
      const check = vi.fn<Check>(async (p, r) =>
        failing
          ? {
              response: {
                isValid: false,
                invalidReason: "invalid_exact_stellar_payload_simulation_failed",
                payer,
              },
            }
          : passing(p, r),
      );
      const { settle, store, submit } = setup(noChannelThenLanding(), { check });
      await settle(payload(), requirements);
      failing = true;
      const settled = await settle(payload(), requirements);
      expect(settled.response).toMatchObject({
        success: false,
        errorReason: "invalid_exact_stellar_payload_simulation_failed",
      });
      expect(settled).toMatchObject({ key });
      expect(submit).toHaveBeenCalledTimes(1);
      expect(await store.get(key)).toMatchObject({
        state: "refused",
        errorReason: "invalid_exact_stellar_payload_simulation_failed",
        reopened: 0,
      });
      // It passes again, but never reopens.
      failing = false;
      expect((await settle(payload(), requirements)).response).toMatchObject({
        errorReason: "invalid_exact_stellar_payload_simulation_failed",
      });
      expect(submit).toHaveBeenCalledTimes(1);
    });

    it("never reopens a record with a hash, and answers it as stored", async () => {
      let calls = 0;
      const { settle, store, submit } = setup(async (opts) => {
        if (calls++ > 0) return result();
        await opts.onSigned?.(HASH, BOUNDS);
        throw Object.assign(new NoChannelsError("x"), { attempts: [{ hash: HASH, sent: "no" }] });
      });
      await settle(payload(), requirements);
      expect(await store.get(key)).toMatchObject({
        state: "rejected",
        errorReason: SETTLE_REASONS.noChannels,
        hashes: [HASH],
      });
      expect((await settle(payload(), requirements)).response).toEqual({
        success: false,
        errorReason: SETTLE_REASONS.noChannels,
        payer,
        transaction: HASH,
        network,
        ...untilExpiry,
      });
      expect(submit).toHaveBeenCalledTimes(1);
    });

    it("never lets a waiting repeat end a claim reopened since it read the earlier one (0073 decision 19)", async () => {
      // The repeat reads the first claim and waits out its budget. Meanwhile that claim ends and
      // another call reopens the record: still `claimed` with no hash, but a new claim. The
      // repeat's `endUnsigned` passes the version it read, so it can't end the new claim, and it
      // answers that nothing is signed yet instead of "sign a new payment".
      const { settle, store } = setup(landing(), { budgetMs: BUDGET_MS });
      const fingerprint = fingerprintOf(payload(), requirements);
      await store.claim({
        key,
        network,
        payer,
        nonce,
        fingerprint,
        paymentPayload: payload(),
        paymentRequirements: requirements,
        createdAt: Date.now(),
      });
      const get = store.get.bind(store);
      let reads = 0;
      vi.spyOn(store, "get").mockImplementation(async (k) => {
        const read = await get(k);
        // Right after the repeat's first read: the earlier claim ends and another call reopens
        // it. Whether the repeat reads again before the claim's budget ends depends on the
        // runner's speed, so the reopen doesn't wait for a second read.
        if (reads++ === 0) {
          await store.transition(key, "claimed", {
            state: "rejected",
            errorReason: SETTLE_REASONS.noChannelInTime,
            updatedAt: Date.now(),
          });
          await store.reopen(key, fingerprint, [SETTLE_REASONS.noChannelInTime], Date.now());
        }
        return read;
      });
      expect((await settle(payload(), requirements)).response).toMatchObject({
        success: false,
        errorReason: SETTLE_REASONS.pending,
        errorMessage: "not signed yet: repeat the same payment",
        transaction: "",
      });
      expect(await get(key)).toMatchObject({ state: "claimed", reopened: 1, hashes: [] });
    });

    it("reopens a record reconciliation closed as interrupted, and settles it once", async () => {
      const { settle, store, submit } = setup();
      await store.claim({
        key,
        network,
        payer,
        nonce,
        fingerprint: fingerprintOf(payload(), requirements),
        paymentPayload: payload(),
        paymentRequirements: requirements,
        createdAt: 0,
      });
      await store.transition(key, "claimed", {
        state: "rejected",
        errorReason: SETTLE_REASONS.interrupted,
        updatedAt: 1,
      });
      expect((await settle(payload(), requirements)).response.success).toBe(true);
      expect(submit).toHaveBeenCalledTimes(1);
      expect(await store.get(key)).toMatchObject({ state: "success", reopened: 1 });
    });

    it("never stores the earlier claim's late hash on the reopened claim", async () => {
      const OTHER = "b".repeat(64);
      let sign!: () => void;
      const signing = new Promise<void>((resolve) => (sign = resolve));
      const first = setup(
        async (opts) => {
          await signing;
          return lateSign(opts);
        },
        { budgetMs: BUDGET_MS },
      );
      // A budget of its own: the repeat must land, whatever the database's speed.
      const repeat = setup(landing("success", OTHER), { budgetMs: 5_000 });
      const store = repeat.store;
      expect((await first.settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.timeout,
      });
      expect((await repeat.settle(payload(), requirements)).response.success).toBe(true);
      sign();
      await first.settle.drain();
      expect(late).toBeInstanceOf(Error);
      expect(await store.get(key)).toMatchObject({ state: "success", hashes: [OTHER] });
    });

    it("never ends the reopened claim from the earlier claim's late refusal (0073 decision 24)", async () => {
      // The first call's pool signs after a repeat reopened the record and signed, but before the
      // repeat is final. The refused hash rejects its `submit()` as the real pool does, and its
      // `finish` must not end the repeat's claim: that transaction can still land. The repeat has
      // a budget of its own, long enough that only the earlier claim could end its record.
      const OTHER = "b".repeat(64);
      let sign!: () => void;
      const signing = new Promise<void>((resolve) => (sign = resolve));
      let land!: () => void;
      const lands = new Promise<void>((resolve) => (land = resolve));
      const first = setup(
        async (opts) => {
          await signing;
          return lateSign(opts);
        },
        { budgetMs: BUDGET_MS },
      );
      const repeat = setup(
        async (opts) => {
          await opts.onSigned?.(OTHER, BOUNDS);
          await lands;
          return result("success", OTHER);
        },
        { budgetMs: 5_000 },
      );
      expect((await first.settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.timeout,
      });
      const answer = repeat.settle(payload(), requirements);
      await vi.waitFor(async () =>
        expect(await repeat.store.get(key)).toMatchObject({ state: "signed", hashes: [OTHER] }),
      );
      const finals = vi.mocked(first.hooks.onFinal).mock.calls.length;
      sign();
      await vi.waitFor(() => expect(late).toBeInstanceOf(Error), { timeout: 4_000 });
      await first.settle.drain();
      expect(await repeat.store.get(key)).toMatchObject({
        state: "signed",
        reopened: 1,
        hashes: [OTHER],
      });
      // Its `onFinal` never ran on the repeat's record either.
      expect(vi.mocked(first.hooks.onFinal).mock.calls.length).toBe(finals);
      land();
      expect((await answer).response.success).toBe(true);
    });

    it("never ends a reopened claim that hasn't signed yet from the earlier claim's late refusal", async () => {
      let sign!: () => void;
      const signing = new Promise<void>((resolve) => (sign = resolve));
      let proceed!: () => void;
      const proceeds = new Promise<void>((resolve) => (proceed = resolve));
      const first = setup(
        async (opts) => {
          await signing;
          return lateSign(opts);
        },
        { budgetMs: BUDGET_MS },
      );
      const repeat = setup(
        async (opts) => {
          await proceeds;
          return landing("success")(opts);
        },
        { budgetMs: 5_000 },
      );
      expect((await first.settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.timeout,
      });
      const answer = repeat.settle(payload(), requirements);
      await vi.waitFor(async () =>
        expect(await repeat.store.get(key)).toMatchObject({ state: "claimed", reopened: 1 }),
      );
      sign();
      await vi.waitFor(() => expect(late).toBeInstanceOf(Error), { timeout: 4_000 });
      await first.settle.drain();
      expect(await repeat.store.get(key)).toMatchObject({
        state: "claimed",
        reopened: 1,
        hashes: [],
      });
      proceed();
      expect((await answer).response.success).toBe(true);
    });

    it("never ends a claim reopened while beforeSubmit ran with that hook's refusal", async () => {
      const { settle, store, hooks, submit } = setup();
      const fingerprint = fingerprintOf(payload(), requirements);
      hooks.beforeSubmit.mockImplementationOnce(async () => {
        // Meanwhile another call ends this claim and reopens the record: a new claim.
        await store.transition(key, "claimed", {
          state: "rejected",
          errorReason: SETTLE_REASONS.noChannelInTime,
          updatedAt: Date.now(),
        });
        await store.reopen(key, fingerprint, [SETTLE_REASONS.noChannelInTime], Date.now());
        return { allow: false, errorReason: "spend_budget_exceeded" };
      });
      expect((await settle(payload(), requirements)).response).toMatchObject({
        success: false,
        errorReason: "spend_budget_exceeded",
      });
      expect(submit).not.toHaveBeenCalled();
      // The record stays as the other call left it.
      expect(await store.get(key)).toMatchObject({ state: "claimed", reopened: 1, hashes: [] });
    });

    it("never stores a hash for the earlier claim when another process ended and reopened it", async () => {
      // Across a lease handover: the first call is still within its own budget, so only the
      // claim it passes to `addHash` stops its late hash.
      const OTHER = "b".repeat(64);
      let signFirst!: () => void;
      const firstSigns = new Promise<void>((resolve) => (signFirst = resolve));
      let land!: () => void;
      const lands = new Promise<void>((resolve) => (land = resolve));
      const first = setup(async (opts) => {
        await firstSigns;
        return lateSign(opts);
      });
      const ending = setup(landing(), { budgetMs: BUDGET_MS });
      // A budget of its own: the reopened call must sign, whatever the database's speed.
      const other = setup(
        async (opts) => {
          await opts.onSigned?.(OTHER, BOUNDS);
          await lands;
          return result("success", OTHER);
        },
        { budgetMs: 5_000 },
      );
      const firstAnswer = first.settle(payload(), requirements);
      await vi.waitFor(async () => expect(await other.store.get(key)).toBeDefined());
      // The other process's repeat ends the claim by its own, shorter budget.
      expect((await ending.settle(payload(), requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.timeout,
      });
      const reopened = other.settle(payload(), requirements);
      await vi.waitFor(async () =>
        expect(await other.store.get(key)).toMatchObject({ state: "signed", hashes: [OTHER] }),
      );
      signFirst();
      await vi.waitFor(() => expect(late).toBeInstanceOf(Error), { timeout: 4_000 });
      land();
      await reopened;
      await firstAnswer;
      expect(await other.store.get(key)).toMatchObject({ state: "success", hashes: [OTHER] });
    });

    it("answers without retry details when the payload's auth entry can't be read", async () => {
      const { settle } = setup(landing(), {
        budgetMs: BUDGET_MS,
        check: () => new Promise(() => {}),
      });
      const garbled = { ...payload(), payload: { transaction: "not a transaction" } };
      expect((await settle(garbled, requirements)).response).toEqual({
        success: false,
        errorReason: SETTLE_REASONS.timeout,
        payer: undefined,
        transaction: "",
        network,
      });
    });

    it("never reopens a record a hook refused", async () => {
      const { settle, store, hooks, submit } = setup();
      hooks.beforeSubmit.mockResolvedValueOnce({ allow: false, errorReason: "spend_refused" });
      await settle(payload(), requirements);
      expect((await settle(payload(), requirements)).response).toMatchObject({
        errorReason: "spend_refused",
      });
      expect(submit).not.toHaveBeenCalled();
      expect(await store.get(key)).toMatchObject({ state: "rejected", reopened: 0 });
    });
  });
});

describe("an account's quota and fee budget (0107)", () => {
  /** Keyed settlements' time: late in November 2026, UTC. */
  const NOVEMBER = Date.UTC(2026, 10, 24, 12);
  const DECEMBER = Date.UTC(2026, 11, 1);
  const DAY = 86_400_000;
  const CEILING = 250_000n;
  const OWNER = "discord:1";
  const QUOTA_MESSAGE =
    "the account's monthly quota of 2 payments is used up until 2026-12-01T00:00:00Z; " +
    "contact us for a higher plan";

  /**
   * `/settle` with the real spend policy, over the test database's spend store and account plans,
   * on a network that requires an API key; the free plan allows 2 payments a month. Each payment
   * the pool gets ends as `outcomes` says in turn, then `success`, under a hash of its own, and is
   * charged `fee`; for `noChannel` the pool finds no channel in time, so nothing is sent.
   * `onFinal`, if given, decides when the policy's `onFinal` runs, if at all.
   */
  function keyed(
    opts: {
      freeStroops?: bigint;
      fee?: bigint;
      outcomes?: (SubmitResult["status"] | "noChannel")[];
      check?: Check;
      onFinal?: (run: () => Promise<void>) => Promise<void>;
    } = {},
  ) {
    const clock = { now: NOVEMBER };
    const stores = db.stores();
    const plans = new PostgresAccountPlanStore(db.pool);
    const policy = createSpendPolicy({
      store: stores.spend,
      assets: {
        tier: () => "known",
        kind: async () => "sac",
        confirmed: () => true,
        missing: () => false,
      },
      floor: { below: () => false },
      budgets: {
        windowMs: DAY,
        globalStroops: 500_000_000n,
        freeStroops: opts.freeStroops ?? 250_000_000n,
        perPayerStroops: 20_000_000n,
        perPayToStroops: 100_000_000n,
        perKnownAssetStroops: 250_000_000n,
        perOtherAssetStroops: 20_000_000n,
        tierOtherStroops: 100_000_000n,
      },
      plans,
      accountPlans: parseAccountPlans("free:2:20000000,basic:10000:25000000"),
      keyed: true,
      logger: jsonLogger("error", () => {}),
      metrics: memoryMetrics(),
      now: () => clock.now,
    });
    const outcomes = [...(opts.outcomes ?? [])];
    let sent = 0;
    const { settle, submit } = setup(
      async (submitOpts) => {
        const outcome = outcomes.shift() ?? "success";
        if (outcome === "noChannel") throw new QueueTimeoutError("x");
        const hash = (++sent).toString(16).padStart(64, "0");
        await submitOpts.onSigned?.(hash, BOUNDS);
        return { ...result(outcome, hash), feeCharged: opts.fee ?? 41_000n };
      },
      {
        hooks: {
          beforeSubmit: policy.beforeSubmit,
          onFinal: (record, origin) => {
            const run = () => policy.onFinal(record, origin);
            return opts.onFinal ? opts.onFinal(run) : run();
          },
          onSuccess: async () => {},
          listingOf: () => undefined,
        },
        // The date sets the daily spend window, not the settle budget.
        now: () => clock.now,
        ...(opts.check && { check: opts.check }),
      },
    );
    // Nonces of its own, so a late `onFinal` can't reach another setup's ids.
    const base = nonces;
    nonces += 100;
    /** Payment `n` of the payer, sent to `/settle` with a key of `owner`'s. */
    const pay = (n: number, owner = OWNER) =>
      settle(payload([authEntry(payer, String(base + n))]), requirements, undefined, { owner });
    const keyOf = (n: number) => `${network}:${payer}:${base + n}` as const;
    return { pay, keyOf, submit, plans, stores, clock };
  }

  it("an account past its quota is refused with nothing signed", async () => {
    const { pay, keyOf, submit, stores } = keyed();
    expect((await pay(1)).response.success).toBe(true);
    expect((await pay(2)).response.success).toBe(true);

    // The advice of every answer that ended a payment, then the quota's own message.
    expect((await pay(3)).response).toEqual({
      success: false,
      errorReason: SETTLE_REASONS.quotaExhausted,
      errorMessage: `${untilExpiry.errorMessage}; ${QUOTA_MESSAGE}`,
      payer,
      transaction: "",
      network,
      extra: { resetsAt: "2026-12-01T00:00:00Z", ...untilExpiry.extra },
    });
    // Refused before anything was signed: the pool never saw it (criterion 2).
    expect(submit).toHaveBeenCalledTimes(2);
    expect(await stores.settlements.get(keyOf(3))).toMatchObject({
      state: "rejected",
      errorReason: SETTLE_REASONS.quotaExhausted,
      errorMessage: QUOTA_MESSAGE,
      hashes: [],
    });
  });

  it("the same payment again answers the same refusal", async () => {
    const { pay, submit, clock } = keyed();
    await pay(1);
    await pay(2);
    const first = await pay(3);
    expect(first.response).toMatchObject({
      errorReason: SETTLE_REASONS.quotaExhausted,
      errorMessage: expect.stringContaining(QUOTA_MESSAGE),
      extra: { resetsAt: "2026-12-01T00:00:00Z" },
    });

    // From the record, without the hook: the same reason, message and `extra.resetsAt`, byte for
    // byte, once the month has rolled too.
    const again = await pay(3);
    expect(again.replay).toBe(true);
    expect(JSON.stringify(again.response)).toBe(JSON.stringify(first.response));
    clock.now = DECEMBER;
    expect(JSON.stringify((await pay(3)).response)).toBe(JSON.stringify(first.response));
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("the quota carries over to a new key", async () => {
    const { pay, stores } = keyed();
    /** The owner `admit` lets a request with `key` in as. */
    const ownerOf = async (key: string) => (await stores.apiKeys.ownerOf(apiKeyHash(key)))!;
    const first = newApiKey();
    await stores.apiKeys.issue({ hash: apiKeyHash(first), owner: OWNER, now: NOVEMBER });
    expect((await pay(1, await ownerOf(first))).response.success).toBe(true);
    expect((await pay(2, await ownerOf(first))).response.success).toBe(true);

    // 0106's third criterion: a revoke and a new key start no new count.
    await stores.apiKeys.revoke(OWNER, NOVEMBER);
    const second = newApiKey();
    await stores.apiKeys.issue({ hash: apiKeyHash(second), owner: OWNER, now: NOVEMBER });
    expect(await stores.apiKeys.ownerOf(apiKeyHash(first))).toBeUndefined();
    expect((await pay(3, await ownerOf(second))).response.errorReason).toBe(
      SETTLE_REASONS.quotaExhausted,
    );
  });

  it("the month's roll gives the quota back", async () => {
    const { pay, clock } = keyed();
    await pay(1);
    await pay(2);
    clock.now = DECEMBER - 1;
    expect((await pay(3)).response.errorReason).toBe(SETTLE_REASONS.quotaExhausted);
    // The 1st at 00:00:00.000 UTC is the new month's.
    clock.now = DECEMBER;
    expect((await pay(4)).response.success).toBe(true);
  });

  it("a raised plan settles at once", async () => {
    const { pay, plans } = keyed();
    await pay(1);
    await pay(2);
    expect((await pay(3)).response.errorReason).toBe(SETTLE_REASONS.quotaExhausted);
    // The operator's `keys plan`: the account's next request reads it (criterion 2).
    await plans.setPlan({ owner: OWNER, plan: "basic", now: NOVEMBER, setBy: "operator:test" });
    expect((await pay(4)).response.success).toBe(true);
  });

  it("free accounts fill free; a raised account still settles", async () => {
    // Each settlement is charged the ceiling, so two fill `free` (criterion 3).
    const { pay, plans } = keyed({ freeStroops: 2n * CEILING, fee: CEILING });
    const raised = { owner: "operator:acme", plan: "basic", now: NOVEMBER, setBy: "operator:test" };
    await plans.setPlan(raised);
    expect((await pay(1, "discord:1")).response.success).toBe(true);
    expect((await pay(2, "discord:2")).response.success).toBe(true);

    const refused = (await pay(3, "discord:3")).response;
    expect(refused).toMatchObject({
      success: false,
      errorReason: SETTLE_REASONS.spendLimitFree,
      errorMessage:
        `${untilExpiry.errorMessage}; the free plan's shared allowance is used up for now; ` +
        "try again later, or contact us for a higher plan",
    });
    expect(refused.extra).toEqual(untilExpiry.extra);
    expect((await pay(4, raised.owner)).response.success).toBe(true);
  });

  it("a failed, included settlement counts as a payment; a refused one doesn't", async () => {
    const check = vi.fn(passing);
    const { pay, submit } = keyed({ outcomes: ["failed"], check });
    // Included and failed: the network charged its fee, so it is one of the month's payments.
    expect((await pay(1)).response.errorReason).toBe(SETTLE_REASONS.failed);
    // Refused by the checks: never claimed, so never reserved.
    const invalidReason = "invalid_exact_stellar_payload_fee_exceeds_maximum";
    check.mockResolvedValueOnce({ response: { isValid: false, invalidReason, payer } });
    expect((await pay(2)).response.errorReason).toBe(invalidReason);
    expect((await pay(3)).response.success).toBe(true);
    expect((await pay(4)).response.errorReason).toBe(SETTLE_REASONS.quotaExhausted);
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it("a payment the policy refused isn't one of the month's payments", async () => {
    // `free` holds one ceiling a day, and each settlement is charged the ceiling.
    const { pay, clock } = keyed({ freeStroops: CEILING, fee: CEILING });
    /** The account's payments this month, as the portal's view counts them. */
    const payments = () =>
      new PostgresAccountUsageReader(db.pool).paymentsSince(OWNER, Date.UTC(2026, 10, 1));
    expect((await pay(1)).response.success).toBe(true);
    expect((await pay(2)).response.errorReason).toBe(SETTLE_REASONS.spendLimitFree);
    expect(await payments()).toBe(1);

    // A day on, `free` has room again, and the refusal left the month a payment short of its 2.
    clock.now += DAY;
    expect((await pay(3)).response.success).toBe(true);
    clock.now += DAY;
    expect((await pay(4)).response.errorReason).toBe(SETTLE_REASONS.quotaExhausted);
    // Nor does the quota's own refusal count.
    expect(await payments()).toBe(2);
  });

  // The review of #236: `/settle` doesn't wait for a claim's `onFinal`, and a claim may never get
  // one (0073 decision 26), so the reopened claim gives up the earlier claim's reservation itself.
  it.each([
    ["comes after the repeat", true],
    ["never comes", false],
  ])("a reopened payment counts once when the earlier claim's onFinal %s", async (_, late) => {
    const held: (() => Promise<void>)[] = [];
    let hold = false;
    const { pay, submit } = keyed({
      outcomes: ["success", "noChannel"],
      onFinal: async (run) => {
        if (hold) held.push(run);
        else await run();
      },
    });
    const payments = () =>
      new PostgresAccountUsageReader(db.pool).paymentsSince(OWNER, Date.UTC(2026, 10, 1));
    expect((await pay(1)).response.success).toBe(true);

    // The month's last payment: reserved, then the pool finds no channel, so nothing is sent.
    hold = true;
    expect((await pay(2)).response).toMatchObject({
      errorReason: SETTLE_REASONS.noChannelInTime,
      extra: { retryable: true },
    });
    hold = false;
    // The client repeats it, as the answer says: the same payment, not a third one.
    expect((await pay(2)).response.success).toBe(true);
    expect(held).toHaveLength(1);
    if (late) await held[0]!();

    expect(await payments()).toBe(2);
    expect((await pay(3)).response.errorReason).toBe(SETTLE_REASONS.quotaExhausted);
    expect(submit).toHaveBeenCalledTimes(3);
  });
});

describe("an answer that ended a payment (0082)", () => {
  it("says to sign again only once the expiration ledger has closed, on a repeat too", async () => {
    let ledger = EXPIRATION - 1;
    const { settle, submit } = setup(landing("failed"), { latestLedger: async () => ledger });
    expect((await settle(payload(), requirements)).response).toMatchObject({
      errorReason: SETTLE_REASONS.failed,
      ...untilExpiry,
    });
    // Its ledger is the last one the auth entry is valid in, and it hasn't closed at `left` 1.
    expect((await settle(payload(), requirements)).response).toMatchObject(untilExpiry);
    ledger = EXPIRATION;
    expect((await settle(payload(), requirements)).response).toMatchObject({
      errorReason: SETTLE_REASONS.failed,
      errorMessage: `the auth entry expired with ledger ${EXPIRATION}: sign a new payment`,
      extra: { retryable: false, expirationLedger: EXPIRATION },
    });
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("keeps the wait when the latest ledger can't be read", async () => {
    const { settle } = setup(landing("rejected"), {
      latestLedger: async () => {
        throw new Error("rpc down");
      },
    });
    expect((await settle(payload(), requirements)).response).toMatchObject({
      errorReason: SETTLE_REASONS.rejected,
      ...untilExpiry,
    });
  });

  it("covers a hook's refusal, whatever its reason, as stored for a repeat too", async () => {
    const { settle, hooks } = setup();
    hooks.beforeSubmit.mockResolvedValueOnce({ allow: false, errorReason: "over_budget" });
    const expected = { errorReason: "over_budget", ...untilExpiry };
    expect((await settle(payload(), requirements)).response).toMatchObject(expected);
    expect((await settle(payload(), requirements)).response).toMatchObject(expected);
  });

  it("records the checks' refusal of a reopen as refused, so a later repeat never settles (0086)", async () => {
    const check = vi.fn(passing);
    let calls = 0;
    const { settle, store } = setup(
      async (opts) => {
        if (calls++ === 0) throw new NoChannelsError("x");
        return landing()(opts);
      },
      { check },
    );
    await settle(payload(), requirements);
    check.mockResolvedValueOnce({
      response: {
        isValid: false,
        invalidReason: "invalid_exact_stellar_payload_fee_exceeds_maximum",
        invalidMessage: "lists 1 archived entry to restore: AAAA",
        payer,
      },
    });
    const refused = await settle(payload(), requirements);
    // The checks' message stays last: a client reads the archived entries at its end (0066).
    const expected = {
      errorReason: "invalid_exact_stellar_payload_fee_exceeds_maximum",
      errorMessage: `${untilExpiry.errorMessage}; lists 1 archived entry to restore: AAAA`,
      extra: untilExpiry.extra,
    };
    expect(refused.response).toMatchObject(expected);
    expect(await store.get(key)).toMatchObject({
      state: "refused",
      errorReason: "invalid_exact_stellar_payload_fee_exceeds_maximum",
      reopened: 0,
    });
    // Fees dropped: the checks would pass, but the payment is answered from its record.
    expect((await settle(payload(), requirements)).response).toMatchObject(expected);
    expect(check).toHaveBeenCalledTimes(2);
  });

  it("adds no advice when the checks refuse a reopen because another transaction used the nonce (0141)", async () => {
    const check = vi.fn(passing);
    let calls = 0;
    const { settle } = setup(
      async (opts) => {
        if (calls++ === 0) throw new NoChannelsError("x");
        return landing()(opts);
      },
      { check },
    );
    await settle(payload(), requirements);
    check.mockResolvedValueOnce({
      response: {
        isValid: false,
        invalidReason: NONCE_CONSUMED_REASON,
        invalidMessage: "what the check found",
        payer,
      },
    });
    const { response } = await settle(payload(), requirements);
    expect(response).toEqual({
      success: false,
      errorReason: NONCE_CONSUMED_REASON,
      errorMessage: "what the check found",
      payer,
      transaction: "",
      network,
    });
  });

  it("reads the latest ledger once for a reopen that ends", async () => {
    const latestLedger = vi.fn(async () => CURRENT);
    let calls = 0;
    const { settle } = setup(
      async () => {
        if (calls++ === 0) throw new NoChannelsError("x");
        throw new SimulationError("x");
      },
      { latestLedger },
    );
    await settle(payload(), requirements);
    latestLedger.mockClear();
    expect((await settle(payload(), requirements)).response).toMatchObject({
      errorReason: SETTLE_REASONS.simulation,
      ...untilExpiry,
    });
    expect(latestLedger).toHaveBeenCalledTimes(1);
  });

  it("leaves a record claimed before 0073 as it was, with a hash too (0073 decision 25)", async () => {
    const { settle } = setup(landing("failed"));
    await settle(payload(), requirements);
    await db.pool.query("UPDATE settlements SET reopened = -1 WHERE key = $1", [key]);
    const { response } = await settle(payload(), requirements);
    expect(response).toMatchObject({ errorReason: SETTLE_REASONS.failed, transaction: HASH });
    expect(response).not.toHaveProperty("extra");
    expect(response.errorMessage).toBeUndefined();
  });

  it("gives a first payment the checks refused the ended advice, with one ledger read (0086)", async () => {
    const latestLedger = vi.fn(async () => CURRENT);
    const check: Check = async () => ({
      response: { isValid: false, invalidReason: "invalid_exact_stellar_payload_x", payer },
    });
    const { settle } = setup(landing(), { check, latestLedger });
    const { response } = await settle(payload(), requirements);
    expect(response).toMatchObject({
      errorReason: "invalid_exact_stellar_payload_x",
      ...untilExpiry,
    });
    expect(latestLedger).toHaveBeenCalledTimes(1);
  });

  it("reads the latest ledger once for one answer", async () => {
    const latestLedger = vi.fn(async () => CURRENT);
    const { settle } = setup(landing("failed"), { latestLedger });
    await settle(payload(), requirements);
    expect(latestLedger).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a pending payment", landing("pending"), SETTLE_REASONS.pending],
    ["an expired transaction", landing("expired"), SETTLE_REASONS.expired],
  ])("leaves %s as it is", async (_, submit, errorReason) => {
    const latestLedger = vi.fn(async () => CURRENT);
    const { settle } = setup(submit, { latestLedger });
    const { response } = await settle(payload(), requirements);
    expect(response).toMatchObject({ errorReason });
    expect(response).not.toHaveProperty("extra");
    expect(latestLedger).not.toHaveBeenCalled();
  });
});

describe("a check refusal (0086)", () => {
  const FEE = "invalid_exact_stellar_payload_fee_exceeds_maximum";
  const feeSpike = () => {
    let spike = true;
    const check = vi.fn<Check>(async (p, r) =>
      spike
        ? { response: { isValid: false, invalidReason: FEE, invalidMessage: "too high", payer } }
        : passing(p, r),
    );
    return { check, drop: () => (spike = false) };
  };

  it("never settles the refused payment once fees drop, while a new signature settles", async () => {
    const { check, drop } = feeSpike();
    const { settle, submit, store } = setup(landing(), { check });
    const first = await settle(payload(), requirements);
    expect(first.response).toMatchObject({ errorReason: FEE, ...{ extra: untilExpiry.extra } });
    drop();
    // The seller asked for a new signature: P2, another nonce, settles.
    const p2 = payload([authEntry(payer, nextNonce())]);
    expect((await settle(p2, requirements)).response).toMatchObject({ success: true });
    // The retry queue sends P1 again: it is answered from its record and never submitted.
    const again = await settle(payload(), requirements);
    expect(again.response).toMatchObject({
      success: false,
      errorReason: FEE,
      errorMessage: `${untilExpiry.errorMessage}; too high`,
    });
    expect(again.replay).toBe(true);
    expect(submit).toHaveBeenCalledTimes(1);
    expect(await store.get(key)).toMatchObject({ state: "refused", errorReason: FEE });
  });

  it("answers another payload with the refused key nonce_already_used, as AD-6 does", async () => {
    const { check, drop } = feeSpike();
    const { settle, submit } = setup(landing(), { check });
    await settle(payload(), requirements);
    drop();
    const other = { ...requirements, extra: { merchant: "another" } };
    expect((await settle({ ...payload(), accepted: other }, other)).response).toMatchObject({
      errorReason: SETTLE_REASONS.nonceUsed,
    });
    expect(submit).not.toHaveBeenCalled();
  });

  it("throws, for the route's 500, when the refusal can't be recorded", async () => {
    const { check } = feeSpike();
    const real = db.stores().settlements;
    const store = Object.assign(Object.create(real) as typeof real, {
      refuse: async () => {
        throw new Error("store down");
      },
    });
    const { settle } = setup(landing(), { check, store });
    await expect(settle(payload(), requirements)).rejects.toThrow("store down");
  });
});

describe("settle, the listing of a payment (0154)", () => {
  const listing = { method: "GET", resourceUrl: "https://seller.example.com/data" };
  /** Each settlement's listing columns, in key order. */
  const listings = async () =>
    (
      await db.pool.query<Record<string, unknown>>(
        "SELECT key, listing_method, listing_url FROM settlements ORDER BY key",
      )
    ).rows;
  /** `store.claim`, recorded in `order` and still claiming. */
  const recordClaims = (store: SettlementStore, order: string[]) => {
    const claim = store.claim.bind(store);
    return vi.spyOn(store, "claim").mockImplementation(async (settlement) => {
      order.push("claim");
      return claim(settlement);
    });
  };

  it("asks listingOf for the payment's listing right before the claim, and claims with it (0154)", async () => {
    const { settle, store, hooks, order } = setup();
    hooks.listingOf.mockImplementation(() => {
      order.push("listingOf");
      return listing;
    });
    const claims = recordClaims(store, order);
    const p = payload();
    const settled = await settle(p, requirements);
    expect(settled.response).toEqual({ success: true, transaction: HASH, network, payer });
    expect(order).toEqual(["listingOf", "claim", "beforeSubmit", "submit"]);
    expect(hooks.listingOf).toHaveBeenCalledTimes(1);
    expect(hooks.listingOf).toHaveBeenCalledWith(p, requirements);
    expect(claims.mock.calls[0]![0].listing).toEqual(listing);
    expect(await listings()).toEqual([
      { key, listing_method: "GET", listing_url: "https://seller.example.com/data" },
    ]);
  });

  it("claims with no listing when listingOf names none (0154)", async () => {
    const { settle, store, order } = setup();
    const claims = recordClaims(store, order);
    expect((await settle(payload(), requirements)).response.success).toBe(true);
    expect(claims.mock.calls[0]![0].listing).toBeUndefined();
    expect(await listings()).toEqual([{ key, listing_method: null, listing_url: null }]);
  });

  it("settles as without the hook when listingOf throws: no listing claimed, settlement_hook_failed logged and counted (0154)", async () => {
    const { settle, store, submit, hooks, order, lines, metrics } = setup();
    hooks.listingOf.mockImplementation(() => {
      throw new Error("boom");
    });
    const claims = recordClaims(store, order);
    const settled = await settle(payload(), requirements);
    expect(settled.response).toEqual({ success: true, transaction: HASH, network, payer });
    expect(await store.get(key)).toMatchObject({ state: "success", hashes: [HASH] });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(claims).toHaveBeenCalledTimes(1);
    expect(claims.mock.calls[0]![0].listing).toBeUndefined();
    expect(await listings()).toEqual([{ key, listing_method: null, listing_url: null }]);
    expect(metrics.value("settlement_hook_failures_total", { hook: "listingOf" })).toBe(1);
    expect(lines.map((line) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({ event: "settlement_hook_failed", hook: "listingOf" }),
    );
  });

  it("asks listingOf once per settle call, every claim attempt carrying its listing (0154)", async () => {
    // The first payment holds its payer and asset's slot until `land()`: the second's claim is
    // answered busy and tried again.
    let land!: () => void;
    const landed = new Promise<void>((resolve) => (land = resolve));
    let signed!: () => void;
    const isSigned = new Promise<void>((resolve) => (signed = resolve));
    let calls = 0;
    const { settle, store, hooks, order } = setup(async (opts) => {
      if (calls++ > 0) return landing("success", "b".repeat(64))(opts);
      await opts.onSigned?.(HASH, BOUNDS);
      signed();
      await landed;
      return result();
    });
    hooks.listingOf.mockReturnValue(listing);
    const claims = recordClaims(store, order);
    const first = settle(payload(), requirements);
    await isSigned;
    const reads = vi.spyOn(store, "get");
    const nonce2 = nextNonce();
    const waiting = settle(payload([authEntry(payer, nonce2)]), requirements);
    // Its claim was answered busy: it reads the blocker.
    await vi.waitFor(() => expect(reads).toHaveBeenCalledWith(key));
    land();
    expect((await first).response.success).toBe(true);
    expect((await waiting).response.success).toBe(true);
    const secondKey = `${network}:${payer}:${nonce2}`;
    expect(claims.mock.calls.filter(([s]) => s.key === secondKey).length).toBeGreaterThan(1);
    // One call per `/settle`: a claim tried again carries the same payment's listing.
    expect(hooks.listingOf).toHaveBeenCalledTimes(2);
    expect(claims.mock.calls.map(([s]) => s.listing)).toEqual(claims.mock.calls.map(() => listing));
  });

  it("asks listingOf nothing for a payment the checks refuse, as nothing is claimed (0154)", async () => {
    const check: Check = async () => ({
      response: { isValid: false, invalidReason: "invalid_exact_stellar_payload", payer },
    });
    const { settle, hooks } = setup(landing(), { check });
    expect((await settle(payload(), requirements)).response.success).toBe(false);
    expect(hooks.listingOf).not.toHaveBeenCalled();
  });
});

describe("attempt states (0019 decision 7)", () => {
  const OTHER = "b".repeat(64);

  it("stores the hash with its bounds, marks it sent, and records the outcome per hash", async () => {
    const { settle, store } = setup(async (opts) => {
      await opts.onSigned?.(OTHER, BOUNDS);
      await opts.onSigned?.(HASH, BOUNDS);
      opts.onSent?.(HASH);
      // The mark is fire and forget: it never holds the send up.
      await vi.waitFor(async () => expect((await store.attempts(key)).at(-1)?.state).toBe("sent"));
      // The first envelope was refused with `txBadSeq`, the rebuild landed.
      return {
        ...result("success"),
        attempts: [
          { hash: OTHER, sent: "yes" },
          { hash: HASH, sent: "yes" },
        ],
      };
    });
    const settled = await settle(payload(), requirements);
    expect(settled.response.success).toBe(true);
    expect(await store.attempts(key)).toEqual([
      {
        hash: OTHER,
        state: "dead",
        errorCode: "txBadSeq",
        channel: "GCHANNEL",
        ...BOUNDS,
        updatedAt: expect.any(Number),
      },
      {
        hash: HASH,
        state: "landed",
        channel: "GCHANNEL",
        ...BOUNDS,
        updatedAt: expect.any(Number),
      },
    ]);
  });

  it("leaves a pending attempt sent, for reconciliation to resolve", async () => {
    const { settle, store } = setup(landing("pending"));
    await settle(payload(), requirements);
    expect(await store.get(key)).toMatchObject({ state: "pending" });
    expect((await store.attempts(key)).map((a) => a.state)).toEqual(["sent"]);
  });

  it("answers the same when the sent mark fails, and logs it as a warning, not a record failure", async () => {
    const { settle, store, lines, metrics } = setup(async (opts) => {
      await opts.onSigned?.(HASH, BOUNDS);
      opts.onSent?.(HASH);
      await delay(5);
      return result("success");
    });
    store.markAttempts = vi.fn(() => Promise.reject(new Error("store down")));
    const settled = await settle(payload(), requirements);
    expect(settled.response.success).toBe(true);
    expect(lines.some((line) => line.includes('"settlement_attempt_mark_failed"'))).toBe(true);
    expect(lines.some((line) => line.includes('"settlement_record_failed"'))).toBe(false);
    expect(metrics.value("settlement_record_failures_total")).toBe(0);
  });
});

describe("a pool result without a ledger or a fee (0101)", () => {
  // The pool sets both only on a transaction that landed; `pending` and `expired` carry neither.
  for (const status of ["pending", "expired"] as const)
    it(`writes neither for a result that is ${status}, so a write can't clear them`, async () => {
      const { settle, store } = setup(async (opts) => {
        await opts.onSigned?.(HASH, BOUNDS);
        return { ...result(status), feeCharged: undefined };
      });
      const transition = vi.spyOn(store, "transition");
      await settle(payload(), requirements);
      const update = transition.mock.calls.find(([, , update]) => update.state === status)?.[2];
      expect(update).toBeDefined();
      expect(update).not.toHaveProperty("ledger");
      expect(update).not.toHaveProperty("feeCharged");
    });
});

describe("with reconciliation (0019)", () => {
  /** A settler and a reconciler sharing one store and one `records`, as `buildSettlement` builds. */
  function shared(
    behaviour: Behaviour,
    answer: rpc.Api.GetTransactionResponse,
    overrides: Partial<SettlerDeps> = {},
  ) {
    const store = db.stores().settlements;
    const hooks = {
      onFinal: vi.fn<SettlementHooks["onFinal"]>(async () => {}),
      onSuccess: vi.fn<SettlementHooks["onSuccess"]>(async () => {}),
    };
    const logger = jsonLogger("error", () => {});
    const metrics = memoryMetrics();
    const records = createRecords({ network, store, hooks, logger, metrics });
    const { settle } = setup(behaviour, { store, records, ...overrides });
    const reconcilerOn = (r = records) =>
      createReconciler({
        network,
        store,
        rpc: { getTransaction: async () => answer },
        records: r,
        logger,
        metrics,
        budgetMs: 5_000,
        nonceUsed: async () => false,
      });
    return { store, hooks, logger, metrics, records, settle, reconcilerOn };
  }

  const notFound = (latestLedger: number) =>
    ({
      status: rpc.Api.GetTransactionStatus.NOT_FOUND,
      latestLedger,
      latestLedgerCloseTime: 0,
      oldestLedger: 1,
      oldestLedgerCloseTime: 0,
    }) as unknown as rpc.Api.GetTransactionResponse;

  it("marks a success answered without the store's mark once the store is back (decision 9)", async () => {
    const { store, records, settle, reconcilerOn } = shared(landing(), notFound(1));
    vi.spyOn(store, "markSuccessAnswered").mockRejectedValueOnce(new Error("store down"));
    expect((await settle(payload(), requirements)).response.success).toBe(true);
    // The key waits for the next sweep.
    expect(records.unmarked.has(key)).toBe(true);
    await reconcilerOn().sweep();
    expect((await store.get(key))?.successAnsweredAt).toEqual(expect.any(Number));
    expect((await settle(payload(), requirements)).response).toEqual(alreadySettled);
  });

  it("answers a success once when a sweep stores it while the call reads back (decision 32)", async () => {
    const landed = {
      status: rpc.Api.GetTransactionStatus.SUCCESS,
      ledger: 1001,
      resultXdr: { feeCharged: 41_000n },
    } as unknown as rpc.Api.GetTransactionResponse;
    const { store, settle, reconcilerOn, metrics } = shared(landing(), landed);
    // The success write fails, and the call's read-back waits until the store is back.
    const transition = store.transition.bind(store);
    let readBack: (() => void) | undefined;
    vi.spyOn(store, "transition").mockImplementation(async (k, from, update, version) => {
      if (update.state !== "success" || readBack) return transition(k, from, update, version);
      const get = store.get.bind(store);
      vi.spyOn(store, "get").mockImplementationOnce(async (gk) => {
        await new Promise<void>((resolve) => (readBack = resolve));
        return get(gk);
      });
      throw new Error("store down");
    });
    const first = settle(payload(), requirements);
    await vi.waitFor(() => expect(readBack).toBeDefined());
    // Meanwhile a sweep stores the success, and a repeat asks for it: the store's mark goes to
    // the repeat, so the call that read back answers it as already answered.
    expect(await reconcilerOn().sweep()).toMatchObject({ success: 1 });
    expect((await settle(payload(), requirements)).response.success).toBe(true);
    readBack!();
    expect((await first).response).toEqual(alreadySettled);
    // One landed transaction, one fee: the sweep's write won (0027).
    expect(metrics.value("fee_charged_stroops", { state: "success" })).toBe(41_000);
  });

  it("runs onFinal once when a sweep finds the record final while this process's write is out (decision 29)", async () => {
    const { store, hooks, records, reconcilerOn } = shared(landing(), notFound(1));
    // A hashless claim from a call long past its budget.
    await store.claim({
      key,
      network,
      payer,
      nonce,
      fingerprint: "f",
      paymentPayload: payload(),
      paymentRequirements: requirements,
      createdAt: Date.now() - 60_000,
    });
    // An earlier final write for it threw (a store blip), so the key is unconfirmed.
    await records
      .finalWrite(key, async () => {
        throw new Error("store blip");
      })
      .catch(() => undefined);
    expect(records.unconfirmed.has(key)).toBe(true);
    // A writer in this process now ends it; its store answer comes back late.
    const transition = store.transition.bind(store);
    let committed!: () => void;
    const isCommitted = new Promise<void>((resolve) => (committed = resolve));
    let returned!: () => void;
    const back = new Promise<void>((resolve) => (returned = resolve));
    vi.spyOn(store, "transition").mockImplementationOnce(async (...args) => {
      const moved = await transition(...args);
      committed();
      await back;
      return moved;
    });
    const writer = records.finish(
      key,
      { state: "rejected", errorReason: SETTLE_REASONS.timeout },
      "settle",
    );
    await isCommitted;
    // A sweep finds the record final while the write's answer is still on its way.
    await reconcilerOn().sweep();
    returned();
    await writer;
    expect(hooks.onFinal).toHaveBeenCalledTimes(1);
  });

  it("leaves the hooks to the sweep that ran them when the pool's late answer can't read the record (decision 34)", async () => {
    const landed = {
      status: rpc.Api.GetTransactionStatus.SUCCESS,
      ledger: 1001,
      resultXdr: { feeCharged: 41_000n },
    } as unknown as rpc.Api.GetTransactionResponse;
    let confirm!: () => void;
    const confirmed = new Promise<void>((resolve) => (confirm = resolve));
    const { store, hooks, records, settle, reconcilerOn } = shared(async (opts) => {
      await opts.onSigned?.(HASH, BOUNDS);
      // The pool is still confirming.
      await confirmed;
      return result("success");
    }, landed);
    const first = settle(payload(), requirements);
    await vi.waitFor(async () => expect((await store.get(key))?.hashes).toEqual([HASH]));
    // A sweep sees it landed first: the hooks run once, there.
    const reconciler = reconcilerOn();
    expect(await reconciler.sweep()).toMatchObject({ success: 1 });
    expect(hooks.onFinal).toHaveBeenCalledTimes(1);
    expect(hooks.onSuccess).toHaveBeenCalledTimes(1);
    // The pool's answer comes during a store blip: the read inside `finish` fails.
    vi.spyOn(store, "get").mockRejectedValueOnce(new Error("connection terminated"));
    confirm();
    await first;
    // The failed read wrote nothing, so the next sweep has no hooks to run again.
    expect(records.unconfirmed.has(key)).toBe(false);
    await reconciler.sweep();
    expect(hooks.onFinal).toHaveBeenCalledTimes(1);
    expect(hooks.onSuccess).toHaveBeenCalledTimes(1);
  });

  it("adds /settle's own success fee once: a repeat and a sweep add nothing (0027)", async () => {
    const { settle, reconcilerOn, metrics } = shared(landing(), notFound(1));
    expect((await settle(payload(), requirements)).response.success).toBe(true);
    expect((await settle(payload(), requirements)).response).toEqual(alreadySettled);
    await reconcilerOn().sweep();
    expect(metrics.value("fee_charged_stroops", { state: "success" })).toBe(41_000);
  });

  it("keeps a record the pool left pending open, through a repeat, until a sweep finishes it (0088)", async () => {
    const landed = {
      status: rpc.Api.GetTransactionStatus.SUCCESS,
      ledger: 1001,
      resultXdr: { feeCharged: 41_000n },
    } as unknown as rpc.Api.GetTransactionResponse;
    const { store, hooks, settle, reconcilerOn } = shared(landing("pending"), landed, {
      settleTimeoutMs: 30,
    });
    const pending = { success: false, errorReason: "settlement_pending", transaction: HASH };
    expect((await settle(payload(), requirements)).response).toMatchObject(pending);
    expect((await settle(payload(), requirements)).response).toMatchObject(pending);
    expect((await store.get(key))?.state).toBe("pending");
    expect(hooks.onFinal).not.toHaveBeenCalled();

    expect(await reconcilerOn().sweep()).toMatchObject({ success: 1 });
    expect((await store.get(key))?.state).toBe("success");
    expect((await settle(payload(), requirements)).response).toMatchObject({
      success: true,
      transaction: HASH,
    });
  });

  it("finishes a payment whose process crashed between signing and sending", async () => {
    let stop!: (error: Error) => void;
    const { store, hooks, logger, metrics, settle, reconcilerOn } = shared(
      async (opts) => {
        await opts.onSigned?.(HASH, BOUNDS);
        // The process stops here; the test ends the call once the restarted one is done.
        return new Promise<SubmitResult>((_, reject) => (stop = reject));
      },
      notFound(BOUNDS.maxLedger + 3),
    );
    const crashed = settle(payload(), requirements);
    await vi.waitFor(async () => expect(await store.attempts(key)).toHaveLength(1));
    // After the restart: a new process, with its own records, on the same store.
    const restarted = createRecords({ network, store, hooks, logger, metrics });
    expect(await reconcilerOn(restarted).sweep()).toMatchObject({ expired: 1 });
    expect(await store.get(key)).toMatchObject({
      state: "expired",
      errorReason: SETTLE_REASONS.expired,
    });
    expect((await store.attempts(key))[0]?.state).toBe("dead");
    expect(hooks.onFinal).toHaveBeenCalledWith(expect.objectContaining({ key }), "resolved");
    stop(new ShutdownError("x"));
    await crashed;
  });
});

// The two tests run in order: the first leaves a call running, the second checks it can't reach
// the record of the second's own payment. Both shared nonce 7, and so one key, before 0084.
describe("a call an earlier test left running (0084)", () => {
  let release: (() => void) | undefined;
  let leftover: ReturnType<typeof setup>["settle"] | undefined;

  it("goes on past its test, held until the next one releases it", async () => {
    const held = new Promise<void>((resolve) => (release = resolve));
    const { settle, submit } = setup(
      async (opts) => {
        await held;
        return landing("success", "c".repeat(64))(opts);
      },
      { budgetMs: BUDGET_MS },
    );
    leftover = settle;
    // Its budget ends while the submission still waits; the call goes on.
    await settle(payload(), requirements);
    expect(submit).toHaveBeenCalledTimes(1);
  });

  it("can't write onto the record of the next test's payment", async ({ skip }) => {
    // Run alone (`-t`, `it.only`), there is no call left running to check.
    if (!release || !leftover) return skip();
    const { store } = setup();
    // A `busy` claim writes no record, and an empty key would pass the check below unchecked.
    expect(
      await store.claim({
        key,
        network,
        payer,
        nonce,
        fingerprint: fingerprintOf(payload(), requirements),
        paymentPayload: payload(),
        paymentRequirements: requirements,
        createdAt: Date.now(),
      }),
    ).toMatchObject({ claimed: true });
    const before = await store.get(key);
    expect(before).toMatchObject({ state: "claimed" });
    release();
    await leftover.drain();
    expect(await store.get(key)).toEqual(before);
  });
});

describe("expectTransfer", () => {
  const transfer = transferEvent;
  // No store here: one nonce for every case.
  const NONCE = "7";
  const check = expectTransfer({ asset, from: payer, to: payTo, amount: 1000n, nonce: NONCE });
  const sim = (...events: xdr.DiagnosticEvent[]) => simOf(NONCE, ...events);

  it("accepts exactly the expected transfer", () => {
    expect(() => check(sim(transfer()))).not.toThrow();
  });

  it("refuses a transfer whose footprint lacks the payer's nonce", () => {
    const bare = { ...sim(transfer()), transactionData: new SorobanDataBuilder() };
    expect(() => check(bare as never)).toThrow(PayerNotAuthorizedError);
  });

  it.each([
    ["no transfer", sim()],
    ["two transfers", sim(transfer(), transfer())],
    ["another amount", sim(transfer(payer, payTo, nativeToScVal(999n, { type: "i128" })))],
    ["another recipient", sim(transfer(payer, Keypair.random().publicKey()))],
    ["another sender", sim(transfer(Keypair.random().publicKey()))],
    [
      "another token",
      sim(transfer(payer, payTo, undefined, StrKey.encodeContract(Buffer.alloc(32, 9)))),
    ],
    [
      "another contract event",
      sim(
        transfer(),
        event([xdr.ScVal.scvSymbol("mint"), xdr.ScVal.scvVoid(), xdr.ScVal.scvVoid()]),
      ),
    ],
  ])("refuses %s", (_, simulation) => {
    expect(() => check(simulation)).toThrow();
  });
});
