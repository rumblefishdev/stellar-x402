import {
  Address,
  Keypair,
  Networks,
  StrKey,
  authorizeEntry,
  rpc,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import type { PayToOwnerStore } from "@stellar-x402/api-keys";
import { buildUptoChecks } from "../src/main.js";
import { StoreUnavailableError } from "../src/settlement/refusals.js";
import { UPTO_PROXY, clientInvocation, type UptoTerms } from "../src/settlement/verify-upto.js";
import { signerEnv } from "./fake-openbao.js";
import { accountEntry, xlmChanges } from "./upto-ledger.js";

// `main()`'s wiring of the `upto` simulation (task 0015): the RPC's auth mode, the draft's
// sequence from the account read, and `UPTO_MAX_FEE_STROOPS` as the ceiling, not MAX_FEE_STROOPS.
const config = parseConfig({
  ...signerEnv(Keypair.random().publicKey()),
  DATABASE_URL: "postgres://db.internal/x402",
  CLIENT_IP: "socket",
  SEARCH_MODEL_URL: "http://127.0.0.1:9",
  RPC_URLS: "http://127.0.0.1:9",
  CHANNELS: Keypair.random().publicKey(),
  MAX_FEE_STROOPS: "300000",
  UPTO_VERIFY: "true",
});
const proxy = UPTO_PROXY[config.network]!;
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const client = Keypair.random();

function terms(receiverAuthorizer: string): UptoTerms {
  return {
    token: XLM,
    from: client.publicKey(),
    to: Keypair.random().publicKey(),
    receiverAuthorizer,
    maxAmount: 1000n,
    paymentId: Buffer.alloc(32, 1),
    validAfter: 1_699_999_990n,
    deadline: 1_700_000_300n,
    allowanceExpirationLedger: 1_060,
  };
}

const signed = (t: UptoTerms) =>
  authorizeEntry(
    new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: new Address(t.from).toScAddress(),
          nonce: xdr.Int64.fromString("42"),
          signatureExpirationLedger: 0,
          signature: xdr.ScVal.scvVoid(),
        }),
      ),
      rootInvocation: clientInvocation(proxy, t),
    }),
    client,
    t.allowanceExpirationLedger,
    Networks.TESTNET,
  );

function setup(
  t: UptoTerms,
  auth: xdr.SorobanAuthorizationEntry[] = [],
  linkOf: PayToOwnerStore["linkOf"] = async () => undefined,
) {
  const simulateTransaction = vi.fn<
    (
      tx: Transaction,
      resources?: unknown,
      authMode?: string,
    ) => Promise<rpc.Api.SimulateTransactionSuccessResponse>
  >(
    async () =>
      ({
        id: "1",
        latestLedger: 1_000,
        events: [],
        _parsed: true,
        transactionData: {} as never,
        // Over MAX_FEE_STROOPS (300,000 here), under UPTO_MAX_FEE_STROOPS (500,000).
        minResourceFee: "400000",
        result: { auth, retval: xdr.ScVal.scvVoid() },
        stateChanges: xlmChanges(t, proxy),
      }) as rpc.Api.SimulateTransactionSuccessResponse,
  );
  const getLedgerEntries = vi.fn(async (key: xdr.LedgerKey) => {
    const holder = StrKey.encodeEd25519PublicKey(
      xdr.expectUnionVariant(key, "account").account.accountId.ed25519.toBytes(),
    );
    return { entries: [{ val: accountEntry(holder, 10_000n, "77").data }] };
  });
  const deps = buildUptoChecks(
    config,
    { getLatestLedger: vi.fn(), getLedgerEntries, simulateTransaction } as never,
    { inclusionFee: 100 },
    { kind: async () => "sac", confirmed: () => true, missing: () => false },
    { warn: vi.fn() },
    { linkOf },
  );
  return { deps, simulateTransaction };
}

describe("buildUptoChecks", () => {
  // `/verify`'s link check reads through `countingOwner`, bounded as the record lookup is (review
  // of #393, decision 1).
  it("reads the payTo's owner link through the store, by countingOwner's rule", async () => {
    const linkOf = vi.fn<PayToOwnerStore["linkOf"]>(async (payTo) => ({
      payTo,
      owner: "operator:seller",
      proof: "operator",
      linkedAt: 0,
    }));
    const { deps } = setup(terms(config.signer.address), [], linkOf);
    // Testnet, the only network with UPTO_VERIFY: an operator's link counts.
    const payTo = Keypair.random().publicKey();
    await expect(deps.payToOwner(payTo)).resolves.toBe("operator:seller");
    expect(linkOf).toHaveBeenCalledWith(payTo);
  });

  it("gives no verdict when the link store fails: StoreUnavailableError, the route's 503", async () => {
    const { deps } = setup(terms(config.signer.address), [], async () => {
      throw new Error("store down");
    });
    await expect(deps.payToOwner(Keypair.random().publicKey())).rejects.toBeInstanceOf(
      StoreUnavailableError,
    );
  });

  it("treats the fee account as the receiver authorizer", () => {
    const { deps } = setup(terms(config.signer.address));
    expect(deps.receiverAuthorizers).toEqual([config.signer.address]);
  });

  it("simulates a delegated payment enforcing, from the account's sequence, under the upto ceiling", async () => {
    const t = terms(config.signer.address);
    const { deps, simulateTransaction } = setup(t);
    await expect(deps.simulate({ entry: await signed(t), terms: t })).resolves.toEqual({
      ok: true,
      minResourceFee: 400_000n,
    });
    const [draft, , authMode] = simulateTransaction.mock.calls[0]!;
    expect(authMode).toBe("enforce");
    expect(draft.source).toBe(config.signer.address);
    // The draft takes the next sequence after the one read.
    expect(draft.sequence).toBe("78");
  });

  it("simulates a C seller's self-managed payment recording, from the fee account", async () => {
    const t = terms(StrKey.encodeContract(Buffer.alloc(32, 4)));
    const { deps, simulateTransaction } = setup(t);
    // The verdict is the recorded trees' (simulate-upto.test.ts); here only the call is checked.
    await deps.simulate({ entry: await signed(t), terms: t });
    const [draft, , authMode] = simulateTransaction.mock.calls[0]!;
    expect(authMode).toBe("record");
    expect(draft.source).toBe(config.signer.address);
  });
});
