import {
  Keypair,
  StrKey,
  xdr,
  type FeeBumpTransaction,
  type Transaction,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import type { TransitKey } from "../src/adapters/openbao-transit.js";
import type { MoveKeyConfig } from "../src/config.js";
import { STROOPS_PER_XLM } from "../src/move-key/plan.js";
import { MoveKeyError, POLL_MS, runMoveKey, type MoveKeyPorts } from "../src/move-key/run.js";

const OLD_KP = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const NEW_KP = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2));
const THIEF = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3)).publicKey();
const OLD = OLD_KP.publicKey();
const NEW = NEW_KP.publicKey();
const CH = [11, 12].map((n) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n)).publicKey());

interface ChainAccount {
  balance: bigint;
  masterWeight: number;
  high: number;
  signers: Map<string, number>;
  seq: bigint;
  /** Trustlines, offers and data entries: an account with any can't be merged. */
  entries: number;
}

/**
 * The ledger as far as the move goes: accounts, and a send that checks the signatures against
 * each operation's source and applies the create, the signer changes and the merge.
 */
class Chain {
  accounts = new Map<string, ChainAccount>();
  sent: Transaction[] = [];
  /** What `sendTransaction` answers instead of applying, e.g. `ERROR`. */
  sendStatus?: "ERROR";
  /** Applies nothing and never finds the transaction. */
  drops = false;
  /** The RPC's latest ledger close time, in Unix seconds; the harness ties it to its clock. */
  closeTime = () => Math.floor(Date.now() / 1_000);
  /** `sendTransaction` throws after it applies (a timeout after the network took it). */
  sendThrows = false;
  /** How many `getTransaction` calls throw before one answers. */
  readErrors = 0;
  /** `getLedgerEntries` throws once this many calls have answered. */
  entriesFailAfter = Infinity;
  /** The failed result of the last transaction sent, when one of its operations failed. */
  private failure?: xdr.TransactionResult;

  add(address: string, over: Partial<ChainAccount> = {}): void {
    this.accounts.set(address, {
      balance: 100n * STROOPS_PER_XLM,
      masterWeight: 1,
      high: 0,
      signers: new Map(),
      seq: 7n,
      entries: 0,
      ...over,
    });
  }

  channel(address: string): void {
    this.add(address, {
      balance: 15_000_000n,
      masterWeight: 0,
      signers: new Map([[OLD, 1]]),
    });
  }

  private entryOf(address: string, a: ChainAccount): xdr.AccountEntry {
    return new xdr.AccountEntry({
      accountId: Keypair.fromPublicKey(address).xdrPublicKey(),
      balance: xdr.Int64.fromString(a.balance.toString()),
      seqNum: xdr.Int64.fromString(a.seq.toString()),
      numSubEntries: a.signers.size + a.entries,
      inflationDest: null,
      flags: 0,
      homeDomain: "",
      thresholds: Buffer.from([a.masterWeight, 0, 0, a.high]),
      signers: [...a.signers].map(
        ([key, weight]) =>
          new xdr.Signer({
            key: xdr.SignerKey.signerKeyTypeEd25519(StrKey.decodeEd25519PublicKey(key)),
            weight,
          }),
      ),
      ext: xdr.AccountEntryExt.v0(),
    });
  }

  private signedBy(tx: Transaction): Set<string> {
    const keys = new Set<string>();
    for (const sig of tx.signatures)
      for (const kp of [OLD_KP, NEW_KP])
        if (
          kp.signatureHint().every((byte, i) => byte === sig.hint.toBytes()[i]) &&
          kp.verify(tx.hash(), sig.signature)
        )
          keys.add(kp.publicKey());
    return keys;
  }

  private authorized(address: string, keys: Set<string>): boolean {
    const a = this.accounts.get(address);
    if (!a) return false;
    let weight = keys.has(address) ? a.masterWeight : 0;
    for (const [key, w] of a.signers) if (keys.has(key)) weight += w;
    return weight >= Math.max(1, a.high);
  }

  rpc: MoveKeyPorts["rpc"] = {
    getLatestLedger: (async () => ({
      sequence: 100,
    })) as unknown as MoveKeyPorts["rpc"]["getLatestLedger"],
    getLedgerEntries: (async (...keys: xdr.LedgerKey[]) => {
      if (this.entriesFailAfter-- <= 0) throw new Error("socket hang up");
      return this.entries(keys);
    }) as unknown as MoveKeyPorts["rpc"]["getLedgerEntries"],
    sendTransaction: (async (tx: Transaction | FeeBumpTransaction) => {
      const t = tx as Transaction;
      this.sent.push(t);
      if (this.sendStatus) return { status: this.sendStatus, hash: "" };
      if (!this.drops) this.apply(t);
      if (this.sendThrows) throw new Error("timeout of 30000ms exceeded");
      return { status: "PENDING", hash: Buffer.from(t.hash()).toString("hex") };
    }) as unknown as MoveKeyPorts["rpc"]["sendTransaction"],
    getTransaction: (async () => {
      if (this.readErrors > 0) {
        this.readErrors--;
        throw new Error("503 Service Unavailable");
      }
      if (this.drops)
        return { status: "NOT_FOUND", latestLedger: 100, latestLedgerCloseTime: this.closeTime() };
      if (this.failure) return { status: "FAILED", ledger: 101, resultXdr: this.failure };
      return { status: "SUCCESS", ledger: 101 };
    }) as unknown as MoveKeyPorts["rpc"]["getTransaction"],
  };

  private entries(keys: xdr.LedgerKey[]) {
    return {
      latestLedger: 100,
      entries: keys.flatMap((key) => {
        const address = StrKey.encodeEd25519PublicKey(
          xdr.expectUnionVariant(key, "account").account.accountId.ed25519.toBytes(),
        );
        const a = this.accounts.get(address);
        return a ? [{ key, val: xdr.LedgerEntryData.account(this.entryOf(address, a)) }] : [];
      }),
    };
  }

  private apply(tx: Transaction): void {
    const keys = this.signedBy(tx);
    const sources = new Set([tx.source, ...tx.operations.map((op) => op.source ?? tx.source)]);
    for (const s of sources)
      if (!this.authorized(s, keys)) throw new Error(`tx_bad_auth: ${s} not authorized`);
    this.accounts.get(tx.source)!.seq += 1n;
    // A merge of an account with entries fails the whole transaction: nothing else applies.
    const merging = tx.operations.findIndex(
      (op) => op.type === "accountMerge" && this.accounts.get(op.source ?? tx.source)!.entries > 0,
    );
    if (merging >= 0) {
      this.failure = failedMerge(tx.operations.length, merging);
      return;
    }
    for (const op of tx.operations) {
      const source = op.source ?? tx.source;
      if (op.type === "createAccount") {
        const amount = BigInt(Math.round(Number(op.startingBalance) * 1e7));
        this.accounts.get(source)!.balance -= amount;
        this.add(op.destination, { balance: amount });
      } else if (op.type === "setOptions") {
        const signer = op.signer as { ed25519PublicKey: string; weight: number };
        const a = this.accounts.get(source)!;
        if (signer.weight === 0) a.signers.delete(signer.ed25519PublicKey);
        else a.signers.set(signer.ed25519PublicKey, signer.weight);
        if (op.highThreshold !== undefined) a.high = op.highThreshold;
      } else if (op.type === "accountMerge") {
        const from = this.accounts.get(source)!;
        this.accounts.get(op.destination)!.balance += from.balance;
        this.accounts.delete(source);
      }
    }
  }
}

/** A `txFailed` result whose operation `failing` is a merge refused for its sub-entries. */
function failedMerge(count: number, failing: number): xdr.TransactionResult {
  const results = Array.from({ length: count }, (_, i) =>
    i === failing
      ? xdr.OperationResult.opInner(
          xdr.OperationResultTr.accountMerge(xdr.AccountMergeResult.accountMergeHasSubEntries()),
        )
      : xdr.OperationResult.opInner(
          xdr.OperationResultTr.setOptions(xdr.SetOptionsResult.setOptionsSuccess()),
        ),
  );
  return new xdr.TransactionResult({
    feeCharged: xdr.Int64.fromString("700"),
    result: xdr.TransactionResultResult.txFailed(results),
    ext: xdr.TransactionResultExt.v0(),
  });
}

const config: MoveKeyConfig = {
  network: "stellar:testnet",
  rpcUrls: ["http://rpc.invalid"],
  facilitatorAddress: OLD,
  openBao: { socketPath: "/nonexistent", key: "stellar-testnet", keyVersion: 1 },
  channels: CH,
};

function harness(chain: Chain, token = "s.root\n") {
  const lines: string[] = [];
  const signs: TransitKey[] = [];
  // The builder's time bound reads the real clock.
  let clock = Date.now();
  const sleeps: number[] = [];
  const onSleep: (() => void)[] = [];
  chain.closeTime = () => Math.floor(clock / 1_000);
  const ports: MoveKeyPorts = {
    rpc: chain.rpc,
    transit: {
      publicKey: async (key, t) => {
        if (t !== "s.root") throw new Error("denied");
        if (key === "stellar-testnet-2") return NEW;
        if (key === "stellar-testnet") return OLD;
        throw new Error("no such key");
      },
      sign: async (signer, hash) => {
        signs.push(signer);
        return Buffer.from((signer.address === OLD ? OLD_KP : NEW_KP).sign(hash));
      },
    },
    readToken: async () => token,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
      onSleep.shift()?.();
    },
    now: () => clock,
    write: (line) => lines.push(line),
  };
  return { ports, lines, signs, sleeps, onSleep };
}

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (e: unknown) => e,
  );

function intactChain(): Chain {
  const chain = new Chain();
  chain.add(OLD);
  for (const ch of CH) chain.channel(ch);
  return chain;
}

describe("runMoveKey", () => {
  it("prints the plan and the transaction on a dry run, and signs and sends nothing", async () => {
    const chain = intactChain();
    const { ports, lines, signs } = harness(chain);

    await runMoveKey(["--new-key", "stellar-testnet-2"], config, ports);

    expect(lines).toContain(`new key ${NEW} (stellar-testnet-2 v1)`);
    expect(lines).toContain("mode intact");
    expect(lines).toContain(`move 2 channels: ${CH.join(", ")}`);
    expect(lines).toContain("fee 0.00006 XLM");
    expect(lines.some((l) => /^transaction [0-9a-f]{64}: 6 operations$/.test(l))).toBe(true);
    expect(lines.at(-1)).toContain("dry run");
    expect(signs).toEqual([]);
    expect(chain.sent).toEqual([]);
  });

  it("with --send, signs with the old key only, sends, and checks the chain after (intact)", async () => {
    const chain = intactChain();
    const { ports, lines, signs } = harness(chain);

    await runMoveKey(["--new-key", "stellar-testnet-2", "--send"], config, ports);

    expect(signs).toEqual([
      { key: "stellar-testnet", keyVersion: 1, address: OLD, token: "s.root" },
    ]);
    expect(chain.sent).toHaveLength(1);
    expect(chain.accounts.has(OLD)).toBe(false);
    for (const ch of CH) expect([...chain.accounts.get(ch)!.signers]).toEqual([[NEW, 1]]);
    expect(lines.at(-1)).toBe(
      `moved: 2 channels now sign with ${NEW} alone, and the old fee account is merged into its account`,
    );
  });

  it("in fallback, a dry run prints the create and exits without waiting", async () => {
    const chain = intactChain();
    chain.accounts.get(OLD)!.balance = STROOPS_PER_XLM;
    const { ports, lines, sleeps } = harness(chain);

    await runMoveKey(["--new-key", "stellar-testnet-2"], config, ports);

    expect(lines).toContain(
      "mode fallback: the old fee account can't pay the new account and the fee above its reserve",
    );
    expect(lines).toContain(
      `send 100 XLM to ${NEW} from the outside wallet (a create if the account doesn't exist, else a payment)`,
    );
    expect(sleeps).toEqual([]);
    expect(chain.sent).toEqual([]);
  });

  it("in fallback with --send, waits for the outside wallet's create, then signs with both keys", async () => {
    const chain = intactChain();
    chain.accounts.get(OLD)!.balance = STROOPS_PER_XLM + 500n;
    const { ports, lines, signs, sleeps, onSleep } = harness(chain);
    // Seven reads find nothing; the wallet's create lands before the eighth.
    for (let i = 0; i < 7; i++) onSleep.push(() => undefined);
    onSleep.push(() => chain.add(NEW, { balance: 100n * STROOPS_PER_XLM }));

    await runMoveKey(["--new-key", "stellar-testnet-2", "--send"], config, ports);

    expect(sleeps.slice(0, 8)).toEqual(Array(8).fill(POLL_MS));
    // One notice per 30 s of waiting.
    expect(lines.filter((l) => l.startsWith("waiting for"))).toHaveLength(1);
    expect(signs.map((s) => [s.key, s.address])).toEqual([
      ["stellar-testnet", OLD],
      ["stellar-testnet-2", NEW],
    ]);
    expect(chain.accounts.has(OLD)).toBe(false);
    expect(chain.accounts.get(NEW)!.balance).toBe(100n * STROOPS_PER_XLM + STROOPS_PER_XLM + 500n);
    expect(lines.at(-1)).toContain("moved: 2 channels");
  });

  it("leaves out a channel the thief took, and says to replace it", async () => {
    const chain = intactChain();
    chain.accounts.get(CH[0]!)!.signers.set(THIEF, 1);
    const { ports, lines } = harness(chain);

    await runMoveKey(["--new-key", "stellar-testnet-2", "--send"], config, ports);

    expect(lines).toContain(`lost ${CH[0]}: other-signers (${THIEF})`);
    expect([...chain.accounts.get(CH[0]!)!.signers]).toEqual([
      [OLD, 1],
      [THIEF, 1],
    ]);
    expect(lines.at(-1)).toBe("replace the 1 lost channels with create-channels (decision 21)");
  });

  it("fails the check after when a channel doesn't end with the new key alone", async () => {
    const chain = intactChain();
    const { ports } = harness(chain);
    const send = chain.rpc.sendTransaction;
    chain.rpc.sendTransaction = (async (tx: Transaction) => {
      const sent = await send(tx);
      // Something else changed a channel in the same ledger.
      chain.accounts.get(CH[1]!)!.signers.set(THIEF, 1);
      return sent;
    }) as unknown as MoveKeyPorts["rpc"]["sendTransaction"];

    const error = await failure(
      runMoveKey(["--new-key", "stellar-testnet-2", "--send"], config, ports),
    );

    expect(error).toBeInstanceOf(MoveKeyError);
    expect((error as Error).message).toContain(`channel ${CH[1]}: extra-signer`);
  });

  it("stops before signing when the plan has a problem", async () => {
    const chain = intactChain();
    const { ports, signs } = harness(chain);

    const error = await failure(
      runMoveKey(
        ["--new-key", "stellar-testnet-2", "--send"],
        { ...config, channels: [...CH, NEW] },
        ports,
      ),
    );

    expect((error as Error).message).toContain("the new key's account is listed in CHANNELS");
    expect(signs).toEqual([]);
    expect(chain.sent).toEqual([]);
  });

  it("says nothing moved when the RPC refuses the send", async () => {
    const chain = intactChain();
    chain.sendStatus = "ERROR";
    const { ports } = harness(chain);

    const error = await failure(
      runMoveKey(["--new-key", "stellar-testnet-2", "--send"], config, ports),
    );

    expect((error as Error).message).toContain(
      "the RPC refused the transaction (ERROR); nothing moved",
    );
  });

  // One RPC took it and failed to answer; the next one refuses what it already sees as used.
  it.each(["ERROR", "TRY_AGAIN_LATER"])(
    "waits for the result by hash when an RPC says %s but another may have taken it",
    async (status) => {
      const chain = intactChain();
      const { ports, lines } = harness(chain);
      const send = chain.rpc.sendTransaction;
      chain.rpc.sendTransaction = (async (tx: Transaction) => ({
        ...(await send(tx)),
        status,
        uncertain: true,
      })) as unknown as MoveKeyPorts["rpc"]["sendTransaction"];

      await runMoveKey(["--new-key", "stellar-testnet-2", "--send"], config, ports);

      expect(lines.at(-1)).toContain("moved: 2 channels");
    },
  );

  it("gives up once the transaction is past its time bound without landing", async () => {
    const chain = intactChain();
    chain.drops = true;
    const { ports } = harness(chain);

    const error = await failure(
      runMoveKey(["--new-key", "stellar-testnet-2", "--send"], config, ports),
    );

    expect((error as Error).message).toContain("didn't land");
    expect(chain.accounts.has(OLD)).toBe(true);
  });

  // Stan's review of #395, point 1 (decision 31): a thief's trustline on the old fee account.
  it("moves the channels without the merge when the old fee account holds a trustline", async () => {
    const chain = intactChain();
    chain.accounts.get(OLD)!.entries = 1;
    const { ports, lines } = harness(chain);

    await runMoveKey(["--new-key", "stellar-testnet-2", "--send"], config, ports);

    expect(lines).toContain(
      "merge the old fee account: no (it holds 1 trustlines, offers or data entries; what it holds stays there)",
    );
    for (const ch of CH) expect([...chain.accounts.get(ch)!.signers]).toEqual([[NEW, 1]]);
    expect(chain.accounts.has(OLD)).toBe(true);
    expect(lines.at(-1)).toBe(`moved: 2 channels now sign with ${NEW} alone`);
  });

  // Point 2 (decision 32): a channel whose thresholds the thief raised with the old key's weight.
  it("leaves a channel whose thresholds a thief raised signable by the new key alone", async () => {
    const chain = intactChain();
    const raised = chain.accounts.get(CH[0]!)!;
    raised.high = 2;
    raised.signers.set(OLD, 2);
    const { ports, lines } = harness(chain);

    await runMoveKey(["--new-key", "stellar-testnet-2", "--send"], config, ports);

    expect(raised.high).toBe(0);
    expect([...raised.signers]).toEqual([[NEW, 1]]);
    expect(lines.at(-1)).toContain("moved: 2 channels");
  });

  // Point 4: which operation failed, without decoding the XDR mid-incident.
  it("names the failing operation when the transaction fails", async () => {
    const chain = intactChain();
    const { ports } = harness(chain);
    // Built from a plan that saw no entries; the thief's trustline lands before the send.
    const send = chain.rpc.sendTransaction;
    chain.rpc.sendTransaction = (async (tx: Transaction) => {
      chain.accounts.get(OLD)!.entries = 1;
      return send(tx);
    }) as unknown as MoveKeyPorts["rpc"]["sendTransaction"];

    const error = await failure(
      runMoveKey(["--new-key", "stellar-testnet-2", "--send"], config, ports),
    );

    expect((error as Error).message).toContain(
      "the transaction failed in ledger 101: txFailed: operation 5 accountMergeHasSubEntries",
    );
  });

  // Point 3: an answer that can't say whether the move landed never says nothing moved.
  it("says the transaction may have reached the network, with its hash, when the send throws", async () => {
    const chain = intactChain();
    chain.sendThrows = true;
    const { ports, lines } = harness(chain);

    const error = await failure(
      runMoveKey(["--new-key", "stellar-testnet-2", "--send"], config, ports),
    );

    const hash = Buffer.from(chain.sent[0]!.hash()).toString("hex");
    expect(lines).toContain(`sending ${hash}`);
    expect((error as Error).message).toContain("may have reached the network");
    expect((error as Error).message).toContain(hash);
    expect((error as Error).message).not.toContain("nothing moved");
  });

  it("reads the result again through RPC errors, and reports the landing", async () => {
    const chain = intactChain();
    chain.readErrors = 3;
    const { ports, lines } = harness(chain);

    await runMoveKey(["--new-key", "stellar-testnet-2", "--send"], config, ports);

    expect(lines.filter((l) => l.startsWith("couldn't read the result"))).toHaveLength(3);
    expect(lines).toContain("landed in ledger 101");
    expect(lines.at(-1)).toContain("moved: 2 channels");
  });

  it("judges the time bound by the RPC's ledger close time, not the local clock", async () => {
    const chain = intactChain();
    chain.drops = true;
    const { ports } = harness(chain);
    // The RPC lags: its ledgers stop well before the bound while the local clock runs on.
    const frozen = Math.floor(Date.now() / 1_000);
    chain.closeTime = () => frozen;

    const error = await failure(
      runMoveKey(["--new-key", "stellar-testnet-2", "--send"], config, ports),
    );

    expect((error as Error).message).toContain("can't tell whether it landed");
    expect((error as Error).message).not.toContain("nothing moved");
  });

  it("says the move landed when the check after can't read the chain", async () => {
    const chain = intactChain();
    const { ports } = harness(chain);
    // The plan's four reads (two keys, two channels) answer; the check after's first read fails.
    chain.entriesFailAfter = 4;

    const error = await failure(
      runMoveKey(["--new-key", "stellar-testnet-2", "--send"], config, ports),
    );

    expect((error as Error).message).toContain("landed in ledger 101, but the check after");
    expect((error as Error).message).toContain("don't run the move again");
  });

  it("refuses an empty token, the old key as the new one, and unknown arguments", async () => {
    const chain = intactChain();

    expect(
      (
        (await failure(
          runMoveKey(["--new-key", "stellar-testnet-2"], config, harness(chain, "\n").ports),
        )) as Error
      ).message,
    ).toBe("no root token on stdin");
    expect(
      (
        (await failure(
          runMoveKey(["--new-key", "stellar-testnet"], config, harness(chain).ports),
        )) as Error
      ).message,
    ).toContain("names the old key");
    expect(
      (
        (await failure(
          runMoveKey(["--new-key", "x", "--token", "s.root"], config, harness(chain).ports),
        )) as Error
      ).message,
    ).toContain("unknown argument --token");
    expect(
      ((await failure(runMoveKey(["--send"], config, harness(chain).ports))) as Error).message,
    ).toContain("usage: move-key");
  });

  it("builds with the --fee it's given", async () => {
    const chain = intactChain();
    const { ports, lines } = harness(chain);

    await runMoveKey(["--new-key", "stellar-testnet-2", "--fee", "10000"], config, ports);

    expect(lines).toContain("fee 0.006 XLM");
  });

  it("refuses a fee that isn't a whole number of stroops", async () => {
    const chain = intactChain();
    for (const fee of ["0", "1.5", "-1", "abc"])
      expect(
        (
          (await failure(
            runMoveKey(
              ["--new-key", "stellar-testnet-2", "--fee", fee],
              config,
              harness(chain).ports,
            ),
          )) as Error
        ).message,
      ).toContain("--fee must be");
  });
});
