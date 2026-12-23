import {
  Account,
  Address,
  Asset,
  Contract,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { RpcUnavailableError } from "@stellar-x402/signer-pool";
import { getAddressCredentials } from "@x402/stellar";
import type { AssetKinds } from "../spend/asset-kinds.js";
import { settlementInclusionFee } from "./fees.js";
import type { UptoTerms } from "./verify-upto.js";

/**
 * The spec's §6 for `upto` at `/verify` (task 0015, slice 2): `settle_upto` simulated at the full
 * maximum against the current ledger, straight on the RPC, never signed or sent, no channel account
 * and no lease.
 *
 * At `/verify` the receiver authorizer's kind picks the draft, so delegated and self-managed
 * payments need no flag of their own here:
 *
 * - A `G…` receiver authorizer, the fee account (facilitator-delegated) or the seller's own account
 *   (self-managed): enforcing, with the client's entry and the receiver authorizer's auth as a
 *   source-account entry, the draft sourced from the receiver authorizer itself. The simulation
 *   doesn't check the transaction's signature, so the host checks the client's signature (a `C…`
 *   client's `__check_auth` too) and its nonce, while nothing anyone signed for the receiver leaves
 *   it: without the receiver authorizer's signature on the transaction the draft can't land, and a
 *   draft from another account is refused (testnet spikes, 2026-12-14). ADR 0017's "sign after the
 *   claim" holds.
 * - A `C…` receiver authorizer (self-managed, task 0146), which can't be a transaction's source:
 *   recording, with no auth entries (the RPC refuses recording with any), the draft sourced from the
 *   fee account. The two recorded trees must be the client's signed one and the receiver
 *   authorizer's `settle_upto` call; a `G…` client's signature and every nonce are `checkUpto`'s. A
 *   `C…` client is refused here: recording never runs its `__check_auth`.
 *
 * Both: only SAC tokens (their balance entries are known), and the state changes may be only
 * `from`'s and `to`'s balances by the maximum, the `(from, proxy)` allowance, the nonce entries of
 * `from` and the receiver authorizer, and TTLs. A `C…` wallet that writes its own storage in
 * `__check_auth` is refused for now (task 0146 decides more). The fee ceiling is checked on the
 * enforcing simulation only: recording overestimates the resource fee (624,875 against 22,895
 * stroops for one call on testnet), so with a `C…` receiver authorizer the fee is `/settle`'s check,
 * before anything is sent.
 *
 * At `/settle` (`settle` set, self-managed, slice 3): enforcing at the actual amount, with the
 * client's entry and the seller's signed `receiverAuthorization`, both address entries, so the
 * draft is sourced from the fee account whatever the receiver authorizer is, and a `C…` client or
 * seller is checked too. The writes are `from` −actual and `to` +actual, and the allowance keeps
 * the maximum less the actual amount. The same check judges the pool's own simulation before it
 * signs ({@link expectUptoSettlement}).
 */

export const UPTO_SIMULATION_REASONS = {
  simulationFailed: "invalid_upto_stellar_payload_simulation_failed",
  unexpectedBalanceChange: "invalid_upto_stellar_payload_unexpected_balance_change",
  feeExceedsMaximum: "invalid_upto_stellar_payload_fee_exceeds_maximum",
  nonceUsed: "invalid_upto_stellar_payload_nonce_used",
  missingSignature: "invalid_upto_stellar_payload_missing_payer_signature",
  authMismatch: "invalid_upto_stellar_payload_auth_mismatch",
  /** At `/settle`, a host auth error only the seller's entry can cause (see `simulationError`). */
  receiverAuthorization: "invalid_upto_stellar_payload_receiver_authorization",
} as const;

export interface UptoSimulateDeps {
  proxy: string;
  passphrase: string;
  /** The fee account, the self-managed draft's source. */
  facilitator: string;
  /** `FallbackRpc.simulateTransaction`. */
  simulate: (
    tx: ReturnType<TransactionBuilder["build"]>,
    authMode: "enforce" | "record",
  ) => Promise<rpc.Api.SimulateTransactionResponse>;
  /** An account's current sequence number; `undefined` when the account doesn't exist. */
  sequence: (address: string) => Promise<string | undefined>;
  assets: Pick<AssetKinds, "kind" | "confirmed" | "missing">;
  /** `UPTO_MAX_FEE_STROOPS`: `upto`'s own ceiling (task 0015, "Stacked rent"). */
  maxFeeStroops: number;
  /** The inclusion bid, the same as the pool's: `INCLUSION_FEE_STROOPS` (0010). */
  inclusionFee: number;
}

export interface UptoSimulation {
  entry: xdr.SorobanAuthorizationEntry;
  terms: UptoTerms;
  /**
   * At `/settle`: the actual amount, and in self-managed mode the seller's signed entry for exactly
   * that call. Without one (facilitator-delegated, 0015 slice 4) the draft is the fee account's and
   * its consent a source-account entry, as at `/verify`: nothing is signed before the claim.
   */
  settle?: { actual: bigint; receiver?: xdr.SorobanAuthorizationEntry };
}

export type UptoSimulated =
  | { ok: true; minResourceFee: bigint }
  | { ok: false; invalidReason: string; invalidMessage: string };

/**
 * Simulates the payment at its maximum and judges the result. A failed RPC call throws, so the
 * payment gets no verdict, as for every other read: `/verify` answers 503 and the seller may ask
 * again. A missing account of the facilitator's own throws too, but as a plain error, a 500: it is
 * a misconfiguration that no retry fixes, and the `http-500` alarm is the one that should fire.
 */
export async function simulateUpto(
  deps: UptoSimulateDeps,
  payment: UptoSimulation,
): Promise<UptoSimulated> {
  const { terms } = payment;
  const kind = await deps.assets.kind(terms.token);
  if (kind !== "sac") {
    if (deps.assets.missing(terms.token)) {
      // The RPC answered and the token's contract isn't there: no retry helps, so a refusal.
      return refuse(
        UPTO_SIMULATION_REASONS.simulationFailed,
        `the token's contract ${terms.token} doesn't exist`,
      );
    }
    if (!deps.assets.confirmed(terms.token)) {
      // `asset-kinds` answers an unconfirmed `wasm` after an RPC error or its timeout: a passing
      // fault, so a 503 the seller may retry, like any other read that got no answer.
      throw new RpcUnavailableError(`the kind of token ${terms.token} couldn't be read`);
    }
    return refuse(
      UPTO_SIMULATION_REASONS.unexpectedBalanceChange,
      "only Stellar Asset Contract tokens are accepted for upto: another token's balance changes can't be checked",
    );
  }

  const { settle } = payment;
  /** The seller's signed entry: self-managed at `/settle`. */
  const sellerEntry = settle?.receiver;
  // A `G…` receiver authorizer sources the draft and authorizes as its source account. At
  // `/settle` self-managed, both entries are signed address entries, so every receiver
  // authorizer enforces; facilitator-delegated, the receiver authorizer is the `G…` fee account.
  const enforcing =
    sellerEntry !== undefined || StrKey.isValidEd25519PublicKey(terms.receiverAuthorizer);
  if (!enforcing && StrKey.isValidContract(terms.from)) {
    return refuse(
      UPTO_SIMULATION_REASONS.simulationFailed,
      "a C… client's signature can't be checked at /verify when the receiver authorizer is a C… account",
    );
  }
  const source = enforcing && !sellerEntry ? terms.receiverAuthorizer : deps.facilitator;
  const sequence = await deps.sequence(source);
  if (sequence === undefined) {
    // The facilitator's own account missing is its fault, not the payment's: no verdict, and a
    // 500 rather than a 503, since only fixing the deploy helps (see above).
    if (source === deps.facilitator) throw new Error(`the draft's source ${source} doesn't exist`);
    return refuse(
      UPTO_SIMULATION_REASONS.simulationFailed,
      `the receiver authorizer's account ${source} doesn't exist`,
    );
  }
  const amount = settle ? settle.actual : terms.maxAmount;
  const args = settleArgs(terms, amount);
  const receiverTree = invocation(deps.proxy, "settle_upto", args);
  const auth = sellerEntry
    ? [payment.entry, sellerEntry]
    : enforcing
      ? [
          payment.entry,
          new xdr.SorobanAuthorizationEntry({
            credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
            rootInvocation: receiverTree,
          }),
        ]
      : [];
  const draft = new TransactionBuilder(new Account(source, sequence), {
    fee: "100",
    networkPassphrase: deps.passphrase,
  })
    .addOperation(Operation.invokeHostFunction(settleCall(deps.proxy, terms, amount, auth)))
    .setTimeout(0)
    .build();

  const sim = await deps.simulate(draft, enforcing ? "enforce" : "record");
  // At `/settle` a `G…` client's signature and nonce were checked just before (`checkUpto`), so a
  // host auth error there is the seller's entry: its signature, its nonce or its expiry.
  if (rpc.Api.isSimulationError(sim))
    return simulationError(
      sim.error,
      sellerEntry !== undefined && StrKey.isValidEd25519PublicKey(terms.from),
    );
  if (rpc.Api.isSimulationRestore(sim)) {
    return refuse(
      UPTO_SIMULATION_REASONS.simulationFailed,
      "archived ledger entries need a restore before this payment can settle",
    );
  }
  if (!rpc.Api.isSimulationSuccess(sim)) {
    return refuse(UPTO_SIMULATION_REASONS.simulationFailed, "unexpected simulation response");
  }

  if (!enforcing) {
    const recorded = (sim.result?.auth ?? []).map((a) => ({
      credentials: a.credentials,
      tree: a.rootInvocation.toXDR("base64"),
    }));
    // stellar-sdk 17 asks the RPC to record `AddressV2` credentials; one that can't records `Address`.
    const isAddressOf = (c: xdr.SorobanCredentials, who: string) => {
      const credentials = getAddressCredentials(c);
      return (
        credentials !== undefined && Address.fromScAddress(credentials.address).toString() === who
      );
    };
    const client = recorded.filter((r) => isAddressOf(r.credentials, terms.from));
    const receiver = recorded.filter((r) => isAddressOf(r.credentials, terms.receiverAuthorizer));
    if (
      recorded.length !== 2 ||
      client.length !== 1 ||
      receiver.length !== 1 ||
      client[0]!.tree !== payment.entry.rootInvocation.toXDR("base64") ||
      receiver[0]!.tree !== receiverTree.toXDR("base64")
    ) {
      return refuse(
        UPTO_SIMULATION_REASONS.authMismatch,
        "the simulation asks for authorization other than the client's signed tree and the receiver authorizer's call",
      );
    }
  }

  const problem = balanceProblem(sim.stateChanges, expectedWrites(deps, terms, amount));
  if (problem) return refuse(UPTO_SIMULATION_REASONS.unexpectedBalanceChange, problem);

  const minResourceFee = BigInt(sim.minResourceFee);
  if (enforcing) {
    const total = minResourceFee + BigInt(settlementInclusionFee(deps.inclusionFee));
    if (total > BigInt(deps.maxFeeStroops)) {
      return refuse(
        UPTO_SIMULATION_REASONS.feeExceedsMaximum,
        `fee ${total} stroops is above the upto limit of ${deps.maxFeeStroops}`,
      );
    }
  }
  return { ok: true, minResourceFee };
}

/**
 * The pool's `checkSimulation` for an `upto` settlement (slice 3): the same writes as the
 * simulation before the claim checks, at the actual amount, so a state that changed since then is
 * refused before anything is signed. Throws with what differs.
 */
export function expectUptoSettlement(
  deps: Pick<UptoSimulateDeps, "proxy" | "passphrase">,
  terms: UptoTerms,
  actual: bigint,
): (sim: rpc.Api.SimulateTransactionSuccessResponse) => void {
  return (sim) => {
    const problem = balanceProblem(sim.stateChanges, expectedWrites(deps, terms, actual));
    if (problem) throw new Error(problem);
  };
}

/** The `settle_upto` call with `amount` as the actual amount, and `auth` as its entries. */
export function settleCall(
  proxy: string,
  terms: UptoTerms,
  amount: bigint,
  auth: xdr.SorobanAuthorizationEntry[],
): { func: xdr.HostFunction; auth: xdr.SorobanAuthorizationEntry[] } {
  const call = new Contract(proxy).call("settle_upto", ...settleArgs(terms, amount));
  return {
    func: xdr.expectUnionVariant(call.body, "invokeHostFunction").invokeHostFunctionOp.hostFunction,
    auth,
  };
}

function expectedWrites(
  deps: Pick<UptoSimulateDeps, "proxy" | "passphrase">,
  terms: UptoTerms,
  amount: bigint,
): Expected {
  return {
    token: terms.token,
    from: terms.from,
    to: terms.to,
    receiverAuthorizer: terms.receiverAuthorizer,
    amount,
    allowanceLeft: terms.maxAmount - amount,
    proxy: deps.proxy,
    passphrase: deps.passphrase,
  };
}

/** `settle_upto`'s arguments, with `actual` as the amount. */
export function settleArgs(t: UptoTerms, actual: bigint): xdr.ScVal[] {
  return [
    new Address(t.token).toScVal(),
    new Address(t.from).toScVal(),
    new Address(t.to).toScVal(),
    new Address(t.receiverAuthorizer).toScVal(),
    nativeToScVal(t.maxAmount, { type: "i128" }),
    nativeToScVal(actual, { type: "i128" }),
    xdr.ScVal.scvBytes(t.paymentId),
    nativeToScVal(t.validAfter, { type: "u64" }),
    nativeToScVal(t.deadline, { type: "u64" }),
    nativeToScVal(t.allowanceExpirationLedger, { type: "u32" }),
  ];
}

interface Expected {
  token: string;
  from: string;
  to: string;
  receiverAuthorizer: string;
  amount: bigint;
  /** What the `(from, proxy)` allowance keeps after the call: the maximum less the amount. */
  allowanceLeft: bigint;
  proxy: string;
  passphrase: string;
}

/**
 * Why the simulated writes are more than the spec allows, or `undefined` when they are exactly:
 * `from`'s and `to`'s SAC balances by `-amount` and `+amount` (an account entry for XLM, a
 * trustline for an issued asset's `G…` holder, a `Balance` entry for a `C…` holder), the
 * `(from, proxy)` allowance, left at `allowanceLeft`, the host's nonce entries of `from` and the
 * receiver authorizer, and TTL entries. Every other field of a balance entry must stay the same.
 * A holder whose balance doesn't change at all counts as 0 (an amount of 0 may write none).
 */
export function balanceProblem(
  changes: readonly rpc.Api.LedgerEntryChange[] | undefined,
  expected: Expected,
): string | undefined {
  if (changes === undefined) return "the simulation returned no state changes to check";
  const native = Asset.native().contractId(expected.passphrase) === expected.token;
  const deltas = new Map<string, bigint>();
  const add = (holder: string, delta: bigint) =>
    deltas.set(holder, (deltas.get(holder) ?? 0n) + delta);

  for (const change of changes) {
    const key = change.key;
    switch (key.type) {
      case "ttl":
        continue;
      case "account": {
        const holder = StrKey.encodeEd25519PublicKey(key.account.accountId.ed25519.toBytes());
        if (!native) return `account ${holder} changes, though the token isn't XLM`;
        const delta = entryDelta(
          change,
          (e) => xdr.expectUnionVariant(e.data, "account").account,
          (a) => a.balance,
          (a, balance) => new xdr.AccountEntry({ ...a, balance }),
        );
        if (typeof delta === "string") return `account ${holder}: ${delta}`;
        add(holder, delta);
        continue;
      }
      case "trustline": {
        const holder = StrKey.encodeEd25519PublicKey(key.trustLine.accountId.ed25519.toBytes());
        if (trustlineContract(key.trustLine.asset, expected.passphrase) !== expected.token) {
          return `a trustline of ${holder} for another asset changes`;
        }
        const delta = entryDelta(
          change,
          (e) => xdr.expectUnionVariant(e.data, "trustline").trustLine,
          (t) => t.balance,
          (t, balance) => new xdr.TrustLineEntry({ ...t, balance }),
        );
        if (typeof delta === "string") return `trustline of ${holder}: ${delta}`;
        add(holder, delta);
        continue;
      }
      case "contractData": {
        const problem = contractDataProblem(change, key.contractData, expected, add);
        if (problem) return problem;
        continue;
      }
      default:
        return `a ${key.type} entry changes`;
    }
  }

  for (const holder of deltas.keys()) {
    if (holder !== expected.from && holder !== expected.to) {
      return `the balance of ${holder}, neither from nor payTo, changes`;
    }
  }
  for (const [holder, want] of [
    [expected.from, -expected.amount],
    [expected.to, expected.amount],
  ] as const) {
    if ((deltas.get(holder) ?? 0n) !== want) {
      return `the balance of ${holder} changes by ${deltas.get(holder) ?? 0n}, not ${want}`;
    }
  }
  return undefined;
}

function contractDataProblem(
  change: rpc.Api.LedgerEntryChange,
  key: xdr.LedgerKeyContractData,
  expected: Expected,
  add: (holder: string, delta: bigint) => void,
): string | undefined {
  const contract = Address.fromScAddress(key.contract).toString();
  const k = key.key;
  // The host's nonce entries, under the address that authorized (temporary, created): only the
  // payment's own parties authorize.
  if (k.type === "scvLedgerKeyNonce") {
    if (contract !== expected.from && contract !== expected.receiverAuthorizer) {
      return `a nonce entry of ${contract}, neither from nor the receiver authorizer, is written`;
    }
    return key.durability === xdr.ContractDataDurability.temporary && !change.before
      ? undefined
      : `a nonce entry of ${contract} is written other than created`;
  }
  if (contract !== expected.token) return `contract ${contract} writes its own storage`;
  const name = dataKeyName(k);
  if (name === "Allowance" && key.durability === xdr.ContractDataDurability.temporary) {
    const fields = scValToNative(xdr.expectUnionVariant(k, "scvVec").vec![1]!) as {
      from?: string;
      spender?: string;
    };
    if (fields.from !== expected.from || fields.spender !== expected.proxy) {
      return "an allowance other than (from, proxy) changes";
    }
    // Approved at the maximum and spent by the transfer of the amount.
    const after =
      change.after && xdr.expectUnionVariant(change.after.data, "contractData").contractData.val;
    const amount = after ? (scValToNative(after) as { amount?: bigint }).amount : 0n;
    return amount === expected.allowanceLeft
      ? undefined
      : `the (from, proxy) allowance keeps ${amount} after the call, not ${expected.allowanceLeft}`;
  }
  if (name === "Balance" && key.durability === xdr.ContractDataDurability.persistent) {
    const holder = scValToNative(xdr.expectUnionVariant(k, "scvVec").vec![1]!) as string;
    const read = (e: xdr.LedgerEntry | null) =>
      e
        ? (scValToNative(xdr.expectUnionVariant(e.data, "contractData").contractData.val) as Record<
            string,
            unknown
          >)
        : undefined;
    const before = read(change.before);
    const after = read(change.after);
    if (!after) return `the balance entry of ${holder} is deleted`;
    if (before && (before.authorized !== after.authorized || before.clawback !== after.clawback)) {
      return `the balance entry of ${holder} changes other than its amount`;
    }
    add(holder, (after.amount as bigint) - ((before?.amount as bigint | undefined) ?? 0n));
    return undefined;
  }
  return `token storage other than a balance or the allowance changes (${name ?? k.type})`;
}

/** The symbol naming a SAC data key: `Balance` in `[Balance, addr]`, `Allowance` in `[Allowance, {..}]`. */
function dataKeyName(k: xdr.ScVal): string | undefined {
  if (k.type !== "scvVec") return undefined;
  const items = k.vec ?? [];
  if (items.length !== 2 || items[0]!.type !== "scvSymbol") return undefined;
  return items[0]!.sym.toString();
}

/**
 * The balance difference of one account or trustline entry, which must be updated (never created
 * or deleted) and the same in every field but the balance; a message otherwise.
 */
function entryDelta<T extends { toXDR(format: "base64"): string }>(
  change: rpc.Api.LedgerEntryChange,
  body: (e: xdr.LedgerEntry) => T,
  balance: (t: T) => bigint,
  withBalance: (t: T, balance: bigint) => T,
): bigint | string {
  if (!change.before || !change.after) return "created or deleted";
  const before = body(change.before);
  const after = body(change.after);
  const delta = balance(after) - balance(before);
  return withBalance(after, balance(before)).toXDR("base64") === before.toXDR("base64")
    ? delta
    : "changes other than its balance";
}

function trustlineContract(asset: xdr.TrustLineAsset, passphrase: string): string | undefined {
  switch (asset.type) {
    case "assetTypeCreditAlphanum4":
    case "assetTypeCreditAlphanum12": {
      const a = asset.type === "assetTypeCreditAlphanum4" ? asset.alphaNum4 : asset.alphaNum12;
      const code = a.assetCode.toString().replace(/\0+$/, "");
      const issuer = StrKey.encodeEd25519PublicKey(a.issuer.ed25519.toBytes());
      return new Asset(code, issuer).contractId(passphrase);
    }
    default:
      return undefined;
  }
}

/**
 * The host's auth errors as the spec's codes: a used nonce, and an authorization the host refuses
 * (a `G…` client's signature is `checkUpto`'s first, so this is mostly a `C…` client's
 * `__check_auth`; the error doesn't say whose, so the message doesn't either). With
 * `sellerAtFault` (at `/settle`, a `G…` client, checked just before) the only other entry is the
 * seller's, so every auth error is its `receiver_authorization`, as the spec's table puts it; a
 * client's nonce used since the check is a race this answer can misname. The error string
 * doesn't say which contract raised a contract error, so every other failure is
 * `simulation_failed` with the RPC's first line.
 */
function simulationError(error: string, sellerAtFault: boolean): UptoSimulated {
  const first = error.split("\n")[0] ?? error;
  if (sellerAtFault && /Error\(Auth, /.test(error)) {
    return refuse(
      UPTO_SIMULATION_REASONS.receiverAuthorization,
      error.includes("Error(Auth, ExistingValue)")
        ? "the receiver authorization's nonce is already used on chain"
        : `the host refuses the receiver authorization: ${first}`,
    );
  }
  if (error.includes("Error(Auth, ExistingValue)")) {
    return refuse(UPTO_SIMULATION_REASONS.nonceUsed, "the entry's nonce is already used on chain");
  }
  if (/Error\(Auth, /.test(error)) {
    return refuse(
      UPTO_SIMULATION_REASONS.missingSignature,
      `the host refuses an authorization of the payment: ${first}`,
    );
  }
  return refuse(UPTO_SIMULATION_REASONS.simulationFailed, first);
}

function invocation(
  contract: string,
  functionName: string,
  args: xdr.ScVal[],
): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(contract).toScAddress(),
        functionName,
        args,
      }),
    ),
    subInvocations: [],
  });
}

function refuse(invalidReason: string, invalidMessage: string): UptoSimulated {
  return { ok: false, invalidReason, invalidMessage };
}
