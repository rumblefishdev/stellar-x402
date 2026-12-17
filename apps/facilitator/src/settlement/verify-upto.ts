import {
  Address,
  Keypair,
  StrKey,
  hash,
  nativeToScVal,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { STELLAR_NETWORKS, type StellarNetwork } from "@stellar-x402/config";
import type { SorobanRpc } from "@stellar-x402/signer-pool";
import { getNetworkPassphrase } from "@x402/stellar";
import type { PaymentPayload, PaymentRequirements, VerifyResponse } from "@x402/core/types";
import type { IsNonceUsed } from "./nonce-used.js";
import { settleArgs, type UptoSimulated, type UptoSimulation } from "./simulate-upto.js";
import { SETTLE_MIN_VALIDITY_LEDGERS } from "./validity.js";

/**
 * `/verify` for `upto` (task 0015), the rules in the spec's "Facilitator Verification Rules": the
 * protocol fields, the client's one auth entry and its tree, the time bounds, the facilitator's
 * safety and the nonce, then the simulation at the maximum (the spec's §6, `simulate-upto.ts`),
 * which checks a `C…` client's signature whenever the receiver authorizer is a `G…` account (and
 * refuses a `C…` client otherwise). `createChecker` reaches
 * this only while `UPTO_VERIFY` is on.
 *
 * `/settle` runs the same rules in its `settle` phase (the spec's "Settlement", steps 1–3, slice 3):
 * the maximum is the one the client signed, read from its entry, since `requirements.amount` now
 * holds the actual charge, which must be from 0 to that maximum; the seller's
 * `payload.receiverAuthorization` must authorize exactly the call with that amount; and the
 * simulation runs once, enforcing, at the actual amount with both signed entries (0015 slice 3
 * decision 6). A facilitator-delegated payment reaches here only from the payTo's owner (ADR 0018,
 * checked first) and carries no `receiverAuthorization`: the facilitator signs its own after the
 * claim (ADR 0017). Its simulation is `/verify`'s, enforcing from the fee account with a
 * source-account entry, at the actual amount (slice 4).
 */

/** `/verify`, or `/settle`'s re-check of an `upto` payment. */
export type UptoPhase = "verify" | "settle";

/** The canonical UptoProxy per network (spec, "Canonical UptoProxy Deployments"). */
export const UPTO_PROXY: Partial<Record<StellarNetwork, string>> = {
  [STELLAR_NETWORKS.testnet]: "CDPHI4JYNSWNAQFXUAZAWTBUBYLZZRWFU6F6EJIHLSTAL6MJWXOVEA2X",
};

/** The contract's cap on an allowance's life (ADR 0010, D11; `MAX_ALLOWANCE_LEDGERS`). */
export const MAX_ALLOWANCE_LEDGERS = 17_280;

/**
 * The spec's "small margin" on both window bounds, for the ledger close-time estimate: about a
 * minute at 5 s a ledger.
 */
export const UPTO_WINDOW_MARGIN_LEDGERS = 12;

/** The largest i128, the contract's type for the maximum. */
const I128_MAX = (1n << 127n) - 1n;

export const UPTO_REASONS = {
  malformed: "invalid_upto_stellar_payload_malformed",
  unsupportedCredential: "invalid_upto_stellar_payload_unsupported_credential_type",
  wrongContract: "invalid_upto_stellar_payload_wrong_contract",
  authMismatch: "invalid_upto_stellar_payload_auth_mismatch",
  missingSignature: "invalid_upto_stellar_payload_missing_payer_signature",
  tooFar: "invalid_upto_stellar_signature_expiration_too_far",
  notYetValid: "invalid_upto_stellar_payload_not_yet_valid",
  expired: "invalid_upto_stellar_payload_expired",
  nonceUsed: "invalid_upto_stellar_payload_nonce_used",
  facilitatorIsPayer: "invalid_upto_stellar_payload_facilitator_is_payer",
  /** Ours: a facilitator-delegated offer whose payTo has no link that counts (ADR 0018). */
  payToNotLinked: "invalid_upto_stellar_payto_not_linked",
  receiverAuthorization: "invalid_upto_stellar_payload_receiver_authorization",
  invalidRecipient: "invalid_upto_stellar_payload_invalid_recipient",
  settlementExceedsAmount: "invalid_upto_stellar_payload_settlement_exceeds_amount",
} as const;

/** The latest closed ledger: its sequence and its close time in unix seconds. */
export interface LatestLedger {
  sequence: number;
  closeTime: number;
}

export interface UptoVerifyDeps {
  /** The canonical UptoProxy of the network this process serves. */
  proxy: string;
  /**
   * The receiver authorizers this facilitator treats as its own: the fee account, and a retired
   * one within its window (ADR 0017 decision 6). A payment for one of them is facilitator-delegated.
   */
  receiverAuthorizers: readonly string[];
  /** The latest closed ledger. Its close time is "now": the contract checks the ledger's. */
  latest: () => Promise<LatestLedger>;
  /** The network's target ledger close time in seconds (CAP-0070), which the spec says to read. */
  ledgerCloseSeconds: () => Promise<number>;
  /** A `G…` account's entry, for its signers and thresholds; `undefined` when it doesn't exist. */
  account: (address: string) => Promise<xdr.AccountEntry | undefined>;
  /**
   * Whether the payer's nonce is used on chain. Unlike `exact`'s lookup, a failed read throws: here
   * the read is the check, the only one for a `C…` seller, so a failure is no verdict (a 503).
   */
  nonceUsed: IsNonceUsed;
  /** The spec's §6: `settle_upto` simulated at the maximum, last, after every cheaper check. */
  simulate: (payment: UptoSimulation) => Promise<UptoSimulated>;
  /**
   * The owner whose link to `payTo` counts here ({@link countingOwner}), or `undefined` with none
   * (ADR 0018). A read that fails or doesn't answer in time throws, for `/verify`'s 503.
   */
  payToOwner: (payTo: string) => Promise<string | undefined>;
}

/**
 * The owner a payTo's link names, if the link counts on `network` (ADR 0018): an operator's link
 * nobody proved counts on testnet only, however it got into the table (0015 slice 4 decision 2:
 * mainnet never gets a link nobody proved). `/verify` and `/settle` both judge a link by it.
 */
export function countingOwner(
  link: { owner: string; proof: string } | undefined,
  network: string,
): string | undefined {
  if (!link || (link.proof === "operator" && network !== "stellar:testnet")) return undefined;
  return link.owner;
}

/** What the `upto` checks need from `createChecker`'s dependencies. */
export interface UptoCheckDeps {
  network: StellarNetwork;
  facilitator: string;
  channels: readonly string[];
  /**
   * The most ledgers a settlement's transaction may stay valid after the latest (AD-22): the cap
   * on its bound when the seller's entry runs longer (ADR 0017 decision 2).
   */
  maxValidityLedgers: number;
  upto: UptoVerifyDeps;
}

/** The arguments the client signed, read from its entry. */
export interface UptoTerms {
  token: string;
  from: string;
  to: string;
  receiverAuthorizer: string;
  maxAmount: bigint;
  /** The payment ID, 32 bytes. */
  paymentId: Buffer;
  validAfter: bigint;
  deadline: bigint;
  allowanceExpirationLedger: number;
}

/** An `upto` payment that passed every check of this slice, for the settlement slice. */
export interface VerifiedUpto {
  entry: xdr.SorobanAuthorizationEntry;
  terms: UptoTerms;
  payer: string;
  /** The int64 nonce of the client's auth entry, as a decimal string. */
  nonce: string;
  /** Whether the facilitator authorizes the amount (ADR 0017), or the seller does. */
  delegated: boolean;
  /** The ledger the time checks read. */
  currentLedger: number;
  /**
   * The last ledger a settlement may land in: the client's allowance expiry, and at `/settle` the
   * receiver authorizer's entry's expiry if that is earlier, capped at the latest ledger plus
   * `maxValidityLedgers` (AD-22, ADR 0017 decision 2).
   */
  maxLedger: number;
  /** At `/settle`: the actual amount, `requirements.amount`. */
  actual?: bigint;
  /**
   * At `/settle`, self-managed: the seller's signed entry, `payload.receiverAuthorization`.
   * Facilitator-delegated has none: the settler signs the fee account's after the claim.
   */
  receiver?: xdr.SorobanAuthorizationEntry;
}

/**
 * The settlement key's parts read from an `upto` payload alone: the client's address and its
 * entry's nonce, with the entry's expiry, and the proxy's `deadline` when the entry has
 * `settle_upto`'s shape. `undefined` when `payload.authorization` isn't one entry with address
 * credentials.
 */
export function uptoIdentityOf(
  payload: PaymentPayload,
): { payer: string; nonce: string; expiration: number; deadline?: bigint } | undefined {
  const entry = decodeEntry(
    (payload.payload as Record<string, unknown> | undefined)?.authorization,
  );
  const credentials = entry && addressCredentials(entry);
  if (!credentials) return undefined;
  try {
    const payer = Address.fromScAddress(credentials.address()).toString();
    const deadline = readTerms(entry, payer)?.deadline;
    return {
      payer,
      nonce: credentials.nonce().toString(),
      expiration: credentials.signatureExpirationLedger(),
      ...(deadline !== undefined && { deadline }),
    };
  } catch {
    return undefined;
  }
}

export type UptoChecked = { response: VerifyResponse; upto?: VerifiedUpto };

/** The `upto` checks in the spec's order; the first refusal is the answer. */
export async function checkUpto(
  deps: UptoCheckDeps,
  payload: PaymentPayload,
  requirements: PaymentRequirements,
  phase: UptoPhase = "verify",
): Promise<UptoChecked> {
  const { upto } = deps;
  const settling = phase === "settle";
  // §1 Protocol.
  if (requirements.network !== deps.network) {
    return refuse("invalid_network", undefined, `this facilitator serves ${deps.network}`);
  }
  if (payload.x402Version !== 2) {
    return refuse(UPTO_REASONS.malformed, undefined, "x402Version must be 2");
  }
  if (payload.accepted?.scheme !== "upto" || requirements.scheme !== "upto") {
    return refuse(UPTO_REASONS.malformed, undefined, "the scheme must be upto");
  }
  if (payload.accepted.network !== requirements.network) {
    return refuse(UPTO_REASONS.malformed, undefined, "the payload's network differs");
  }
  // At `/verify` the amount is the maximum, at `/settle` the actual charge, which may be 0.
  const amountPattern = settling ? /^(0|[1-9][0-9]*)$/ : /^[1-9][0-9]*$/;
  if (!amountPattern.test(requirements.amount)) {
    return refuse(
      UPTO_REASONS.malformed,
      undefined,
      settling
        ? "the actual amount must be a non-negative integer"
        : "the maximum must be a positive integer",
    );
  }
  // The schema lets these through, and each would throw below: a 500 instead of a refusal.
  if (BigInt(requirements.amount) > I128_MAX) {
    return refuse(UPTO_REASONS.malformed, undefined, "the amount must fit an i128");
  }
  if (!Number.isSafeInteger(requirements.maxTimeoutSeconds)) {
    return refuse(UPTO_REASONS.malformed, undefined, "maxTimeoutSeconds must be an integer");
  }
  if (!StrKey.isValidContract(requirements.asset)) {
    return refuse(UPTO_REASONS.malformed, undefined, "the asset must be a contract address");
  }
  if (!isAddress(requirements.payTo)) {
    return refuse(UPTO_REASONS.malformed, undefined, "payTo must be an address");
  }
  const extra = (requirements.extra ?? {}) as Record<string, unknown>;
  if (extra.areFeesSponsored !== true) {
    return refuse(UPTO_REASONS.malformed, undefined, "extra.areFeesSponsored must be true");
  }
  const receiverAuthorizer = extra.receiverAuthorizer;
  if (typeof receiverAuthorizer !== "string" || !isAddress(receiverAuthorizer)) {
    return refuse(UPTO_REASONS.malformed, undefined, "extra.receiverAuthorizer must be an address");
  }
  const body = (payload.payload ?? {}) as Record<string, unknown>;
  if (!settling && body.receiverAuthorization !== undefined) {
    return refuse(
      UPTO_REASONS.receiverAuthorization,
      undefined,
      "payload.receiverAuthorization must be absent at /verify",
    );
  }

  // §2 The authorization entry.
  const entry = decodeEntry(body.authorization);
  if (!entry) {
    return refuse(
      UPTO_REASONS.malformed,
      undefined,
      "payload.authorization must be one SorobanAuthorizationEntry",
    );
  }
  const credentials = addressCredentials(entry);
  if (!credentials) {
    return refuse(
      UPTO_REASONS.unsupportedCredential,
      undefined,
      "the credentials must be Address or AddressV2",
    );
  }
  const payer = Address.fromScAddress(credentials.address()).toString();
  const root = entry.rootInvocation().function();
  if (
    root.switch() !== xdr.SorobanAuthorizedFunctionType.sorobanAuthorizedFunctionTypeContractFn() ||
    Address.fromScAddress(root.contractFn().contractAddress()).toString() !== upto.proxy ||
    root.contractFn().functionName().toString() !== "settle_upto"
  ) {
    return refuse(
      UPTO_REASONS.wrongContract,
      payer,
      `the entry must authorize settle_upto on ${upto.proxy}`,
    );
  }
  const signed = readTerms(entry, payer);
  if (!signed) {
    return refuse(UPTO_REASONS.authMismatch, payer, "the entry's tree isn't settle_upto's");
  }
  // At `/settle` the maximum is the signed one: `requirements.amount` is the actual charge.
  const terms: UptoTerms = {
    ...signed,
    token: requirements.asset,
    to: requirements.payTo,
    receiverAuthorizer,
    maxAmount: settling ? signed.maxAmount : BigInt(requirements.amount),
  };
  // Byte for byte: the tree from the requirements and the entry's own values must be the one signed.
  const expected = clientInvocation(upto.proxy, terms).toXDR("base64");
  if (entry.rootInvocation().toXDR("base64") !== expected) {
    return refuse(
      UPTO_REASONS.authMismatch,
      payer,
      "the entry doesn't match the requirements (token, payTo, receiver authorizer, maximum or approve)",
    );
  }
  const actual = settling ? BigInt(requirements.amount) : undefined;
  if (actual !== undefined && actual > terms.maxAmount) {
    return refuse(
      UPTO_REASONS.settlementExceedsAmount,
      payer,
      `the actual amount ${actual} is above the signed maximum ${terms.maxAmount}`,
    );
  }

  // §5 Safety, before any read.
  const own = new Set([deps.facilitator, ...deps.channels, ...upto.receiverAuthorizers]);
  if (own.has(payer) || payer === receiverAuthorizer) {
    return refuse(
      UPTO_REASONS.facilitatorIsPayer,
      payer,
      "the payer is the receiver authorizer or a facilitator account",
    );
  }
  if (terms.to === upto.proxy || terms.to === payer) {
    return refuse(UPTO_REASONS.invalidRecipient, payer, "payTo is the proxy or the payer");
  }

  // §3 Time bounds. The equality bounds the host's nonce entry, whose rent the facilitator pays.
  const allowance = terms.allowanceExpirationLedger;
  if (credentials.signatureExpirationLedger() !== allowance) {
    return refuse(
      UPTO_REASONS.tooFar,
      payer,
      `signatureExpirationLedger ${credentials.signatureExpirationLedger()} differs from ` +
        `allowance_expiration_ledger ${allowance}`,
    );
  }
  const isAccount = StrKey.isValidEd25519PublicKey(payer);
  const [latest, closeSeconds, account] = await Promise.all([
    upto.latest(),
    upto.ledgerCloseSeconds(),
    isAccount ? upto.account(payer) : undefined,
  ]);
  // §2 A G client's signature, as the host checks it, against the account's signers and medium
  // threshold. A C client's `__check_auth` is the simulation's (enforcing with a G receiver
  // authorizer; a C receiver authorizer can't source the draft, so a C client is refused there).
  if (isAccount && !(account && accountSigned(entry, credentials, deps.network, account))) {
    return refuse(
      UPTO_REASONS.missingSignature,
      payer,
      account
        ? "the payer's signers don't reach its medium threshold, or a signature is invalid"
        : "the payer's account doesn't exist",
    );
  }
  const now = BigInt(latest.closeTime);
  const windowLedgers = Math.ceil(requirements.maxTimeoutSeconds / closeSeconds);
  if (windowLedgers > MAX_ALLOWANCE_LEDGERS) {
    return refuse(
      UPTO_REASONS.tooFar,
      payer,
      `maxTimeoutSeconds ${requirements.maxTimeoutSeconds} is about ${windowLedgers} ledgers; ` +
        `the contract allows at most ${MAX_ALLOWANCE_LEDGERS}`,
    );
  }
  if (now < terms.validAfter) {
    return refuse(
      UPTO_REASONS.notYetValid,
      payer,
      `valid_after ${terms.validAfter} is after ${now}`,
    );
  }
  if (now > terms.deadline || latest.sequence > allowance) {
    return refuse(UPTO_REASONS.expired, payer, "the payment's deadline or allowance has passed");
  }
  // AD-22's minimum, in time: a settlement sent just before the deadline would land after it and
  // fail on chain with `Expired`, the fee paid (review of #391, decision 4). At `/verify` too: the
  // client picks the deadline, so one `/settle` must refuse would get the request served for
  // free (second review of #391).
  const minSeconds = BigInt(Math.ceil(SETTLE_MIN_VALIDITY_LEDGERS * closeSeconds));
  if (terms.deadline - now < minSeconds) {
    return refuse(
      UPTO_REASONS.expired,
      payer,
      `the payment's deadline ${terms.deadline} is fewer than ${minSeconds} s after ${now}, too ` +
        `close to land by`,
    );
  }
  if (terms.deadline > now + BigInt(requirements.maxTimeoutSeconds)) {
    return refuse(
      UPTO_REASONS.tooFar,
      payer,
      `deadline ${terms.deadline} is more than maxTimeoutSeconds after ${now}`,
    );
  }
  const furthest = latest.sequence + windowLedgers + UPTO_WINDOW_MARGIN_LEDGERS;
  if (allowance > furthest) {
    return refuse(
      UPTO_REASONS.tooFar,
      payer,
      `allowance_expiration_ledger ${allowance} is past ledger ${furthest}, the window's end`,
    );
  }
  const untilDeadline = Math.ceil(Number(terms.deadline - now) / closeSeconds);
  const earliest = latest.sequence + untilDeadline - UPTO_WINDOW_MARGIN_LEDGERS;
  if (allowance < earliest) {
    return refuse(
      UPTO_REASONS.tooFar,
      payer,
      `allowance_expiration_ledger ${allowance} ends before the deadline (ledger ${earliest} or later)`,
    );
  }

  // §4 Single use, on chain. The settlement record's half is `/settle`'s.
  const nonce = credentials.nonce().toString();
  if (await upto.nonceUsed(payer, nonce)) {
    return refuse(UPTO_REASONS.nonceUsed, payer, "the entry's nonce is already used on chain");
  }

  const delegated = upto.receiverAuthorizers.includes(receiverAuthorizer);
  // Only the payTo's owner can settle a facilitator-delegated payment (ADR 0018), so one whose
  // payTo has no link that counts would pass here, be served, and never settle: refused before
  // the seller serves (review of #393, decision 1). `/settle` checks the caller against the link
  // before its lookup instead.
  if (!settling && delegated && (await upto.payToOwner(requirements.payTo)) === undefined) {
    return refuse(
      UPTO_REASONS.payToNotLinked,
      payer,
      "the offer's payTo has no owner link that counts here: link the seller's API key to it " +
        "before serving a facilitator-delegated upto payment",
    );
  }
  let receiver: xdr.SorobanAuthorizationEntry | undefined;
  let maxLedger = allowance;
  if (actual !== undefined && delegated) {
    // The facilitator consents itself, after the claim (ADR 0017): an entry in the payload is
    // someone else's guess at its signature, never used.
    if (body.receiverAuthorization !== undefined) {
      return refuse(
        UPTO_REASONS.receiverAuthorization,
        payer,
        "payload.receiverAuthorization must be absent for a facilitator-delegated payment: the " +
          "facilitator signs its own",
      );
    }
  } else if (actual !== undefined) {
    // The spec's Settlement step 3: the seller's entry authorizes exactly the call we submit.
    receiver = decodeEntry(body.receiverAuthorization);
    const receiverCredentials = receiver && addressCredentials(receiver);
    const expected = contractFn(upto.proxy, "settle_upto", settleArgs(terms, actual));
    if (
      !receiver ||
      !receiverCredentials ||
      Address.fromScAddress(receiverCredentials.address()).toString() !== receiverAuthorizer ||
      receiver.rootInvocation().toXDR("base64") !== expected.toXDR("base64")
    ) {
      return refuse(
        UPTO_REASONS.receiverAuthorization,
        payer,
        "payload.receiverAuthorization must be one address entry of the receiver authorizer for " +
          "exactly settle_upto with the actual amount, with no sub-invocations",
      );
    }
    const receiverExpiry = receiverCredentials.signatureExpirationLedger();
    if (receiverExpiry > allowance) {
      return refuse(
        UPTO_REASONS.receiverAuthorization,
        payer,
        `the receiver authorization expires with ledger ${receiverExpiry}, after the client's ` +
          `allowance (${allowance})`,
      );
    }
    // AD-22's minimum on the bound the transaction shares with both entries, before the claim: the
    // pool would refuse it after the claim, closing the record. Refused here, it writes no row
    // (decision 7), so the seller signs its entry again with a later expiry and settles.
    if (receiverExpiry - latest.sequence < SETTLE_MIN_VALIDITY_LEDGERS) {
      return refuse(
        UPTO_REASONS.receiverAuthorization,
        payer,
        `the receiver authorization expires with ledger ${receiverExpiry}, fewer than ` +
          `${SETTLE_MIN_VALIDITY_LEDGERS} ledgers after the latest (${latest.sequence}): sign it ` +
          `again with a later expiry`,
      );
    }
    // ADR 0017 decision 2: the transaction's bound is capped like `exact`'s, or one accepted but
    // never landed would hold its channel, and the shutdown drain, until the seller's entry
    // expires, up to a day. The entry keeps its own expiry (review of #391, decision 3).
    maxLedger = Math.min(receiverExpiry, latest.sequence + deps.maxValidityLedgers);
  }

  // §6 Simulation: at the maximum at `/verify`; at `/settle`, enforcing at the actual amount with
  // both signed entries, the seller's signature included (0015 slice 3, decision 6), or with the
  // fee account's source-account entry when facilitator-delegated (slice 4).
  const simulated = await upto.simulate({
    entry,
    terms,
    ...(actual !== undefined && { settle: { actual, ...(receiver && { receiver }) } }),
  });
  if (!simulated.ok) return refuse(simulated.invalidReason, payer, simulated.invalidMessage);
  return {
    response: { isValid: true, payer },
    upto: {
      entry,
      terms,
      payer,
      nonce,
      delegated,
      currentLedger: latest.sequence,
      maxLedger,
      ...(actual !== undefined && { actual }),
      ...(receiver && { receiver }),
    },
  };
}

/** The tree a client signs (spec, "Authorization Entry"). */
export function clientInvocation(proxy: string, t: UptoTerms): xdr.SorobanAuthorizedInvocation {
  return contractFn(
    proxy,
    "settle_upto",
    [
      address(t.token),
      address(t.to),
      address(t.receiverAuthorizer),
      nativeToScVal(t.maxAmount, { type: "i128" }),
      xdr.ScVal.scvBytes(t.paymentId),
      nativeToScVal(t.validAfter, { type: "u64" }),
      nativeToScVal(t.deadline, { type: "u64" }),
    ],
    [
      contractFn(t.token, "approve", [
        address(t.from),
        address(proxy),
        nativeToScVal(t.maxAmount, { type: "i128" }),
        nativeToScVal(t.allowanceExpirationLedger, { type: "u32" }),
      ]),
    ],
  );
}

/**
 * Reads the network's target ledger close time (CAP-0070's `ConfigSettingSCPTiming`) and keeps it
 * for `ttlMs`, an hour by default: it changes only by a validator vote. A failed read throws, so the
 * payment gets no verdict, as for any other RPC read.
 */
export function createCloseTimeReader(
  rpc: Pick<SorobanRpc, "getLedgerEntries">,
  ttlMs = 3_600_000,
  now: () => number = Date.now,
): () => Promise<number> {
  let cached: { seconds: number; at: number } | undefined;
  return async () => {
    if (cached && now() - cached.at < ttlMs) return cached.seconds;
    const key = xdr.LedgerKey.configSetting(
      new xdr.LedgerKeyConfigSetting({
        configSettingId: xdr.ConfigSettingId.configSettingScpTiming(),
      }),
    );
    const { entries } = await rpc.getLedgerEntries(key);
    const entry = entries[0];
    if (!entry) throw new Error("the network's SCP timing setting wasn't found");
    const ms = entry.val.configSetting().contractScpTiming().ledgerTargetCloseTimeMilliseconds();
    const seconds = ms / 1000;
    if (!(seconds > 0)) throw new Error(`the network's ledger close time is ${ms} ms`);
    cached = { seconds, at: now() };
    return seconds;
  };
}

function decodeEntry(value: unknown): xdr.SorobanAuthorizationEntry | undefined {
  if (typeof value !== "string" || value.length === 0) return undefined;
  try {
    const entry = xdr.SorobanAuthorizationEntry.fromXDR(value, "base64");
    // Trailing bytes would mean more than one entry, or garbage after it.
    return entry.toXDR("base64") === value ? entry : undefined;
  } catch {
    return undefined;
  }
}

/** An entry's address credentials, `Address` or `AddressV2` (CAP-71), or `undefined`. */
export function addressCredentials(
  entry: xdr.SorobanAuthorizationEntry,
): xdr.SorobanAddressCredentials | undefined {
  const credentials = entry.credentials();
  switch (credentials.switch()) {
    case xdr.SorobanCredentialsType.sorobanCredentialsAddress():
      return credentials.address();
    case xdr.SorobanCredentialsType.sorobanCredentialsAddressV2():
      return credentials.addressV2();
    default:
      return undefined;
  }
}

/**
 * The client's own choices from its entry: the maximum, the payment ID, `valid_after` and
 * `deadline` from the root, the allowance expiry from `approve`. The rest comes from the
 * requirements, and the byte comparison then checks the whole tree. `undefined` when the shape
 * isn't `settle_upto`'s.
 */
function readTerms(
  entry: xdr.SorobanAuthorizationEntry,
  from: string,
):
  | Pick<
      UptoTerms,
      "from" | "maxAmount" | "paymentId" | "validAfter" | "deadline" | "allowanceExpirationLedger"
    >
  | undefined {
  try {
    const root = entry.rootInvocation();
    const args = root.function().contractFn().args();
    const subs = root.subInvocations();
    if (args.length !== 7 || subs.length !== 1) return undefined;
    const sub = subs[0]!.function();
    if (
      sub.switch() !== xdr.SorobanAuthorizedFunctionType.sorobanAuthorizedFunctionTypeContractFn()
    ) {
      return undefined;
    }
    const approve = sub.contractFn().args();
    if (approve.length !== 4) return undefined;
    const id = args[4]!;
    const max = args[3]!;
    const [validAfter, deadline, allowance] = [args[5]!, args[6]!, approve[3]!];
    if (
      max.switch() !== xdr.ScValType.scvI128() ||
      id.switch() !== xdr.ScValType.scvBytes() ||
      id.bytes().length !== 32 ||
      validAfter.switch() !== xdr.ScValType.scvU64() ||
      deadline.switch() !== xdr.ScValType.scvU64() ||
      allowance.switch() !== xdr.ScValType.scvU32()
    ) {
      return undefined;
    }
    return {
      from,
      maxAmount: scValToNative(max) as bigint,
      paymentId: Buffer.from(id.bytes()),
      validAfter: scValToNative(validAfter) as bigint,
      deadline: scValToNative(deadline) as bigint,
      allowanceExpirationLedger: allowance.u32(),
    };
  } catch {
    return undefined;
  }
}

/** The host's cap on an account's signatures (`MAX_ACCOUNT_SIGNATURES`). */
const MAX_ACCOUNT_SIGNATURES = 20;

/**
 * Whether a G account's entry is signed as the host requires (`check_account_authentication` in
 * soroban-env-host): 1 to 20 signatures over the entry's preimage (the two preimages of
 * `scheme_exact_stellar.md` §3), keys in strictly ascending order, each valid and each a signer of
 * the account with a weight above 0 (the master key's is `thresholds[0]`), together reaching the
 * account's medium threshold.
 */
function accountSigned(
  entry: xdr.SorobanAuthorizationEntry,
  credentials: xdr.SorobanAddressCredentials,
  network: StellarNetwork,
  account: xdr.AccountEntry,
): boolean {
  try {
    const networkId = hash(Buffer.from(getNetworkPassphrase(network)));
    const v2 =
      entry.credentials().switch() === xdr.SorobanCredentialsType.sorobanCredentialsAddressV2();
    const preimage = v2
      ? xdr.HashIdPreimage.envelopeTypeSorobanAuthorizationWithAddress(
          new xdr.HashIdPreimageSorobanAuthorizationWithAddress({
            networkId,
            nonce: credentials.nonce(),
            signatureExpirationLedger: credentials.signatureExpirationLedger(),
            address: credentials.address(),
            invocation: entry.rootInvocation(),
          }),
        )
      : xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
          new xdr.HashIdPreimageSorobanAuthorization({
            networkId,
            nonce: credentials.nonce(),
            signatureExpirationLedger: credentials.signatureExpirationLedger(),
            invocation: entry.rootInvocation(),
          }),
        );
    const payload = hash(preimage.toXDR());
    const signature = credentials.signature();
    if (signature.switch() !== xdr.ScValType.scvVec()) return false;
    const signatures = signature.vec() ?? [];
    if (signatures.length === 0 || signatures.length > MAX_ACCOUNT_SIGNATURES) return false;
    const thresholds = account.thresholds();
    const master = Buffer.from(account.accountId().ed25519());
    const weights = new Map<string, number>([[master.toString("hex"), thresholds[0]!]]);
    for (const signer of account.signers()) {
      const key = signer.key();
      if (key.switch() === xdr.SignerKeyType.signerKeyTypeEd25519()) {
        weights.set(Buffer.from(key.ed25519()).toString("hex"), signer.weight());
      }
    }
    let previous: Buffer | undefined;
    let weight = 0;
    for (const item of signatures) {
      const fields = new Map(
        (item.map() ?? []).map((field) => [field.key().sym().toString(), field.val().bytes()]),
      );
      const publicKey = fields.get("public_key");
      const bytes = fields.get("signature");
      if (!publicKey || !bytes || publicKey.length !== 32) return false;
      if (previous && Buffer.compare(previous, publicKey) >= 0) return false;
      const signer = Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(publicKey));
      if (!signer.verify(payload, bytes)) return false;
      const signerWeight = weights.get(Buffer.from(publicKey).toString("hex")) ?? 0;
      if (signerWeight === 0) return false;
      weight += signerWeight;
      previous = Buffer.from(publicKey);
    }
    return weight >= thresholds[2]!;
  } catch {
    return false;
  }
}

function contractFn(
  contract: string,
  functionName: string,
  args: xdr.ScVal[],
  subInvocations: xdr.SorobanAuthorizedInvocation[] = [],
): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(contract).toScAddress(),
        functionName,
        args,
      }),
    ),
    subInvocations,
  });
}

function address(value: string): xdr.ScVal {
  return new Address(value).toScVal();
}

function isAddress(value: string): boolean {
  return StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value);
}

function refuse(invalidReason: string, payer: string | undefined, invalidMessage: string) {
  return {
    response: { isValid: false, invalidReason, invalidMessage, payer } satisfies VerifyResponse,
  };
}
