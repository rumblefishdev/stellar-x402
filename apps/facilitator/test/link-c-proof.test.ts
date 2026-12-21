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

const success = (): rpc.Api.SimulateTransactionSuccessResponse => ({
  id: "1",
  latestLedger: 100,
  events: [],
  _parsed: true,
  transactionData: new SorobanDataBuilder(),
  minResourceFee: "100",
  result: { auth: [], retval: xdr.ScVal.scvVoid() },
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

/** The entry issued for `PAY_TO` and `TEXT`, signed as a wallet returns it (any bytes). */
const signed = (
  entry = cAuthEntry({ verifier: VERIFIER, payTo: PAY_TO, text: TEXT, latestLedger: 100 }),
) => {
  entry
    .credentials()
    .address()
    .signature(xdr.ScVal.scvBytes(Buffer.alloc(64, 9)));
  return entry.toXDR("base64");
};

const check = (authEntry: string, d = deps()) =>
  checkCProof({ payTo: PAY_TO, text: TEXT, authEntry }, d);

describe("the entry a contract payTo signs (slice 5 PR 2, decisions 1, 7 and 8)", () => {
  it("is the payTo's address entry for prove(challenge), valid for the challenge's five minutes and a margin", () => {
    const entry = cAuthEntry({
      verifier: VERIFIER,
      payTo: PAY_TO,
      text: TEXT,
      latestLedger: 1000,
      nonce: 5n,
    });
    const credentials = entry.credentials().address();
    expect(Address.fromScAddress(credentials.address()).toString()).toBe(PAY_TO);
    expect(credentials.nonce().toString()).toBe("5");
    expect(credentials.signatureExpirationLedger()).toBe(1000 + AUTH_ENTRY_LEDGERS);
    expect(AUTH_ENTRY_LEDGERS).toBe(72);
    expect(credentials.signature().switch()).toBe(xdr.ScValType.scvVoid());
    const call = entry.rootInvocation().function().contractFn();
    expect(Address.fromScAddress(call.contractAddress()).toString()).toBe(VERIFIER);
    expect(call.functionName().toString()).toBe("prove");
    expect(call.args().map((arg) => scValToNative(arg))).toEqual([TEXT]);
    expect(call.args()[0]!.switch()).toBe(xdr.ScValType.scvString());
    expect(entry.rootInvocation().subInvocations()).toEqual([]);
  });

  it("gets a new random nonce each time", () => {
    const nonce = () =>
      cAuthEntry({ verifier: VERIFIER, payTo: PAY_TO, text: TEXT, latestLedger: 1 })
        .credentials()
        .address()
        .nonce()
        .toString();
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
    const call = op.func.invokeContract();
    expect(Address.fromScAddress(call.contractAddress()).toString()).toBe(VERIFIER);
    expect(call.functionName().toString()).toBe("prove");
    expect(call.args().map((arg) => scValToNative(arg))).toEqual([PAY_TO, TEXT]);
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
        entry
          .rootInvocation()
          .function()
          .contractFn()
          .args([new Address(PAY_TO).toScVal(), nativeToScVal(TEXT, { type: "string" })]);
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
        entry.rootInvocation().subInvocations([proveInvocation(VERIFIER, TEXT)]);
        return signed(entry);
      },
    ],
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

  it("refuses a simulation that fails, the payTo's __check_auth included, as link_signature_invalid", async () => {
    const d = deps({
      simulate: vi.fn(async () => ({
        id: "1",
        latestLedger: 100,
        events: [],
        _parsed: true,
        error: "HostError: Error(Auth, InvalidAction)",
      })),
    });
    expect(await check(signed(), d)).toEqual({
      refusal: "link_signature_invalid",
      detail: "HostError: Error(Auth, InvalidAction)",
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
