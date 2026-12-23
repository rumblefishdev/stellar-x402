import {
  Address,
  Keypair,
  SorobanDataBuilder,
  StrKey,
  Transaction,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { cAuthEntry } from "../src/links/c-proof.js";
import { instanceKey } from "../src/links/verifier-ttl.js";
import { linkContracts } from "../src/main.js";
import { signerEnv } from "./fake-openbao.js";
import { accountEntry } from "./link-fixtures.js";

const FEE_ACCOUNT = Keypair.random().publicKey();
const VERIFIER = StrKey.encodeContract(Buffer.alloc(32, 1));
const PAY_TO = StrKey.encodeContract(Buffer.alloc(32, 2));
const TEXT = "a challenge";

const config = parseConfig({
  ...signerEnv(FEE_ACCOUNT),
  DATABASE_URL: "postgres://x@127.0.0.1:9/x",
  CLIENT_IP: "socket",
  RPC_URLS: "http://127.0.0.1:9",
  SEARCH_MODEL_URL: "http://127.0.0.1:9",
  CHANNELS: Keypair.random().publicKey(),
});

const NONCE = 5n;

/** The host's nonce entry for the proof's entry, as a real simulation writes it. */
const nonceWritten: rpc.Api.LedgerEntryChange = {
  type: 1,
  key: xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(PAY_TO).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyNonce(
        new xdr.ScNonceKey({ nonce: xdr.Int64.fromString(NONCE.toString()) }),
      ),
      durability: xdr.ContractDataDurability.temporary,
    }),
  ),
  before: null,
  after: {} as xdr.LedgerEntry,
};

/**
 * An RPC that has the fee account (sequence 41) and the verifier's and payTo's instances, except
 * the contracts in `missing`; its calls are on `active`.
 */
function fakeRpc(missing: string[] = []) {
  const read: string[] = [];
  const gone = missing.map((address) => instanceKey(address).toXDR("base64"));
  return {
    read,
    active: "https://rpc.example/key",
    getLatestLedger: vi.fn(async () => ({ id: "x", sequence: 500, protocolVersion: 23 })),
    getLedgerEntries: vi.fn(async (key: xdr.LedgerKey) => {
      read.push(key.toXDR("base64"));
      if (key.type === "account") {
        const account = accountEntry(config.signer.address, 1, 0);
        Object.assign(account, { seqNum: 41n });
        const val = xdr.LedgerEntryData.account(account);
        return { latestLedger: 500, entries: [{ val }] };
      }
      if (gone.includes(key.toXDR("base64"))) return { latestLedger: 500, entries: [] };
      return { latestLedger: 500, entries: [{ val: {} }] };
    }),
    simulateTransaction: vi.fn(async (): Promise<rpc.Api.SimulateTransactionSuccessResponse> => ({
      id: "1",
      latestLedger: 500,
      events: [],
      _parsed: true,
      transactionData: new SorobanDataBuilder(),
      minResourceFee: "100",
      result: { auth: [], retval: xdr.ScVal.scvVoid() },
      stateChanges: [nonceWritten],
    })),
  };
}

const signedEntry = () => {
  const entry = cAuthEntry({
    verifier: VERIFIER,
    payTo: PAY_TO,
    text: TEXT,
    latestLedger: 500,
    nonce: NONCE,
  });
  const credentials = xdr.expectUnionVariant(
    entry.credentials,
    "sorobanCredentialsAddress",
  ).address;
  Object.assign(credentials, { signature: xdr.ScVal.scvBytes(Buffer.alloc(64, 9)) });
  return entry.toXDR("base64");
};

describe("a contract payTo's proof on the RPC (linkContracts, slice 5 PR 2)", () => {
  it("simulates enforcing, from the fee account, after reading both instances", async () => {
    const fake = fakeRpc();
    const contracts = linkContracts(config, fake as never, VERIFIER);

    // Linked, and the endpoint that answered goes to the log (the logger redacts its URL).
    expect(await contracts.check({ payTo: PAY_TO, text: TEXT, authEntry: signedEntry() })).toEqual({
      outcome: undefined,
      endpoint: "https://rpc.example/key",
    });

    // Recording would skip the payTo's __check_auth, and link an entry anyone signed.
    expect(fake.simulateTransaction).toHaveBeenCalledOnce();
    const [tx, resources, authMode] = fake.simulateTransaction.mock.calls[0] as unknown as [
      Transaction,
      unknown,
      string,
    ];
    expect(authMode).toBe("enforce");
    expect(resources).toBeUndefined();
    expect(tx.source).toBe(FEE_ACCOUNT);
    expect(tx.sequence).toBe("42");
    expect(fake.read).toContain(instanceKey(PAY_TO).toXDR("base64"));
    expect(fake.read).toContain(instanceKey(VERIFIER).toXDR("base64"));
  });

  it("refuses a payTo whose instance the RPC doesn't have, and names no endpoint: nothing was simulated", async () => {
    const fake = fakeRpc([PAY_TO]);
    const contracts = linkContracts(config, fake as never, VERIFIER);
    expect(await contracts.check({ payTo: PAY_TO, text: TEXT, authEntry: signedEntry() })).toEqual({
      outcome: { refusal: "link_payto_not_found" },
    });
    expect(fake.simulateTransaction).not.toHaveBeenCalled();
  });

  it("answers the verifier unavailable when the RPC doesn't have its instance", async () => {
    const fake = fakeRpc([VERIFIER]);
    const contracts = linkContracts(config, fake as never, VERIFIER);
    expect(await contracts.check({ payTo: PAY_TO, text: TEXT, authEntry: signedEntry() })).toEqual({
      outcome: {
        unavailable: "link_verifier_unavailable",
        detail: "the verifier isn't on the ledger",
      },
    });
    expect(fake.simulateTransaction).not.toHaveBeenCalled();
  });

  it("reads the latest ledger for the entry's expiry, and names its verifier", async () => {
    const contracts = linkContracts(config, fakeRpc() as never, VERIFIER);
    expect(contracts.verifier).toBe(VERIFIER);
    expect(await contracts.latestLedger()).toBe(500);
  });
});
