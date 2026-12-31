import {
  FeeBumpTransaction,
  type Keypair,
  SorobanDataBuilder,
  StrKey,
  Transaction,
  TransactionBuilder,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import type { SorobanRpc, TransactionSigner } from "../src/types.js";

type SendScript =
  | "PENDING"
  | "TRY_AGAIN_LATER"
  | "ERROR_INSUFFICIENT_FEE"
  | "ERROR_TOO_LATE"
  /** Refused by an RPC that hasn't seen the channel's last transaction yet. */
  | "ERROR_BAD_SEQ"
  | "THROW"
  /** Accepts the transaction, then loses the reply (the caller sees an error). */
  | "ACCEPT_THEN_THROW";
type StatusScript = "THROW";

/**
 * Test support, exported as `@stellar-x402/signer-pool/testing` so the facilitator's tests can run
 * the real pool: not for production code.
 *
 * An in-memory stand-in for Soroban RPC with the rules the submitter depends on:
 * - a transaction's sequence must be the source account's sequence + 1 (else `txBadSeq`);
 * - at most one pending transaction per source account (else `TRY_AGAIN_LATER`);
 * - resending a queued transaction gives `DUPLICATE`, an applied one `TRY_AGAIN_LATER` for ten
 *   ledgers, then `txBadSeq` (stellar-core bans an applied hash: `TransactionQueue::removeApplied`);
 * - a send after the transaction's time bound or ledger bound gives `txTooLate` (checked before
 *   the sequence);
 * - each `getLatestLedger` call closes one ledger, which includes every pending transaction
 *   whose time and ledger bounds have not passed, and advances the close time by `ledgerSeconds`.
 */
export class FakeRpc implements SorobanRpc {
  ledger = 100;
  /** From the present on: `FallbackRpc` can refuse an old latest ledger (0049). */
  closeTime = Math.floor(Date.now() / 1000);
  readonly ledgerSeconds = 5;
  readonly sequences = new Map<string, bigint>();
  /** Each account's balance in stroops, where it isn't `accountEntry`'s default. */
  readonly balances = new Map<string, bigint>();
  readonly sent: (Transaction | FeeBumpTransaction)[] = [];
  readonly calls: Record<string, number> = {};
  private pending = new Map<
    string,
    {
      source: string;
      seq: bigint;
      maxTime: number;
      maxLedger: number;
      tx: Transaction | FeeBumpTransaction;
    }
  >();
  private done = new Map<string, { ledger: number; ok: boolean }>();
  /** Scripted results, consumed one per call before the default behaviour. */
  sendScript: SendScript[] = [];
  statusScript: StatusScript[] = [];
  simulation: "ok" | "error" | "restore" = "ok";
  /** The `authMode` of each simulation. */
  readonly authModes: (string | undefined)[] = [];
  resourceFee = 40_000;
  /** Every included transaction fails on-chain (still consuming its sequence number). */
  failOnChain = false;
  /**
   * Decides, as each included transaction applies, whether it succeeds; a failed one still
   * consumes its sequence number. `!failOnChain` when unset.
   */
  apply?: (tx: Transaction | FeeBumpTransaction) => boolean;
  /**
   * With `failOnChain`: the operation result and diagnostic events a failed transaction carries;
   * without it the result holds no operation results and the response no events.
   */
  failure?: { opCode: InvokeHostFunctionFailure; diagnosticEvents?: xdr.DiagnosticEvent[] };
  /** Stops including transactions (simulates a full or stalled network). */
  stalled = false;

  constructor(accounts: Record<string, bigint>) {
    for (const [k, v] of Object.entries(accounts)) this.sequences.set(k, v);
  }

  private count(name: string) {
    this.calls[name] = (this.calls[name] ?? 0) + 1;
  }

  /**
   * Answers account keys only, with no entry for an unknown account, as the RPC does, and none
   * for any other key (a contract's instance, say).
   */
  async getLedgerEntries(...keys: xdr.LedgerKey[]): Promise<rpc.Api.GetLedgerEntriesResponse> {
    this.count("getLedgerEntries");
    const key = keys[0]!;
    if (key.type !== "account") return { entries: [], latestLedger: this.ledger };
    const accountId = key.account.accountId;
    const address = StrKey.encodeEd25519PublicKey(accountId.ed25519.toBytes());
    const seq = this.sequences.get(address);
    const entries =
      seq === undefined ? [] : [accountEntry(accountId, seq, [], this.balances.get(address))];
    return { entries, latestLedger: this.ledger };
  }

  async simulateTransaction(
    _tx?: unknown,
    _resources?: unknown,
    authMode?: rpc.Api.SimulationAuthMode,
  ): Promise<rpc.Api.SimulateTransactionResponse> {
    this.count("simulateTransaction");
    this.authModes.push(authMode);
    if (this.simulation === "error")
      return rpc.parseRawSimulation({
        id: "1",
        latestLedger: this.ledger,
        error: "HostError: boom",
      });
    const data = new SorobanDataBuilder().setResourceFee(this.resourceFee).build();
    const raw: rpc.Api.RawSimulateTransactionResponse = {
      id: "1",
      latestLedger: this.ledger,
      minResourceFee: String(this.resourceFee),
      transactionData: data.toXDR("base64"),
      results: [{ auth: [], xdr: xdr.ScVal.scvVoid().toXDR("base64") }],
    };
    if (this.simulation === "restore")
      raw.restorePreamble = { minResourceFee: "1", transactionData: data.toXDR("base64") };
    return rpc.parseRawSimulation(raw);
  }

  async sendTransaction(
    tx: Transaction | FeeBumpTransaction,
  ): Promise<rpc.Api.SendTransactionResponse> {
    this.count("sendTransaction");
    this.sent.push(tx);
    const hash = Buffer.from(tx.hash()).toString("hex");
    const base = { hash, latestLedger: this.ledger, latestLedgerCloseTime: this.closeTime };
    const script = this.sendScript.shift();
    if (script === "THROW") throw new Error("network down");
    if (script === "TRY_AGAIN_LATER") return { ...base, status: "TRY_AGAIN_LATER" };
    if (script === "ERROR_INSUFFICIENT_FEE")
      return { ...base, status: "ERROR", errorResult: result("txInsufficientFee") };
    if (script === "ERROR_TOO_LATE")
      return { ...base, status: "ERROR", errorResult: result("txTooLate") };
    if (script === "ERROR_BAD_SEQ")
      return { ...base, status: "ERROR", errorResult: result("txBadSeq") };
    if (this.pending.has(hash)) return { ...base, status: "DUPLICATE" };
    const applied = this.done.get(hash);
    if (applied && this.ledger - applied.ledger < 10) return { ...base, status: "TRY_AGAIN_LATER" };
    const inner = tx instanceof FeeBumpTransaction ? tx.innerTransaction : tx;
    const maxTime = Number(inner.timeBounds?.maxTime ?? 0);
    // Exclusive, as on the network: the transaction can land only in ledgers below it.
    const maxLedger = inner.ledgerBounds?.maxLedger ?? 0;
    if (
      (maxTime !== 0 && this.closeTime > maxTime) ||
      (maxLedger !== 0 && this.ledger + 1 >= maxLedger)
    )
      return { ...base, status: "ERROR", errorResult: result("txTooLate") };
    const seq = BigInt(inner.sequence);
    const current = this.sequences.get(inner.source);
    if ([...this.pending.values()].some((p) => p.source === inner.source))
      return { ...base, status: "TRY_AGAIN_LATER" };
    if (current === undefined || seq !== current + 1n)
      return { ...base, status: "ERROR", errorResult: result("txBadSeq", true) };
    this.pending.set(hash, { source: inner.source, seq, maxTime, maxLedger, tx });
    if (script === "ACCEPT_THEN_THROW") throw new Error("connection reset");
    return { ...base, status: "PENDING" };
  }

  async getTransaction(hash: string): Promise<rpc.Api.GetTransactionResponse> {
    this.count("getTransaction");
    if (this.statusScript.shift() === "THROW") throw new Error("fetch failed");
    const base = {
      txHash: hash,
      latestLedger: this.ledger,
      latestLedgerCloseTime: this.closeTime,
      oldestLedger: 1,
      oldestLedgerCloseTime: 1,
    };
    const d = this.done.get(hash);
    if (!d) return { ...base, status: rpc.Api.GetTransactionStatus.NOT_FOUND };
    const status = d.ok
      ? rpc.Api.GetTransactionStatus.SUCCESS
      : rpc.Api.GetTransactionStatus.FAILED;
    return {
      ...base,
      status,
      ledger: d.ledger,
      createdAt: this.closeTime,
      applicationOrder: 1,
      feeBump: true,
      envelopeXdr: undefined as unknown as xdr.TransactionEnvelope,
      resultXdr: d.ok
        ? result("txSuccess")
        : this.failure
          ? failedResult(this.failure.opCode)
          : result("txFailed", true),
      resultMetaXdr: undefined as unknown as xdr.TransactionMeta,
      events: { transactionEventsXdr: [], contractEventsXdr: [] },
      ...(!d.ok &&
        this.failure?.diagnosticEvents && { diagnosticEventsXdr: this.failure.diagnosticEvents }),
    } as rpc.Api.GetTransactionResponse;
  }

  async getLatestLedger(): Promise<rpc.Api.GetLatestLedgerResponse> {
    this.count("getLatestLedger");
    this.ledger += 1;
    this.closeTime += this.ledgerSeconds;
    const expired = (p: { maxTime: number; maxLedger: number }) =>
      (p.maxTime !== 0 && this.closeTime > p.maxTime) ||
      (p.maxLedger !== 0 && this.ledger >= p.maxLedger);
    if (!this.stalled) {
      for (const [hash, p] of this.pending) {
        this.pending.delete(hash);
        if (expired(p)) continue; // expired, seq untouched
        this.sequences.set(p.source, p.seq);
        this.done.set(hash, { ledger: this.ledger, ok: this.apply?.(p.tx) ?? !this.failOnChain });
      }
    } else {
      for (const [hash, p] of this.pending) if (expired(p)) this.pending.delete(hash);
    }
    return {
      id: String(this.ledger),
      sequence: this.ledger,
      protocolVersion: "29",
      closeTime: String(this.closeTime),
    } as rpc.Api.GetLatestLedgerResponse;
  }
}

/** A transaction result with the given code; `inner` wraps it as a failed fee bump. */
export function result(code: string, inner = false): xdr.TransactionResult {
  const fee = xdr.Int64.fromString("41000");
  const make = (c: string) =>
    (
      xdr.TransactionResultResult as unknown as Record<
        string,
        (v?: unknown) => xdr.TransactionResultResult
      >
    )[c]!(c === "txSuccess" || c === "txFailed" ? [] : undefined);
  if (!inner)
    return new xdr.TransactionResult({
      feeCharged: fee,
      result: make(code),
      ext: xdr.TransactionResultExt.v0(),
    });
  const innerCode = (
    xdr.InnerTransactionResultResult as unknown as Record<
      string,
      (v?: unknown) => xdr.InnerTransactionResultResult
    >
  )[code]!(code === "txFailed" ? [] : undefined);
  const pair = new xdr.InnerTransactionResultPair({
    transactionHash: Buffer.alloc(32),
    result: new xdr.InnerTransactionResult({
      feeCharged: fee,
      result: innerCode,
      ext: xdr.InnerTransactionResultExt.v0(),
    }),
  });
  return new xdr.TransactionResult({
    feeCharged: fee,
    result: xdr.TransactionResultResult.txFeeBumpInnerFailed(pair),
    ext: xdr.TransactionResultExt.v0(),
  });
}

/** A failure name of `InvokeHostFunctionResult`, e.g. `invokeHostFunctionTrapped`. */
export type InvokeHostFunctionFailure = Exclude<
  xdr.InvokeHostFunctionResultCode["name"],
  "invokeHostFunctionSuccess"
>;

/**
 * The result of a fee-bumped transaction whose inner transaction failed in its one
 * invoke-host-function operation with `opCode`, as the facilitator's settlements do.
 */
export function failedResult(
  opCode: InvokeHostFunctionFailure,
  options: { feeBump?: boolean } = {},
): xdr.TransactionResult {
  const fee = xdr.Int64.fromString("41000");
  const op = xdr.OperationResult.opInner(
    xdr.OperationResultTr.invokeHostFunction(xdr.InvokeHostFunctionResult[opCode]()),
  );
  if (options.feeBump === false)
    return new xdr.TransactionResult({
      feeCharged: fee,
      result: xdr.TransactionResultResult.txFailed([op]),
      ext: xdr.TransactionResultExt.v0(),
    });
  const pair = new xdr.InnerTransactionResultPair({
    transactionHash: Buffer.alloc(32),
    result: new xdr.InnerTransactionResult({
      feeCharged: fee,
      result: xdr.InnerTransactionResultResult.txFailed([op]),
      ext: xdr.InnerTransactionResultExt.v0(),
    }),
  });
  return new xdr.TransactionResult({
    feeCharged: fee,
    result: xdr.TransactionResultResult.txFeeBumpInnerFailed(pair),
    ext: xdr.TransactionResultExt.v0(),
  });
}

/**
 * An account's ledger entry with sequence `seq`, as `getLedgerEntries` returns it, holding
 * `balance` stroops (1.5 XLM by default).
 */
export function accountEntry(
  accountId: xdr.AccountId,
  seq: bigint,
  signers: Keypair[] = [],
  balance = 15_000_000n,
): rpc.Api.LedgerEntryResult {
  const entry = new xdr.AccountEntry({
    accountId,
    balance: xdr.Int64.fromString(balance.toString()),
    seqNum: xdr.Int64.fromString(seq.toString()),
    numSubEntries: signers.length,
    inflationDest: null,
    flags: 0,
    homeDomain: "",
    thresholds: Buffer.from([0, 0, 0, 0]),
    signers: signers.map(
      (key) =>
        new xdr.Signer({ key: xdr.SignerKey.signerKeyTypeEd25519(key.rawPublicKey()), weight: 1 }),
    ),
    ext: xdr.AccountEntryExt.v0(),
  });
  return {
    key: xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId })),
    val: xdr.LedgerEntryData.account(entry),
    lastModifiedLedgerSeq: 1,
  };
}

/** A {@link TransactionSigner} backed by an in-memory key. */
export function keypairSigner(keypair: Keypair): TransactionSigner {
  return {
    address: keypair.publicKey(),
    async signTransaction(xdr, { networkPassphrase }) {
      const tx = TransactionBuilder.fromXDR(xdr, networkPassphrase);
      tx.sign(keypair);
      return { signedTxXdr: tx.toXDR(), signerAddress: keypair.publicKey() };
    },
  };
}
