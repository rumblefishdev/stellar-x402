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

  add(address: string, over: Partial<ChainAccount> = {}): void {
    this.accounts.set(address, {
      balance: 100n * STROOPS_PER_XLM,
      masterWeight: 1,
      high: 0,
      signers: new Map(),
      seq: 7n,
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
      numSubEntries: a.signers.size,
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
      ext: new xdr.AccountEntryExt(0),
    });
  }

  private signedBy(tx: Transaction): Set<string> {
    const keys = new Set<string>();
    for (const sig of tx.signatures)
      for (const kp of [OLD_KP, NEW_KP])
        if (sig.hint().equals(kp.signatureHint()) && kp.verify(tx.hash(), sig.signature()))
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
    getLedgerEntries: (async (...keys: xdr.LedgerKey[]) => ({
      latestLedger: 100,
      entries: keys.flatMap((key) => {
        const address = StrKey.encodeEd25519PublicKey(key.account().accountId().ed25519());
        const a = this.accounts.get(address);
        return a ? [{ key, val: xdr.LedgerEntryData.account(this.entryOf(address, a)) }] : [];
      }),
    })) as unknown as MoveKeyPorts["rpc"]["getLedgerEntries"],
    sendTransaction: (async (tx: Transaction | FeeBumpTransaction) => {
      const t = tx as Transaction;
      this.sent.push(t);
      if (this.sendStatus) return { status: this.sendStatus, hash: "" };
      if (!this.drops) this.apply(t);
      return { status: "PENDING", hash: t.hash().toString("hex") };
    }) as unknown as MoveKeyPorts["rpc"]["sendTransaction"],
    getTransaction: (async () =>
      this.drops
        ? { status: "NOT_FOUND" }
        : { status: "SUCCESS", ledger: 101 }) as unknown as MoveKeyPorts["rpc"]["getTransaction"],
  };

  private apply(tx: Transaction): void {
    const keys = this.signedBy(tx);
    const sources = new Set([tx.source, ...tx.operations.map((op) => op.source ?? tx.source)]);
    for (const s of sources)
      if (!this.authorized(s, keys)) throw new Error(`tx_bad_auth: ${s} not authorized`);
    this.accounts.get(tx.source)!.seq += 1n;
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
      } else if (op.type === "accountMerge") {
        const from = this.accounts.get(source)!;
        this.accounts.get(op.destination)!.balance += from.balance;
        this.accounts.delete(source);
      }
    }
  }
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
        return (signer.address === OLD ? OLD_KP : NEW_KP).sign(hash);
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
