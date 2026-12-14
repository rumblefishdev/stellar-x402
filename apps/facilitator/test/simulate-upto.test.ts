import {
  Address,
  Asset,
  Keypair,
  Networks,
  StrKey,
  authorizeEntry,
  nativeToScVal,
  rpc,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  UPTO_SIMULATION_REASONS,
  balanceProblem,
  settleArgs,
  simulateUpto,
  type UptoSimulateDeps,
} from "../src/settlement/simulate-upto.js";
import { clientInvocation, type UptoTerms } from "../src/settlement/verify-upto.js";

const passphrase = Networks.TESTNET;
const proxy = StrKey.encodeContract(Buffer.alloc(32, 3));
const XLM = Asset.native().contractId(passphrase);
const issuer = Keypair.random().publicKey();
const USDC = new Asset("USDC", issuer).contractId(passphrase);
const client = Keypair.random();
const payTo = Keypair.random().publicKey();
const facilitator = Keypair.random().publicKey();
const seller = Keypair.random().publicKey();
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

// ---- Ledger entries, as the RPC returns them in `stateChanges`.

function ledgerEntry(data: xdr.LedgerEntryData): xdr.LedgerEntry {
  return new xdr.LedgerEntry({ lastModifiedLedgerSeq: 1, data, ext: new xdr.LedgerEntryExt(0) });
}

function accountEntry(holder: string, balance: bigint, seq = "1"): xdr.LedgerEntry {
  return ledgerEntry(
    xdr.LedgerEntryData.account(
      new xdr.AccountEntry({
        accountId: Keypair.fromPublicKey(holder).xdrAccountId(),
        balance: xdr.Int64.fromString(balance.toString()),
        seqNum: xdr.Int64.fromString(seq),
        numSubEntries: 0,
        inflationDest: null,
        flags: 0,
        homeDomain: "",
        thresholds: Buffer.from([1, 0, 0, 0]),
        signers: [],
        ext: new xdr.AccountEntryExt(0),
      }),
    ),
  );
}

function trustlineEntry(holder: string, balance: bigint, asset = new Asset("USDC", issuer)) {
  return ledgerEntry(
    xdr.LedgerEntryData.trustline(
      new xdr.TrustLineEntry({
        accountId: Keypair.fromPublicKey(holder).xdrAccountId(),
        asset: asset.toTrustLineXDRObject(),
        balance: xdr.Int64.fromString(balance.toString()),
        limit: xdr.Int64.fromString("1000000000000"),
        flags: 1,
        ext: new xdr.TrustLineEntryExt(0),
      }),
    ),
  );
}

function dataEntry(
  contract: string,
  key: xdr.ScVal,
  val: xdr.ScVal,
  durability = xdr.ContractDataDurability.persistent(),
) {
  return ledgerEntry(
    xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: new xdr.ExtensionPoint(0),
        contract: new Address(contract).toScAddress(),
        key,
        durability,
        val,
      }),
    ),
  );
}

const nonceKey = () =>
  xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: xdr.Int64.fromString("42") }));
const allowanceKey = (from: string, spender: string) =>
  xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("Allowance"),
    nativeToScVal(
      { from: new Address(from), spender: new Address(spender) },
      { type: { from: ["symbol", null], spender: ["symbol", null] } },
    ),
  ]);
const allowanceVal = (amount: bigint) =>
  nativeToScVal(
    { amount, live_until_ledger: 1_060 },
    { type: { amount: ["symbol", "i128"], live_until_ledger: ["symbol", "u32"] } },
  );
const balanceKey = (holder: string) =>
  xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Balance"), new Address(holder).toScVal()]);
const balanceVal = (amount: bigint, authorized = true) =>
  nativeToScVal(
    { amount, authorized, clawback: false },
    {
      type: {
        amount: ["symbol", "i128"],
        authorized: ["symbol", null],
        clawback: ["symbol", null],
      },
    },
  );

function keyOf(entry: xdr.LedgerEntry): xdr.LedgerKey {
  const data = entry.data();
  switch (data.switch()) {
    case xdr.LedgerEntryType.account():
      return xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({ accountId: data.account().accountId() }),
      );
    case xdr.LedgerEntryType.trustline():
      return xdr.LedgerKey.trustline(
        new xdr.LedgerKeyTrustLine({
          accountId: data.trustLine().accountId(),
          asset: data.trustLine().asset(),
        }),
      );
    default: {
      const d = data.contractData();
      return xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: d.contract(),
          key: d.key(),
          durability: d.durability(),
        }),
      );
    }
  }
}

const updated = (before: xdr.LedgerEntry, after: xdr.LedgerEntry) =>
  ({ type: 2, key: keyOf(after), before, after }) as rpc.Api.LedgerEntryChange;
const created = (after: xdr.LedgerEntry) =>
  ({ type: 1, key: keyOf(after), before: null, after }) as rpc.Api.LedgerEntryChange;

/** The writes a testnet simulation of a valid XLM payment showed (spike, 2026-12-14). */
function xlmChanges(t: UptoTerms = terms()) {
  return [
    updated(accountEntry(t.to, 10_000n), accountEntry(t.to, 10_000n + MAX)),
    updated(accountEntry(t.from, 10_000n), accountEntry(t.from, 10_000n - MAX)),
    created(
      dataEntry(t.from, nonceKey(), xdr.ScVal.scvVoid(), xdr.ContractDataDurability.temporary()),
    ),
    created(
      dataEntry(
        t.token,
        allowanceKey(t.from, proxy),
        allowanceVal(0n),
        xdr.ContractDataDurability.temporary(),
      ),
    ),
  ];
}

const expected = (t: UptoTerms = terms()) => ({
  token: t.token,
  from: t.from,
  to: t.to,
  amount: MAX,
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
    assets: { kind: async () => "sac", confirmed: () => true },
    maxFeeStroops: 500_000,
    inclusionFee: async () => 100,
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
    await expect(simulateUpto(deps, { entry, terms: t, delegated: true })).resolves.toEqual({
      ok: true,
      minResourceFee: 22_895n,
    });
    expect(simulate.mock.calls[0]![1]).toBe("enforce");
    const draft = draftOf(simulate);
    expect(draft.source).toBe(facilitator);
    expect(draft.signatures).toHaveLength(0);
    const [clientAuth, receiverAuth] = authOf(draft);
    expect(clientAuth!.toXDR("base64")).toBe(entry.toXDR("base64"));
    expect(receiverAuth!.credentials().switch()).toBe(
      xdr.SorobanCredentialsType.sorobanCredentialsSourceAccount(),
    );
    const call = receiverAuth!.rootInvocation().function().contractFn();
    expect(call.functionName().toString()).toBe("settle_upto");
    expect(call.args().map((a) => a.toXDR("base64"))).toEqual(
      settleArgs(t, MAX).map((a) => a.toXDR("base64")),
    );
  });

  it("accepts a fee between 250,000 and 500,000 stroops, and refuses one above", async () => {
    const t = terms();
    const entry = await signed(t);
    // The resource fee plus twice the 100-stroop bid.
    const at = setup(success({ minResourceFee: "499800" }));
    await expect(simulateUpto(at.deps, { entry, terms: t, delegated: true })).resolves.toEqual({
      ok: true,
      minResourceFee: 499_800n,
    });
    const over = setup(success({ minResourceFee: "499801" }));
    await expect(
      simulateUpto(over.deps, { entry, terms: t, delegated: true }),
    ).resolves.toMatchObject({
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
    await expect(
      simulateUpto(deps, { entry: await signed(t), terms: t, delegated: true }),
    ).resolves.toMatchObject({ ok: false, invalidReason: reason });
  });

  it("refuses a simulation that needs a restore", async () => {
    const t = terms();
    const { deps } = setup({
      ...success(),
      restorePreamble: { minResourceFee: "1", transactionData: {} as never },
    } as rpc.Api.SimulateTransactionRestoreResponse);
    await expect(
      simulateUpto(deps, { entry: await signed(t), terms: t, delegated: true }),
    ).resolves.toMatchObject({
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
    await expect(
      simulateUpto(deps, { entry: await signed(t), terms: t, delegated: true }),
    ).resolves.toMatchObject({
      ok: false,
      invalidReason: UPTO_SIMULATION_REASONS.unexpectedBalanceChange,
    });
  });

  it("throws, giving no verdict, when the draft's source doesn't exist", async () => {
    const t = terms();
    const { deps } = setup(success(), { sequence: async () => undefined });
    await expect(
      simulateUpto(deps, { entry: await signed(t), terms: t, delegated: true }),
    ).rejects.toThrow("doesn't exist");
  });
});

describe("simulateUpto, self-managed", () => {
  const recorded = async (t: UptoTerms, receiverTree = settleArgs(t, MAX)) => {
    const client = (await signed(t)).rootInvocation();
    const entry = (who: string, tree: xdr.SorobanAuthorizedInvocation) =>
      new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
          new xdr.SorobanAddressCredentials({
            address: new Address(who).toScAddress(),
            nonce: xdr.Int64.fromString("9"),
            signatureExpirationLedger: 0,
            signature: xdr.ScVal.scvVoid(),
          }),
        ),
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
    const t = terms({ receiverAuthorizer: seller });
    const auth = await recorded(t);
    // Recording overestimates: 624,875 stroops measured on testnet for a 22,895 call.
    const { deps, simulate } = setup(
      success({ minResourceFee: "624875", result: { auth, retval: xdr.ScVal.scvVoid() } }),
    );
    await expect(
      simulateUpto(deps, { entry: await signed(t), terms: t, delegated: false }),
    ).resolves.toEqual({ ok: true, minResourceFee: 624_875n });
    expect(simulate.mock.calls[0]![1]).toBe("record");
    const draft = draftOf(simulate);
    expect(draft.source).toBe(facilitator);
    expect(authOf(draft)).toHaveLength(0);
  });

  it("refuses when the recorded receiver tree is another call", async () => {
    const t = terms({ receiverAuthorizer: seller });
    const auth = await recorded(t, settleArgs(t, 1n));
    const { deps } = setup(success({ result: { auth, retval: xdr.ScVal.scvVoid() } }));
    await expect(
      simulateUpto(deps, { entry: await signed(t), terms: t, delegated: false }),
    ).resolves.toMatchObject({ ok: false, invalidReason: UPTO_SIMULATION_REASONS.authMismatch });
  });

  it("refuses a third recorded authorization", async () => {
    const t = terms({ receiverAuthorizer: seller });
    const auth = await recorded(t);
    const { deps } = setup(
      success({ result: { auth: [...auth, auth[0]!], retval: xdr.ScVal.scvVoid() } }),
    );
    await expect(
      simulateUpto(deps, { entry: await signed(t), terms: t, delegated: false }),
    ).resolves.toMatchObject({ ok: false, invalidReason: UPTO_SIMULATION_REASONS.authMismatch });
  });
});

describe("simulateUpto, the token", () => {
  it("refuses a wasm token without simulating", async () => {
    const t = terms();
    const { deps, simulate } = setup(success(), {
      assets: { kind: async () => "wasm", confirmed: () => true },
    });
    await expect(
      simulateUpto(deps, { entry: await signed(t), terms: t, delegated: true }),
    ).resolves.toMatchObject({
      ok: false,
      invalidReason: UPTO_SIMULATION_REASONS.unexpectedBalanceChange,
    });
    expect(simulate).not.toHaveBeenCalled();
  });

  it("throws, giving no verdict, when the token's kind couldn't be read", async () => {
    const t = terms();
    const { deps } = setup(success(), {
      assets: { kind: async () => "wasm", confirmed: () => false },
    });
    await expect(
      simulateUpto(deps, { entry: await signed(t), terms: t, delegated: true }),
    ).rejects.toThrow("couldn't be read");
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
        xdr.ContractDataDurability.temporary(),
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
        xdr.ContractDataDurability.temporary(),
      ),
    );
    expect(balanceProblem(changes, expected(t))).toMatch("keeps 1");
    changes[3] = created(
      dataEntry(
        XLM,
        allowanceKey(t.from, stranger),
        allowanceVal(0n),
        xdr.ContractDataDurability.temporary(),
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

  it("refuses a nonce entry that is updated rather than created", () => {
    const t = terms();
    const nonce = dataEntry(
      t.from,
      nonceKey(),
      xdr.ScVal.scvVoid(),
      xdr.ContractDataDurability.temporary(),
    );
    expect(
      balanceProblem([...xlmChanges(t).slice(0, 2), updated(nonce, nonce)], expected(t)),
    ).toMatch("nonce entry");
  });
});
