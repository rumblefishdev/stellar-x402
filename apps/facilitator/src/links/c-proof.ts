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
import { CHALLENGE_TTL_MS } from "./proof.js";

/**
 * The link verifier per network (`contracts/link-verifier`, task 0015 slice 5 PR 2): immutable,
 * so a fix is a new deployment and a new constant here (decision 3). `LINK_VERIFIER_CONTRACT`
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
 * five minutes at 5 s a ledger, and a minute's margin for a ledger close-time that drifts.
 */
export const AUTH_ENTRY_LEDGERS = Math.ceil(CHALLENGE_TTL_MS / 5_000) + 12;

/** Why a contract payTo's proof links nothing; each is the error code `/links/proof` answers. */
export type CProofRefusal =
  | "link_auth_entry_invalid"
  | "link_signature_invalid"
  | "link_payto_not_found"
  | "link_payto_archived";

/**
 * The outcome of {@link checkCProof}: linked (`undefined`), a refusal of the proof, or the verifier
 * itself archived (503: the operator restores it, and the same proof links after).
 */
export type CProofOutcome =
  | undefined
  | { refusal: CProofRefusal; detail?: string }
  | { unavailable: "link_verifier_unavailable"; detail?: string };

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
 * Whether `entry` is the payTo's address entry for exactly the call the facilitator issued for
 * `text`, with no sub-invocations. Its nonce, expiry and signature are the host's to check.
 */
function isIssuedCall(
  entry: xdr.SorobanAuthorizationEntry,
  verifier: string,
  payTo: string,
  text: string,
): boolean {
  const credentials = entry.credentials();
  if (credentials.switch() !== xdr.SorobanCredentialsType.sorobanCredentialsAddress()) return false;
  if (Address.fromScAddress(credentials.address().address()).toString() !== payTo) return false;
  return entry.rootInvocation().toXDR("base64") === proveInvocation(verifier, text).toXDR("base64");
}

/** Whether `key` is the verifier's contract instance. */
function isVerifierInstance(key: xdr.LedgerKey, verifier: string): boolean {
  if (key.switch() !== xdr.LedgerEntryType.contractData()) return false;
  const data = key.contractData();
  return (
    Address.fromScAddress(data.contract()).toString() === verifier &&
    data.key().switch() === xdr.ScValType.scvLedgerKeyContractInstance()
  );
}

/**
 * Whether `authEntry` (base64 XDR) is a contract payTo's authorization of the challenge `text`
 * (ADR 0018 decision 4, task 0015 slice 5 PR 2). The entry must be the call the facilitator
 * issued; then `prove(payTo, text)` with that entry is simulated, enforcing, from the fee account,
 * never signed or sent. The host runs the payTo's own `__check_auth` on it, and checks the entry's
 * expiry and nonce: a simulation that fails is not the payTo's proof. An RPC that can't be reached
 * throws, as the account read of a `G…` proof does.
 */
export async function checkCProof(
  proof: { payTo: string; text: string; authEntry: string },
  deps: CProofDeps,
): Promise<CProofOutcome> {
  const entry = decodeEntry(proof.authEntry);
  if (!entry || !StrKey.isValidContract(proof.payTo)) return { refusal: "link_auth_entry_invalid" };
  if (!isIssuedCall(entry, deps.verifier, proof.payTo, proof.text))
    return { refusal: "link_auth_entry_invalid" };
  if (!(await deps.contractExists(proof.payTo))) return { refusal: "link_payto_not_found" };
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
    return { refusal: "link_signature_invalid", detail: sim.error };
  if (rpc.Api.isSimulationRestore(sim)) {
    // The verifier's instance archived is ours to restore (decision 6); anything else archived is
    // the payTo's contract or its code, which its owner restores.
    const keys = sim.restorePreamble.transactionData.build().resources().footprint().readWrite();
    return keys.some((key) => isVerifierInstance(key, deps.verifier))
      ? { unavailable: "link_verifier_unavailable", detail: "the verifier's instance is archived" }
      : { refusal: "link_payto_archived", detail: "the payTo's contract or code is archived" };
  }
  if (!rpc.Api.isSimulationSuccess(sim))
    return { refusal: "link_signature_invalid", detail: "unexpected simulation response" };
  return undefined;
}

/** The verifier for `network`: `LINK_VERIFIER_CONTRACT` first, then {@link LINK_VERIFIER}. */
export function linkVerifierFor(network: string, override?: string): string | undefined {
  return override ?? LINK_VERIFIER[network as StellarNetwork];
}
