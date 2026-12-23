import {
  Account,
  Address,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { checkPayment, type CheckRpc, type SentPayment } from "../src/buyer/index.js";
import { invocationOf, unsignedEntry, type CredentialKind } from "./fake-network.js";

// What `checkPayment` answers from the reads `R-nonce-after-expiry` measured on testnet: a used
// nonce's entry, the network's minimum life of a temporary entry, and the transactions of the
// ledger that wrote the entry.

const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const PAYER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).publicKey();
const OTHER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();
const SUBMITTER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3));
const LANDED = 1010;

const payment: SentPayment = {
  network: "stellar:testnet",
  payer: PAYER,
  payTo: OTHER,
  asset: USDC,
  amount: "10000",
  nonce: "-42",
  signedLedger: 1000,
  expirationLedger: 1012,
};

/** A transfer whose auth entry `payer` signed with `nonce`, sent by a third party. */
function envelope(
  payer: string,
  nonce: string,
  feeBump = false,
  kind: CredentialKind = "addressV2",
): xdr.TransactionEnvelope {
  const call = new xdr.InvokeContractArgs({
    contractAddress: new Address(USDC).toScAddress(),
    functionName: "transfer",
    args: [],
  });
  const entry = unsignedEntry(payer, BigInt(nonce), invocationOf(call), kind);
  const tx = new TransactionBuilder(new Account(SUBMITTER.publicKey(), "0"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: USDC,
        function: "transfer",
        args: [],
        auth: [entry],
      }),
    )
    .setTimeout(0)
    .build();
  if (!feeBump) return tx.toEnvelope();
  tx.sign(SUBMITTER);
  return TransactionBuilder.buildFeeBumpTransaction(
    SUBMITTER,
    "1000",
    tx,
    Networks.TESTNET,
  ).toEnvelope();
}

interface Listed {
  ledger: number;
  txHash: string;
  status?: string;
  envelopeXdr: xdr.TransactionEnvelope;
}

/**
 * An RPC at `latest`, with the payer's nonce entry written in `landed` (none when undefined), the
 * network's `minTtl`, and `listed` as `getTransactions` answers, in pages of 200.
 */
function chain(options: {
  latest: number;
  landed?: number;
  minTtl?: number;
  listed?: Listed[] | Error;
  noLedger?: boolean;
  /** The oldest ledger the RPC keeps transactions for. */
  oldest?: number;
}): CheckRpc & { reads: xdr.LedgerKey[][] } {
  const { latest, landed, minTtl = 720, listed = [] } = options;
  const reads: xdr.LedgerKey[][] = [];
  const archival = {
    type: "configSetting",
    configSetting: {
      type: "configSettingStateArchival",
      stateArchivalSettings: { minTemporaryTtl: minTtl },
    },
  } as unknown as xdr.LedgerEntryData;
  const page = (from: number) => {
    if (listed instanceof Error) throw listed;
    const transactions = listed.slice(from, from + 200).map((tx) => ({
      status: "SUCCESS",
      ...tx,
    }));
    return { transactions, cursor: String(from + 200) };
  };
  const fake = {
    reads,
    async getLedgerEntries(...keys: xdr.LedgerKey[]) {
      reads.push(keys);
      const entries = keys.flatMap((key) => {
        if (key.type === "configSetting") return [{ key: key as xdr.LedgerKey, val: archival }];
        if (landed === undefined) return [];
        return [
          {
            key,
            val: {} as xdr.LedgerEntryData,
            lastModifiedLedgerSeq: options.noLedger ? undefined : landed,
            liveUntilLedgerSeq: landed + minTtl - 1,
          },
        ];
      });
      return { entries, latestLedger: latest };
    },
    async getHealth() {
      return { status: "healthy", oldestLedger: options.oldest ?? 1, latestLedger: latest };
    },
    async getTransactions(request: { startLedger?: number; pagination?: { cursor?: string } }) {
      return page(request.pagination?.cursor ? Number(request.pagination.cursor) : 0);
    },
  };
  return fake as unknown as CheckRpc & { reads: xdr.LedgerKey[][] };
}

const ours = (feeBump = false): Listed => ({
  ledger: LANDED,
  txHash: "a".repeat(64),
  envelopeXdr: envelope(PAYER, payment.nonce, feeBump),
});
const others = (count: number, ledger = LANDED): Listed[] =>
  Array.from({ length: count }, (_, i) => ({
    ledger,
    txHash: String(i).padStart(64, "0"),
    envelopeXdr: envelope(OTHER, payment.nonce),
  }));

const check = (rpc: CheckRpc, sent: SentPayment = payment) =>
  checkPayment(sent, { rpc: () => rpc });

describe("checkPayment", () => {
  it("reads the nonce entry and the archival settings in one answer", async () => {
    const rpc = chain({ latest: 1005 });
    await check(rpc);
    expect(rpc.reads).toHaveLength(1);
    expect(rpc.reads[0]!.map((key) => key.type)).toEqual(["contractData", "configSetting"]);
  });

  it("says settled with the transaction that used the nonce, among others in its ledger", async () => {
    const rpc = chain({ latest: 1020, landed: LANDED, listed: [...others(3), ours()] });
    expect(await check(rpc)).toEqual({
      status: "settled",
      latestLedger: 1020,
      ledger: LANDED,
      transaction: "a".repeat(64),
    });
  });

  it("finds it under the older address credentials", async () => {
    const older = { ...ours(), envelopeXdr: envelope(PAYER, payment.nonce, false, "address") };
    const rpc = chain({ latest: 1020, landed: LANDED, listed: [...others(1), older] });
    expect(await check(rpc)).toMatchObject({ status: "settled", transaction: "a".repeat(64) });
  });

  it("finds it in a fee-bumped transaction a third party sent", async () => {
    const rpc = chain({ latest: 1020, landed: LANDED, listed: [...others(1), ours(true)] });
    expect(await check(rpc)).toMatchObject({ status: "settled", transaction: "a".repeat(64) });
  });

  it("follows the RPC's pages through a full ledger", async () => {
    const rpc = chain({ latest: 1020, landed: LANDED, listed: [...others(250), ours()] });
    expect(await check(rpc)).toMatchObject({ status: "settled", transaction: "a".repeat(64) });
  });

  it("skips the payer's other payment in the same ledger, with another nonce", async () => {
    const other = { ...ours(), txHash: "c".repeat(64), envelopeXdr: envelope(PAYER, "-41") };
    const rpc = chain({ latest: 1020, landed: LANDED, listed: [other, ours()] });
    expect(await check(rpc)).toMatchObject({ transaction: "a".repeat(64) });
  });

  it("skips a failed transaction that carried the same entry", async () => {
    const failed = { ...ours(), txHash: "f".repeat(64), status: "FAILED" };
    const rpc = chain({ latest: 1020, landed: LANDED, listed: [failed, ours()] });
    expect(await check(rpc)).toMatchObject({ transaction: "a".repeat(64) });
  });

  it.each([
    [
      "the RPC no longer keeps the ledger",
      new Error("startLedger must be after the oldest ledger"),
      LANDED + 1,
    ],
    [
      "no transaction in the ledger carries the nonce",
      [...others(2), ...others(1, LANDED + 1)],
      undefined,
    ],
  ])("says settled without a transaction when %s", async (_, listed, oldest) => {
    const rpc = chain({ latest: 1020, landed: LANDED, listed, oldest });
    expect(await check(rpc)).toEqual({
      status: "settled",
      latestLedger: 1020,
      ledger: LANDED,
      transaction: null,
    });
  });

  it("throws, to be asked again, when the transactions of a ledger it keeps cannot be read", async () => {
    const down = new Error("timeout");
    const rpc = chain({ latest: 1020, landed: LANDED, listed: down, oldest: LANDED });
    await expect(check(rpc)).rejects.toBe(down);
  });

  it("says settled without a ledger from an RPC that leaves it out", async () => {
    const rpc = chain({ latest: 1020, landed: LANDED, noLedger: true, listed: [ours()] });
    expect(await check(rpc)).toEqual({
      status: "settled",
      latestLedger: 1020,
      ledger: null,
      transaction: null,
    });
  });

  it.each([
    [1005, 42],
    [1011, 6],
  ])("says pending until the expiry ledger closes: at %i", async (latest, seconds) => {
    expect(await check(chain({ latest }))).toEqual({
      status: "pending",
      latestLedger: latest,
      expirationLedger: 1012,
      seconds,
    });
  });

  it.each([
    ["stellar:testnet", 720],
    ["stellar:pubnet", 17_280],
  ])(
    "on %s, says not_settled until the minimum TTL past signing, then unknown",
    async (network, minTtl) => {
      const sent = { ...payment, network };
      const at = async (latest: number) => (await check(chain({ latest, minTtl }), sent)).status;
      // Read as of the expiry ledger itself: it closed without the payment.
      expect(await at(1012)).toBe("not_settled");
      expect(await at(1000 + minTtl - 1)).toBe("not_settled");
      expect(await at(1000 + minTtl)).toBe("unknown");
    },
  );

  it("says settled while the entry lives, whatever the ledger", async () => {
    const rpc = chain({ latest: LANDED + 719, landed: LANDED, listed: [ours()] });
    expect((await check(rpc)).status).toBe("settled");
  });

  it("throws when the RPC cannot be read", async () => {
    const down = new Error("rpc down");
    const rpc = {
      getLedgerEntries: async () => {
        throw down;
      },
    } as unknown as CheckRpc;
    await expect(check(rpc)).rejects.toBe(down);
  });
});
