import {
  Address,
  Asset,
  Keypair,
  Networks,
  StrKey,
  authorizeEntry,
  rpc,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import { RpcUnavailableError } from "@stellar-x402/signer-pool";
import { describe, expect, it, vi } from "vitest";
import { settlementInclusionFee } from "../src/settlement/fees.js";
import {
  UPTO_SIMULATION_REASONS,
  balanceProblem,
  expectUptoSettlement,
  settleArgs,
  simulateUpto,
  type UptoSimulateDeps,
} from "../src/settlement/simulate-upto.js";
import { clientInvocation, type UptoTerms } from "../src/settlement/verify-upto.js";
import {
  accountEntry,
  allowanceKey,
  allowanceVal,
  balanceKey,
  balanceVal,
  created,
  dataEntry,
  nonceKey,
  settlementChanges,
  trustlineEntry as anyTrustline,
  updated,
  xlmChanges as xlmChangesFor,
} from "./upto-ledger.js";

const passphrase = Networks.TESTNET;
const proxy = StrKey.encodeContract(Buffer.alloc(32, 3));
const XLM = Asset.native().contractId(passphrase);
const issuer = Keypair.random().publicKey();
const USDC = new Asset("USDC", issuer).contractId(passphrase);
const client = Keypair.random();
const payTo = Keypair.random().publicKey();
const facilitator = Keypair.random().publicKey();
const seller = Keypair.random().publicKey();
const sellerContract = StrKey.encodeContract(Buffer.alloc(32, 4));
const wallet = StrKey.encodeContract(Buffer.alloc(32, 6));
const stranger = Keypair.random().publicKey();
const MAX = 1000n;

function terms(overrides: Partial<UptoTerms> = {}): UptoTerms {
  return {
    token: XLM,
    from: client.publicKey(),
    to: payTo,
    receiverAuthorizer: facilitator,
    maxAmount: MAX,
    paymentId: Buffer.alloc(32, 1),
    validAfter: 1_699_999_990n,
    deadline: 1_700_000_300n,
    allowanceExpirationLedger: 1_060,
    ...overrides,
  };
}

async function signed(t: UptoTerms) {
  const unsigned = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(t.from).toScAddress(),
        nonce: xdr.Int64.fromString("42"),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: clientInvocation(proxy, t),
  });
  return authorizeEntry(unsigned, client, t.allowanceExpirationLedger, passphrase);
}

const USDC_ASSET = new Asset("USDC", issuer);
const trustlineEntry = (holder: string, balance: bigint, asset = USDC_ASSET) =>
  anyTrustline(holder, balance, asset);
const xlmChanges = (t: UptoTerms = terms()) => xlmChangesFor(t, proxy);

const expected = (t: UptoTerms = terms()) => ({
  token: t.token,
  from: t.from,
  to: t.to,
  receiverAuthorizer: t.receiverAuthorizer,
  amount: MAX,
  allowanceLeft: 0n,
  proxy,
  passphrase,
});

// ---- The simulation.

function success(
  overrides: Partial<rpc.Api.SimulateTransactionSuccessResponse> = {},
): rpc.Api.SimulateTransactionSuccessResponse {
  return {
    id: "1",
    latestLedger: 1_000,
    events: [],
    _parsed: true,
    transactionData: {} as never,
    minResourceFee: "22895",
    result: { auth: [], retval: xdr.ScVal.scvVoid() },
    stateChanges: xlmChanges(),
    ...overrides,
  } as rpc.Api.SimulateTransactionSuccessResponse;
}

function setup(
  sim: rpc.Api.SimulateTransactionResponse = success(),
  overrides: Partial<UptoSimulateDeps> = {},
) {
  const simulate = vi.fn<UptoSimulateDeps["simulate"]>(async () => sim);
  const deps: UptoSimulateDeps = {
    proxy,
    passphrase,
    facilitator,
    simulate,
    sequence: async () => "77",
    assets: { kind: async () => "sac", confirmed: () => true, missing: () => false },
    maxFeeStroops: 500_000,
    inclusionFee: 100,
    ...overrides,
  };
  return { deps, simulate };
}

const draftOf = (simulate: ReturnType<typeof setup>["simulate"]) =>
  simulate.mock.calls[0]![0] as Transaction;
const authOf = (tx: Transaction) =>
  (tx.operations[0] as unknown as { auth: xdr.SorobanAuthorizationEntry[] }).auth;

describe("simulateUpto, facilitator-delegated", () => {
  it("simulates with enforcing auth, sourced from the receiver authorizer, never signed", async () => {
    const t = terms();
    const entry = await signed(t);
    const { deps, simulate } = setup();
    await expect(simulateUpto(deps, { entry, terms: t })).resolves.toEqual({
      ok: true,
      minResourceFee: 22_895n,
    });
    expect(simulate.mock.calls[0]![1]).toBe("enforce");
    const draft = draftOf(simulate);
    expect(draft.source).toBe(facilitator);
    expect(draft.signatures).toHaveLength(0);
    const [clientAuth, receiverAuth] = authOf(draft);
    expect(clientAuth!.toXDR("base64")).toBe(entry.toXDR("base64"));
    expect(receiverAuth!.credentials.type).toBe("sorobanCredentialsSourceAccount");
    const call = xdr.expectUnionVariant(
      receiverAuth!.rootInvocation.function,
      "sorobanAuthorizedFunctionTypeContractFn",
    ).contractFn;
    expect(call.functionName.toString()).toBe("settle_upto");
    expect(call.args.map((a) => a.toXDR("base64"))).toEqual(
      settleArgs(t, MAX).map((a) => a.toXDR("base64")),
    );
  });

  it("at /settle, simulates the actual amount the same way: from the fee account, never signed (slice 4)", async () => {
    const t = terms();
    const entry = await signed(t);
    const { deps, simulate } = setup(success({ stateChanges: settlementChanges(t, proxy, 300n) }));
    await expect(
      simulateUpto(deps, { entry, terms: t, settle: { actual: 300n } }),
    ).resolves.toEqual({ ok: true, minResourceFee: 22_895n });
    expect(simulate.mock.calls[0]![1]).toBe("enforce");
    const draft = draftOf(simulate);
    expect(draft.source).toBe(facilitator);
    expect(draft.signatures).toHaveLength(0);
    const [clientAuth, receiverAuth] = authOf(draft);
    expect(clientAuth!.toXDR("base64")).toBe(entry.toXDR("base64"));
    expect(receiverAuth!.credentials.type).toBe("sorobanCredentialsSourceAccount");
    expect(
      xdr
        .expectUnionVariant(
          receiverAuth!.rootInvocation.function,
          "sorobanAuthorizedFunctionTypeContractFn",
        )
        .contractFn.args.map((a) => a.toXDR("base64")),
    ).toEqual(settleArgs(t, 300n).map((a) => a.toXDR("base64")));
    // Writes at the maximum aren't the settlement's at 300.
    const atMax = setup(success());
    await expect(
      simulateUpto(atMax.deps, { entry, terms: t, settle: { actual: 300n } }),
    ).resolves.toMatchObject({
      ok: false,
      invalidReason: UPTO_SIMULATION_REASONS.unexpectedBalanceChange,
    });
  });

  // Delegated has no seller entry, so a host auth error at /settle is the client's, never the
  // seller's receiver_authorization (review of #393, decision 11).
  it("at /settle, answers a host auth error as the client's: there is no seller entry", async () => {
    const t = terms();
    const { deps } = setup({
      id: "1",
      latestLedger: 1,
      error: "HostError: Error(Auth, InvalidAction)",
      events: [],
      _parsed: true,
    });
    await expect(
      simulateUpto(deps, { entry: await signed(t), terms: t, settle: { actual: 300n } }),
    ).resolves.toMatchObject({
      ok: false,
      invalidReason: UPTO_SIMULATION_REASONS.missingSignature,
    });
  });

  it("gives the pool a check that refuses a credit to payTo with no debit of the client", () => {
    const t = terms();
    const check = expectUptoSettlement({ proxy, passphrase }, t, 300n);
    expect(() => check(success({ stateChanges: settlementChanges(t, proxy, 300n) }))).not.toThrow();
    // The client's balance entry left out: payTo is paid from nowhere.
    const noDebit = settlementChanges(t, proxy, 300n).filter((_, i) => i !== 1);
    expect(() => check(success({ stateChanges: noDebit }))).toThrow(
      `the balance of ${t.from} changes by 0, not -300`,
    );
  });

  it("accepts a fee between 250,000 and 500,000 stroops, and refuses one above", async () => {
    const t = terms();
    const entry = await signed(t);
    // 0035's stacked worst case, over MAX_FEE_STROOPS's 250,000 default.
    const mid = setup(success({ minResourceFee: "330032" }));
    await expect(simulateUpto(mid.deps, { entry, terms: t })).resolves.toEqual({
      ok: true,
      minResourceFee: 330_032n,
    });
    // The resource fee plus the inclusion fee the pool would bid on the same 100-stroop reading.
    const ceiling = 500_000 - settlementInclusionFee(100);
    const at = setup(success({ minResourceFee: String(ceiling) }));
    await expect(simulateUpto(at.deps, { entry, terms: t })).resolves.toEqual({
      ok: true,
      minResourceFee: BigInt(ceiling),
    });
    const over = setup(success({ minResourceFee: String(ceiling + 1) }));
    await expect(simulateUpto(over.deps, { entry, terms: t })).resolves.toMatchObject({
      ok: false,
      invalidReason: UPTO_SIMULATION_REASONS.feeExceedsMaximum,
    });
  });

  it.each([
    ["HostError: Error(Auth, ExistingValue)\nmore", UPTO_SIMULATION_REASONS.nonceUsed],
    ["HostError: Error(Auth, InvalidAction)", UPTO_SIMULATION_REASONS.missingSignature],
    ["HostError: Error(Contract, #10)", UPTO_SIMULATION_REASONS.simulationFailed],
  ])("answers the RPC's %s as its code", async (error, reason) => {
    const t = terms();
    const { deps } = setup({ id: "1", latestLedger: 1, error, events: [], _parsed: true });
    await expect(simulateUpto(deps, { entry: await signed(t), terms: t })).resolves.toMatchObject({
      ok: false,
      invalidReason: reason,
    });
  });

  it("refuses a simulation that needs a restore", async () => {
    const t = terms();
    const { deps } = setup({
      ...success(),
      restorePreamble: { minResourceFee: "1", transactionData: {} as never },
    } as rpc.Api.SimulateTransactionRestoreResponse);
    await expect(simulateUpto(deps, { entry: await signed(t), terms: t })).resolves.toMatchObject({
      ok: false,
      invalidReason: UPTO_SIMULATION_REASONS.simulationFailed,
    });
  });

  it("refuses a third balance change", async () => {
    const t = terms();
    const changes = [
      ...xlmChanges(t),
      updated(accountEntry(stranger, 10_000n), accountEntry(stranger, 9_000n)),
    ];
    const { deps } = setup(success({ stateChanges: changes }));
    await expect(simulateUpto(deps, { entry: await signed(t), terms: t })).resolves.toMatchObject({
      ok: false,
      invalidReason: UPTO_SIMULATION_REASONS.unexpectedBalanceChange,
    });
  });

  it("throws, giving no verdict, when the draft's source doesn't exist", async () => {
    const t = terms();
    const { deps } = setup(success(), { sequence: async () => undefined });
    await expect(simulateUpto(deps, { entry: await signed(t), terms: t })).rejects.toThrow(
      "doesn't exist",
    );
  });

  it("throws a plain error (a 500) when the facilitator's own account is missing", async () => {
    const t = terms();
    const { deps } = setup(success(), { sequence: async () => undefined });
    const result = simulateUpto(deps, { entry: await signed(t), terms: t });
    await expect(result).rejects.not.toBeInstanceOf(RpcUnavailableError);
  });
});

describe("simulateUpto, self-managed with a G seller", () => {
  it("simulates with enforcing auth, sourced from the seller, never signed", async () => {
    const t = terms({ receiverAuthorizer: seller });
    const entry = await signed(t);
    const { deps, simulate } = setup();
    await expect(simulateUpto(deps, { entry, terms: t })).resolves.toEqual({
      ok: true,
      minResourceFee: 22_895n,
    });
    expect(simulate.mock.calls[0]![1]).toBe("enforce");
    const draft = draftOf(simulate);
    expect(draft.source).toBe(seller);
    expect(draft.signatures).toHaveLength(0);
    const [clientAuth, receiverAuth] = authOf(draft);
    expect(clientAuth!.toXDR("base64")).toBe(entry.toXDR("base64"));
    expect(receiverAuth!.credentials.type).toBe("sorobanCredentialsSourceAccount");
  });

  it("checks the upto fee ceiling, as for a delegated payment", async () => {
    const t = terms({ receiverAuthorizer: seller });
    const over = setup(success({ minResourceFee: "499801" }));
    await expect(
      simulateUpto(over.deps, { entry: await signed(t), terms: t }),
    ).resolves.toMatchObject({
      ok: false,
      invalidReason: UPTO_SIMULATION_REASONS.feeExceedsMaximum,
    });
  });

  it("refuses, rather than throws, when the seller's account doesn't exist", async () => {
    const t = terms({ receiverAuthorizer: seller });
    const { deps, simulate } = setup(success(), { sequence: async () => undefined });
    await expect(simulateUpto(deps, { entry: await signed(t), terms: t })).resolves.toMatchObject({
      ok: false,
      invalidReason: UPTO_SIMULATION_REASONS.simulationFailed,
      invalidMessage: expect.stringContaining("doesn't exist"),
    });
    expect(simulate).not.toHaveBeenCalled();
  });
});

describe("simulateUpto, self-managed with a C seller", () => {
  const credentialsOf = (who: string) =>
    new xdr.SorobanAddressCredentials({
      address: new Address(who).toScAddress(),
      nonce: xdr.Int64.fromString("9"),
      signatureExpirationLedger: 0,
      signature: xdr.ScVal.scvVoid(),
    });
  /** The entries a recording answers; stellar-sdk 17 asks the RPC for `AddressV2` ones (CAP-71). */
  const recorded = async (
    t: UptoTerms,
    receiverTree = settleArgs(t, MAX),
    clientTree?: xdr.SorobanAuthorizedInvocation,
    v2 = true,
  ) => {
    const client = clientTree ?? (await signed(t)).rootInvocation;
    const entry = (who: string, tree: xdr.SorobanAuthorizedInvocation) =>
      new xdr.SorobanAuthorizationEntry({
        credentials: v2
          ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(credentialsOf(who))
          : xdr.SorobanCredentials.sorobanCredentialsAddress(credentialsOf(who)),
        rootInvocation: tree,
      });
    const receiver = new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: new Address(proxy).toScAddress(),
          functionName: "settle_upto",
          args: receiverTree,
        }),
      ),
      subInvocations: [],
    });
    return [entry(t.from, client), entry(t.receiverAuthorizer, receiver)];
  };

  it("records with no auth entries, sourced from the fee account, and skips the fee check", async () => {
    const t = terms({ receiverAuthorizer: sellerContract });
    const auth = await recorded(t);
    // Recording overestimates: 624,875 stroops measured on testnet for a 22,895 call.
    const { deps, simulate } = setup(
      success({ minResourceFee: "624875", result: { auth, retval: xdr.ScVal.scvVoid() } }),
    );
    await expect(simulateUpto(deps, { entry: await signed(t), terms: t })).resolves.toEqual({
      ok: true,
      minResourceFee: 624_875n,
    });
    expect(simulate.mock.calls[0]![1]).toBe("record");
    const draft = draftOf(simulate);
    expect(draft.source).toBe(facilitator);
    expect(authOf(draft)).toHaveLength(0);
  });

  it("takes the older address credentials from an RPC that records them", async () => {
    const t = terms({ receiverAuthorizer: sellerContract });
    const auth = await recorded(t, undefined, undefined, false);
    const { deps } = setup(success({ result: { auth, retval: xdr.ScVal.scvVoid() } }));
    await expect(simulateUpto(deps, { entry: await signed(t), terms: t })).resolves.toMatchObject({
      ok: true,
    });
  });

  it("refuses when the recorded receiver tree is another call", async () => {
    const t = terms({ receiverAuthorizer: sellerContract });
    const auth = await recorded(t, settleArgs(t, 1n));
    const { deps } = setup(success({ result: { auth, retval: xdr.ScVal.scvVoid() } }));
    await expect(simulateUpto(deps, { entry: await signed(t), terms: t })).resolves.toMatchObject({
      ok: false,
      invalidReason: UPTO_SIMULATION_REASONS.authMismatch,
    });
  });

  it("refuses when the recorded client tree differs from the signed entry", async () => {
    const t = terms({ receiverAuthorizer: sellerContract });
    // The proxy asks the client to approve another maximum than the one it signed.
    const auth = await recorded(
      t,
      undefined,
      clientInvocation(proxy, { ...t, maxAmount: MAX + 1n }),
    );
    const { deps } = setup(success({ result: { auth, retval: xdr.ScVal.scvVoid() } }));
    await expect(simulateUpto(deps, { entry: await signed(t), terms: t })).resolves.toMatchObject({
      ok: false,
      invalidReason: UPTO_SIMULATION_REASONS.authMismatch,
    });
  });

  it("refuses a third recorded authorization", async () => {
    const t = terms({ receiverAuthorizer: sellerContract });
    const auth = await recorded(t);
    const { deps } = setup(
      success({ result: { auth: [...auth, auth[0]!], retval: xdr.ScVal.scvVoid() } }),
    );
    await expect(simulateUpto(deps, { entry: await signed(t), terms: t })).resolves.toMatchObject({
      ok: false,
      invalidReason: UPTO_SIMULATION_REASONS.authMismatch,
    });
  });

  it("refuses a C client without simulating: recording never runs its __check_auth", async () => {
    const t = terms({ receiverAuthorizer: sellerContract, from: wallet });
    // Refused before the entry is used, so any entry does.
    const entry = await signed(terms({ receiverAuthorizer: sellerContract }));
    const { deps, simulate } = setup();
    await expect(simulateUpto(deps, { entry, terms: t })).resolves.toMatchObject({
      ok: false,
      invalidReason: UPTO_SIMULATION_REASONS.simulationFailed,
    });
    expect(simulate).not.toHaveBeenCalled();
  });
});

describe("simulateUpto at /settle (self-managed, 0015 slice 3)", () => {
  const ACTUAL = 300n;
  /** The writes of a settlement at `actual`: the allowance keeps the maximum less it. */
  const changesAt = (t: UptoTerms, actual: bigint) => settlementChanges(t, proxy, actual);
  /** The seller's entry for exactly the call at `actual` (unsigned: the simulation is faked). */
  const receiverEntry = (t: UptoTerms, actual: bigint) =>
    new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: new Address(t.receiverAuthorizer).toScAddress(),
          nonce: xdr.Int64.fromString("7"),
          signatureExpirationLedger: t.allowanceExpirationLedger,
          signature: xdr.ScVal.scvVoid(),
        }),
      ),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: new Address(proxy).toScAddress(),
            functionName: "settle_upto",
            args: settleArgs(t, actual),
          }),
        ),
        subInvocations: [],
      }),
    });

  it.each([
    ["a G seller", seller],
    ["a C seller", sellerContract],
  ])(
    "enforces at the actual amount with both signed entries, from the fee account, for %s",
    async (_, receiverAuthorizer) => {
      const t = terms({ receiverAuthorizer });
      const entry = await signed(t);
      const receiver = receiverEntry(t, ACTUAL);
      const { deps, simulate } = setup(success({ stateChanges: changesAt(t, ACTUAL) }));
      await expect(
        simulateUpto(deps, {
          entry,
          terms: t,
          settle: { actual: ACTUAL, receiver },
        }),
      ).resolves.toEqual({ ok: true, minResourceFee: 22_895n });
      expect(simulate.mock.calls[0]![1]).toBe("enforce");
      const draft = draftOf(simulate);
      expect(draft.source).toBe(facilitator);
      expect(draft.signatures).toHaveLength(0);
      expect(authOf(draft).map((a) => a.toXDR("base64"))).toEqual([
        entry.toXDR("base64"),
        receiver.toXDR("base64"),
      ]);
      const args = xdr.expectUnionVariant(
        (draft.operations[0] as unknown as { func: xdr.HostFunction }).func,
        "hostFunctionTypeInvokeContract",
      ).invokeContract.args;
      expect(args.map((a) => a.toXDR("base64"))).toEqual(
        settleArgs(t, ACTUAL).map((a) => a.toXDR("base64")),
      );
    },
  );

  it("checks a C client's signature too, since both entries are enforced", async () => {
    const t = terms({ from: wallet, receiverAuthorizer: sellerContract });
    const { deps, simulate } = setup(success({ stateChanges: changesAt(t, ACTUAL) }));
    await expect(
      simulateUpto(deps, {
        entry: await signed(t),
        terms: t,
        settle: { actual: ACTUAL, receiver: receiverEntry(t, ACTUAL) },
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(simulate.mock.calls[0]![1]).toBe("enforce");
  });

  it("refuses writes of the maximum when the actual amount is less", async () => {
    const t = terms({ receiverAuthorizer: seller });
    const { deps } = setup(success({ stateChanges: changesAt(t, MAX) }));
    await expect(
      simulateUpto(deps, {
        entry: await signed(t),
        terms: t,
        settle: { actual: ACTUAL, receiver: receiverEntry(t, ACTUAL) },
      }),
    ).resolves.toMatchObject({
      ok: false,
      invalidReason: UPTO_SIMULATION_REASONS.unexpectedBalanceChange,
    });
  });

  it("accepts a zero amount that moves no balance and keeps the whole allowance", async () => {
    const t = terms({ receiverAuthorizer: seller });
    const { deps } = setup(success({ stateChanges: changesAt(t, 0n) }));
    await expect(
      simulateUpto(deps, {
        entry: await signed(t),
        terms: t,
        settle: { actual: 0n, receiver: receiverEntry(t, 0n) },
      }),
    ).resolves.toMatchObject({ ok: true });
  });

  it("accepts a fee between 250,000 and 500,000 stroops (0035's stacked worst case)", async () => {
    const t = terms({ receiverAuthorizer: sellerContract });
    const { deps } = setup(
      success({ minResourceFee: "330032", stateChanges: changesAt(t, ACTUAL) }),
    );
    await expect(
      simulateUpto(deps, {
        entry: await signed(t),
        terms: t,
        settle: { actual: ACTUAL, receiver: receiverEntry(t, ACTUAL) },
      }),
    ).resolves.toEqual({ ok: true, minResourceFee: 330_032n });
  });

  it.each([
    ["HostError: Error(Auth, ExistingValue)", "nonce is already used"],
    ["HostError: Error(Auth, InvalidAction)", "refuses the receiver authorization"],
  ])(
    "answers %s as the seller's receiver_authorization with a G client, checked before",
    async (error, message) => {
      const t = terms({ receiverAuthorizer: seller });
      const { deps } = setup({ id: "1", latestLedger: 1, error, events: [], _parsed: true });
      await expect(
        simulateUpto(deps, {
          entry: await signed(t),
          terms: t,
          settle: { actual: ACTUAL, receiver: receiverEntry(t, ACTUAL) },
        }),
      ).resolves.toMatchObject({
        ok: false,
        invalidReason: UPTO_SIMULATION_REASONS.receiverAuthorization,
        invalidMessage: expect.stringContaining(message),
      });
    },
  );

  it("keeps a C client's auth error the client's: its __check_auth runs only here", async () => {
    const t = terms({ from: wallet, receiverAuthorizer: seller });
    const error = "HostError: Error(Auth, InvalidAction)";
    const { deps } = setup({ id: "1", latestLedger: 1, error, events: [], _parsed: true });
    await expect(
      simulateUpto(deps, {
        entry: await signed(t),
        terms: t,
        settle: { actual: ACTUAL, receiver: receiverEntry(t, ACTUAL) },
      }),
    ).resolves.toMatchObject({
      ok: false,
      invalidReason: UPTO_SIMULATION_REASONS.missingSignature,
    });
  });

  it("refuses a fee above the upto ceiling", async () => {
    const t = terms({ receiverAuthorizer: sellerContract });
    const { deps } = setup(
      success({ minResourceFee: "499801", stateChanges: changesAt(t, ACTUAL) }),
    );
    await expect(
      simulateUpto(deps, {
        entry: await signed(t),
        terms: t,
        settle: { actual: ACTUAL, receiver: receiverEntry(t, ACTUAL) },
      }),
    ).resolves.toMatchObject({
      ok: false,
      invalidReason: UPTO_SIMULATION_REASONS.feeExceedsMaximum,
    });
  });

  it("throws, as a fault of ours, when the fee account doesn't exist", async () => {
    const t = terms({ receiverAuthorizer: seller });
    const { deps } = setup(success(), { sequence: async () => undefined });
    await expect(
      simulateUpto(deps, {
        entry: await signed(t),
        terms: t,
        settle: { actual: ACTUAL, receiver: receiverEntry(t, ACTUAL) },
      }),
    ).rejects.toThrow("doesn't exist");
  });

  it("gives the pool a check of the same writes at the actual amount", () => {
    const t = terms({ receiverAuthorizer: seller });
    const check = expectUptoSettlement({ proxy, passphrase }, t, ACTUAL);
    expect(() => check(success({ stateChanges: changesAt(t, ACTUAL) }))).not.toThrow();
    // The maximum's writes: the balances and the allowance both differ; the first found is named.
    expect(() => check(success({ stateChanges: changesAt(t, MAX) }))).toThrow(
      "allowance keeps 0 after the call, not 700",
    );
  });
});

describe("simulateUpto, the token", () => {
  it("refuses a wasm token without simulating", async () => {
    const t = terms();
    const { deps, simulate } = setup(success(), {
      assets: { kind: async () => "wasm", confirmed: () => true, missing: () => false },
    });
    await expect(simulateUpto(deps, { entry: await signed(t), terms: t })).resolves.toMatchObject({
      ok: false,
      invalidReason: UPTO_SIMULATION_REASONS.unexpectedBalanceChange,
    });
    expect(simulate).not.toHaveBeenCalled();
  });

  it("gives no verdict (a 503) when the token's kind couldn't be read", async () => {
    const t = terms();
    const { deps } = setup(success(), {
      assets: { kind: async () => "wasm", confirmed: () => false, missing: () => false },
    });
    const result = simulateUpto(deps, { entry: await signed(t), terms: t });
    await expect(result).rejects.toBeInstanceOf(RpcUnavailableError);
    await expect(result).rejects.toThrow("couldn't be read");
  });

  it("refuses a token whose contract doesn't exist, without simulating", async () => {
    const t = terms();
    const { deps, simulate } = setup(success(), {
      assets: { kind: async () => "wasm", confirmed: () => false, missing: () => true },
    });
    await expect(simulateUpto(deps, { entry: await signed(t), terms: t })).resolves.toMatchObject({
      ok: false,
      invalidReason: UPTO_SIMULATION_REASONS.simulationFailed,
      invalidMessage: expect.stringContaining("doesn't exist"),
    });
    expect(simulate).not.toHaveBeenCalled();
  });
});

describe("balanceProblem", () => {
  it("accepts the writes of a valid XLM payment", () => {
    expect(balanceProblem(xlmChanges(), expected())).toBeUndefined();
  });

  it("accepts TTL entries", () => {
    const ttl = {
      type: 2,
      key: xdr.LedgerKey.ttl(new xdr.LedgerKeyTtl({ keyHash: Buffer.alloc(32) })),
      before: null,
      after: null,
    } as rpc.Api.LedgerEntryChange;
    expect(balanceProblem([...xlmChanges(), ttl], expected())).toBeUndefined();
  });

  it("refuses when there are no state changes to read", () => {
    expect(balanceProblem(undefined, expected())).toMatch("no state changes");
  });

  it("refuses a balance moved by another amount", () => {
    const t = terms();
    const changes = xlmChanges(t);
    changes[0] = updated(accountEntry(t.to, 10_000n), accountEntry(t.to, 10_001n));
    expect(balanceProblem(changes, expected(t))).toMatch(`balance of ${t.to}`);
  });

  it("refuses when payTo's balance doesn't change", () => {
    expect(balanceProblem(xlmChanges().slice(1), expected())).toMatch(`balance of ${payTo}`);
  });

  it("refuses an account change other than its balance", () => {
    const t = terms();
    const changes = xlmChanges(t);
    changes[1] = updated(accountEntry(t.from, 10_000n), accountEntry(t.from, 10_000n - MAX, "2"));
    expect(balanceProblem(changes, expected(t))).toMatch("other than its balance");
  });

  it("refuses an account change for a token that isn't XLM", () => {
    expect(balanceProblem(xlmChanges(), { ...expected(), token: USDC })).toMatch("isn't XLM");
  });

  it("accepts an issued asset's trustlines, and refuses another asset's", () => {
    const t = terms({ token: USDC });
    const allowance = created(
      dataEntry(
        USDC,
        allowanceKey(t.from, proxy),
        allowanceVal(0n),
        xdr.ContractDataDurability.temporary,
      ),
    );
    const changes = [
      updated(trustlineEntry(t.from, 5_000n), trustlineEntry(t.from, 5_000n - MAX)),
      updated(trustlineEntry(t.to, 0n), trustlineEntry(t.to, MAX)),
      allowance,
    ];
    expect(balanceProblem(changes, expected(t))).toBeUndefined();
    const other = new Asset("EURC", issuer);
    changes.push(updated(trustlineEntry(t.to, 0n, other), trustlineEntry(t.to, 1n, other)));
    expect(balanceProblem(changes, expected(t))).toMatch("another asset");
  });

  it.each([
    ["flags", { flags: 0 }],
    ["limit", { limit: 1n }],
  ])("refuses a trustline whose %s changes along with its balance", (_, change) => {
    const t = terms({ token: USDC });
    const changes = [
      updated(trustlineEntry(t.from, 5_000n), trustlineEntry(t.from, 5_000n - MAX)),
      updated(trustlineEntry(t.to, 0n), anyTrustline(t.to, MAX, USDC_ASSET, change)),
    ];
    expect(balanceProblem(changes, expected(t))).toMatch("other than its balance");
  });

  it("accepts a C payTo's balance entry, created by the payment", () => {
    const t = terms({ token: USDC, to: StrKey.encodeContract(Buffer.alloc(32, 9)) });
    const changes = [
      updated(trustlineEntry(t.from, 5_000n), trustlineEntry(t.from, 5_000n - MAX)),
      created(dataEntry(USDC, balanceKey(t.to), balanceVal(MAX))),
    ];
    expect(balanceProblem(changes, expected(t))).toBeUndefined();
  });

  it("refuses a balance entry whose authorization changes", () => {
    const t = terms({ token: USDC, to: StrKey.encodeContract(Buffer.alloc(32, 9)) });
    const changes = [
      updated(trustlineEntry(t.from, 5_000n), trustlineEntry(t.from, 5_000n - MAX)),
      updated(
        dataEntry(USDC, balanceKey(t.to), balanceVal(0n, true)),
        dataEntry(USDC, balanceKey(t.to), balanceVal(MAX, false)),
      ),
    ];
    expect(balanceProblem(changes, expected(t))).toMatch("other than its amount");
  });

  it("refuses an allowance left unspent, or for another spender", () => {
    const t = terms();
    const changes = xlmChanges(t);
    changes[3] = created(
      dataEntry(
        XLM,
        allowanceKey(t.from, proxy),
        allowanceVal(1n),
        xdr.ContractDataDurability.temporary,
      ),
    );
    expect(balanceProblem(changes, expected(t))).toMatch("keeps 1");
    changes[3] = created(
      dataEntry(
        XLM,
        allowanceKey(t.from, stranger),
        allowanceVal(0n),
        xdr.ContractDataDurability.temporary,
      ),
    );
    expect(balanceProblem(changes, expected(t))).toMatch("other than (from, proxy)");
  });

  it("refuses another contract's storage, and other token storage", () => {
    const other = StrKey.encodeContract(Buffer.alloc(32, 5));
    expect(
      balanceProblem(
        [...xlmChanges(), created(dataEntry(other, xdr.ScVal.scvSymbol("x"), xdr.ScVal.scvVoid()))],
        expected(),
      ),
    ).toMatch(`contract ${other}`);
    expect(
      balanceProblem(
        [...xlmChanges(), created(dataEntry(XLM, xdr.ScVal.scvSymbol("x"), xdr.ScVal.scvVoid()))],
        expected(),
      ),
    ).toMatch("token storage other than");
  });

  it("accepts a nonce of the receiver authorizer, and refuses another address's", () => {
    const t = terms({ receiverAuthorizer: seller });
    const nonceOf = (who: string) =>
      created(
        dataEntry(who, nonceKey(), xdr.ScVal.scvVoid(), xdr.ContractDataDurability.temporary),
      );
    expect(balanceProblem([...xlmChanges(t), nonceOf(seller)], expected(t))).toBeUndefined();
    expect(balanceProblem([...xlmChanges(t), nonceOf(stranger)], expected(t))).toMatch(
      `nonce entry of ${stranger}`,
    );
  });

  it("refuses a nonce entry that is updated rather than created", () => {
    const t = terms();
    const nonce = dataEntry(
      t.from,
      nonceKey(),
      xdr.ScVal.scvVoid(),
      xdr.ContractDataDurability.temporary,
    );
    expect(
      balanceProblem([...xlmChanges(t).slice(0, 2), updated(nonce, nonce)], expected(t)),
    ).toMatch("nonce entry");
  });
});
