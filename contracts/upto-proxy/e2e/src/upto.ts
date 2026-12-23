// The `upto` signing model, split by role as the x402 facilitator will use it:
// - the client simulates `settle_upto` with a placeholder amount and signs only its auth entry;
// - the facilitator checks that entry against the payment terms, swaps in the actual amount and
//   submits through the channel pool (delegated-bump shape, ADR 0003), authorizing the actual
//   amount with its own address-credential entry.
import { randomBytes } from "node:crypto";
import {
  Address,
  Contract,
  type Keypair,
  TransactionBuilder,
  authorizeEntry,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import type { ContractCall } from "@stellar-x402/signer-pool";
import { PASSPHRASE, server } from "./chain.js";

/** Everything the client signs, plus the allowance expiry bound by its `approve`. */
export interface UptoTerms {
  proxy: string;
  token: string;
  from: string;
  to: string;
  receiverAuthorizer: string;
  maxAmount: bigint;
  nonce: Buffer;
  validAfter: bigint;
  deadline: bigint;
  allowanceExpirationLedger: number;
}

const addr = (a: string) => Address.fromString(a).toScVal();
const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
const u64 = (v: bigint) => nativeToScVal(v, { type: "u64" });
const u32 = (v: number) => nativeToScVal(v, { type: "u32" });

export function newTerms(
  base: Omit<UptoTerms, "nonce" | "validAfter" | "deadline">,
  overrides: Partial<UptoTerms> = {},
): UptoTerms {
  const now = BigInt(Math.floor(Date.now() / 1000));
  return {
    ...base,
    nonce: randomBytes(32),
    validAfter: now - 60n,
    deadline: now + 900n,
    ...overrides,
  };
}

/** The full `settle_upto` argument list (spec §2). */
export function settleArgs(t: UptoTerms, actual: bigint): xdr.ScVal[] {
  return [
    addr(t.token),
    addr(t.from),
    addr(t.to),
    addr(t.receiverAuthorizer),
    i128(t.maxAmount),
    i128(actual),
    xdr.ScVal.scvBytes(t.nonce),
    u64(t.validAfter),
    u64(t.deadline),
    u32(t.allowanceExpirationLedger),
  ];
}

export const contractFn = (
  contract: string,
  fn: string,
  args: xdr.ScVal[],
  subInvocations: xdr.SorobanAuthorizedInvocation[] = [],
) =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(contract).toScAddress(),
        functionName: fn,
        args,
      }),
    ),
    subInvocations,
  });

/**
 * The auth tree the client must sign (spec §3.1). The root covers every argument except `from`
 * (the signer), `actual_amount` (unsigned) and `allowance_expiration_ledger`, which is bound
 * through the `approve` sub-invocation.
 */
export function expectedClientInvocation(t: UptoTerms): xdr.SorobanAuthorizedInvocation {
  return contractFn(
    t.proxy,
    "settle_upto",
    [
      addr(t.token),
      addr(t.to),
      addr(t.receiverAuthorizer),
      i128(t.maxAmount),
      xdr.ScVal.scvBytes(t.nonce),
      u64(t.validAfter),
      u64(t.deadline),
    ],
    [
      contractFn(t.token, "approve", [
        addr(t.from),
        addr(t.proxy),
        i128(t.maxAmount),
        u32(t.allowanceExpirationLedger),
      ]),
    ],
  );
}

const entryAddress = (entry: xdr.SorobanAuthorizationEntry): string | undefined => {
  const creds = entry.credentials;
  switch (creds.type) {
    case "sorobanCredentialsAddress":
      return Address.fromScAddress(creds.address.address).toString();
    case "sorobanCredentialsAddressV2":
      return Address.fromScAddress(creds.addressV2.address).toString();
    default:
      return undefined;
  }
};

/**
 * Client side: simulate the call with the ceiling as a placeholder amount (recording mode), take
 * the auth entry for `from` and sign it. The client never builds, signs or pays for a
 * transaction.
 */
export async function clientSign(
  t: UptoTerms,
  client: Keypair,
): Promise<xdr.SorobanAuthorizationEntry> {
  // The receiver authorizer is the simulation source, as this suite's call has it as caller: with
  // the client as source, its auth would be recorded as source-account credentials, not a signable
  // address entry.
  const draft = new TransactionBuilder(await server.getAccount(t.receiverAuthorizer), {
    fee: "100",
    networkPassphrase: PASSPHRASE,
  })
    .addOperation(new Contract(t.proxy).call("settle_upto", ...settleArgs(t, t.maxAmount)))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(draft);
  if (!rpc.Api.isSimulationSuccess(sim) || !sim.result) {
    throw new Error(`client simulation failed: ${"error" in sim ? sim.error : "no result"}`);
  }
  const entry = sim.result.auth.find((e) => entryAddress(e) === t.from);
  if (!entry) throw new Error("simulation returned no auth entry for the client");
  return signSimulatedEntry(entry, t, client);
}

/**
 * Client side: signs a simulated entry only if it is exactly the tree the terms call for. The
 * simulation comes from an RPC (or a facilitator) the client doesn't control; signing its output
 * blindly would sign whatever call it returned, a plain `token.transfer` included. The signature
 * expires with the allowance (spec §3.1: `signatureExpirationLedger == allowance_expiration_ledger`).
 */
export async function signSimulatedEntry(
  entry: xdr.SorobanAuthorizationEntry,
  t: UptoTerms,
  client: Keypair,
): Promise<xdr.SorobanAuthorizationEntry> {
  if (entryAddress(entry) !== t.from) throw new Error("simulated entry is not for the payer");
  if (entry.rootInvocation.toXDR("base64") !== expectedClientInvocation(t).toXDR("base64")) {
    throw new Error("simulated auth tree does not match the payment terms; not signing");
  }
  return authorizeEntry(entry, client, t.allowanceExpirationLedger, PASSPHRASE);
}

/** An unsigned address-credential entry for `from` with `invocation` as its root. */
export const unsignedEntry = (from: string, invocation: xdr.SorobanAuthorizedInvocation) =>
  new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(from).toScAddress(),
        nonce: xdr.Int64.fromString(randomBytes(8).readBigInt64BE().toString()),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: invocation,
  });

/**
 * Client side, without simulation: builds the entry from the terms and signs it. Recording-mode
 * simulation runs the whole call, so it can't produce an entry for terms the contract refuses
 * (too early, expired, a used nonce); the rejection scenarios sign this way.
 */
export function clientSignDirect(
  t: UptoTerms,
  client: Keypair,
): Promise<xdr.SorobanAuthorizationEntry> {
  const entry = unsignedEntry(t.from, expectedClientInvocation(t));
  return authorizeEntry(entry, client, t.allowanceExpirationLedger, PASSPHRASE);
}

/**
 * Facilitator side: refuse an entry that isn't exactly the tree the terms call for, whose
 * signature doesn't expire with the allowance, or whose allowance outlives the payment window.
 * The facilitator pays rent on the allowance until `allowance_expiration_ledger`,
 * so a payer-chosen far expiry would make it pay for months (threat model, "Fee inflation by
 * rent"). The signature check also bounds the rent on the host's own nonce for the client's
 * entry, which lives until `signatureExpirationLedger` and which the contract never sees.
 * `maxLedgers` is the window in ledgers: `ceil(maxTimeoutSeconds / 5)` plus a margin. `minLedger`
 * is the deadline's ledger less a margin: an allowance that ends sooner would pass verify and then
 * fail the settlement with `Expired` after the seller has served.
 */
export function checkClientAuth(
  entry: xdr.SorobanAuthorizationEntry,
  t: UptoTerms,
  window?: { latestLedger: number; maxLedgers: number; minLedger: number },
): void {
  if (entryAddress(entry) !== t.from) throw new Error("auth entry is not from the payer");
  const signed = entry.rootInvocation.toXDR("base64");
  if (signed !== expectedClientInvocation(t).toXDR("base64")) {
    throw new Error("client auth tree does not match the payment terms");
  }
  const creds = entry.credentials;
  const address =
    creds.type === "sorobanCredentialsAddressV2"
      ? creds.addressV2
      : xdr.expectUnionVariant(creds, "sorobanCredentialsAddress").address;
  if (address.signatureExpirationLedger !== t.allowanceExpirationLedger) {
    throw new Error("signature expiry differs from allowance_expiration_ledger");
  }
  if (window && t.allowanceExpirationLedger > window.latestLedger + window.maxLedgers) {
    throw new Error(
      `allowance_expiration_ledger ${t.allowanceExpirationLedger} is more than ` +
        `${window.maxLedgers} ledgers past ${window.latestLedger}`,
    );
  }
  if (window && t.allowanceExpirationLedger < window.minLedger) {
    throw new Error(
      `allowance_expiration_ledger ${t.allowanceExpirationLedger} ends before the deadline ` +
        `(ledger ${window.minLedger} or later)`,
    );
  }
}

/**
 * Facilitator side: the call it submits, with `actual` swapped in. `authorizer` signs its own
 * address-credential entry for the full call, `actual` included, as a resource server does in
 * self-managed mode. The pool refuses source-account entries, which would authorize as the
 * channel. The entry expires with the client's allowance. `argsTerms` lets a test tamper with the
 * submitted arguments while keeping the client's signed entry.
 */
export async function settleCall(
  clientAuth: xdr.SorobanAuthorizationEntry,
  t: UptoTerms,
  actual: bigint,
  authorizer: Keypair,
  argsTerms: UptoTerms = t,
): Promise<ContractCall> {
  const args = settleArgs(argsTerms, actual);
  const authorizerAuth = await authorizeEntry(
    unsignedEntry(authorizer.publicKey(), contractFn(argsTerms.proxy, "settle_upto", args)),
    authorizer,
    t.allowanceExpirationLedger,
    PASSPHRASE,
  );
  return {
    func: xdr.HostFunction.hostFunctionTypeInvokeContract(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(argsTerms.proxy).toScAddress(),
        functionName: "settle_upto",
        args,
      }),
    ),
    auth: [clientAuth, authorizerAuth],
  };
}
