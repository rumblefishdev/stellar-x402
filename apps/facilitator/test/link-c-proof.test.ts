import { RpcUnavailableError } from "@stellar-x402/signer-pool";
import {
  Address,
  Keypair,
  SorobanDataBuilder,
  StrKey,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  AUTH_ENTRY_LEDGERS,
  cAuthEntry,
  checkCProof,
  linkVerifierFor,
  proveInvocation,
  type CProofDeps,
} from "../src/links/c-proof.js";
import { instanceKey } from "../src/links/verifier-ttl.js";

const VERIFIER = StrKey.encodeContract(Buffer.alloc(32, 1));
const PAY_TO = StrKey.encodeContract(Buffer.alloc(32, 2));
const OTHER = StrKey.encodeContract(Buffer.alloc(32, 3));
const FEE_ACCOUNT = Keypair.random().publicKey();
const TEXT =
  "x402-facilitator.sorobanscan.com asks you to link a payTo to an API key owner.\nNonce: 00";

/** The nonce of the entries {@link signed} makes. */
const NONCE = 5n;

/** The host's nonce entry for `nonce` under `address`, as a simulation's state change. */
const nonceChange = (
  address = PAY_TO,
  nonce = NONCE,
  over: Partial<rpc.Api.LedgerEntryChange> & {
    durability?: xdr.ContractDataDurability;
  } = {},
): rpc.Api.LedgerEntryChange => ({
  type: 1,
  key: xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(address).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyNonce(
        new xdr.ScNonceKey({ nonce: xdr.Int64.fromString(nonce.toString()) }),
      ),
      durability: over.durability ?? xdr.ContractDataDurability.temporary,
    }),
  ),
  before: over.before ?? null,
  after: over.after === undefined ? ({} as xdr.LedgerEntry) : over.after,
});

/** A wallet's own write during `__check_auth`: a counter under a persistent key. */
const walletWrite = (): rpc.Api.LedgerEntryChange => ({
  type: 2,
  key: xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(PAY_TO).toScAddress(),
      key: xdr.ScVal.scvSymbol("uses"),
      durability: xdr.ContractDataDurability.persistent,
    }),
  ),
  before: {} as xdr.LedgerEntry,
  after: {} as xdr.LedgerEntry,
});

/** What a real simulation of a signed proof answers (testnet, 2026-12-22): a result, and the
 * entry's nonce created under the payTo. */
const success = (
  stateChanges: rpc.Api.LedgerEntryChange[] = [nonceChange()],
): rpc.Api.SimulateTransactionSuccessResponse => ({
  id: "1",
  latestLedger: 100,
  events: [],
  _parsed: true,
  transactionData: new SorobanDataBuilder(),
  minResourceFee: "100",
  result: { auth: [], retval: xdr.ScVal.scvVoid() },
  stateChanges,
});

const restore = (key: xdr.LedgerKey): rpc.Api.SimulateTransactionRestoreResponse => ({
  ...success(),
  result: { auth: [], retval: xdr.ScVal.scvVoid() },
  restorePreamble: {
    minResourceFee: "1",
    transactionData: new SorobanDataBuilder().setReadWrite([key]),
  },
});

function deps(over: Partial<CProofDeps> = {}): CProofDeps & { simulate: ReturnType<typeof vi.fn> } {
  return {
    verifier: VERIFIER,
    passphrase: "Test SDF Network ; September 2015",
    source: FEE_ACCOUNT,
    sequence: vi.fn(async () => "7"),
    contractExists: vi.fn(async () => true),
    simulate: vi.fn(async () => success()),
    ...over,
  } as CProofDeps & { simulate: ReturnType<typeof vi.fn> };
}

const issued = (over: Partial<Parameters<typeof cAuthEntry>[0]> = {}) =>
  cAuthEntry({
    verifier: VERIFIER,
    payTo: PAY_TO,
    text: TEXT,
    latestLedger: 100,
    nonce: NONCE,
    ...over,
  });

/** The address credentials of an entry as `cAuthEntry` issues it. */
const credentialsOf = (entry: xdr.SorobanAuthorizationEntry) =>
  xdr.expectUnionVariant(entry.credentials, "sorobanCredentialsAddress").address;
/** The contract call an entry authorizes. */
const callOf = (entry: xdr.SorobanAuthorizationEntry) =>
  xdr.expectUnionVariant(entry.rootInvocation.function, "sorobanAuthorizedFunctionTypeContractFn")
    .contractFn;

/** The entry issued for `PAY_TO` and `TEXT`, signed as a wallet returns it (any bytes). */
const signed = (entry = issued()) => {
  Object.assign(credentialsOf(entry), { signature: xdr.ScVal.scvBytes(Buffer.alloc(64, 9)) });
  return entry.toXDR("base64");
};

/** The same entry as a wallet that upgrades it to `AddressV2` credentials returns it (CAP-71). */
const signedV2 = (entry = issued()) => {
  const credentials = credentialsOf(entry);
  Object.assign(credentials, { signature: xdr.ScVal.scvBytes(Buffer.alloc(64, 9)) });
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(credentials),
    rootInvocation: entry.rootInvocation,
  }).toXDR("base64");
};

const check = (authEntry: string, d = deps()) =>
  checkCProof({ payTo: PAY_TO, text: TEXT, authEntry }, d);

describe("the entry a contract payTo signs (slice 5 PR 2, decisions 1, 7 and 8)", () => {
  it("is the payTo's address entry for prove(challenge), valid for the challenge's five minutes at a 1 s ledger and a margin", () => {
    const entry = cAuthEntry({
      verifier: VERIFIER,
      payTo: PAY_TO,
      text: TEXT,
      latestLedger: 1000,
      nonce: 5n,
    });
    const credentials = credentialsOf(entry);
    expect(Address.fromScAddress(credentials.address).toString()).toBe(PAY_TO);
    expect(credentials.nonce.toString()).toBe("5");
    expect(credentials.signatureExpirationLedger).toBe(1000 + AUTH_ENTRY_LEDGERS);
    // 300 ledgers for five minutes at 1 s each, and 60 more: at today's 5 s the entry outlives
    // its challenge six times over, so a late proof is `link_challenge_expired`, not a bad signature.
    expect(AUTH_ENTRY_LEDGERS).toBe(360);
    expect(credentials.signature.type).toBe("scvVoid");
    const call = callOf(entry);
    expect(Address.fromScAddress(call.contractAddress).toString()).toBe(VERIFIER);
    expect(call.functionName.toString()).toBe("prove");
    expect(call.args.map((arg) => scValToNative(arg))).toEqual([TEXT]);
    expect(call.args[0]!.type).toBe("scvString");
    expect(entry.rootInvocation.subInvocations).toEqual([]);
  });

  it("gets a new random nonce each time", () => {
    const nonce = () =>
      credentialsOf(
        cAuthEntry({ verifier: VERIFIER, payTo: PAY_TO, text: TEXT, latestLedger: 1 }),
      ).nonce.toString();
    expect(nonce()).not.toBe(nonce());
  });
});

describe("checking a contract payTo's proof (slice 5 PR 2)", () => {
  it("simulates prove(payTo, text) from the fee account with the signed entry, and links on success", async () => {
    const d = deps();
    const authEntry = signed();
    expect(await check(authEntry, d)).toBeUndefined();
    expect(d.simulate).toHaveBeenCalledOnce();
    const draft = d.simulate.mock.calls[0]![0] as Transaction;
    expect(draft.source).toBe(FEE_ACCOUNT);
    expect(draft.operations).toHaveLength(1);
    const op = draft.operations[0] as {
      func: xdr.HostFunction;
      auth: xdr.SorobanAuthorizationEntry[];
    };
    const call = xdr.expectUnionVariant(op.func, "hostFunctionTypeInvokeContract").invokeContract;
    expect(Address.fromScAddress(call.contractAddress).toString()).toBe(VERIFIER);
    expect(call.functionName.toString()).toBe("prove");
    expect(call.args.map((arg) => scValToNative(arg))).toEqual([PAY_TO, TEXT]);
    expect(op.auth.map((entry) => entry.toXDR("base64"))).toEqual([authEntry]);
  });

  it.each<[string, () => string]>([
    ["not XDR", () => "not an entry"],
    [
      "another payTo's entry",
      () => signed(cAuthEntry({ verifier: VERIFIER, payTo: OTHER, text: TEXT, latestLedger: 100 })),
    ],
    [
      "an entry for another text",
      () =>
        signed(
          cAuthEntry({ verifier: VERIFIER, payTo: PAY_TO, text: `${TEXT}!`, latestLedger: 100 }),
        ),
    ],
    [
      "an entry for another verifier",
      () => signed(cAuthEntry({ verifier: OTHER, payTo: PAY_TO, text: TEXT, latestLedger: 100 })),
    ],
    [
      "an entry that also names the payTo",
      () => {
        const entry = cAuthEntry({
          verifier: VERIFIER,
          payTo: PAY_TO,
          text: TEXT,
          latestLedger: 100,
        });
        Object.assign(callOf(entry), {
          args: [new Address(PAY_TO).toScVal(), nativeToScVal(TEXT, { type: "string" })],
        });
        return signed(entry);
      },
    ],
    [
      "an entry with a sub-invocation",
      () => {
        const entry = cAuthEntry({
          verifier: VERIFIER,
          payTo: PAY_TO,
          text: TEXT,
          latestLedger: 100,
        });
        Object.assign(entry.rootInvocation, {
          subInvocations: [proveInvocation(VERIFIER, TEXT)],
        });
        return signed(entry);
      },
    ],
    [
      // The SDK decodes this address type, but `Address.fromScAddress` throws on it.
      "an entry of the payTo as a muxed contract",
      () => {
        const entry = issued();
        Object.assign(credentialsOf(entry), {
          address: xdr.ScAddress.fromXDR(
            Buffer.concat([
              Buffer.from([0, 0, 0, 5]), // SC_ADDRESS_TYPE_MUXED_CONTRACT
              Buffer.alloc(8, 1), // its id
              new Address(PAY_TO).toBuffer(),
            ]),
          ),
        });
        return signed(entry);
      },
    ],
    ["an AddressV2 entry of another payTo", () => signedV2(issued({ payTo: OTHER }))],
    ["an AddressV2 entry for another text", () => signedV2(issued({ text: `${TEXT}!` }))],
    [
      "a source-account entry",
      () =>
        new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
          rootInvocation: proveInvocation(VERIFIER, TEXT),
        }).toXDR("base64"),
    ],
  ])("refuses %s as link_auth_entry_invalid, before any RPC call", async (_name, authEntry) => {
    const d = deps();
    expect(await check(authEntry(), d)).toEqual({ refusal: "link_auth_entry_invalid" });
    expect(d.contractExists).not.toHaveBeenCalled();
    expect(d.simulate).not.toHaveBeenCalled();
  });

  it("refuses a payTo whose contract doesn't exist, without simulating", async () => {
    const d = deps({ contractExists: vi.fn(async () => false) });
    expect(await check(signed(), d)).toEqual({ refusal: "link_payto_not_found" });
    expect(d.simulate).not.toHaveBeenCalled();
  });

  it("throws when the fee account doesn't exist: the deploy's fault, not the proof's", async () => {
    await expect(check(signed(), deps({ sequence: vi.fn(async () => undefined) }))).rejects.toThrow(
      `the draft's source ${FEE_ACCOUNT} doesn't exist`,
    );
  });

  const failing = (error: string) =>
    deps({
      simulate: vi.fn(async () => ({
        id: "1",
        latestLedger: 100,
        events: [],
        _parsed: true,
        error,
      })),
    });

  it("refuses a simulation that fails, the payTo's __check_auth included, as link_signature_invalid", async () => {
    expect(await check(signed(), failing("HostError: Error(Auth, InvalidAction)"))).toEqual({
      refusal: "link_signature_invalid",
      detail: "HostError: Error(Auth, InvalidAction)",
    });
  });

  it("keeps only the first line of the RPC's error: the event log under it holds the challenge and the signature", async () => {
    const error = [
      "HostError: Error(Auth, InvalidAction)",
      "",
      "Event log (newest first):",
      `   0: [Diagnostic Event] topics:[fn_call, prove], data:["${TEXT}"]`,
      "   1: [Diagnostic Event] topics:[fn_call, __check_auth], data:[c2lnbmF0dXJl]",
    ].join("\n");
    const outcome = await check(signed(), failing(error));
    expect(outcome).toEqual({
      refusal: "link_signature_invalid",
      detail: "HostError: Error(Auth, InvalidAction)",
    });
    expect(JSON.stringify(outcome)).not.toContain("asks you to link");
  });

  it("cuts a long first line, which a hostile wallet could otherwise size", async () => {
    const outcome = await check(signed(), failing(`HostError: ${"x".repeat(5_000)}\nmore`));
    expect(outcome).toEqual({
      refusal: "link_signature_invalid",
      detail: `HostError: ${"x".repeat(189)}`,
    });
  });

  // The SDK reads every answer whose `error` isn't a string as a success (parsers.js,
  // `parseRawSimulation`), so a broken endpoint's `{}` would link an unsigned entry (review of #416).
  it.each<[string, () => rpc.Api.SimulateTransactionResponse, string]>([
    [
      "an empty answer, as the SDK parses it",
      () => rpc.parseRawSimulation({} as never),
      "a simulation success without a result",
    ],
    [
      "an answer with only a ledger, as the SDK parses it",
      () => rpc.parseRawSimulation({ latestLedger: 1 } as never),
      "a simulation success without a result",
    ],
    [
      "an error that isn't a string, as the SDK parses it",
      () => rpc.parseRawSimulation({ error: { code: -1 } } as never),
      "a simulation success without a result",
    ],
    [
      "a success without a result",
      () => ({ ...success(), result: undefined }) as never,
      "a simulation success without a result",
    ],
    [
      "a success that wrote nothing",
      () => success([]),
      "a simulation success without the entry's nonce",
    ],
    [
      "a success with no state changes at all",
      () => ({ ...success(), stateChanges: undefined }) as never,
      "a simulation success without the entry's nonce",
    ],
    [
      "a success that wrote another address's nonce",
      () => success([nonceChange(OTHER)]),
      "a simulation success without the entry's nonce",
    ],
    [
      "a success that wrote another nonce of the payTo",
      () => success([nonceChange(PAY_TO, NONCE + 1n)]),
      "a simulation success without the entry's nonce",
    ],
    [
      "a success whose nonce entry was there before",
      () => success([nonceChange(PAY_TO, NONCE, { before: {} as xdr.LedgerEntry })]),
      "a simulation success without the entry's nonce",
    ],
    [
      "a success that deletes the nonce entry",
      () => success([nonceChange(PAY_TO, NONCE, { after: null })]),
      "a simulation success without the entry's nonce",
    ],
    [
      "a success whose nonce entry is persistent",
      () =>
        success([
          nonceChange(PAY_TO, NONCE, { durability: xdr.ContractDataDurability.persistent }),
        ]),
      "a simulation success without the entry's nonce",
    ],
    [
      "a success with only the wallet's own write",
      () => success([walletWrite()]),
      "a simulation success without the entry's nonce",
    ],
  ])("links nothing on %s: the RPC's fault, rpc_unavailable", async (_name, sim, detail) => {
    expect(await check(signed(), deps({ simulate: vi.fn(async () => sim()) }))).toEqual({
      unavailable: "rpc_unavailable",
      detail,
    });
  });

  it("links a wallet whose __check_auth writes its own storage: only the nonce is read", async () => {
    const d = deps({ simulate: vi.fn(async () => success([walletWrite(), nonceChange()])) });
    expect(await check(signed(), d)).toBeUndefined();
  });

  it("takes the entry with AddressV2 credentials, as a wallet that upgrades it signs it (CAP-71)", async () => {
    const d = deps();
    const authEntry = signedV2();
    expect(await check(authEntry, d)).toBeUndefined();
    const draft = d.simulate.mock.calls[0]![0] as Transaction;
    const op = draft.operations[0] as { auth: xdr.SorobanAuthorizationEntry[] };
    // The entry goes to the host as the wallet signed it, V2 credentials and all.
    expect(op.auth.map((entry) => entry.toXDR("base64"))).toEqual([authEntry]);
  });

  it("reads the nonce of an AddressV2 entry too", async () => {
    const d = deps({ simulate: vi.fn(async () => success([nonceChange(PAY_TO, NONCE + 1n)])) });
    expect(await check(signedV2(), d)).toEqual({
      unavailable: "rpc_unavailable",
      detail: "a simulation success without the entry's nonce",
    });
  });

  it("answers the verifier unavailable, simulating nothing, when the verifier isn't on the ledger", async () => {
    const d = deps({ contractExists: vi.fn(async (address: string) => address !== VERIFIER) });
    expect(await check(signed(), d)).toEqual({
      unavailable: "link_verifier_unavailable",
      detail: "the verifier isn't on the ledger",
    });
    expect(d.contractExists).toHaveBeenCalledWith(PAY_TO);
    expect(d.contractExists).toHaveBeenCalledWith(VERIFIER);
    expect(d.simulate).not.toHaveBeenCalled();
  });

  it("answers the verifier unavailable when the RPC asks for a restore by hand, whatever is archived", async () => {
    // Since Protocol 23 a simulation restores archived entries itself; the preamble is the RPC's
    // fallback, and the proof can't be judged until someone restores them.
    for (const key of [instanceKey(VERIFIER), instanceKey(PAY_TO)])
      expect(await check(signed(), deps({ simulate: vi.fn(async () => restore(key)) }))).toEqual({
        unavailable: "link_verifier_unavailable",
        detail: "the RPC asks for a restore",
      });
  });

  it("lets an RPC that gave no answer through, for the route's 503", async () => {
    const unavailable = new RpcUnavailableError("down");
    await expect(
      check(signed(), deps({ simulate: vi.fn(async () => Promise.reject(unavailable)) })),
    ).rejects.toBe(unavailable);
    await expect(
      check(signed(), deps({ contractExists: vi.fn(async () => Promise.reject(unavailable)) })),
    ).rejects.toBe(unavailable);
  });
});

describe("the link verifier's address (decision 3)", () => {
  it("is the env's override first, then the network's constant, which mainnet has none of yet", () => {
    expect(linkVerifierFor("stellar:testnet", VERIFIER)).toBe(VERIFIER);
    expect(linkVerifierFor("stellar:testnet")).toBe(
      "CCTPOX43ALIV77AGQ2DXKN5BU4YID6HJVAQRCO7O3UPYF3QM6U42U4AQ",
    );
    expect(linkVerifierFor("stellar:pubnet")).toBeUndefined();
  });
});
