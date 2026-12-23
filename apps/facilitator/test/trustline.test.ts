import {
  Account,
  Address,
  Keypair,
  MuxedAccount,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  PAYER_TRUSTLINE_REASON,
  PAYTO_TRUSTLINE_REASON,
  createTrustlineLookup,
} from "../src/settlement/trustline.js";
import realTrustlineMissing from "./fixtures/trustline-missing.json" with { type: "json" };

const assetBytes = Buffer.alloc(32, 7);
const asset = StrKey.encodeContract(assetBytes);
const payer = Keypair.random().publicKey();
const payTo = Keypair.random().publicKey();
const NAME = `USDC:${Keypair.random().publicKey()}`;

const transaction = new TransactionBuilder(new Account(payer, "1"), {
  fee: "100",
  networkPassphrase: Networks.TESTNET,
})
  .addOperation(
    Operation.invokeContractFunction({ contract: asset, function: "transfer", args: [] }),
  )
  .setTimeout(60)
  .build();
const payment = { transaction, asset, payer, payTo };

const instanceKey = xdr.LedgerKey.contractData(
  new xdr.LedgerKeyContractData({
    contract: new Address(asset).toScAddress(),
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent,
  }),
).toXDR("base64");

function diagnosticEvent(
  topics: xdr.ScVal[],
  data: xdr.ScVal,
  contract: Buffer | null = assetBytes,
) {
  return new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: contract && new xdr.ContractId(contract),
      type: xdr.ContractEventType.diagnostic,
      body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data })),
    }),
  });
}

const errorTopics = (error: xdr.ScError) => [
  xdr.ScVal.scvSymbol("error"),
  xdr.ScVal.scvError(error),
];

/** A contract's error event, as the SAC emits it on testnet (`#13`, text, account). */
function errorEvent(account: string, { code = 13, contract = assetBytes } = {}) {
  return diagnosticEvent(
    errorTopics(xdr.ScError.sceContract(code)),
    xdr.ScVal.scvVec([
      nativeToScVal("trustline entry is missing for account"),
      new Address(account).toScVal(),
    ]),
    contract,
  );
}

const failed = (...events: xdr.DiagnosticEvent[]) => ({
  id: "1",
  latestLedger: 1,
  events,
  _parsed: true,
  error: "HostError: Error(Contract, #13)",
});

/** The contract's instance entry: a SAC's, with its `METADATA`, or a Wasm contract's. */
function instance(sac: boolean, metadata = true) {
  const storage = metadata
    ? [
        new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol("METADATA"),
          val: nativeToScVal({ decimal: 7, name: NAME, symbol: "USDC" }),
        }),
      ]
    : [];
  const val = xdr.ScVal.scvContractInstance(
    new xdr.ScContractInstance({
      executable: sac
        ? xdr.ContractExecutable.contractExecutableStellarAsset()
        : xdr.ContractExecutable.contractExecutableWasm(new xdr.Hash(Buffer.alloc(32))),
      storage,
    }),
  );
  const contractData = new xdr.ContractDataEntry({
    ext: xdr.ExtensionPoint.v0(),
    contract: new Address(asset).toScAddress(),
    key: xdr.ScVal.scvLedgerKeyContractInstance(),
    durability: xdr.ContractDataDurability.persistent,
    val,
  });
  return {
    latestLedger: 1,
    entries: [{ key: {}, val: xdr.LedgerEntryData.contractData(contractData) }],
  };
}

function setup(simulation: unknown, entries: unknown = instance(true), timeoutMs?: number) {
  const simulateTransaction = vi.fn(async () => simulation);
  // Like an RPC, it finds nothing under any other key.
  const getLedgerEntries = vi.fn(async (key: xdr.LedgerKey) =>
    key.toXDR("base64") === instanceKey ? entries : { latestLedger: 1, entries: [] },
  );
  const warn = vi.fn();
  const find = createTrustlineLookup(
    { simulateTransaction, getLedgerEntries } as never,
    "stellar:testnet",
    { warn },
    timeoutMs,
  );
  return { find, simulateTransaction, getLedgerEntries, warn };
}

describe("createTrustlineLookup", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("names payTo, the asset and what the seller must do", async () => {
    const { find, simulateTransaction } = setup(failed(errorEvent(payTo)));
    await expect(find(payment)).resolves.toEqual({
      invalidReason: PAYTO_TRUSTLINE_REASON,
      invalidMessage: `${payTo} has no ${NAME} trustline as of ledger 1: the account must exist and hold one`,
    });
    expect(simulateTransaction).toHaveBeenCalledWith(transaction);
  });

  it("names the payer, and says payTo wasn't checked", async () => {
    const { find } = setup(failed(errorEvent(payer)));
    await expect(find(payment)).resolves.toEqual({
      invalidReason: PAYER_TRUSTLINE_REASON,
      invalidMessage: `${payer} has no ${NAME} trustline as of ledger 1: the account must exist and hold one; payTo wasn't checked`,
    });
  });

  it("reads the event and the instance a real SAC answers with", async () => {
    // Captured on testnet: a hand-built event wouldn't notice the real one changing shape.
    const { events, latestLedger, error, instance: entry } = realTrustlineMissing;
    const simulated = rpc.parseRawSimulation({ id: "1", latestLedger, events, error });
    const real = createTrustlineLookup(
      {
        simulateTransaction: async () => simulated,
        getLedgerEntries: async () => ({
          latestLedger,
          entries: [{ val: xdr.LedgerEntryData.fromXDR(entry.xdr, "base64") }],
        }),
      } as never,
      "stellar:testnet",
      { warn: vi.fn() },
    );
    const { account, asset: usdc } = realTrustlineMissing;
    await expect(real({ ...payment, asset: usdc, payer: account })).resolves.toMatchObject({
      invalidReason: PAYER_TRUSTLINE_REASON,
      invalidMessage: expect.stringContaining(`${account} has no USDC:G`),
    });
  });

  it("finds the error among the other events", async () => {
    const other = errorEvent(payTo, { code: 10 });
    const { find } = setup(failed(other, errorEvent(payTo)));
    await expect(find(payment)).resolves.toMatchObject({ invalidReason: PAYTO_TRUSTLINE_REASON });
  });

  it("skips the events that aren't the error, and a #13 that names no account", async () => {
    const text = nativeToScVal("text");
    const trustlineMissing = errorTopics(xdr.ScError.sceContract(13));
    const others = [
      diagnosticEvent(trustlineMissing, text, null),
      diagnosticEvent([xdr.ScVal.scvSymbol("fn_call")], text),
      diagnosticEvent([xdr.ScVal.scvSymbol("fn_call"), xdr.ScVal.scvSymbol("transfer")], text),
      diagnosticEvent(
        errorTopics(xdr.ScError.sceAuth(xdr.ScErrorCode.scecInvalidInput)),
        xdr.ScVal.scvVec([text, new Address(payTo).toScVal()]),
      ),
      diagnosticEvent(trustlineMissing, text),
      diagnosticEvent(trustlineMissing, xdr.ScVal.scvVec([text, text])),
    ];
    const { find, warn } = setup(failed(...others, errorEvent(payTo)));
    await expect(find(payment)).resolves.toMatchObject({ invalidReason: PAYTO_TRUSTLINE_REASON });
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps quiet for a token that emits the same error but isn't a SAC", async () => {
    const { find, warn } = setup(failed(errorEvent(payer)), instance(false));
    await expect(find(payment)).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
  });

  it("keeps quiet when the contract's instance can't be found", async () => {
    const { find } = setup(failed(errorEvent(payer)), { latestLedger: 1, entries: [] });
    await expect(find(payment)).resolves.toBeUndefined();
  });

  it("names the asset by its contract when the SAC has no name", async () => {
    const { find } = setup(failed(errorEvent(payTo)), instance(true, false));
    await expect(find(payment)).resolves.toMatchObject({
      invalidMessage: expect.stringContaining(`has no ${asset} trustline as of ledger 1`),
    });
  });

  it("keeps quiet for every other simulation failure, without reading the contract", async () => {
    const lowBalance = failed(errorEvent(payer, { code: 10 }));
    const otherContract = failed(errorEvent(payer, { contract: Buffer.alloc(32, 9) }));
    const noEvents = failed();
    for (const simulation of [lowBalance, otherContract, noEvents]) {
      const { find, getLedgerEntries } = setup(simulation);
      await expect(find(payment)).resolves.toBeUndefined();
      expect(getLedgerEntries).not.toHaveBeenCalled();
    }
  });

  it("keeps quiet when the named account is neither the payer nor payTo", async () => {
    const { find, getLedgerEntries } = setup(failed(errorEvent(Keypair.random().publicKey())));
    await expect(find(payment)).resolves.toBeUndefined();
    expect(getLedgerEntries).not.toHaveBeenCalled();
  });

  it("keeps quiet for a muxed payTo: the error names its G-address", async () => {
    const muxed = new MuxedAccount(new Account(payTo, "0"), "1").accountId();
    const { find, getLedgerEntries } = setup(failed(errorEvent(payTo)));
    await expect(find({ ...payment, payTo: muxed })).resolves.toBeUndefined();
    expect(getLedgerEntries).not.toHaveBeenCalled();
  });

  it("keeps quiet when the second simulation succeeds", async () => {
    const { find, getLedgerEntries } = setup({
      id: "1",
      latestLedger: 1,
      events: [],
      _parsed: true,
      transactionData: {},
      minResourceFee: "1",
    });
    await expect(find(payment)).resolves.toBeUndefined();
    expect(getLedgerEntries).not.toHaveBeenCalled();
  });

  it("logs a failed simulation or read and gives no answer", async () => {
    const failing = setup(failed());
    failing.simulateTransaction.mockRejectedValue(new Error("rpc down"));
    await expect(failing.find(payment)).resolves.toBeUndefined();
    expect(failing.warn).toHaveBeenCalledWith("trustline_lookup_failed", {
      network: "stellar:testnet",
      error: expect.any(Error),
    });

    const unreadable = setup(failed(errorEvent(payer)));
    unreadable.getLedgerEntries.mockRejectedValue(new Error("rpc down"));
    await expect(unreadable.find(payment)).resolves.toBeUndefined();
    expect(unreadable.warn).toHaveBeenCalledOnce();
  });

  it("stops at its limit and gives no answer", async () => {
    const hung = setup(failed(), undefined, 10);
    hung.simulateTransaction.mockReturnValue(new Promise(() => {}));
    await expect(hung.find(payment)).resolves.toBeUndefined();
    expect(hung.warn).toHaveBeenCalledOnce();
  });

  it("gives up after 3 s by default", async () => {
    vi.useFakeTimers();
    const hung = setup(failed());
    hung.simulateTransaction.mockReturnValue(new Promise(() => {}));
    const answered = vi.fn();
    void hung.find(payment).then(answered);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(answered).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(answered).toHaveBeenCalledWith(undefined);
  });
});
