import { Keypair, SorobanDataBuilder, StrKey, Transaction, rpc, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { cAuthEntry } from "../src/links/c-proof.js";
import { instanceKey } from "../src/links/verifier-ttl.js";
import { linkContracts } from "../src/main.js";
import { signerEnv } from "./fake-openbao.js";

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

/** An RPC that has the fee account (sequence 41) and the verifier's and payTo's instances. */
function fakeRpc() {
  const read: string[] = [];
  return {
    read,
    getLatestLedger: vi.fn(async () => ({ id: "x", sequence: 500, protocolVersion: 23 })),
    getLedgerEntries: vi.fn(async (key: xdr.LedgerKey) => {
      read.push(key.toXDR("base64"));
      if (key.switch() === xdr.LedgerEntryType.account()) {
        const account = { seqNum: () => ({ toString: () => "41" }) };
        return { latestLedger: 500, entries: [{ val: { account: () => account } }] };
      }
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
    })),
  };
}

describe("a contract payTo's proof on the RPC (linkContracts, slice 5 PR 2)", () => {
  it("simulates enforcing, from the fee account, after reading both instances", async () => {
    const fake = fakeRpc();
    const contracts = linkContracts(config, fake as never, VERIFIER);
    const entry = cAuthEntry({ verifier: VERIFIER, payTo: PAY_TO, text: TEXT, latestLedger: 500 });
    entry
      .credentials()
      .address()
      .signature(xdr.ScVal.scvBytes(Buffer.alloc(64, 9)));

    expect(
      await contracts.check({ payTo: PAY_TO, text: TEXT, authEntry: entry.toXDR("base64") }),
    ).toBeUndefined();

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

  it("reads the latest ledger for the entry's expiry, and names its verifier", async () => {
    const contracts = linkContracts(config, fakeRpc() as never, VERIFIER);
    expect(contracts.verifier).toBe(VERIFIER);
    expect(await contracts.latestLedger()).toBe(500);
  });
});
