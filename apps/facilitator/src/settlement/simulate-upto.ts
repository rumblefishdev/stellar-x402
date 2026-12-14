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
import type { AssetKinds } from "../spend/asset-kinds.js";
import { settlementInclusionFee } from "./fees.js";
import type { UptoTerms } from "./verify-upto.js";

/**
 * The spec's §6 for `upto` at `/verify` (task 0015, slice 2): `settle_upto` simulated at the full
 * maximum against the current ledger, straight on the RPC, never signed or sent, no channel account
 * and no lease.
 *
 * - Facilitator-delegated: enforcing, with the client's entry and the receiver authorizer's auth as
 *   a source-account entry, the draft sourced from the receiver authorizer itself. The host checks
 *   the client's signature (a `C…` client's `__check_auth` too) and its nonce, while nothing the
 *   facilitator signed leaves it: without the receiver authorizer's signature on the transaction
 *   the draft can't land (testnet spike, 2026-12-14). ADR 0017's "sign after the claim" holds.
 * - Self-managed: recording, with no auth entries (the RPC refuses recording with any), the draft
 *   sourced from the fee account. The two recorded trees must be the client's signed one and the
 *   receiver authorizer's `settle_upto` call; the signature and the nonce are `checkUpto`'s.
 *
 * Both modes: only SAC tokens (their balance entries are known), and the state changes may be only
 * `from`'s and `to`'s balances by the maximum, the `(from, proxy)` allowance, nonce entries and
 * TTLs. The fee ceiling is checked on the enforcing simulation only: recording overestimates the
 * resource fee (624,875 against 22,895 stroops for one call on testnet), so a self-managed
 * payment's fee is `/settle`'s check, before anything is sent.
 */

export const UPTO_SIMULATION_REASONS = {
  simulationFailed: "invalid_upto_stellar_payload_simulation_failed",
  unexpectedBalanceChange: "invalid_upto_stellar_payload_unexpected_balance_change",
  feeExceedsMaximum: "invalid_upto_stellar_payload_fee_exceeds_maximum",
  nonceUsed: "invalid_upto_stellar_payload_nonce_used",
  missingSignature: "invalid_upto_stellar_payload_missing_payer_signature",
  authMismatch: "invalid_upto_stellar_payload_auth_mismatch",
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
  assets: Pick<AssetKinds, "kind" | "confirmed">;
  /** `UPTO_MAX_FEE_STROOPS`: `upto`'s own ceiling (task 0015, "Stacked rent"). */
  maxFeeStroops: number;
  /** The current inclusion bid, the same as the pool's. */
  inclusionFee: () => Promise<number>;
}

export interface UptoSimulation {
  entry: xdr.SorobanAuthorizationEntry;
  terms: UptoTerms;
  delegated: boolean;
}

export type UptoSimulated =
  | { ok: true; minResourceFee: bigint }
  | { ok: false; invalidReason: string; invalidMessage: string };

/**
 * Simulates the payment at its maximum and judges the result. A failed RPC call throws, so the
 * payment gets no verdict, as for every other read.
 */
export async function simulateUpto(
  deps: UptoSimulateDeps,
  payment: UptoSimulation,
): Promise<UptoSimulated> {
  const { terms, delegated } = payment;
  const kind = await deps.assets.kind(terms.token);
  if (kind !== "sac") {
    if (!deps.assets.confirmed(terms.token)) {
      throw new Error(`the kind of token ${terms.token} couldn't be read`);
    }
    return refuse(
      UPTO_SIMULATION_REASONS.unexpectedBalanceChange,
      "only Stellar Asset Contract tokens are accepted for upto: another token's balance changes can't be checked",
    );
  }

  const source = delegated ? terms.receiverAuthorizer : deps.facilitator;
  const sequence = await deps.sequence(source);
  if (sequence === undefined) throw new Error(`the draft's source ${source} doesn't exist`);
  const args = settleArgs(terms, terms.maxAmount);
  const receiverTree = invocation(deps.proxy, "settle_upto", args);
  const auth = delegated
    ? [
        payment.entry,
        new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
          rootInvocation: receiverTree,
        }),
      ]
    : [];
  const call = new Contract(deps.proxy).call("settle_upto", ...args);
  const draft = new TransactionBuilder(new Account(source, sequence), {
    fee: "100",
    networkPassphrase: deps.passphrase,
  })
    .addOperation(
      Operation.invokeHostFunction({
        func: call.body().invokeHostFunctionOp().hostFunction(),
        auth,
      }),
    )
    .setTimeout(0)
    .build();

  const sim = await deps.simulate(draft, delegated ? "enforce" : "record");
  if (rpc.Api.isSimulationError(sim)) return simulationError(sim.error);
  if (rpc.Api.isSimulationRestore(sim)) {
    return refuse(
      UPTO_SIMULATION_REASONS.simulationFailed,
      "archived ledger entries need a restore before this payment can settle",
    );
  }
  if (!rpc.Api.isSimulationSuccess(sim)) {
    return refuse(UPTO_SIMULATION_REASONS.simulationFailed, "unexpected simulation response");
  }

  if (!delegated) {
    const recorded = (sim.result?.auth ?? []).map((a) => ({
      credentials: a.credentials(),
      tree: a.rootInvocation().toXDR("base64"),
    }));
    const isAddressOf = (c: xdr.SorobanCredentials, who: string) =>
      c.switch() === xdr.SorobanCredentialsType.sorobanCredentialsAddress() &&
      Address.fromScAddress(c.address().address()).toString() === who;
    const client = recorded.filter((r) => isAddressOf(r.credentials, terms.from));
    const receiver = recorded.filter((r) => isAddressOf(r.credentials, terms.receiverAuthorizer));
    if (
      recorded.length !== 2 ||
      client.length !== 1 ||
      receiver.length !== 1 ||
      client[0]!.tree !== payment.entry.rootInvocation().toXDR("base64") ||
      receiver[0]!.tree !== receiverTree.toXDR("base64")
    ) {
      return refuse(
        UPTO_SIMULATION_REASONS.authMismatch,
        "the simulation asks for authorization other than the client's signed tree and the receiver authorizer's call",
      );
    }
  }

  const problem = balanceProblem(sim.stateChanges, {
    token: terms.token,
    from: terms.from,
    to: terms.to,
    amount: terms.maxAmount,
    proxy: deps.proxy,
    passphrase: deps.passphrase,
  });
  if (problem) return refuse(UPTO_SIMULATION_REASONS.unexpectedBalanceChange, problem);

  const minResourceFee = BigInt(sim.minResourceFee);
  if (delegated) {
    const total = minResourceFee + BigInt(settlementInclusionFee(await deps.inclusionFee()));
    if (total > BigInt(deps.maxFeeStroops)) {
      return refuse(
        UPTO_SIMULATION_REASONS.feeExceedsMaximum,
        `fee ${total} stroops is above the upto limit of ${deps.maxFeeStroops}`,
      );
    }
  }
  return { ok: true, minResourceFee };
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
  amount: bigint;
  proxy: string;
  passphrase: string;
}

/**
 * Why the simulated writes are more than the spec allows, or `undefined` when they are exactly:
 * `from`'s and `to`'s SAC balances by `-amount` and `+amount` (an account entry for XLM, a
 * trustline for an issued asset's `G…` holder, a `Balance` entry for a `C…` holder), the
 * `(from, proxy)` allowance, the host's nonce entries and TTL entries. Every other field of a
 * balance entry must stay the same.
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
    switch (key.switch()) {
      case xdr.LedgerEntryType.ttl():
        continue;
      case xdr.LedgerEntryType.account(): {
        const holder = StrKey.encodeEd25519PublicKey(key.account().accountId().ed25519());
        if (!native) return `account ${holder} changes, though the token isn't XLM`;
        const delta = entryDelta(
          change,
          (e) => e.data().account(),
          (a) => a.balance(),
          (a, b) => a.balance(b),
        );
        if (typeof delta === "string") return `account ${holder}: ${delta}`;
        add(holder, delta);
        continue;
      }
      case xdr.LedgerEntryType.trustline(): {
        const holder = StrKey.encodeEd25519PublicKey(key.trustLine().accountId().ed25519());
        if (trustlineContract(key.trustLine().asset(), expected.passphrase) !== expected.token) {
          return `a trustline of ${holder} for another asset changes`;
        }
        const delta = entryDelta(
          change,
          (e) => e.data().trustLine(),
          (t) => t.balance(),
          (t, b) => t.balance(b),
        );
        if (typeof delta === "string") return `trustline of ${holder}: ${delta}`;
        add(holder, delta);
        continue;
      }
      case xdr.LedgerEntryType.contractData(): {
        const problem = contractDataProblem(change, key.contractData(), expected, add);
        if (problem) return problem;
        continue;
      }
      default:
        return `a ${key.switch().name} entry changes`;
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
    if (deltas.get(holder) !== want) {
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
  const contract = Address.fromScAddress(key.contract()).toString();
  const k = key.key();
  // The host's nonce entries, under the address that authorized (temporary, created).
  if (k.switch() === xdr.ScValType.scvLedgerKeyNonce()) {
    return key.durability() === xdr.ContractDataDurability.temporary() && !change.before
      ? undefined
      : `a nonce entry of ${contract} is written other than created`;
  }
  if (contract !== expected.token) return `contract ${contract} writes its own storage`;
  const name = dataKeyName(k);
  if (name === "Allowance" && key.durability() === xdr.ContractDataDurability.temporary()) {
    const fields = scValToNative(k.vec()![1]!) as { from?: string; spender?: string };
    if (fields.from !== expected.from || fields.spender !== expected.proxy) {
      return "an allowance other than (from, proxy) changes";
    }
    // Approved at the maximum and spent by the transfer of the maximum.
    const after = change.after?.data().contractData().val();
    const amount = after ? (scValToNative(after) as { amount?: bigint }).amount : 0n;
    return amount === 0n ? undefined : `the (from, proxy) allowance keeps ${amount} after the call`;
  }
  if (name === "Balance" && key.durability() === xdr.ContractDataDurability.persistent()) {
    const holder = scValToNative(k.vec()![1]!) as string;
    const read = (e: xdr.LedgerEntry | null) =>
      e ? (scValToNative(e.data().contractData().val()) as Record<string, unknown>) : undefined;
    const before = read(change.before);
    const after = read(change.after);
    if (!after) return `the balance entry of ${holder} is deleted`;
    if (before && (before.authorized !== after.authorized || before.clawback !== after.clawback)) {
      return `the balance entry of ${holder} changes other than its amount`;
    }
    add(holder, (after.amount as bigint) - ((before?.amount as bigint | undefined) ?? 0n));
    return undefined;
  }
  return `token storage other than a balance or the allowance changes (${name ?? k.switch().name})`;
}

/** The symbol naming a SAC data key: `Balance` in `[Balance, addr]`, `Allowance` in `[Allowance, {..}]`. */
function dataKeyName(k: xdr.ScVal): string | undefined {
  if (k.switch() !== xdr.ScValType.scvVec()) return undefined;
  const items = k.vec() ?? [];
  if (items.length !== 2 || items[0]!.switch() !== xdr.ScValType.scvSymbol()) return undefined;
  return items[0]!.sym().toString();
}

/**
 * The balance difference of one account or trustline entry, which must be updated (never created
 * or deleted) and the same in every field but the balance; a message otherwise.
 */
function entryDelta<T extends { toXDR(format: "base64"): string }>(
  change: rpc.Api.LedgerEntryChange,
  body: (e: xdr.LedgerEntry) => T,
  balance: (t: T) => xdr.Int64,
  setBalance: (t: T, b: xdr.Int64) => void,
): bigint | string {
  if (!change.before || !change.after) return "created or deleted";
  const before = body(change.before);
  const after = body(xdr.LedgerEntry.fromXDR(change.after.toXDR()));
  const delta = BigInt(balance(after).toString()) - BigInt(balance(before).toString());
  setBalance(after, balance(before));
  return after.toXDR("base64") === before.toXDR("base64")
    ? delta
    : "changes other than its balance";
}

function trustlineContract(asset: xdr.TrustLineAsset, passphrase: string): string | undefined {
  switch (asset.switch()) {
    case xdr.AssetType.assetTypeCreditAlphanum4():
    case xdr.AssetType.assetTypeCreditAlphanum12(): {
      const a =
        asset.switch() === xdr.AssetType.assetTypeCreditAlphanum4()
          ? asset.alphaNum4()
          : asset.alphaNum12();
      const code = a.assetCode().toString().replace(/\0+$/, "");
      const issuer = StrKey.encodeEd25519PublicKey(a.issuer().ed25519());
      return new Asset(code, issuer).contractId(passphrase);
    }
    default:
      return undefined;
  }
}

/**
 * The host's auth errors as the spec's codes: a used nonce, and a signature the host refuses (a
 * `G…` client's is `checkUpto`'s first, so this is mostly a `C…` client's `__check_auth`). The
 * error string doesn't say which contract raised a contract error, so every other failure is
 * `simulation_failed` with the RPC's first line.
 */
function simulationError(error: string): UptoSimulated {
  const first = error.split("\n")[0] ?? error;
  if (error.includes("Error(Auth, ExistingValue)")) {
    return refuse(UPTO_SIMULATION_REASONS.nonceUsed, "the entry's nonce is already used on chain");
  }
  if (/Error\(Auth, /.test(error)) {
    return refuse(
      UPTO_SIMULATION_REASONS.missingSignature,
      `the host refuses the client's authorization: ${first}`,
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
