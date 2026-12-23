import { randomBytes } from "node:crypto";
import {
  Account,
  Address,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import type { StellarNetwork } from "@stellar-x402/config";
import { addressCredentials } from "../settlement/verify-upto.js";
import { CHALLENGE_TTL_MS } from "./proof.js";

/**
 * The link verifier per network (`contracts/link-verifier`, task 0015 slice 5 PR 2): immutable,
 * so a fix is a new deployment and a new constant here (decision 3). `LINK_VERIFIER_CONTRACT_ID`
 * overrides it, for tests. A network without one refuses a contract payTo
 * `link_payto_not_supported`, as before PR 2.
 */
export const LINK_VERIFIER: Partial<Record<StellarNetwork, string>> = {
  // WASM ee427e7da16e1382d09fd98633cf4706336941c08c79d5c1cbd02bd1f39a0894, deployed 2026-12-21 by
  // `deploy/scripts/deploy-contract.sh link-verifier`.
  "stellar:testnet": "CCTPOX43ALIV77AGQ2DXKN5BU4YID6HJVAQRCO7O3UPYF3QM6U42U4AQ",
};

/** The verifier's one function: `prove(pay_to, challenge)`. */
export const PROVE = "prove";

/**
 * How many ledgers an entry the facilitator issues stays signable (decision 8): the challenge's
 * five minutes at 1 s a ledger, and a minute's margin. The close time is a network setting since
 * Protocol 23 (CAP-70), 5 s today, so the entry outlives its challenge down to a 1 s ledger: a
 * proof that comes late is refused `link_challenge_expired`, before any simulation, and never as
 * a bad signature. A long expiry costs nothing: the entry authorizes `prove` only, and the
 * used-up challenge row stops a replay (review of #416).
 */
export const AUTH_ENTRY_LEDGERS = Math.ceil(CHALLENGE_TTL_MS / 1_000) + 60;

/** The most of an RPC's error text that reaches a log line (review of #416). */
const DETAIL_MAX = 200;

/** Why a contract payTo's proof links nothing; each is the error code `/links/proof` answers. */
export type CProofRefusal =
  "link_auth_entry_invalid" | "link_signature_invalid" | "link_payto_not_found";

/**
 * The outcome of {@link checkCProof}: linked (`undefined`), a refusal of the proof, or a proof that
 * can't be checked now (503): the verifier isn't on the ledger, the RPC asks for a restore by
 * hand, or the RPC's "success" isn't one a real simulation gives (`rpc_unavailable`). Since Protocol 23 a simulation restores archived entries itself (they are listed in its
 * `archivedSorobanEntries`), so an archived verifier or payTo still proves; a `restorePreamble`
 * is only the RPC's rare fallback. The seller asks for a new challenge once it is fixed: the
 * entry and the challenge expire within minutes.
 */
export type CProofOutcome =
  | undefined
  | { refusal: CProofRefusal; detail?: string }
  | { unavailable: "link_verifier_unavailable"; detail?: string }
  | { unavailable: "rpc_unavailable"; detail: string };

/** The call a contract payTo authorizes: `prove` with the challenge's text as its one argument (decision 7). */
export function proveInvocation(verifier: string, text: string): xdr.SorobanAuthorizedInvocation {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(verifier).toScAddress(),
        functionName: PROVE,
        args: [nativeToScVal(text, { type: "string" })],
      }),
    ),
    subInvocations: [],
  });
}

/**
 * The unsigned entry a contract payTo's wallet signs (decision 1): an address entry of the payTo
 * for {@link proveInvocation}, valid until {@link AUTH_ENTRY_LEDGERS} after `latestLedger`
 * (decision 8). Neither the nonce nor the expiry is stored: the host checks the expiry, and the
 * used-up challenge row stops a replay.
 */
export function cAuthEntry(opts: {
  verifier: string;
  payTo: string;
  text: string;
  latestLedger: number;
  nonce?: bigint;
}): xdr.SorobanAuthorizationEntry {
  const nonce = opts.nonce ?? randomBytes(8).readBigInt64BE();
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(opts.payTo).toScAddress(),
        nonce: xdr.Int64.fromString(nonce.toString()),
        signatureExpirationLedger: opts.latestLedger + AUTH_ENTRY_LEDGERS,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: proveInvocation(opts.verifier, opts.text),
  });
}

export interface CProofDeps {
  verifier: string;
  passphrase: string;
  /** The fee account: the draft's source, which signs nothing, since nothing is sent (decision 2). */
  source: string;
  /** An account's current sequence number; `undefined` when the account doesn't exist. */
  sequence: (address: string) => Promise<string | undefined>;
  /** Whether a contract's instance exists on the ledger. */
  contractExists: (address: string) => Promise<boolean>;
  /** An enforcing simulation (`FallbackRpc.simulateTransaction`). */
  simulate: (
    tx: ReturnType<TransactionBuilder["build"]>,
  ) => Promise<rpc.Api.SimulateTransactionResponse>;
}

/** The entry, decoded from base64 XDR, or `undefined` for anything else. */
function decodeEntry(base64: string): xdr.SorobanAuthorizationEntry | undefined {
  try {
    return xdr.SorobanAuthorizationEntry.fromXDR(base64, "base64");
  } catch {
    return undefined;
  }
}

/**
 * The payTo's address credentials when `entry` is its entry for exactly the call the facilitator
 * issued for `text`, with no sub-invocations; `undefined` otherwise. The credentials may be
 * `Address` or `AddressV2` (CAP-71): the entry is issued as `Address`, and a wallet may upgrade
 * it before it signs, as passkey-kit does (review of #416). Its nonce, expiry and signature are
 * the host's to check.
 */
function issuedCredentials(
  entry: xdr.SorobanAuthorizationEntry,
  verifier: string,
  payTo: string,
  text: string,
): xdr.SorobanAddressCredentials | undefined {
  const credentials = addressCredentials(entry);
  if (!credentials) return undefined;
  // Compared as XDR: `Address.fromScAddress` throws on a type it doesn't know, such as a muxed
  // contract, which would answer 500 (second review of #416).
  if (credentials.address().toXDR("base64") !== new Address(payTo).toScAddress().toXDR("base64"))
    return undefined;
  return entry.rootInvocation().toXDR("base64") === proveInvocation(verifier, text).toXDR("base64")
    ? credentials
    : undefined;
}

/**
 * Whether the simulation wrote the host's nonce entry for `nonce` under `payTo`: created, and
 * temporary. The host writes it only after the payTo's `__check_auth` accepted this entry, so
 * it ties a "success" to this payTo and this entry. Other writes are the wallet's own (a
 * counter, a spend limit) and are not read: nothing is sent, and `prove` moves no funds.
 */
function nonceConsumed(
  changes: rpc.Api.SimulateTransactionSuccessResponse["stateChanges"],
  payTo: string,
  nonce: xdr.Int64,
): boolean {
  return (changes ?? []).some((change) => {
    if (change.before || !change.after) return false;
    if (change.key.switch() !== xdr.LedgerEntryType.contractData()) return false;
    const data = change.key.contractData();
    const key = data.key();
    return (
      data.durability() === xdr.ContractDataDurability.temporary() &&
      key.switch() === xdr.ScValType.scvLedgerKeyNonce() &&
      Address.fromScAddress(data.contract()).toString() === payTo &&
      key.nonceKey().nonce().toString() === nonce.toString()
    );
  });
}

/** The first line of an RPC's error, cut to {@link DETAIL_MAX}: the host's code, without the
 * event log under it, which holds the call's arguments (the challenge, the signature). */
function firstLine(error: string): string {
  return (error.split("\n")[0] ?? "").slice(0, DETAIL_MAX);
}

/**
 * Whether `authEntry` (base64 XDR) is a contract payTo's authorization of the challenge `text`
 * (ADR 0018 decision 4, task 0015 slice 5 PR 2). The entry must be the call the facilitator
 * issued; then `prove(payTo, text)` with that entry is simulated, enforcing, from the fee account,
 * never signed or sent. The host runs the payTo's own `__check_auth` on it, and checks the entry's
 * expiry and nonce: a simulation that fails is not the payTo's proof. A success must be one a
 * real simulation gives: a result, and the entry's nonce written under the payTo. Anything else
 * (an empty or mangled answer, which the SDK reads as a success) links nothing and is the RPC's
 * fault, `rpc_unavailable` (review of #416). This stops a broken endpoint, not one that lies: a
 * contract payTo's link rests on the RPC's answer (threat model, "A link from the RPC's word").
 * An RPC that can't be reached throws, as the account read of a `G…` proof does.
 */
export async function checkCProof(
  proof: { payTo: string; text: string; authEntry: string },
  deps: CProofDeps,
): Promise<CProofOutcome> {
  const entry = decodeEntry(proof.authEntry);
  if (!entry || !StrKey.isValidContract(proof.payTo)) return { refusal: "link_auth_entry_invalid" };
  const credentials = issuedCredentials(entry, deps.verifier, proof.payTo, proof.text);
  if (!credentials) return { refusal: "link_auth_entry_invalid" };
  if (!(await deps.contractExists(proof.payTo))) return { refusal: "link_payto_not_found" };
  // A verifier that isn't there (a testnet reset, a wrong override) would fail every simulation:
  // that is ours to fix, not the seller's signature.
  if (!(await deps.contractExists(deps.verifier)))
    return { unavailable: "link_verifier_unavailable", detail: "the verifier isn't on the ledger" };
  const sequence = await deps.sequence(deps.source);
  // The fee account missing is the deploy's fault, not the proof's: a 500, as `upto`'s draft.
  if (sequence === undefined) throw new Error(`the draft's source ${deps.source} doesn't exist`);
  const draft = new TransactionBuilder(new Account(deps.source, sequence), {
    fee: "100",
    networkPassphrase: deps.passphrase,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: deps.verifier,
        function: PROVE,
        args: [new Address(proof.payTo).toScVal(), nativeToScVal(proof.text, { type: "string" })],
        auth: [entry],
      }),
    )
    .setTimeout(0)
    .build();
  const sim = await deps.simulate(draft);
  if (rpc.Api.isSimulationError(sim))
    return { refusal: "link_signature_invalid", detail: firstLine(sim.error) };
  // The RPC's fallback when an archived entry can't be restored within the simulation.
  if (rpc.Api.isSimulationRestore(sim))
    return { unavailable: "link_verifier_unavailable", detail: "the RPC asks for a restore" };
  if (!rpc.Api.isSimulationSuccess(sim) || sim.result === undefined)
    return { unavailable: "rpc_unavailable", detail: "a simulation success without a result" };
  if (!nonceConsumed(sim.stateChanges, proof.payTo, credentials.nonce()))
    return {
      unavailable: "rpc_unavailable",
      detail: "a simulation success without the entry's nonce",
    };
  return undefined;
}

/** The verifier for `network`: `LINK_VERIFIER_CONTRACT_ID` first, then {@link LINK_VERIFIER}. */
export function linkVerifierFor(network: string, override?: string): string | undefined {
  return override ?? LINK_VERIFIER[network as StellarNetwork];
}
