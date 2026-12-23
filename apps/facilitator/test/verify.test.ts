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
  xdr,
} from "@stellar/stellar-sdk";
import { STELLAR_NETWORKS } from "@stellar-x402/config";
import { RpcUnavailableError } from "@stellar-x402/signer-pool";
import { FakeRpc } from "@stellar-x402/signer-pool/testing";
import type { PaymentPayload, PaymentRequirements, VerifyResponse } from "@x402/core/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "../src/logger.js";
import { memoryMetrics } from "../src/metrics.js";
import { NONCE_CONSUMED_REASON, type IsNonceUsed } from "../src/settlement/nonce-used.js";
import type { FindMissingTrustline, MissingTrustline } from "../src/settlement/trustline.js";
import {
  AMOUNT_ZERO_REASON,
  CHANNEL_ACCOUNT_REASON,
  EXPIRATION_TOO_FAR_REASON,
  FEE_EXCEEDS_MAXIMUM,
  MUXED_FACILITATOR_REASON,
  PAYER_AUTH_REASON,
  PAY_TO_BALANCE_MISSING,
  UpstreamTimeoutError,
  createChecker,
  createVerifier,
  signedLedgers,
  type UpstreamVerifier,
  type VerifierDeps,
  type VerifyTrace,
} from "../src/settlement/verify.js";
import { createAssetKinds } from "../src/spend/asset-kinds.js";
import { withMuxedSource } from "./payment.js";

const network = STELLAR_NETWORKS.testnet;
const asset = StrKey.encodeContract(Buffer.alloc(32, 7));
const payer = Keypair.random().publicKey();
const payTo = Keypair.random().publicKey();
/** A contract's `payTo`, a smart wallet's: a SAC keeps its balance in an entry of its own. */
const contractPayTo = StrKey.encodeContract(Buffer.alloc(32, 9));
const channel = Keypair.random().publicKey();
const otherChannel = Keypair.random().publicKey();
const facilitator = Keypair.random().publicKey();
const CURRENT = 1_000;
const MIN_VALIDITY = 12;
const MAX_VALIDITY = 66;

const requirements: PaymentRequirements = {
  scheme: "exact",
  network,
  asset,
  amount: "1000",
  payTo,
  maxTimeoutSeconds: 60,
  extra: {},
};

function authEntry(address: string, expiration: number, credentialType = "address") {
  const credentials = new xdr.SorobanAddressCredentials({
    address: new Address(address).toScAddress(),
    nonce: xdr.Int64.fromString("1"),
    signatureExpirationLedger: expiration,
    signature: xdr.ScVal.scvVoid(),
  });
  return new xdr.SorobanAuthorizationEntry({
    credentials:
      credentialType === "addressV2"
        ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(credentials)
        : xdr.SorobanCredentials.sorobanCredentialsAddress(credentials),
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

interface Shape {
  txSource?: Account;
  muxedTxSource?: string;
  opSource?: string;
  muxedOpSource?: string;
  from?: string;
  to?: string;
  auth?: xdr.SorobanAuthorizationEntry[];
  /** The Soroban data the buyer's client put in from its simulation. */
  sorobanData?: xdr.SorobanTransactionData;
}

/** An `exact` payload: a `transfer` from the payer, signed for `CURRENT + MIN_VALIDITY`. */
function payload(shape: Shape = {}): PaymentPayload {
  const from = shape.from ?? payer;
  const builder = new TransactionBuilder(shape.txSource ?? new Account(payer, "1"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: asset,
        function: "transfer",
        args: [
          nativeToScVal(from, { type: "address" }),
          nativeToScVal(shape.to ?? payTo, { type: "address" }),
          nativeToScVal(1000n, { type: "i128" }),
        ],
        auth: shape.auth ?? [authEntry(from, CURRENT + MIN_VALIDITY)],
        source: shape.opSource,
      }),
    )
    .setTimeout(60);
  if (shape.sorobanData) builder.setSorobanData(shape.sorobanData);
  const transaction = withMuxedSource(builder.build().toXDR(), {
    tx: shape.muxedTxSource,
    op: shape.muxedOpSource,
  });
  return {
    x402Version: 2,
    // Differs from the requirements, so the tests see which one reaches upstream.
    accepted: { ...requirements, amount: "1" },
    payload: { transaction },
  };
}

/** A persistent contract-data key of `contract`. */
const dataKey = (contract: string, key: xdr.ScVal) =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contract).toScAddress(),
      key,
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
/** The key of `holder`'s balance in a SAC: its `DataKey::Balance(Address)`. */
const balanceKey = (token: string, holder: string) =>
  dataKey(token, xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Balance"), new Address(holder).toScVal()]));

/**
 * `FakeRpc` that also answers contract data: the tokens' instances and the balances it holds. A
 * read of a balance throws while `balanceReads` is `down`, and never answers while it is `hung`;
 * `kindReads` does the same to a read of a token's instance, its kind.
 */
class LedgerRpc extends FakeRpc {
  private readonly data = new Map<string, xdr.LedgerEntryData>();
  balanceReads: "up" | "down" | "hung" = "up";
  kindReads: "up" | "down" | "hung" = "up";

  constructor() {
    super({});
  }

  /** Deploys `token`, a SAC or a wasm token. */
  token(token: string, kind: "sac" | "wasm") {
    const executable =
      kind === "sac"
        ? xdr.ContractExecutable.contractExecutableStellarAsset()
        : xdr.ContractExecutable.contractExecutableWasm(Buffer.alloc(32, 1));
    this.put(
      dataKey(token, xdr.ScVal.scvLedgerKeyContractInstance()),
      xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable, storage: null })),
    );
  }

  /** Gives `holder` a balance of `token`; its value isn't read. */
  balance(token: string, holder: string) {
    this.put(balanceKey(token, holder), xdr.ScVal.scvVoid());
  }

  private put(key: xdr.LedgerKey, val: xdr.ScVal) {
    const data = xdr.expectUnionVariant(key, "contractData").contractData;
    const entry = new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: data.contract,
      key: data.key,
      durability: data.durability,
      val,
    });
    this.data.set(key.toXDR("base64"), xdr.LedgerEntryData.contractData(entry));
  }

  override async getLedgerEntries(...keys: xdr.LedgerKey[]) {
    const answer = await super.getLedgerEntries(...keys);
    const balance = keys.some(
      (key) => key.type === "contractData" && key.contractData.key.type === "scvVec",
    );
    if (balance && this.balanceReads === "down") throw new Error("rpc down");
    if (balance && this.balanceReads === "hung") return new Promise<never>(() => {});
    const instance = keys.some(
      (key) =>
        key.type === "contractData" && key.contractData.key.type === "scvLedgerKeyContractInstance",
    );
    if (instance && this.kindReads === "down") throw new Error("rpc down");
    if (instance && this.kindReads === "hung") return new Promise<never>(() => {});
    const entries = keys.flatMap((key) => {
      const val = this.data.get(key.toXDR("base64"));
      return val ? [{ key, val, lastModifiedLedgerSeq: 1 }] : [];
    });
    return { ...answer, entries: [...answer.entries, ...entries] };
  }
}

function setup(
  upstreamResponse: VerifyResponse = { isValid: true, payer },
  deps: Partial<VerifierDeps> = {},
  missing?: MissingTrustline,
) {
  const upstream = { verify: vi.fn<UpstreamVerifier["verify"]>(async () => upstreamResponse) };
  const latestLedger = vi.fn(async () => CURRENT);
  const missingTrustline = vi.fn<FindMissingTrustline>(async () => missing);
  const nonceUsed = vi.fn<IsNonceUsed>(async () => false);
  const metrics = memoryMetrics();
  const logger = { warn: vi.fn<Logger["warn"]>() };
  const rpc = new LedgerRpc();
  const verify = createVerifier({
    network,
    upstream,
    facilitator,
    channels: [channel, otherChannel],
    minValidityLedgers: MIN_VALIDITY,
    maxValidityLedgers: MAX_VALIDITY,
    latestLedger,
    missingTrustline,
    nonceUsed,
    metrics: metrics.for({ network }),
    logger,
    // No token is known: each one's kind is read from the ledger, as for any token but USDC.
    assets: createAssetKinds({ rpc, known: [], network, logger }),
    rpc,
    ...deps,
  });
  return { verify, upstream, latestLedger, missingTrustline, nonceUsed, metrics, logger, rpc };
}

const rejected = (invalidReason: string) =>
  expect.objectContaining({ isValid: false, invalidReason, payer });

describe("createVerifier", () => {
  it("returns upstream's valid answer when no channel appears and the auth lasts long enough", async () => {
    const { verify, upstream } = setup();
    const p = payload();
    const trace = {};
    await expect(verify(p, requirements, trace)).resolves.toEqual({ isValid: true, payer });
    // The trace goes to upstream, which names the RPC URL that answered.
    expect(upstream.verify).toHaveBeenCalledWith(p, requirements, trace);
  });

  it("throws no verdict on upstream's unexpected_verify_error, which judged nothing", async () => {
    const { verify, latestLedger } = setup({
      isValid: false,
      invalidReason: "unexpected_verify_error",
      payer,
    });
    await expect(verify(payload(), requirements)).rejects.toBeInstanceOf(RpcUnavailableError);
    expect(latestLedger).toHaveBeenCalledTimes(1);
  });

  it("returns upstream's rejection as is, without the checks of its own", async () => {
    const answer = { isValid: false, invalidReason: "invalid_exact_stellar_payload_wrong_amount" };
    const { verify, latestLedger } = setup(answer);
    await expect(verify(payload({ from: channel }), requirements)).resolves.toBe(answer);
    expect(latestLedger).toHaveBeenCalledTimes(1);
  });

  describe("after upstream's simulation_failed", () => {
    const failed = {
      isValid: false,
      invalidReason: "invalid_exact_stellar_payload_simulation_failed",
      payer,
    };

    it("answers the missing trustline it found, for the payload's transaction", async () => {
      const missing = { invalidReason: "a_trustline_reason", invalidMessage: "G… has none" };
      const { verify, missingTrustline } = setup(failed, {}, missing);
      const p = payload();
      await expect(verify(p, requirements)).resolves.toEqual({
        isValid: false,
        invalidReason: "a_trustline_reason",
        invalidMessage: "G… has none",
        payer,
      });
      const [payment] = missingTrustline.mock.calls[0]!;
      expect(payment).toMatchObject({ asset, payer, payTo });
      expect(payment.transaction.toXDR()).toBe((p.payload as { transaction: string }).transaction);
    });

    it("answers that another transaction used the payer's nonce, before any trustline lookup", async () => {
      const nonceUsed = vi.fn<IsNonceUsed>(async () => true);
      const { verify, missingTrustline } = setup(failed, { nonceUsed });
      await expect(verify(payload(), requirements)).resolves.toEqual({
        isValid: false,
        invalidReason: NONCE_CONSUMED_REASON,
        invalidMessage:
          "this payment's nonce is already used on chain: the payment may have settled, so " +
          "check the chain before signing a new one",
        payer,
      });
      expect(nonceUsed).toHaveBeenCalledWith(payer, "1");
      expect(missingTrustline).not.toHaveBeenCalled();
    });

    it("counts that refusal once, for /verify and /settle's re-check alike (0141 decision 12)", async () => {
      const { verify, metrics } = setup(failed, { nonceUsed: async () => true });
      await verify(payload(), requirements);
      expect(
        metrics.value("settlement_nonce_consumed_elsewhere_total", { window: "verify", network }),
      ).toBe(1);
    });

    it("keeps upstream's answer when no trustline is missing", async () => {
      const { verify, missingTrustline } = setup(failed);
      await expect(verify(payload(), requirements)).resolves.toBe(failed);
      expect(missingTrustline).toHaveBeenCalledOnce();
    });

    it("doesn't look for a payload without exactly one entry of the payer's", async () => {
      const { verify, missingTrustline, nonceUsed } = setup(failed);
      for (const auth of [[], [authEntry(payTo, CURRENT + MIN_VALIDITY)]]) {
        await expect(verify(payload({ auth }), requirements)).resolves.toBe(failed);
      }
      expect(missingTrustline).not.toHaveBeenCalled();
      expect(nonceUsed).not.toHaveBeenCalled();
    });

    it("looks only after simulation_failed, and only with a payer to compare", async () => {
      const wrongAmount = {
        ...failed,
        invalidReason: "invalid_exact_stellar_payload_wrong_amount",
      };
      const other = setup(wrongAmount);
      await other.verify(payload(), requirements);
      expect(other.missingTrustline).not.toHaveBeenCalled();
      expect(other.nonceUsed).not.toHaveBeenCalled();
      const noPayer = setup({ ...failed, payer: undefined });
      await noPayer.verify(payload(), requirements);
      expect(noPayer.missingTrustline).not.toHaveBeenCalled();
      expect(noPayer.nonceUsed).not.toHaveBeenCalled();
    });
  });

  describe("upstream's fee refusal of a payment that creates payTo's balance (0107)", () => {
    const feeRefusal = {
      isValid: false,
      invalidReason: FEE_EXCEEDS_MAXIMUM,
      invalidMessage: "simulation-derived fee 302000 stroops exceeds ceiling 250000 stroops",
      payer,
    };
    const toContract = { ...requirements, payTo: contractPayTo };
    const toContractPayload = () => payload({ to: contractPayTo });

    afterEach(() => {
      vi.useRealTimers();
    });

    it("says payTo has no balance of the SAC token yet, and how the seller makes one", async () => {
      const { verify, rpc } = setup(feeRefusal);
      rpc.token(asset, "sac");
      const trace: VerifyTrace = {};
      await expect(verify(toContractPayload(), toContract, trace)).resolves.toEqual({
        isValid: false,
        invalidReason: "invalid_exact_stellar_pay_to_balance_missing",
        invalidMessage:
          "payTo has no balance of this token yet, and its first payment, which creates one, " +
          "costs more than the facilitator pays: send payTo a first amount of the token from " +
          "your own account, then pay again",
        payer,
      });
      expect(PAY_TO_BALANCE_MISSING).toBe("invalid_exact_stellar_pay_to_balance_missing");
      // The token's instance, for its kind, then payTo's balance.
      expect(rpc.calls.getLedgerEntries).toBe(2);
      // The answer names no amount; upstream's message, with the fee, is for the logs.
      expect(trace.upstreamMessage).toBe(feeRefusal.invalidMessage);
    });

    it.each([
      ["a G-address payTo", requirements, "sac", false, 0],
      ["a wasm token, whose balance key isn't known", toContract, "wasm", false, 1],
      ["a payTo that holds a balance already", toContract, "sac", true, 2],
      // The kind's read finds no instance: an unconfirmed `wasm`, never taken for a SAC.
      ["a token whose kind the ledger doesn't show", toContract, undefined, false, 1],
    ] as const)("leaves upstream's answer as it is for %s", async (_, paid, kind, held, reads) => {
      const { verify, rpc, logger } = setup(feeRefusal);
      if (kind) rpc.token(asset, kind);
      if (held) rpc.balance(asset, contractPayTo);
      const trace: VerifyTrace = {};
      await expect(verify(payload({ to: paid.payTo }), paid, trace)).resolves.toEqual(feeRefusal);
      expect(rpc.calls.getLedgerEntries ?? 0).toBe(reads);
      // A read that answered is no failure to log.
      expect(logger.warn).not.toHaveBeenCalled();
      // The answer still has upstream's message, so the logs need no other.
      expect(trace.upstreamMessage).toBeUndefined();
    });

    it("names the archived entries instead when the transaction lists some (0066)", async () => {
      const { verify, rpc } = setup(feeRefusal);
      rpc.token(asset, "sac");
      const archived = balanceKey(asset, payer);
      const sorobanData = new xdr.SorobanTransactionData({
        ext: xdr.SorobanTransactionDataExt.resourceExt(
          new xdr.SorobanResourcesExtV0({ archivedSorobanEntries: [0] }),
        ),
        resources: new xdr.SorobanResources({
          footprint: new xdr.LedgerFootprint({
            readOnly: [],
            readWrite: [archived, balanceKey(asset, contractPayTo)],
          }),
          instructions: 0,
          diskReadBytes: 0,
          writeBytes: 0,
        }),
        resourceFee: xdr.Int64.fromString("300000"),
      });
      await expect(
        verify(payload({ to: contractPayTo, sorobanData }), toContract),
      ).resolves.toEqual({
        ...feeRefusal,
        invalidMessage:
          `${feeRefusal.invalidMessage}; the payment's transaction lists 1 archived entry to ` +
          `restore: ${archived.toXDR("base64")}`,
      });
      expect(rpc.calls.getLedgerEntries).toBeUndefined();
    });

    it.each(["down", "hung"] as const)(
      "leaves upstream's answer as it is, within 3 s, when the RPC is %s",
      async (state) => {
        vi.useFakeTimers();
        const { verify, rpc, logger } = setup(feeRefusal);
        rpc.token(asset, "sac");
        rpc.balanceReads = state;
        const answer = verify(toContractPayload(), toContract);
        await vi.advanceTimersByTimeAsync(3_000);
        await expect(answer).resolves.toEqual(feeRefusal);
        // Logged, so a refusal that kept upstream's reason for a failed read can be found.
        expect(logger.warn).toHaveBeenCalledExactlyOnceWith("pay_to_balance_read_failed", {
          network,
          asset,
          payTo: contractPayTo,
          error: expect.any(Error),
        });
      },
    );

    it("logs a kind read that failed as the kind's, not as the balance read's (0189)", async () => {
      const { verify, rpc, logger } = setup(feeRefusal);
      rpc.token(asset, "sac");
      rpc.kindReads = "down";
      await expect(verify(toContractPayload(), toContract)).resolves.toEqual(feeRefusal);
      expect(logger.warn).toHaveBeenCalledExactlyOnceWith("asset_kind_read_failed", {
        network,
        asset,
        error: expect.any(Error),
      });
    });

    it("logs a hung kind read twice: at the 3 s both reads share, then the kind's own 5 s once in 15 minutes (0189)", async () => {
      vi.useFakeTimers();
      const { verify, rpc, logger } = setup(feeRefusal);
      rpc.token(asset, "sac");
      rpc.kindReads = "hung";
      const answer = verify(toContractPayload(), toContract);
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(answer).resolves.toEqual(feeRefusal);
      const events = () => logger.warn.mock.calls.map(([event]) => event);
      expect(events()).toEqual(["pay_to_balance_read_failed"]);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(events()).toEqual(["pay_to_balance_read_failed", "asset_kind_read_failed"]);
      // Within the kind's cooldown a hang gives the first line only, so its error names both reads.
      const again = verify(toContractPayload(), toContract);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(again).resolves.toEqual(feeRefusal);
      expect(events()).toEqual([
        "pay_to_balance_read_failed",
        "asset_kind_read_failed",
        "pay_to_balance_read_failed",
      ]);
      expect(logger.warn.mock.calls[2]?.[1]).toMatchObject({
        error: expect.objectContaining({
          message: "token kind or payTo balance read gave no answer within 3000 ms",
        }),
      });
    });

    it("reads no entry for a payment it accepts, nor for another refusal", async () => {
      // A normal `/verify` costs no extra RPC call.
      const accepted = setup();
      accepted.rpc.token(asset, "sac");
      await expect(accepted.verify(toContractPayload(), toContract)).resolves.toEqual({
        isValid: true,
        payer,
      });
      expect(accepted.rpc.calls.getLedgerEntries).toBeUndefined();
      const wrongAmount = {
        ...feeRefusal,
        invalidReason: "invalid_exact_stellar_payload_wrong_amount",
      };
      const other = setup(wrongAmount);
      other.rpc.token(asset, "sac");
      await expect(other.verify(toContractPayload(), toContract)).resolves.toEqual(wrongAmount);
      expect(other.rpc.calls.getLedgerEntries).toBeUndefined();
    });
  });

  it("passes upstream's payer on only when it is a string", async () => {
    // Upstream reads `payer` from `from` before any signature check; the client picks its type.
    for (const notString of [5, 5n]) {
      const { verify } = setup({
        isValid: false,
        invalidReason: "invalid_exact_stellar_payload_wrong_recipient",
        payer: notString as unknown as string,
      });
      await expect(verify(payload(), requirements)).resolves.toEqual({
        isValid: false,
        invalidReason: "invalid_exact_stellar_payload_wrong_recipient",
      });
    }
  });

  it("throws when upstream calls a payment valid without naming its payer", async () => {
    // `/settle` couldn't key such a payment, so `/verify` must not accept it.
    const { verify, latestLedger } = setup({ isValid: true });
    await expect(verify(payload(), requirements)).rejects.toThrow("upstream verify named no payer");
    expect(latestLedger).toHaveBeenCalledTimes(1);
  });

  it("rejects a source-account auth entry, which would authorize as the channel, even if upstream accepts it", async () => {
    const sourceAccount = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: authEntry(payer, CURRENT + MIN_VALIDITY).rootInvocation,
    });
    const { verify } = setup();
    await expect(
      verify(
        payload({ auth: [authEntry(payer, CURRENT + MIN_VALIDITY), sourceAccount] }),
        requirements,
      ),
    ).resolves.toEqual(rejected("invalid_exact_stellar_payload_unsupported_credential_type"));
  });

  it("throws when upstream gives no answer within upstreamTimeoutMs", async () => {
    const verify = createVerifier({
      network,
      metrics: memoryMetrics().for({ network }),
      logger: { warn: () => {} },
      upstream: { verify: () => new Promise<never>(() => {}) },
      facilitator,
      channels: [channel],
      minValidityLedgers: MIN_VALIDITY,
      maxValidityLedgers: MAX_VALIDITY,
      latestLedger: async () => CURRENT,
      missingTrustline: async () => undefined,
      nonceUsed: async () => false,
      assets: { kind: async () => "wasm" },
      rpc: new FakeRpc({}),
      upstreamTimeoutMs: 20,
    });
    await expect(verify(payload(), requirements)).rejects.toThrow(UpstreamTimeoutError);
  });

  it("rejects a V0 envelope as malformed before upstream sees it", async () => {
    const { verify, upstream } = setup();
    const v1 = xdr.expectUnionVariant(
      xdr.TransactionEnvelope.fromXDR(
        (payload().payload as { transaction: string }).transaction,
        "base64",
      ),
      "envelopeTypeTx",
    ).v1.tx;
    const v0 = xdr.TransactionEnvelope.envelopeTypeTxV0(
      new xdr.TransactionV0Envelope({
        tx: new xdr.TransactionV0({
          sourceAccountEd25519: xdr.expectUnionVariant(v1.sourceAccount, "keyTypeEd25519").ed25519,
          fee: v1.fee,
          seqNum: v1.seqNum,
          timeBounds: xdr.expectUnionVariant(v1.cond, "precondTime").timeBounds,
          memo: v1.memo,
          operations: v1.operations,
          ext: xdr.TransactionV0Ext.v0(),
        }),
        signatures: [],
      }),
    );
    const p = { ...payload(), payload: { transaction: v0.toXDR("base64") } };
    await expect(verify(p, requirements)).resolves.toMatchObject({
      isValid: false,
      invalidReason: "invalid_exact_stellar_payload_malformed",
    });
    expect(upstream.verify).not.toHaveBeenCalled();
  });

  it("rejects another network before upstream sees it", async () => {
    const { verify, upstream } = setup();
    const pubnet = { ...requirements, network: STELLAR_NETWORKS.pubnet };
    await expect(verify(payload(), pubnet)).resolves.toMatchObject({
      isValid: false,
      invalidReason: "invalid_network",
    });
    expect(upstream.verify).not.toHaveBeenCalled();
  });

  it("rejects a stellar:testnet payment on mainnet's verifier before upstream sees it (0126)", async () => {
    // Mainnet's own process behind the router: a testnet payment sent to it by mistake is refused
    // there, whatever the router did.
    const { verify, upstream } = setup(undefined, {
      network: STELLAR_NETWORKS.pubnet,
      metrics: memoryMetrics().for({ network: STELLAR_NETWORKS.pubnet }),
    });
    await expect(verify(payload(), requirements)).resolves.toEqual({
      isValid: false,
      invalidReason: "invalid_network",
      invalidMessage: "this facilitator serves stellar:pubnet",
    });
    expect(upstream.verify).not.toHaveBeenCalled();
  });

  it("refuses a zero amount before upstream sees it", async () => {
    // A zero transfer moves nothing, yet it would take a nonce, a channel and a fee.
    for (const amount of ["0", "000"]) {
      const { verify, upstream } = setup();
      await expect(verify(payload(), { ...requirements, amount })).resolves.toMatchObject({
        isValid: false,
        invalidReason: AMOUNT_ZERO_REASON,
        invalidMessage: "the payment amount is 0",
      });
      expect(upstream.verify).not.toHaveBeenCalled();
    }
  });

  it("passes an amount of 1 on to upstream", async () => {
    const { verify, upstream } = setup();
    await expect(verify(payload(), { ...requirements, amount: "1" })).resolves.toEqual({
      isValid: true,
      payer,
    });
    expect(upstream.verify).toHaveBeenCalledTimes(1);
  });

  describe("channel accounts (AD-5)", () => {
    // Upstream's code for the same problem with the facilitator's address, and ours in `extra`.
    const channelRejected = (invalidReason: string) =>
      expect.objectContaining({
        isValid: false,
        invalidReason,
        payer,
        extra: { reason: CHANNEL_ACCOUNT_REASON },
      });
    const unsafeSource = channelRejected("invalid_exact_stellar_payload_unsafe_tx_or_op_source");

    it("rejects a channel as the transaction source", async () => {
      const { verify } = setup();
      const p = payload({ txSource: new Account(otherChannel, "1") });
      await expect(verify(p, requirements)).resolves.toEqual(unsafeSource);
    });

    it("rejects a muxed channel as the transaction source", async () => {
      const { verify } = setup();
      const muxed = new MuxedAccount(new Account(channel, "1"), "42");
      expect(muxed.accountId()).toMatch(/^M/);
      await expect(
        verify(payload({ muxedTxSource: muxed.accountId() }), requirements),
      ).resolves.toEqual(unsafeSource);
    });

    it("rejects a channel as the operation source", async () => {
      const { verify } = setup();
      await expect(verify(payload({ opSource: channel }), requirements)).resolves.toEqual(
        unsafeSource,
      );
    });

    it("rejects a channel as `from`", async () => {
      const { verify } = setup();
      const p = payload({ from: channel, auth: [authEntry(payer, CURRENT + MIN_VALIDITY)] });
      await expect(verify(p, requirements)).resolves.toEqual(
        channelRejected("invalid_exact_stellar_payload_facilitator_is_payer"),
      );
    });

    it.each(["address", "addressV2"])(
      "rejects a channel as the address of an auth entry with %s credentials",
      async (credentialType) => {
        const { verify } = setup();
        const auth = [
          authEntry(payer, CURRENT + MIN_VALIDITY),
          authEntry(channel, CURRENT + MIN_VALIDITY, credentialType),
        ];
        await expect(verify(payload({ auth }), requirements)).resolves.toEqual(
          channelRejected("invalid_exact_stellar_payload_facilitator_in_auth"),
        );
      },
    );
  });

  describe("the facilitator's muxed address", () => {
    // Upstream rejects the plain address; a muxed one differs as a string and gets past it.
    const muxed = new MuxedAccount(new Account(facilitator, "1"), "7");
    const facilitatorRejected = (invalidReason: string) =>
      expect.objectContaining({
        isValid: false,
        invalidReason,
        payer,
        extra: { reason: MUXED_FACILITATOR_REASON },
      });

    it("rejects it as the transaction source", async () => {
      const { verify } = setup();
      await expect(
        verify(payload({ muxedTxSource: muxed.accountId() }), requirements),
      ).resolves.toEqual(
        facilitatorRejected("invalid_exact_stellar_payload_unsafe_tx_or_op_source"),
      );
    });

    it("rejects it as the operation source", async () => {
      const { verify } = setup();
      await expect(
        verify(payload({ muxedOpSource: muxed.accountId() }), requirements),
      ).resolves.toEqual(
        facilitatorRejected("invalid_exact_stellar_payload_unsafe_tx_or_op_source"),
      );
    });

    it("rejects it as `from`", async () => {
      const { verify } = setup();
      const p = payload({
        from: muxed.accountId(),
        auth: [authEntry(payer, CURRENT + MIN_VALIDITY)],
      });
      await expect(verify(p, requirements)).resolves.toEqual(
        facilitatorRejected("invalid_exact_stellar_payload_facilitator_is_payer"),
      );
    });

    it("rejects it as the address of an auth entry", async () => {
      const { verify } = setup();
      const auth = [
        authEntry(payer, CURRENT + MIN_VALIDITY),
        authEntry(muxed.accountId(), CURRENT + MIN_VALIDITY),
      ];
      await expect(verify(payload({ auth }), requirements)).resolves.toEqual(
        facilitatorRejected("invalid_exact_stellar_payload_facilitator_in_auth"),
      );
    });
  });

  describe("the payer's auth entry (AD-6)", () => {
    // Upstream de-duplicates signers, so it accepts these; `/settle` can't key them.
    it.each([
      [
        "two auth entries for the payer",
        () => [authEntry(payer, CURRENT + MIN_VALIDITY), authEntry(payer, CURRENT + MIN_VALIDITY)],
      ],
      [
        "no auth entry for the payer",
        () => [authEntry(Keypair.random().publicKey(), CURRENT + MIN_VALIDITY)],
      ],
      [
        "another address's entry next to the payer's",
        () => [
          authEntry(payer, CURRENT + MIN_VALIDITY),
          authEntry(Keypair.random().publicKey(), CURRENT + MIN_VALIDITY),
        ],
      ],
    ])("rejects %s, which /settle couldn't settle", async (_, auth) => {
      const { verify } = setup();
      const answer = await verify(payload({ auth: auth() }), requirements);
      expect(answer).toEqual(rejected(PAYER_AUTH_REASON));
      expect(answer.invalidMessage).toBe(
        "the payload must carry exactly one auth entry: the payer's",
      );
    });

    it("rejects a short-lived extra entry that would let the payer's outlast the cap (0073 decision 21)", async () => {
      // The expiry checks read the earliest entry: the extra one's 60 would pass the cap, while the
      // payer's stays landable for days. Upstream accepts an extra signed entry.
      const { verify } = setup();
      const auth = [
        authEntry(payer, CURRENT + 120_960),
        authEntry(Keypair.random().publicKey(), CURRENT + 60),
      ];
      const answer = await verify(payload({ auth }), { ...requirements, maxTimeoutSeconds: 300 });
      expect(answer).toEqual(rejected(PAYER_AUTH_REASON));
    });

    it("hands /settle the payer's nonce, its auth expiry and the ledger it read", async () => {
      const check = createChecker({
        network,
        metrics: memoryMetrics().for({ network }),
        logger: { warn: () => {} },
        upstream: { verify: async () => ({ isValid: true, payer }) },
        facilitator,
        channels: [channel],
        minValidityLedgers: MIN_VALIDITY,
        maxValidityLedgers: MAX_VALIDITY,
        latestLedger: async () => CURRENT,
        missingTrustline: async () => undefined,
        nonceUsed: async () => false,
        assets: { kind: async () => "wasm" },
        rpc: new FakeRpc({}),
      });
      const { verified } = await check(payload(), requirements);
      expect(verified).toMatchObject({
        payer,
        nonce: "1",
        expirationLedger: CURRENT + MIN_VALIDITY,
        currentLedger: CURRENT,
      });
    });
  });

  describe("remaining validity (AD-22)", () => {
    it.each(["address", "addressV2"])(
      "accepts auth exactly minValidityLedgers ahead and rejects one ledger less, with %s credentials",
      async (credentialType) => {
        const { verify } = setup();
        const at = (expiration: number) =>
          verify(payload({ auth: [authEntry(payer, expiration, credentialType)] }), requirements);
        await expect(at(CURRENT + MIN_VALIDITY)).resolves.toEqual({ isValid: true, payer });
        await expect(at(CURRENT + MIN_VALIDITY - 1)).resolves.toEqual(
          rejected("invalid_exact_stellar_signature_expiration_too_soon"),
        );
      },
    );

    it.each(["address", "addressV2"])(
      "accepts auth exactly maxValidityLedgers ahead and rejects one ledger more, with %s credentials",
      async (credentialType) => {
        const { verify } = setup();
        const at = (expiration: number) =>
          verify(payload({ auth: [authEntry(payer, expiration, credentialType)] }), requirements);
        await expect(at(CURRENT + MAX_VALIDITY)).resolves.toEqual({ isValid: true, payer });
        await expect(at(CURRENT + MAX_VALIDITY + 1)).resolves.toEqual(
          rejected(EXPIRATION_TOO_FAR_REASON),
        );
      },
    );

    it("refuses a resource asking for more than the cap fits, whatever the ledger (0073 decision 22)", async () => {
      // Seven days, as a caller writing its own requirements could ask for.
      const week = 7 * 24 * 3600;
      const { verify, upstream } = setup();
      const answer = await verify(payload({ auth: [authEntry(payer, CURRENT + week / 5)] }), {
        ...requirements,
        maxTimeoutSeconds: week,
      });
      expect(upstream.verify).toHaveBeenCalledOnce();
      expect(answer).toEqual(rejected(EXPIRATION_TOO_FAR_REASON));
      expect(answer.invalidMessage).toBe(
        "maxTimeoutSeconds 604800 is about 120960 ledgers; at most 300 is allowed, assuming " +
          "about 5 s a ledger",
      );
    });

    it("accepts a maxTimeoutSeconds of exactly 300 at the default cap and refuses 301", async () => {
      const { verify } = setup();
      const at = (maxTimeoutSeconds: number) =>
        verify(payload({ auth: [authEntry(payer, CURRENT + 60)] }), {
          ...requirements,
          maxTimeoutSeconds,
        });
      await expect(at(300)).resolves.toEqual({ isValid: true, payer });
      await expect(at(301)).resolves.toEqual(rejected(EXPIRATION_TOO_FAR_REASON));
    });

    it("still refuses the same payment once its expiry comes within the cap", async () => {
      // An hour's resource: refused now, the same request stays refused after 55 minutes, when
      // the gap alone would let it through after its payer may have signed again.
      const { verify, latestLedger } = setup();
      const hour = payload({ auth: [authEntry(payer, CURRENT + 720)] });
      const hourly = { ...requirements, maxTimeoutSeconds: 3600 };
      await expect(verify(hour, hourly)).resolves.toEqual(rejected(EXPIRATION_TOO_FAR_REASON));
      latestLedger.mockResolvedValue(CURRENT + 660);
      await expect(verify(hour, hourly)).resolves.toEqual(rejected(EXPIRATION_TOO_FAR_REASON));
    });

    it("refuses by the gap a 300 s payment signed at 4 s ledgers, with no maxTimeoutSeconds advice", async () => {
      // Upstream's client rounds the ledger time up to whole seconds: at 4 s, 300 s is 75 ledgers.
      const { verify } = setup();
      const answer = await verify(payload({ auth: [authEntry(payer, CURRENT + 75)] }), {
        ...requirements,
        maxTimeoutSeconds: 300,
      });
      expect(answer).toEqual(rejected(EXPIRATION_TOO_FAR_REASON));
      expect(answer.invalidMessage).toBe(
        "auth expires at ledger 1075, 75 ledgers after ledger 1000; at most 66 are allowed",
      );
    });

    it("rejects auth that expires past the last ledger the pool can bound an envelope by", async () => {
      // A huge maxTimeoutSeconds signs to 0xFFFFFFFF, which `submit()`'s `maxLedger` refuses.
      // The cap is raised here so the uint32 bound is the one that answers.
      const { verify } = setup(undefined, { maxValidityLedgers: 2 ** 32 });
      const at = (expiration: number) =>
        verify(payload({ auth: [authEntry(payer, expiration)] }), requirements);
      await expect(at(2 ** 32 - 2)).resolves.toEqual({ isValid: true, payer });
      await expect(at(2 ** 32 - 1)).resolves.toEqual(rejected(EXPIRATION_TOO_FAR_REASON));
    });

    it("says when the resource's maxTimeoutSeconds signs for about minValidityLedgers or fewer", async () => {
      expect([signedLedgers(20), signedLedgers(21), signedLedgers(60)]).toEqual([4, 5, 12]);
      const { verify } = setup();
      const auth = [authEntry(payer, CURRENT + 11)];
      for (const [maxTimeoutSeconds, hint] of [
        [60, "; maxTimeoutSeconds 60 is about 12 ledgers, so it should be well above 60"],
        [61, ""],
      ] as const) {
        const answer = await verify(payload({ auth }), { ...requirements, maxTimeoutSeconds });
        expect(answer.invalidMessage).toBe(
          `auth expires at ledger 1011, 11 ledgers after ledger 1000; at least 12 are required${hint}`,
        );
      }
    });

    it("throws when the current ledger can't be read", async () => {
      const { verify, latestLedger } = setup();
      latestLedger.mockRejectedValueOnce(new Error("rpc down"));
      await expect(verify(payload(), requirements)).rejects.toThrow("rpc down");
    });
  });
});
