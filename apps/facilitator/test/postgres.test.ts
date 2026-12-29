import { randomBytes } from "node:crypto";
import { SEARCH_MODEL_ID } from "@stellar-x402/config";
import {
  PostgresAccountPlanStore,
  PostgresAccountUsageReader,
  PostgresSealedKeyStore,
} from "@stellar-x402/api-keys";
import {
  accountPlanStoreContract,
  accountUsageReaderContract,
  apiKeyStoreContract,
  payToChallengeStoreContract,
  payToOwnerStoreContract,
  sealedKeyStoreContract,
} from "@stellar-x402/api-keys/testing";
import { CATALOG_KEY_VERSION, searchFields } from "@stellar-x402/bazaar";
import { Keypair, Networks, StrKey, Transaction } from "@stellar/stellar-sdk";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import type { DiscoveryResource } from "@x402/extensions/bazaar";
import pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PostgresSpendStore, postgresStores } from "../src/adapters/postgres.js";
import { MIGRATIONS, migrate } from "../src/adapters/postgres-schema.js";
import { NON_FINAL_STATES } from "../src/adapters/rules.js";
import { createSearchCardRewrite } from "../src/catalog/search-cards.js";
import { main, migrateMain } from "../src/main.js";
import {
  HashConflictError,
  LEASE_SKEW_MARGIN_MS,
  LeaseFencedError,
  type NewSettlement,
  type Stores,
} from "../src/ports/index.js";
import { jsonLogger } from "../src/logger.js";
import { memoryMetrics } from "../src/metrics.js";
import { SETTLE_REASONS } from "../src/settlement/reasons.js";
import { createSettler, fingerprintOf, keyOf, type Submitter } from "../src/settlement/settle.js";
import type { Check } from "../src/settlement/verify.js";
import { registeredKey } from "./api-key.js";
import { testDatabase } from "./database.js";
import { transferPayload } from "./payment.js";
import {
  catalogAttemptStoreContract,
  catalogStoreContract,
  searchCardStoreContract,
  catalogSearchContract,
  catalogMeaningContract,
  catalogQualityContract,
  rateLimitStoreContract,
  settlement,
  holdLease,
  settlementStoreContract,
  spendStoreContract,
} from "./port-contracts.js";
import { hardened, rpcStub } from "./rpc-stub.js";
import { readCards, setVector, unitVector, vectorLiteral } from "./vectors.js";
import { signerEnv } from "./fake-openbao.js";

// `main()` checks its channel at startup, on the RPC it builds from `RPC_URLS`.
const bootSecret = Keypair.random().secret();
const bootChannel = Keypair.random().publicKey();
let rpc: Awaited<ReturnType<typeof rpcStub>>;
beforeAll(async () => {
  rpc = await rpcStub({ [bootChannel]: hardened(Keypair.fromSecret(bootSecret).publicKey()) });
});
afterAll(() => rpc.close());

/** One catalog entry, as the cataloger writes it after a settlement. */
const catalogEntry = () => ({
  key: {
    network: "stellar:testnet" as const,
    payTo: "GPAYTO",
    method: "GET",
    resourceUrl: "https://seller.example.com/data",
  },
  keyVersion: CATALOG_KEY_VERSION,
  ledger: 1,
  checkedAt: 1,
  resource: {
    resource: "https://seller.example.com/data",
    type: "http",
    x402Version: 2 as const,
    accepts: [],
    lastUpdated: "2026-10-08T00:00:00.000Z",
  },
});

/** The contract suites and the PostgreSQL-only cases (locks, pools, migrations). */
describe("PostgreSQL stores", () => {
  // More connections than the contracts' 10-way concurrent cases, so each runs on its own.
  const db = testDatabase(20);
  const { schema, pool, urlFor, poolFor } = db;
  let connections = 0;
  pool.on("connect", () => connections++);

  const stores = async (): Promise<Stores> => {
    await db.empty();
    return db.stores();
  };

  settlementStoreContract(async () => (await stores()).settlements);

  // Two settlers (0019 decision 11), as two instances during a
  // deploy overlap, sharing one PostgreSQL store.
  describe("two settlers on one store", () => {
    const HASH = "c".repeat(64);
    const requirements = {
      scheme: "exact",
      network: "stellar:testnet",
      asset: StrKey.encodeContract(Buffer.alloc(32, 7)),
      amount: "1000",
      payTo: Keypair.random().publicKey(),
      maxTimeoutSeconds: 60,
      extra: {},
    } satisfies PaymentRequirements;
    const payer = Keypair.random().publicKey();
    /**
     * Each test's own payment, so a call one test leaves running can't reach the next's (0084);
     * counted from 1000, as in the settle tests.
     */
    let nonces = 1_000;
    let nonce: string;
    let paymentPayload: PaymentPayload;
    beforeEach(() => {
      nonce = String(++nonces);
      paymentPayload = transferPayload(
        { payer, payTo: requirements.payTo, requirements },
        1_012,
        undefined,
        nonce,
      );
    });
    const check: Check = async (p) => ({
      response: { isValid: true, payer },
      verified: {
        transaction: new Transaction(
          (p.payload as { transaction: string }).transaction,
          Networks.TESTNET,
        ),
        payer,
        nonce,
        expirationLedger: 1_012,
        currentLedger: 1_000,
      },
    });

    /** Two settlers on the store, with one pool that signs and lands once `land()` is called. */
    async function twoSettlers(settleTimeoutMs = 2_000) {
      const { settlements } = await stores();
      // One lease for both: this is about the claim, not about which of them may send.
      const fence = await holdLease(settlements);
      let land!: () => void;
      const landed = new Promise<void>((resolve) => (land = resolve));
      const submit = vi.fn<Submitter["submit"]>(async (_call, opts = {}) => {
        await opts.onSigned?.(HASH, { maxTime: 2_000_000_000, maxLedger: 1_012 });
        await landed;
        return {
          status: "success",
          hash: HASH,
          channel: "GCHANNEL",
          ledger: 1_001,
          feeCharged: 41_000n,
          attempts: [{ hash: HASH, sent: "yes" }],
        };
      });
      const settler = () =>
        createSettler({
          network: "stellar:testnet",
          check,
          store: settlements,
          submitter: { submit },
          hooks: {
            beforeSubmit: async () => ({ allow: true }),
            onFinal: async () => {},
            onSuccess: async () => {},
            listingOf: () => undefined,
          },
          logger: jsonLogger("error"),
          metrics: memoryMetrics(),
          maxFeeStroops: 250_000n,
          settleTimeoutMs,
          budgetMs: 5_000,
          pollMs: 5,
          nonceUsed: async () => false,
          latestLedger: async () => 1_000,
          lease: () => fence,
        });
      return { a: settler(), b: settler(), submit, land, settlements };
    }

    it("claims once: one submits, and one success is answered across both", async () => {
      const { a, b, submit, land } = await twoSettlers();
      const answers = Promise.all([
        a(paymentPayload, requirements),
        b(paymentPayload, requirements),
      ]);
      await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
      land();
      const responses = (await answers).map((settled) => settled.response);
      expect(submit).toHaveBeenCalledTimes(1);
      expect(responses.filter((r) => r.success)).toHaveLength(1);
      expect(responses.filter((r) => !r.success)).toEqual([
        expect.objectContaining({ errorReason: SETTLE_REASONS.alreadySettled, transaction: HASH }),
      ]);
    });

    it("answers a repeat on the other settler settlement_pending while the first runs, then once", async () => {
      const { a, b, land, settlements } = await twoSettlers(50);
      const first = a(paymentPayload, requirements);
      const key = keyOf(paymentPayload, "stellar:testnet")!;
      await vi.waitFor(async () => expect((await settlements.get(key))?.hashes).toEqual([HASH]));
      expect((await b(paymentPayload, requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.pending,
        transaction: HASH,
      });
      land();
      expect((await first).response.success).toBe(true);
      expect((await b(paymentPayload, requirements)).response).toMatchObject({
        errorReason: SETTLE_REASONS.alreadySettled,
      });
      expect((await settlements.attempts(key)).map((attempt) => attempt.state)).toEqual(["landed"]);
    });
  });
  spendStoreContract(async () => (await stores()).spend);
  rateLimitStoreContract(async () => (await stores()).rateLimits);
  catalogStoreContract(async () => (await stores()).catalog);
  catalogAttemptStoreContract(async () => (await stores()).catalogAttempts);
  catalogSearchContract(async () => (await stores()).catalog);
  catalogMeaningContract(async () => ({
    catalog: (await stores()).catalog,
    setVector: (key, model, vector) => setVector(pool, key, model, vector),
  }));
  catalogQualityContract(async () => {
    const all = await stores();
    return {
      catalog: all.catalog,
      settlements: all.settlements,
      curation: all.curation,
      setVector: (key, model, vector) => setVector(pool, key, model, vector),
    };
  });
  searchCardStoreContract(async () => {
    const all = await stores();
    return { catalog: all.catalog, cards: all.searchCards };
  });
  apiKeyStoreContract(async () => (await stores()).apiKeys);
  payToOwnerStoreContract(async () => (await stores()).payToOwners);
  payToChallengeStoreContract(async () => {
    const all = await stores();
    return { challenges: all.payToChallenges, owners: all.payToOwners };
  });
  sealedKeyStoreContract(async () => ({
    registry: (await stores()).apiKeys,
    sealed: new PostgresSealedKeyStore(pool),
  }));
  accountPlanStoreContract(async () => {
    await db.empty();
    return new PostgresAccountPlanStore(pool);
  });
  accountUsageReaderContract(async () => {
    const { spend } = await stores();
    let reservations = 0;
    return {
      reader: new PostgresAccountUsageReader(pool),
      // Through the spend store, so the view reads the rows its count limit counts.
      pay: async (owner, at) => {
        const limits = [{ scope: `account:${owner}` as const, maxCount: 1_000, since: 0 }];
        const id = `r${reservations++}`;
        expect(await spend.reserve({ id, amount: 1n, limits, now: at })).toMatchObject({
          reserved: true,
        });
      },
    };
  });

  describe("an account's payments through the view (0107)", () => {
    const OWNER = "discord:412345678901234567";
    const SINCE = Date.UTC(2026, 10, 1);
    const limits = [
      { scope: `account:${OWNER}` as const, maxCount: 1_000, since: 0 },
      { scope: "free" as const, maxStroops: 1_000_000n, windowMs: 86_400_000 },
      { scope: "global" as const, maxStroops: 1_000_000n, windowMs: 86_400_000 },
    ];

    it("counts what the store's count limit counts: reserved and committed, never released", async () => {
      const { spend } = await stores();
      for (const id of ["reserved", "committed", "released"])
        await spend.reserve({ id, amount: 100n, limits, now: SINCE + 1 });
      await spend.commit("committed", 40n);
      await spend.release("released", SINCE + 2);
      // A reservation of the account alone, without the shared scopes, counts too.
      await spend.reserve({ id: "alone", amount: 100n, limits: limits.slice(0, 1), now: SINCE });
      // Other scopes' rows, and an account whose owner starts like this one's, count nothing.
      await spend.reserve({
        id: "other",
        amount: 100n,
        limits: [{ scope: `account:${OWNER}0`, maxCount: 1_000, since: 0 }, limits[2]!],
        now: SINCE,
      });
      const lastMonth = { scope: "account:discord:1" as const, maxCount: 1_000, since: 0 };
      await spend.reserve({ id: "last month", amount: 100n, limits: [lastMonth], now: SINCE - 1 });
      const reader = new PostgresAccountUsageReader(pool);
      expect(await reader.paymentsSince(OWNER, SINCE)).toBe(3);
      // The view finds an account's scope rows through its `spend_scopes` row, which the pruner
      // keeps while the scope has a reservation after its cutoff: a horizon that covers the month
      // leaves the month's count whole, and takes only the scopes it emptied.
      expect(await spend.prune(SINCE, 1_000)).toBe(1);
      expect(await spend.pruneScopes(SINCE, 1_000)).toBe(1);
      expect(await reader.paymentsSince(OWNER, SINCE)).toBe(3);
      expect(await reader.paymentsSince("discord:1", 0)).toBe(0);
      // The store refuses the next one at a limit of 3, so the two agree.
      expect(
        await spend.reserve({
          id: "fourth",
          amount: 1n,
          limits: [{ scope: `account:${OWNER}`, maxCount: 3, since: SINCE }],
          now: SINCE + 3,
        }),
      ).toEqual({ reserved: false, scope: `account:${OWNER}`, limit: "count" });
    });

    it("needs no more than SELECT on account_plans and account_usage, the portal's grants", async () => {
      const { spend } = await stores();
      const plans = new PostgresAccountPlanStore(pool);
      await plans.setPlan({ owner: OWNER, plan: "basic", now: 1, setBy: "operator:a" });
      await spend.reserve({ id: "a", amount: 100n, limits, now: SINCE });
      const role = `${schema}_portal`;
      await holding(async (client) => {
        // In the transaction `holding` rolls back, so the role never outlives the test.
        await client.query(`CREATE ROLE ${role} NOLOGIN`);
        await client.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
        await client.query(`GRANT SELECT ON account_plans, account_usage TO ${role}`);
        await client.query(`SET LOCAL ROLE ${role}`);
        expect(await new PostgresAccountPlanStore(client).planOf(OWNER)).toBe("basic");
        expect(await new PostgresAccountUsageReader(client).paymentsSince(OWNER, SINCE)).toBe(1);
        // And the role really is that narrow: the view's tables are out of its reach.
        await expect(client.query("SELECT 1 FROM spend_reservation_scopes")).rejects.toThrow(
          /permission denied/,
        );
      });
    });
  });

  describe("the sealed store's revoke beside an issue for the same owner (0106)", () => {
    const OWNER = "discord:412345678901234567";
    const OLD = "a".repeat(64);
    const NEW = "b".repeat(64);
    const COPY_OLD = Buffer.from("sealed copy of a");
    const COPY_NEW = Buffer.from("sealed copy of b");
    const copies = async () =>
      (
        await pool.query<{ key_hash: string }>(
          "SELECT key_hash FROM api_key_copies ORDER BY key_hash",
        )
      ).rows.map((row) => row.key_hash);

    /** `pool`, but each client runs `between` once, just before a revoke deletes copies. */
    const pausedBeforeDelete = (between: () => Promise<unknown>) =>
      ({
        connect: async () => {
          const client = await pool.connect();
          return {
            query: async (text: string, values?: unknown[]) => {
              if (text.includes("DELETE FROM api_key_copies")) await between();
              return client.query(text, values);
            },
            release: () => client.release(),
          };
        },
      }) as unknown as pg.Pool;

    it("never deletes the copy of a key an issue committed between its two statements", async () => {
      await db.empty();
      const sealed = new PostgresSealedKeyStore(pool);
      // The owner's last key is revoked already, so the revoke below revokes nothing and holds no
      // lock that would make the issue wait: it commits between the UPDATE and the DELETE.
      await sealed.issue({ hash: OLD, owner: OWNER, sealed: COPY_OLD, now: 1_000 });
      await sealed.revoke(OWNER, 2_000);
      let issued: boolean | undefined;
      const racing = new PostgresSealedKeyStore(
        pausedBeforeDelete(async () => {
          issued = await sealed.issue({ hash: NEW, owner: OWNER, sealed: COPY_NEW, now: 3_000 });
        }),
      );
      expect(await racing.revoke(OWNER, 3_000)).toBe(false);
      expect(issued).toBe(true);
      expect(await sealed.keysOf(OWNER)).toEqual({
        active: { hash: NEW, createdAt: 3_000, sealed: COPY_NEW },
        lastRevokedAt: 2_000,
      });
      expect(await copies()).toEqual([NEW]);
    });

    it("still deletes the copy a revoke by the registry alone left behind", async () => {
      const { apiKeys } = await stores();
      const sealed = new PostgresSealedKeyStore(pool);
      await sealed.issue({ hash: OLD, owner: OWNER, sealed: COPY_OLD, now: 1_000 });
      // The operator's script revokes through the registry, which knows nothing of copies.
      await apiKeys.revoke(OWNER, 2_000);
      await sealed.issue({ hash: NEW, owner: OWNER, sealed: COPY_NEW, now: 3_000 });
      expect(await copies()).toEqual([OLD, NEW]);
      expect(await sealed.revoke(OWNER, 4_000)).toBe(true);
      expect(await copies()).toEqual([]);
    });
  });

  /**
   * Resolves the pid of a backend waiting on a lock `holder` holds, once one is. Other test files
   * share the database, so a lock wait of theirs doesn't count.
   */
  const lockWaiter = async (holder: pg.PoolClient): Promise<number> => {
    const held = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
    for (;;) {
      const { rows } = await pool.query<{ pid: number }>(
        `SELECT pid FROM pg_stat_activity
         WHERE datname = current_database() AND wait_event_type = 'Lock'
           AND $1 = ANY(pg_blocking_pids(pid))`,
        [held.rows[0]!.pid],
      );
      if (rows[0]) return rows[0].pid;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  /** Runs `fn` in a transaction on its own connection; `fn` decides when it ends. */
  const holding = async (fn: (client: pg.PoolClient) => Promise<void>) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await fn(client);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  };

  // 0071: the lease row's `FOR KEY SHARE` orders a takeover against the hash's write.
  it("makes a takeover wait until a hash under the old token is stored", async () => {
    const { settlements } = await stores();
    const NAME = "stellar:testnet:channels";
    const lease = (await settlements.acquireLease(NAME, "a", 1_000, 0))!;
    const s = settlement("1");
    await settlements.claim(s);
    const order: string[] = [];
    await holding(async (client) => {
      // Holds the record, so addHash waits there, its lease row already locked.
      await client.query("SELECT 1 FROM settlements WHERE key = $1 FOR UPDATE", [s.key]);
      const adding = settlements.addHash(s.key, "h1", lease, 3_000).then((added) => {
        order.push("added");
        return added;
      });
      await lockWaiter(client);
      const taking = settlements
        .acquireLease(NAME, "b", 1_000, 1_001 + LEASE_SKEW_MARGIN_MS)
        .then((taken) => {
          order.push("taken");
          return taken;
        });
      // The takeover waits on addHash's lock on the lease row, not on this transaction.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(order).toEqual([]);
      await client.query("COMMIT");
      expect(await adding).toBe(true);
      expect((await taking)?.token).not.toBe(lease.token);
    });
    expect(await settlements.get(s.key)).toMatchObject({ state: "signed", hashes: ["h1"] });
  });

  it("lets a renewal through while addHash holds the lease row (0071 decision 16)", async () => {
    const { settlements } = await stores();
    const NAME = "stellar:testnet:channels";
    const lease = (await settlements.acquireLease(NAME, "a", 1_000, 0))!;
    const s = settlement("1");
    await settlements.claim(s);
    await holding(async (client) => {
      // Holds the record, so addHash waits there with the lease row locked.
      await client.query("SELECT 1 FROM settlements WHERE key = $1 FOR UPDATE", [s.key]);
      const adding = settlements.addHash(s.key, "h1", lease, 3_000);
      await lockWaiter(client);
      // A renewal changes only `expires_at`, so `FOR KEY SHARE` doesn't hold it up.
      const renewed = await Promise.race([
        settlements.renewLease(NAME, "a", 1_000, 500),
        new Promise((resolve) => setTimeout(() => resolve("waited"), 2_000)),
      ]);
      expect(renewed).toBe(true);
      await client.query("COMMIT");
      expect(await adding).toBe(true);
    });
  });

  it("refuses a hash when a takeover commits while addHash waits on the lease row", async () => {
    const { settlements } = await stores();
    const NAME = "stellar:testnet:channels";
    const lease = (await settlements.acquireLease(NAME, "a", 1_000, 0))!;
    const s = settlement("1");
    await settlements.claim(s);
    await holding(async (client) => {
      // A takeover as its UPDATE runs, holding the lease row.
      await client.query(
        "UPDATE leases SET holder = 'b', token = gen_random_uuid() WHERE name = $1",
        [NAME],
      );
      // Asserted before the `COMMIT`, or a rejection that comes first is unhandled.
      const adding = expect(settlements.addHash(s.key, "h1", lease, 3_000)).rejects.toBeInstanceOf(
        LeaseFencedError,
      );
      await lockWaiter(client);
      await client.query("COMMIT");
      await adding;
    });
    expect(await settlements.get(s.key)).toMatchObject({ state: "claimed", hashes: [] });
  });

  it("rejects a hash another record's insert commits while addHash waits on it", async () => {
    const { settlements } = await stores();
    const [s1, s2] = [settlement("1"), settlement("2")];
    await settlements.claim(s1);
    await settlements.claim(s2);
    await holding(async (client) => {
      await client.query("INSERT INTO settlement_hashes (hash, key) VALUES ('h1', $1)", [s1.key]);
      // Asserted before the `COMMIT`, or a rejection that comes first is unhandled.
      const adding = expect(
        settlements.addHash(s2.key, "h1", await holdLease(settlements), 3_000),
      ).rejects.toBeInstanceOf(HashConflictError);
      await lockWaiter(client);
      await client.query("COMMIT");
      await adding;
    });
  });

  it("adds a hash, and keeps the state, when a transition commits while addHash waits", async () => {
    const { settlements } = await stores();
    const { key } = settlement("1");
    await settlements.claim(settlement("1"));
    await holding(async (client) => {
      // A transition claimed → pending, as its UPDATE runs, holding the record's lock.
      await client.query(
        "UPDATE settlements SET state = 'pending', updated_at = 2500 WHERE key = $1",
        [key],
      );
      const adding = settlements.addHash(key, "h1", await holdLease(settlements), 3_000);
      await lockWaiter(client);
      await client.query("COMMIT");
      expect(await adding).toBe(true);
    });
    // `claimed → signed` applies to the state after the wait, so `pending` doesn't move back.
    expect(await settlements.get(key)).toMatchObject({
      state: "pending",
      hashes: ["h1"],
      updatedAt: 3_000,
    });
  });

  it("returns the hashes committed while transition waited on the record", async () => {
    const { settlements } = await stores();
    const { key } = settlement("1");
    await settlements.claim(settlement("1"));
    await settlements.addHash(key, "h1", await holdLease(settlements), 2_000);
    await settlements.transition(key, "signed", { state: "pending", updatedAt: 2_500 });
    await holding(async (client) => {
      await client.query("SELECT 1 FROM settlements WHERE key = $1 FOR UPDATE", [key]);
      await client.query("INSERT INTO settlement_hashes (hash, key) VALUES ('h2', $1)", [key]);
      const moving = settlements.transition(key, "pending", {
        state: "success",
        ledger: 1,
        updatedAt: 3_000,
      });
      await lockWaiter(client);
      await client.query("COMMIT");
      expect(await moving).toMatchObject({ state: "success", hashes: ["h1", "h2"] });
    });
  });

  describe("one non-final settlement per payer and asset (0024)", () => {
    const [s1, s2, s3] = ["1", "2", "3"].map((nonce) =>
      settlement(nonce, "stellar:testnet", "CONE"),
    ) as [NewSettlement, NewSettlement, NewSettlement];
    const inFlight = async () =>
      (await pool.query<{ key: string }>("SELECT key FROM settlement_in_flight")).rows.map(
        (row) => row.key,
      );

    it("takes over a row whose settlement is final or missing", async () => {
      // A release before 0008 ends a record without deleting its row.
      const { settlements } = await stores();
      await settlements.claim(s1);
      await pool.query("UPDATE settlements SET state = 'success' WHERE key = $1", [s1.key]);
      expect(await settlements.claim(s2)).toMatchObject({ claimed: true });
      expect(await inFlight()).toEqual([s2.key]);
      // A row naming no record.
      await stores();
      await pool.query(
        `INSERT INTO settlement_in_flight (network, payer, asset, key)
         VALUES ('stellar:testnet', $1, 'CONE', 'stellar:testnet:GPAYER:gone')`,
        [s1.payer],
      );
      expect(await settlements.claim(s3)).toMatchObject({ claimed: true });
      expect(await inFlight()).toEqual([s3.key]);
    });

    it("answers busy to a claim that waited on another key's claim of the payer and asset", async () => {
      // The waiting claim's first statement began before the winner committed, so it can't see
      // the winner's record: it must read it again before it calls the row's record missing.
      const { settlements } = await stores();
      await holding(async (client) => {
        await client.query(
          `INSERT INTO settlements (key, network, payer, nonce, fingerprint, state, payment_payload,
             payment_requirements, created_at, updated_at)
           VALUES ($1, 'stellar:testnet', $2, '1', 'fp', 'claimed', '{}', $3, 1, 1)`,
          [s1.key, s1.payer, JSON.stringify(s1.paymentRequirements)],
        );
        await client.query(
          `INSERT INTO settlement_in_flight (network, payer, asset, key)
           VALUES ('stellar:testnet', $1, 'CONE', $2)`,
          [s1.payer, s1.key],
        );
        const claiming = settlements.claim(s2);
        await lockWaiter(client);
        await client.query("COMMIT");
        expect(await claiming).toEqual({ claimed: false, busy: s1.key });
      });
      expect(await settlements.get(s2.key)).toBeUndefined();
      expect(await inFlight()).toEqual([s1.key]);
    });

    it("claims once the blocker's final transition it waited on commits", async () => {
      const { settlements } = await stores();
      await settlements.claim(s1);
      await holding(async (client) => {
        // What `transition` to a final state writes, held open.
        await client.query("UPDATE settlements SET state = 'rejected' WHERE key = $1", [s1.key]);
        await client.query("DELETE FROM settlement_in_flight WHERE key = $1", [s1.key]);
        const claiming = settlements.claim(s2);
        await lockWaiter(client);
        await client.query("COMMIT");
        expect(await claiming).toMatchObject({ claimed: true });
      });
      expect(await inFlight()).toEqual([s2.key]);
    });

    it("deletes the row on a final transition only while it still names the record", async () => {
      const { settlements } = await stores();
      await settlements.claim(s1);
      await holding(async (client) => {
        // Another key takes the row while the final write of s1 waits on it.
        await client.query("UPDATE settlement_in_flight SET key = $1", [s2.key]);
        const ending = settlements.transition(s1.key, "claimed", {
          state: "expired",
          updatedAt: 3_000,
        });
        await lockWaiter(client);
        await client.query("COMMIT");
        expect(await ending).toMatchObject({ state: "expired" });
      });
      expect(await inFlight()).toEqual([s2.key]);
    });
  });

  it("fails a transaction whose connection drops, keeps running, and drops the connection", async () => {
    await stores();
    // One connection, so the calls after the drop must reuse it or replace it.
    const single = poolFor(schema, 1);
    try {
      const { settlements, spend } = postgresStores(single);
      const limits = [{ scope: "global" as const, maxStroops: 10n, windowMs: 1_000 }];
      await holding(async (client) => {
        await client.query("INSERT INTO spend_scopes (scope) VALUES ('global')");
        // Watched before the drop: its rejection can arrive before the terminating query answers.
        const failing = expect(
          spend.reserve({ id: "a", amount: 1n, limits, now: 0 }),
        ).rejects.toThrow();
        await pool.query("SELECT pg_terminate_backend($1)", [await lockWaiter(client)]);
        await failing;
      });
      expect(await spend.reserve({ id: "b", amount: 1n, limits, now: 0 })).toMatchObject({
        reserved: true,
      });
      expect((await settlements.claim(settlement("1"))).claimed).toBe(true);
    } finally {
      await single.end();
    }
  });

  it("drops a live connection whose ROLLBACK failed, so its open transaction isn't reused", async () => {
    await stores();
    const single = poolFor(schema, 1);
    const query = pg.Client.prototype.query;
    const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
      this: pg.Client,
      ...args: unknown[]
    ) {
      if (args[0] === "ROLLBACK") return Promise.reject(new Error("ROLLBACK failed"));
      return (query as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof query);
    try {
      const { settlements, spend } = postgresStores(single);
      // Over the limit, so the transaction rolls back, and the stubbed ROLLBACK fails.
      const limits = [{ scope: "global" as const, maxStroops: 0n, windowMs: 1_000 }];
      expect(await spend.reserve({ id: "a", amount: 1n, limits, now: 0 })).toEqual({
        reserved: false,
        scope: "global",
        limit: "stroops",
      });
      spy.mockRestore();
      expect(single.totalCount).toBe(0);
      // A reused connection would run this inside the still-open transaction, never committed.
      expect((await settlements.claim(settlement("1"))).claimed).toBe(true);
      const { rows } = await pool.query("SELECT key FROM settlements");
      expect(rows).toHaveLength(1);
    } finally {
      spy.mockRestore();
      await single.end();
    }
  });

  it("keeps reservations queued on the scope lock from starving the other stores", async () => {
    await stores();
    await pool.query("INSERT INTO spend_scopes (scope) VALUES ('global')");
    const main = poolFor(schema, 2);
    const reserving = poolFor(schema, 1);
    try {
      const { settlements, spend } = postgresStores(main, { reserve: reserving });
      const limits = [{ scope: "global" as const, maxStroops: 10n, windowMs: 1_000 }];
      let queued: Promise<unknown>[] = [];
      await holding(async (client) => {
        await client.query("SELECT scope FROM spend_scopes WHERE scope = 'global' FOR UPDATE");
        // More reservations than the main pool has connections, all waiting on the lock.
        queued = ["a", "b", "c"].map((id) => spend.reserve({ id, amount: 1n, limits, now: 0 }));
        await lockWaiter(client);
        const started = Date.now();
        expect((await settlements.claim(settlement("1"))).claimed).toBe(true);
        expect(Date.now() - started).toBeLessThan(1_000);
      });
      await Promise.allSettled(queued);
    } finally {
      await main.end();
      await reserving.end();
    }
  });

  it("keeps hits queued on one key's lock from starving the other stores", async () => {
    await stores();
    await pool.query("INSERT INTO rate_limits (key, count, reset_at) VALUES ('k', 1, 60000)");
    const main = poolFor(schema, 2);
    const limiting = poolFor(schema, 1);
    try {
      const { settlements, rateLimits } = postgresStores(main, { rateLimits: limiting });
      let queued: Promise<unknown>[] = [];
      await holding(async (client) => {
        await client.query("SELECT key FROM rate_limits WHERE key = 'k' FOR UPDATE");
        // One client's flood: more hits on its key than the main pool has connections.
        queued = [0, 1, 2].map(() => rateLimits.hit("k", 60_000, 0));
        await lockWaiter(client);
        const started = Date.now();
        expect((await settlements.claim(settlement("1"))).claimed).toBe(true);
        expect(Date.now() - started).toBeLessThan(1_000);
      });
      await Promise.allSettled(queued);
    } finally {
      await main.end();
      await limiting.end();
    }
  });

  it("keeps registry reads queued on their pool from starving the rate limiter", async () => {
    await stores();
    const main = poolFor(schema, 2);
    const limiting = poolFor(schema, 1);
    const registry = poolFor(schema, 1);
    try {
      const { apiKeys, rateLimits } = postgresStores(main, {
        rateLimits: limiting,
        apiKeys: registry,
      });
      // A flood of made-up keys: the registry's pool has no connection left for the next read.
      const held = await registry.connect();
      let queued: Promise<unknown>[] = [];
      try {
        queued = [0, 1, 2].map(() => apiKeys.ownerOf("0".repeat(64)));
        expect(registry.waitingCount).toBe(3);
        const started = Date.now();
        expect((await rateLimits.hit("k", 60_000, 0)).count).toBe(1);
        expect(Date.now() - started).toBeLessThan(1_000);
        expect(registry.waitingCount).toBe(3);
      } finally {
        held.release();
      }
      expect(await Promise.all(queued)).toEqual([undefined, undefined, undefined]);
    } finally {
      await main.end();
      await limiting.end();
      await registry.end();
    }
  });

  it("gives up a reservation that waits on the scope lock too long", async () => {
    const { spend } = await stores();
    await pool.query("INSERT INTO spend_scopes (scope) VALUES ('global')");
    const limits = [{ scope: "global" as const, maxStroops: 10n, windowMs: 1_000 }];
    await holding(async (client) => {
      await client.query("SELECT scope FROM spend_scopes WHERE scope = 'global' FOR UPDATE");
      await expect(spend.reserve({ id: "a", amount: 1n, limits, now: 0 })).rejects.toMatchObject({
        code: "55P03",
      });
    });
    expect(await spend.reserve({ id: "a", amount: 1n, limits, now: 0 })).toMatchObject({
      reserved: true,
    });
  });

  it("runs every statement at Read Committed under a stricter server default", async () => {
    await stores();
    const strict = poolFor(schema, 20, "-c default_transaction_isolation=serializable");
    try {
      const { rows } = await strict.query("SHOW transaction_isolation");
      expect(rows).toEqual([{ transaction_isolation: "read committed" }]);
      const { settlements } = postgresStores(strict);
      const s = settlement("1");
      const results = await Promise.all(Array.from({ length: 10 }, () => settlements.claim(s)));
      expect(results.filter((result) => result.claimed)).toHaveLength(1);
    } finally {
      await strict.end();
    }
  });

  it("closes a connection that can't set Read Committed, before anyone uses it", async () => {
    const strict = poolFor(schema, 1, "-c default_transaction_isolation=serializable");
    const query = pg.Client.prototype.query;
    const cause = new Error("SET failed");
    const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (
      this: pg.Client,
      ...args: unknown[]
    ) {
      if (typeof args[0] === "string" && args[0].startsWith("SET SESSION")) {
        return Promise.reject(cause);
      }
      return (query as (...a: unknown[]) => unknown).apply(this, args);
    } as typeof query);
    try {
      await expect(strict.query("SELECT 1")).rejects.toThrow(
        expect.objectContaining({
          message: "could not set Read Committed on a new connection",
          cause,
        }),
      );
      expect(strict.totalCount).toBe(0);
      spy.mockRestore();
      const { rows } = await strict.query("SHOW transaction_isolation");
      expect(rows).toEqual([{ transaction_isolation: "read committed" }]);
    } finally {
      spy.mockRestore();
      await strict.end();
    }
  });

  it("ran the concurrent cases on separate connections", () => {
    expect(connections).toBeGreaterThanOrEqual(10);
  });

  it("boots main() with reserves, limits and listings on their own pools, catalog writes and pruning on the main one, a short timeout for listings, and ends them", async () => {
    await stores();
    const app = await main({
      DATABASE_URL: urlFor(schema),
      ...signerEnv(Keypair.fromSecret(bootSecret).publicKey()),
      CLIENT_IP: "socket",
      SEARCH_MODEL_URL: "http://127.0.0.1:9",
      CHANNELS: bootChannel,
      RPC_URLS: rpc.url,
      PORT: "0",
      LISTEN_HOST: "127.0.0.1",
      LOG_LEVEL: "error",
    });
    const pools = app.pools;
    expect(pools).toBeDefined();
    try {
      // The startup sweep reads the settlements on the main pool, and only there; so does the
      // search card rewrite.
      await app.reconciled;
      // The vector pass waits for a model that never answers here, so it reads no card meanwhile.
      await app.searchCardsRewritten;
      const main = pools?.main.totalCount;
      expect(main).toBeGreaterThan(0);
      const limits = [{ scope: "global" as const, maxStroops: 10n, windowMs: 1_000 }];
      // Nothing but the main pool served the sweep.
      expect([
        pools?.reserve.totalCount,
        pools?.rateLimits.totalCount,
        pools?.discovery.totalCount,
      ]).toEqual([0, 0, 0]);
      // Checkouts, not connections: a pool reuses an idle connection, so only a checkout shows
      // which pool a call ran on once the pool has one.
      const checkouts = { main: 0, reserve: 0, rateLimits: 0, discovery: 0 };
      const names = Object.keys(checkouts) as (keyof typeof checkouts)[];
      for (const name of names) pools?.[name].on("acquire", () => checkouts[name]++);
      const ranOn = async (call: () => Promise<unknown>) => {
        const before = { ...checkouts };
        await call();
        return names.filter((name) => checkouts[name] > before[name]);
      };
      expect(
        await ranOn(() => app.stores.spend.reserve({ id: "a", amount: 1n, limits, now: 0 })),
      ).toEqual(["reserve"]);
      expect(await ranOn(() => app.stores.rateLimits.hit("k", 60_000, 0))).toEqual(["rateLimits"]);
      expect(
        await ranOn(() => app.stores.catalog.list({ limit: 1, offset: 0 }, Date.now())),
      ).toEqual(["discovery"]);
      // Catalog writes come from `/settle`, so they stay off the public listings' pool.
      expect(await ranOn(() => app.stores.catalog.upsert(catalogEntry()))).toEqual(["main"]);
      expect(await ranOn(() => app.stores.settlements.claim(settlement("1")))).toEqual(["main"]);
      // A flood's pruning takes no connection from `hit` or `reserve` (decision 9).
      expect(await ranOn(() => app.stores.rateLimits.prune(0, 10))).toEqual(["main"]);
      expect(await ranOn(() => app.stores.spend.prune(0, 10))).toEqual(["main"]);
      // Only the public listings' pool cuts a statement off early.
      const timeouts = await Promise.all(
        names.map(async (name) => {
          const shown = await pools?.[name].query<{ statement_timeout: string }>(
            "SHOW statement_timeout",
          );
          return shown?.rows[0]?.statement_timeout;
        }),
      );
      expect(timeouts).toEqual(["10s", "10s", "10s", "2s"]);
    } finally {
      await app.close();
    }
    expect([
      pools?.main.ended,
      pools?.reserve.ended,
      pools?.rateLimits.ended,
      pools?.discovery.ended,
    ]).toEqual([true, true, true, true]);
  });

  it("answers main()'s /settle from the PostgreSQL record", async () => {
    // A repeat is answered from its record before any check or RPC call, so only a `/settle` wired
    // to these stores gives this answer; on other stores it would start a new settlement.
    const all = await stores();
    const { settlements } = all;
    const requirements = {
      scheme: "exact",
      network: "stellar:testnet",
      asset: StrKey.encodeContract(Buffer.alloc(32, 7)),
      amount: "1000",
      payTo: Keypair.random().publicKey(),
      maxTimeoutSeconds: 60,
      extra: {},
    } satisfies PaymentRequirements;
    const payer = Keypair.random().publicKey();
    const paymentPayload = transferPayload(
      { payer, payTo: requirements.payTo, requirements },
      1_000,
    );
    const key = keyOf(paymentPayload, "stellar:testnet");
    if (!key) throw new Error("the payload has no settlement key");
    const now = Date.now();
    await settlements.claim({
      key,
      network: "stellar:testnet",
      payer,
      nonce: "7",
      fingerprint: fingerprintOf(paymentPayload, requirements),
      paymentPayload,
      paymentRequirements: requirements,
      createdAt: now,
    });
    await settlements.addHash(key, "h1", await holdLease(settlements), now);
    await settlements.transition(key, "signed", { state: "success", updatedAt: now });
    const app = await main({
      DATABASE_URL: urlFor(schema),
      ...signerEnv(Keypair.fromSecret(bootSecret).publicKey()),
      CLIENT_IP: "socket",
      SEARCH_MODEL_URL: "http://127.0.0.1:9",
      CHANNELS: bootChannel,
      RPC_URLS: rpc.url,
      PORT: "0",
      LISTEN_HOST: "127.0.0.1",
      LOG_LEVEL: "error",
    });
    try {
      await app.reconciled;
      const response = await fetch(`http://127.0.0.1:${app.port}/settle`, {
        method: "POST",
        headers: { "content-type": "application/json", ...(await registeredKey(all)) },
        body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: requirements }),
      });
      expect(await response.json()).toEqual({
        success: true,
        transaction: "h1",
        network: "stellar:testnet",
        payer,
      });
      expect((await settlements.get(key))?.successAnsweredAt).toEqual(expect.any(Number));
    } finally {
      await app.close();
    }
  });

  it("lets only one of two main() processes on one database settle, and the other take over once the first stops (0025)", async () => {
    await stores();
    const env = {
      DATABASE_URL: urlFor(schema),
      ...signerEnv(Keypair.fromSecret(bootSecret).publicKey()),
      CLIENT_IP: "socket",
      SEARCH_MODEL_URL: "http://127.0.0.1:9",
      CHANNELS: bootChannel,
      RPC_URLS: rpc.url,
      PORT: "0",
      LISTEN_HOST: "127.0.0.1",
      LOG_LEVEL: "error",
      LEASE_TTL_MS: "1000",
    };
    // An empty body: 400 from a process that holds the lease, 503 before reading it from one that
    // doesn't.
    const settleStatus = async (port: number) =>
      (
        await fetch(`http://127.0.0.1:${port}/settle`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        })
      ).status;
    const first = await main(env);
    const second = await main(env);
    try {
      expect([await settleStatus(first.port), await settleStatus(second.port)]).toEqual([400, 503]);
      // The first stops cleanly and gives the lease up, so the second takes it at its next
      // attempt, a third of the TTL, instead of after the TTL.
      await first.close();
      const deadline = Date.now() + 1_000;
      while ((await settleStatus(second.port)) === 503 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(await settleStatus(second.port)).toBe(400);
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  });

  it("closes once when two signals call close()", async () => {
    const app = await main({
      DATABASE_URL: urlFor(schema),
      ...signerEnv(Keypair.fromSecret(bootSecret).publicKey()),
      CLIENT_IP: "socket",
      SEARCH_MODEL_URL: "http://127.0.0.1:9",
      CHANNELS: bootChannel,
      RPC_URLS: rpc.url,
      PORT: "0",
      LISTEN_HOST: "127.0.0.1",
      LOG_LEVEL: "error",
    });
    // SIGTERM then SIGINT: the second call waits for the first instead of ending the pools early.
    const [first, second] = [app.close(), app.close()];
    expect(second).toBe(first);
    await first;
    expect(app.pools?.main.ended).toBe(true);
  });

  it("applies every migration once, in order", async () => {
    expect(db.applied).toEqual(MIGRATIONS.map((migration) => migration.name));
    expect(await migrate(pool)).toEqual([]);
    const { rows } = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = 'settlements_non_final'",
      [schema],
    );
    for (const state of NON_FINAL_STATES) expect(rows[0]?.indexdef).toContain(`'${state}'`);
    // `release` cascades by `id`, which the `(scope, id)` primary key can't look up.
    const byId = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = 'spend_reservation_scopes'",
      [schema],
    );
    expect(byId.rows.map((row) => row.indexdef)).toContainEqual(expect.stringMatching(/\(id\)$/));
    // A listing's `type` filter, matched or not, would otherwise scan the whole catalog twice.
    const catalog = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = 'catalog'",
      [schema],
    );
    expect(catalog.rows.map((row) => row.indexdef)).toContainEqual(
      expect.stringMatching(/\(type, seq\)$/),
    );
  });

  it("0013_api_keys: the table refuses what the adapter refuses, for a row written past it (0105)", async () => {
    await db.empty();
    const insert = (row: Record<string, unknown>) => {
      const full = { key_hash: "a".repeat(64), owner: "operator:acme", created_at: 1, ...row };
      const columns = Object.keys(full);
      const params = columns.map((_, i) => `$${i + 1}`);
      return pool.query(
        `INSERT INTO api_keys (${columns.join(", ")}) VALUES (${params.join(", ")})`,
        Object.values(full),
      );
    };
    // A key in the hash column, an owner outside `<kind>:<id>`, and a state at odds with its time.
    await expect(insert({ key_hash: `x402_${"k".repeat(43)}` })).rejects.toThrow(/check/);
    await expect(insert({ owner: "acme" })).rejects.toThrow(/check/);
    await expect(insert({ owner: `operator:${"a".repeat(120)}` })).rejects.toThrow(/check/);
    await expect(insert({ state: "paused" })).rejects.toThrow(/check/);
    await expect(insert({ state: "revoked" })).rejects.toThrow(/check/);
    await expect(insert({ revoked_at: 2 })).rejects.toThrow(/check/);
    // One active key per owner, and any number of revoked ones.
    await insert({});
    await expect(insert({ key_hash: "b".repeat(64) })).rejects.toThrow(/api_keys_one_active/);
    await insert({ key_hash: "c".repeat(64), state: "revoked", revoked_at: 2 });
    await insert({ key_hash: "d".repeat(64), state: "revoked", revoked_at: 3 });
    const { rows } = await pool.query("SELECT count(*)::int AS count FROM api_keys");
    expect(rows).toEqual([{ count: 3 }]);
  });

  it("0014_api_key_copies: a copy belongs to a key the registry holds, and is neither empty nor long (0106)", async () => {
    await db.empty();
    const copy = (hash: string, sealed: Buffer) =>
      pool.query("INSERT INTO api_key_copies (key_hash, sealed) VALUES ($1, $2)", [hash, sealed]);
    await expect(copy("a".repeat(64), Buffer.from("x"))).rejects.toThrow(/foreign key/);
    await pool.query(
      "INSERT INTO api_keys (key_hash, owner, created_at) VALUES ($1, 'discord:1', 1)",
      ["a".repeat(64)],
    );
    await expect(copy("a".repeat(64), Buffer.alloc(0))).rejects.toThrow(/check/);
    await expect(copy("a".repeat(64), Buffer.alloc(1025))).rejects.toThrow(/check/);
    await copy("a".repeat(64), Buffer.alloc(1024));
    await expect(copy("a".repeat(64), Buffer.from("x"))).rejects.toThrow(/api_key_copies_pkey/);
  });

  it("0017_catalog_search: weights a card's four fields A to D, and drops it with its listing (0120)", async () => {
    await db.empty();
    const { rows: listing } = await pool.query<{ seq: string }>(
      `INSERT INTO catalog (network, pay_to, method, resource_url, key_version, ledger, checked_at,
         resource, type, extension_keys)
       VALUES ('stellar:testnet', 'G', 'GET', 'https://a.example/x', 1, NULL, 1, '{}', 'http', '{}')
       RETURNING seq`,
    );
    const seq = listing[0]!.seq;
    await pool.query(
      `INSERT INTO catalog_search (seq, name, tags, description, parameters)
       VALUES ($1, 'Tides', 'ocean', 'Weather', 'city')`,
      [seq],
    );
    const words = await pool.query("SELECT words::text FROM catalog_search WHERE seq = $1", [seq]);
    expect(words.rows[0].words).toBe("'citi':4 'ocean':2B 'tide':1A 'weather':3C");
    const index = await pool.query(
      "SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'catalog_search_words'",
    );
    expect(index.rows[0].indexdef).toContain("USING gin (words)");
    // A card for a listing the catalog doesn't hold is refused.
    await expect(
      pool.query(
        `INSERT INTO catalog_search (seq, name, tags, description, parameters)
         VALUES (-1, '', '', '', '')`,
      ),
    ).rejects.toThrow(/foreign key/);
    // The store writes each field of the listing's card to its column.
    await db.stores().searchCards.write({ seq, resource: {} as DiscoveryResource });
    const card = await pool.query(
      "SELECT name, tags, description, parameters, host FROM catalog_search WHERE seq = $1",
      [seq],
    );
    expect(card.rows).toEqual([searchFields({} as DiscoveryResource)]);
    await pool.query("DELETE FROM catalog WHERE seq = $1", [seq]);
    const left = await pool.query("SELECT count(*)::int AS n FROM catalog_search");
    expect(left.rows).toEqual([{ n: 0 }]);
  });

  it("writes a listing's search card in the catalog's own write, and only when the listing changes (0120)", async () => {
    await db.empty();
    const { catalog } = db.stores();
    const card = async () =>
      (await pool.query("SELECT name, tags, description, parameters, host FROM catalog_search"))
        .rows;
    const listing = (checkedAt: number, description: string) => {
      const entry = catalogEntry();
      return { ...entry, checkedAt, resource: { ...entry.resource, description } };
    };
    const fieldsOf = (description: string) => searchFields(listing(1, description).resource);
    expect(await catalog.upsert(listing(1, "Weather"))).toBe("inserted");
    expect(await card()).toEqual([fieldsOf("Weather")]);
    expect(await catalog.upsert(listing(2, "Tides"))).toBe("updated");
    expect(await card()).toEqual([fieldsOf("Tides")]);
    // A check that started earlier writes neither the listing nor its card.
    expect(await catalog.upsert(listing(1, "Stocks"))).toBe("stale");
    expect(await card()).toEqual([fieldsOf("Tides")]);
    // A listing stored before cards existed gets its card with its next write.
    await pool.query("DELETE FROM catalog_search");
    expect(await catalog.upsert(listing(3, "Waves"))).toBe("updated");
    expect(await card()).toEqual([fieldsOf("Waves")]);
  });

  it("rewrites every card at start: a missing one, an out-of-date one, a rich listing's exactly (0120)", async () => {
    await db.empty();
    const { catalog, searchCards } = db.stores();
    const rich = {
      ...catalogEntry(),
      resource: {
        ...catalogEntry().resource,
        description: "Météo ☀ for 2.5e-7 BTC",
        tags: ["weather", "kraków"],
        extensions: {
          bazaar: {
            info: { input: { type: "http", method: "GET", queryParams: { city: "Gdańsk" } } },
            schema: {
              properties: {
                input: {
                  properties: {
                    queryParams: {
                      properties: { city: { description: "City name", maxLength: 1e3 } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    };
    await catalog.upsert(rich);
    // A card left behind by older rules, and a listing stored before cards existed.
    await pool.query("UPDATE catalog_search SET name = 'old'");
    await pool.query(
      `INSERT INTO catalog (network, pay_to, method, resource_url, key_version, ledger, checked_at,
         resource, type, extension_keys)
       VALUES ('stellar:testnet', 'G', 'GET', 'https://b.example/tides', 1, NULL, 1,
         '{"resource":"https://b.example/tides","description":"Tides"}', 'http', '{}')`,
    );
    const rewrite = async () => {
      const lines: string[] = [];
      await createSearchCardRewrite({
        store: searchCards,
        logger: jsonLogger("info", (line) => lines.push(line)),
        metrics: memoryMetrics(),
      }).start();
      return lines.map((line) => JSON.parse(line));
    };
    expect(await rewrite()).toContainEqual(expect.objectContaining({ written: 2 }));
    const { rows } = await pool.query(
      `SELECT c.resource, s.name, s.tags, s.description, s.parameters, s.host
         FROM catalog c JOIN catalog_search s USING (seq) ORDER BY c.seq`,
    );
    expect(rows).toHaveLength(2);
    for (const { resource, ...card } of rows) expect(card).toEqual(searchFields(resource));
    // The next start finds every card already holding its text, and writes none.
    expect(await rewrite()).toContainEqual(expect.objectContaining({ written: 0 }));
  });

  it("0021_catalog_search_host: adds host text NOT NULL DEFAULT '', '' on a card written before it, its text_hash kept (0154)", async () => {
    const fresh = `${schema}_0020`;
    await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
    await pool.query(`CREATE SCHEMA ${fresh}`);
    const old = poolFor(fresh, 2);
    try {
      const before = MIGRATIONS.findIndex((m) => m.name === "0021_catalog_search_host");
      expect(before).toBe(20);
      await migrate(old, 0, MIGRATIONS.slice(0, before));
      // A card as the release before writes it: a listing on a tunnel, its four fields only.
      const { rows: listing } = await old.query<{ seq: string }>(
        `INSERT INTO catalog (network, pay_to, method, resource_url, key_version, ledger, checked_at,
           resource, type, extension_keys)
         VALUES ('stellar:testnet', 'G', 'GET', 'https://x.ts.net/x', 1, NULL, 1, '{}', 'http', '{}')
         RETURNING seq`,
      );
      await old.query(
        `INSERT INTO catalog_search (seq, name, tags, description, parameters)
         VALUES ($1, 'Tides', 'ocean', 'Weather', 'city')`,
        [listing[0]!.seq],
      );
      const hash = async () =>
        (await old.query("SELECT text_hash FROM catalog_search")).rows[0].text_hash;
      const hashBefore = await hash();
      expect(await migrate(old, 0, MIGRATIONS.slice(0, before + 1))).toEqual([
        "0021_catalog_search_host",
      ]);
      expect((await old.query("SELECT host FROM catalog_search")).rows).toEqual([{ host: "" }]);
      expect(await hash()).toBe(hashBefore);
      const { rows: added } = await old.query(
        `SELECT data_type, is_nullable, column_default FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'catalog_search'
           AND column_name = 'host'`,
      );
      expect(added).toEqual([{ data_type: "text", is_nullable: "NO", column_default: "''::text" }]);
    } finally {
      await old.end();
      await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
    }
  });

  it("0024_catalog_schemes: fills each entry's schemes from its offers, and keeps them from every write after, the release before's too (0178)", async () => {
    const fresh = `${schema}_0023`;
    await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
    await pool.query(`CREATE SCHEMA ${fresh}`);
    const old = poolFor(fresh, 2);
    try {
      const before = MIGRATIONS.findIndex((m) => m.name === "0024_catalog_schemes");
      expect(before).toBe(23);
      await migrate(old, 0, MIGRATIONS.slice(0, before));
      // Entries as the release before writes them, without the column.
      const insert = (url: string, resource: unknown) =>
        old.query(
          `INSERT INTO catalog (network, pay_to, method, resource_url, key_version, ledger, checked_at,
             resource, type, extension_keys)
           VALUES ('stellar:testnet', 'G', 'GET', $1, 1, 1, 1, $2, 'http', '{}')`,
          [url, JSON.stringify(resource)],
        );
      const accepts = (...schemes: unknown[]) => ({
        accepts: schemes.map((scheme) => ({ scheme })),
      });
      await insert("https://x/exact", accepts("exact"));
      await insert("https://x/both", accepts("upto", "exact", "upto"));
      await insert("https://x/upto", accepts("upto"));
      await insert("https://x/none", {});
      await insert("https://x/string", { accepts: "exact" });
      await insert("https://x/odd", { accepts: [{ scheme: 1 }, "exact", null, { amount: "1" }] });
      // A seller's offer may name a scheme of any length; random bytes don't compress, and one
      // this long fails a GIN index (its entries take at most 2,712 bytes).
      const longest = "s".repeat(256);
      const hostile = accepts(
        "exact",
        longest,
        "x".repeat(257),
        randomBytes(1500).toString("hex"),
        "",
      );
      await insert("https://x/hostile", hostile);
      expect(await migrate(old, 0, MIGRATIONS.slice(0, before + 1))).toEqual([
        "0024_catalog_schemes",
      ]);
      const schemes = async () =>
        Object.fromEntries(
          (
            await old.query<{ resource_url: string; schemes: string[] }>(
              "SELECT resource_url, schemes FROM catalog",
            )
          ).rows.map((row) => [row.resource_url, row.schemes]),
        );
      expect(await schemes()).toEqual({
        "https://x/exact": ["exact"],
        "https://x/both": ["exact", "upto"],
        "https://x/upto": ["upto"],
        "https://x/none": [],
        "https://x/string": [],
        "https://x/odd": [],
        "https://x/hostile": ["exact", longest],
      });
      // The release before, after the migration: its insert and its update name no schemes.
      await insert("https://x/later", accepts("upto"));
      await insert("https://x/hostile-later", hostile);
      await old.query(`UPDATE catalog SET resource = $1 WHERE resource_url = 'https://x/exact'`, [
        JSON.stringify(accepts("exact", "upto")),
      ]);
      // A write of the column itself is put back, and one of another column leaves it.
      await old.query(
        `UPDATE catalog SET schemes = '{other}' WHERE resource_url = 'https://x/upto'`,
      );
      await old.query(`UPDATE catalog SET ledger = 2 WHERE resource_url = 'https://x/both'`);
      expect(await schemes()).toMatchObject({
        "https://x/exact": ["exact", "upto"],
        "https://x/both": ["exact", "upto"],
        "https://x/upto": ["upto"],
        "https://x/later": ["upto"],
        "https://x/hostile-later": ["exact", longest],
      });
      const { rows: added } = await old.query(
        `SELECT data_type, is_nullable, column_default FROM information_schema.columns
         WHERE table_schema = current_schema() AND table_name = 'catalog'
           AND column_name = 'schemes'`,
      );
      expect(added).toEqual([
        { data_type: "ARRAY", is_nullable: "NO", column_default: "'{}'::text[]" },
      ]);
      const { rows: index } = await old.query(
        `SELECT indexdef FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'catalog_schemes'`,
      );
      expect(index).toEqual([{ indexdef: expect.stringContaining("USING gin (schemes)") }]);
    } finally {
      await old.end();
      await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
    }
  });

  it("stores the listing's host on its card in the catalog's write, on insert and on update (0154)", async () => {
    await db.empty();
    const { catalog } = db.stores();
    const hosts = async () => (await pool.query("SELECT host FROM catalog_search")).rows;
    const entry = catalogEntry();
    const listing = (checkedAt: number, description: string) => ({
      ...entry,
      checkedAt,
      resource: { ...entry.resource, description },
    });
    expect(await catalog.upsert(listing(1, "Weather"))).toBe("inserted");
    expect(await hosts()).toEqual([{ host: "seller.example.com" }]);
    // A card written before the host column, then its listing written again.
    await pool.query("UPDATE catalog_search SET host = ''");
    expect(await catalog.upsert(listing(2, "Tides"))).toBe("updated");
    expect(await hosts()).toEqual([{ host: "seller.example.com" }]);
  });

  it("rewrites a card whose host differs at start, its text_hash and vector kept, and then writes it no more (0154)", async () => {
    await db.empty();
    const { catalog, searchCards } = db.stores();
    const entry = catalogEntry();
    await catalog.upsert(entry);
    await setVector(pool, entry.key, SEARCH_MODEL_ID, unitVector(0.8));
    const card = async () =>
      (
        await pool.query(
          "SELECT name, tags, description, parameters, host, text_hash, model FROM catalog_search",
        )
      ).rows[0];
    const written = await card();
    expect(written).toMatchObject({ host: "seller.example.com", model: SEARCH_MODEL_ID });
    // A card written before the host column: its text, hash and vector stand as they were.
    await pool.query("UPDATE catalog_search SET host = ''");
    expect(await card()).toEqual({ ...written, host: "" });
    const [listing] = await searchCards.listings("0", 10);
    expect(await searchCards.write(listing!)).toBe(true);
    expect(await card()).toEqual(written);
    expect(await searchCards.write(listing!)).toBe(false);
  });

  it("lowers a tunnel listing ×0.9 by its card's stored host: none on a card from before the host, applied once rewritten (0154)", async () => {
    await db.empty();
    const { catalog, searchCards } = db.stores();
    const base = "https://base.example/x";
    const tunnel = "https://x.ts.net/x";
    for (const url of [base, tunnel]) {
      const entry = catalogEntry();
      await catalog.upsert({
        ...entry,
        key: { ...entry.key, resourceUrl: url },
        resource: { ...entry.resource, resource: url, description: "weather" },
      });
    }
    const ratio = async () => {
      const hits = await catalog.search({ text: "weather", limit: 10 }, Date.now());
      const rank = (url: string) => Number(hits.find((hit) => hit.key.resourceUrl === url)!.rank);
      return Math.round((rank(tunnel) / rank(base)) * 1e6) / 1e6;
    };
    expect(await ratio()).toBe(0.9);
    await pool.query("UPDATE catalog_search SET host = ''");
    expect(await ratio()).toBe(1);
    for (const listing of await searchCards.listings("0", 10))
      expect(await searchCards.write(listing)).toBe(true);
    expect(await ratio()).toBe(0.9);
  });

  it("waits for a listing write under way, and then writes no card over the newer one (0120)", async () => {
    await db.empty();
    const { catalog, searchCards } = db.stores();
    await catalog.upsert(catalogEntry());
    const [read] = await searchCards.listings("0", 10);
    const writer = await pool.connect();
    try {
      // A catalog write under way: the listing has changed but is not yet committed.
      await writer.query("BEGIN");
      await writer.query(
        `UPDATE catalog SET resource = jsonb_set(resource, '{description}', '"Tides"') WHERE seq = $1`,
        [read!.seq],
      );
      const rewrite = searchCards.write(read!);
      await new Promise((resolve) => setTimeout(resolve, 200));
      await writer.query("COMMIT");
      expect(await rewrite).toBe(false);
    } finally {
      writer.release();
    }
  });

  // 0120 point A. Needs the `vector` extension (pgvector) in the test database.
  it("gives each search card a model and a 384-number vector, one per listing (0120 A)", async () => {
    await db.empty();
    const { rows: columns } = await pool.query(
      `SELECT attname, format_type(atttypid, atttypmod) AS type FROM pg_attribute
        WHERE attrelid = 'catalog_search'::regclass AND attname IN ('model', 'embedding')
        ORDER BY attname`,
    );
    expect(columns).toEqual([
      { attname: "embedding", type: "public.vector(384)" },
      { attname: "model", type: "text" },
    ]);
    const { catalog } = db.stores();
    await catalog.upsert(catalogEntry());
    // A new listing's card has no vector yet.
    expect((await readCards(pool)).map((card) => [card.model, card.embedding])).toEqual([
      [null, null],
    ]);
    const key = catalogEntry().key;
    await setVector(pool, key, SEARCH_MODEL_ID, unitVector(0.8));
    await setVector(pool, key, SEARCH_MODEL_ID, unitVector(0.6));
    const cards = await readCards(pool);
    expect(cards).toHaveLength(1);
    // A vector of another size is refused.
    await expect(
      pool.query("UPDATE catalog_search SET embedding = $1::public.vector", [
        vectorLiteral([1, 0, 0]),
      ]),
    ).rejects.toThrow(/dimensions/);
  });

  it("counts a listing without a card as waiting for its vector (ADR 0014)", async () => {
    await db.empty();
    const { catalog } = db.stores();
    const entry = catalogEntry();
    await catalog.upsert(entry);
    await setVector(pool, entry.key, SEARCH_MODEL_ID, unitVector(0.8));
    expect(await catalog.waitingForVector({ text: "x", limit: 10 })).toBe(false);
    // As after a rewrite that could not read the listings: the listing stands, its card is gone.
    await pool.query("DELETE FROM catalog_search");
    expect(await catalog.waitingForVector({ text: "x", limit: 10 })).toBe(true);
  });

  it("refuses a write of a card's model: only the database says which vector is current", async () => {
    await db.empty();
    const { catalog } = db.stores();
    await catalog.upsert(catalogEntry());
    await expect(pool.query("UPDATE catalog_search SET model = 'm'")).rejects.toThrow(/model/);
  });

  it("stops counting a card's vector once any writer changes its text, one that knows nothing of vectors too", async () => {
    await db.empty();
    const { catalog, searchCards } = db.stores();
    const entry = catalogEntry();
    await catalog.upsert(entry);
    await setVector(pool, entry.key, SEARCH_MODEL_ID, unitVector(0.8));
    expect(await catalog.waitingForVector({ text: "x", limit: 10 })).toBe(false);
    // As the release before this one writes a card: the text only, its vector untouched.
    await pool.query("UPDATE catalog_search SET description = 'Currency rates'");
    expect((await readCards(pool)).map((card) => [card.model, card.embedding])).toEqual([
      [null, null],
    ]);
    expect(await catalog.waitingForVector({ text: "x", limit: 10 })).toBe(true);
    // The start's pass reads it again, and the search by meaning leaves it out meanwhile.
    expect((await searchCards.cards("0", 10)).map((card) => card.description)).toEqual([
      "Currency rates",
    ]);
    expect(
      await catalog.search(
        {
          text: "x",
          limit: 10,
          meaning: unitVector(0.8),
        },
        Date.now(),
      ),
    ).toEqual([]);
  });

  it("counts a card's vector only while its text is the one embedded, the start's rewrite included", async () => {
    await db.empty();
    const { catalog, searchCards } = db.stores();
    const entry = catalogEntry();
    await catalog.upsert(entry);
    // A vector of a text this release never wrote: the rewrite's text does not match it.
    await pool.query("UPDATE catalog_search SET name = 'old rules'");
    await setVector(pool, entry.key, SEARCH_MODEL_ID, unitVector(0.8));
    const [listing] = await searchCards.listings("0", 10);
    expect(await searchCards.write(listing!)).toBe(true);
    expect((await readCards(pool)).map((card) => [card.model, card.embedding])).toEqual([
      [null, null],
    ]);
    // The text it was made from back on the card: the vector is of it, so it counts again.
    await pool.query("UPDATE catalog_search SET name = 'old rules'");
    expect((await readCards(pool))[0]!.model).toBe(SEARCH_MODEL_ID);
    expect(await searchCards.write(listing!)).toBe(true);
    // The same text again: nothing is written, the vector stays.
    await setVector(pool, entry.key, SEARCH_MODEL_ID, unitVector(0.6));
    expect(await searchCards.write(listing!)).toBe(false);
    expect((await readCards(pool))[0]!.model).toBe(SEARCH_MODEL_ID);
  });

  it("stops counting a card's vector when a catalog write changes its text, and keeps it when the text stays", async () => {
    await db.empty();
    const { catalog } = db.stores();
    const entry = catalogEntry();
    await catalog.upsert({ ...entry, resource: { ...entry.resource, description: "Tides" } });
    await setVector(pool, entry.key, SEARCH_MODEL_ID, unitVector(0.8));
    const before = (await readCards(pool))[0]!;
    await catalog.upsert({
      ...entry,
      checkedAt: 2,
      resource: { ...entry.resource, description: "Waves" },
    });
    const after = (await readCards(pool))[0]!;
    expect(after.description).not.toBe(before.description);
    // A vector counts only while it is of the card's current text (ADR 0014).
    expect([after.model, after.embedding]).toEqual([null, null]);
    await setVector(pool, entry.key, SEARCH_MODEL_ID, unitVector(0.6));
    const vectored = (await readCards(pool))[0]!;
    // The same text written again, as a re-seed does: the vector stays.
    await catalog.upsert({
      ...entry,
      checkedAt: 3,
      resource: { ...entry.resource, description: "Waves" },
    });
    const same = (await readCards(pool))[0]!;
    expect([same.model, same.embedding]).toEqual([vectored.model, vectored.embedding]);
  });

  it("applies the migrations once when two runs race", async () => {
    const fresh = `${schema}_m`;
    await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
    await pool.query(`CREATE SCHEMA ${fresh}`);
    const racing = poolFor(fresh, 2);
    try {
      const runs = await Promise.all([migrate(racing), migrate(racing)]);
      expect(runs).toContainEqual(MIGRATIONS.map((migration) => migration.name));
      expect(runs).toContainEqual([]);
    } finally {
      await racing.end();
      await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
    }
  });

  it("migrates through pnpm migrate's entry, once", async () => {
    const fresh = `${schema}_main`;
    await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
    await pool.query(`CREATE SCHEMA ${fresh}`);
    try {
      await migrateMain({ DATABASE_URL: urlFor(fresh) });
      await migrateMain({ DATABASE_URL: urlFor(fresh) });
      const { rows } = await pool.query<{ name: string }>(
        `SELECT name FROM ${fresh}.schema_migrations ORDER BY name`,
      );
      expect(rows.map((row) => row.name)).toEqual(MIGRATIONS.map((migration) => migration.name));
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
    }
  });

  // A hash written before attempts had a state (0005) has none: it may still land, so it blocks a
  // reopen as a live attempt does (review of #393, decision 11).
  it("never reopens an upto record over a hash with no attempt state", async () => {
    const { settlements } = await stores();
    const s = settlement("1");
    await settlements.claim(s);
    await settlements.addHash(s.key, "h1", await holdLease(settlements), 1_500);
    await settlements.transition(s.key, "signed", {
      state: "expired",
      errorReason: "expired_reason",
      updatedAt: 2_000,
      attempts: [{ hash: "h1", state: "dead" }],
    });
    await pool.query("UPDATE settlement_hashes SET state = NULL WHERE key = $1", [s.key]);
    expect(await settlements.reopen(s.key, s.fingerprint, ["unsent"], 5_000, true)).toBeUndefined();
    expect(await settlements.get(s.key)).toMatchObject({ state: "expired", reopened: 0 });
  });

  it("never reopens a record a release before 0073 inserted after the migration (0073 decision 25)", async () => {
    // During the deploy the old release still runs on the migrated schema: its inserts leave
    // `reopened` out, so they get the column's default and stay closed for good.
    const { settlements } = await stores();
    const s = settlement("1");
    await pool.query(
      `INSERT INTO settlements (key, network, payer, nonce, fingerprint, state, payment_payload,
         payment_requirements, created_at, updated_at, error_reason)
       VALUES ($1, $2, $3, $4, $5, 'rejected', $6, $7, $8, $8, 'unsent')`,
      [
        s.key,
        s.network,
        s.payer,
        s.nonce,
        s.fingerprint,
        JSON.stringify(s.paymentPayload),
        JSON.stringify(s.paymentRequirements),
        s.createdAt,
      ],
    );
    expect(await settlements.get(s.key)).toMatchObject({ state: "rejected", reopened: -1 });
    expect(await settlements.reopen(s.key, s.fingerprint, ["unsent"], 5_000)).toBeUndefined();
    // Nor does a refusal move it to `refused`, which the pruner would delete (0086).
    expect(
      await settlements.refuse(s, { errorReason: "invalid_fee" }, ["unsent"], 5_000),
    ).toMatchObject({ state: "rejected", errorReason: "unsent", reopened: -1 });
    // This release's own claims start at 0, and reopen.
    const t = settlement("2");
    await settlements.claim(t);
    expect((await settlements.get(t.key))?.reopened).toBe(0);
  });

  it("reads records on a database `0002_success_answered` hasn't reached", async () => {
    // A release started before `pnpm migrate`: `SELECT s.*` has no `success_answered_at`. The
    // record is written as that schema's release wrote it: this one's `claim()` sets `reopened`,
    // which needs `0007_settlement_reopened`.
    const fresh = `${schema}_0001`;
    await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
    await pool.query(`CREATE SCHEMA ${fresh}`);
    const old = poolFor(fresh, 2);
    try {
      expect(await migrate(old, 0, MIGRATIONS.slice(0, 1))).toEqual(["0001_init"]);
      const { settlements } = postgresStores(old);
      const s = settlement("1");
      // Written as that release claims; this one's claim needs `0011_settlement_in_flight`.
      await old.query(
        `INSERT INTO settlements (key, network, payer, nonce, fingerprint, state, payment_payload,
           payment_requirements, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'claimed', $6, $7, $8, $8)`,
        [
          s.key,
          s.network,
          s.payer,
          s.nonce,
          s.fingerprint,
          JSON.stringify(s.paymentPayload),
          JSON.stringify(s.paymentRequirements),
          s.createdAt,
        ],
      );
      const record = await settlements.get(s.key);
      expect(record).not.toHaveProperty("successAnsweredAt");
      // Without the column nothing reopens, as for a record claimed before 0073.
      expect(record?.reopened).toBe(-1);
    } finally {
      await old.end();
      await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
    }
  });

  it("adds the catalog's type index to a database past 0002, or one that has it", async () => {
    // A database `migrate` brought to 0002 before 0032 gets the index from 0003; one built from
    // 0032's branch, whose `0001_init` carried it, takes 0003 without an error.
    const typeIndex = async (on: pg.Pool) =>
      (
        await on.query(
          "SELECT 1 FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'catalog_type_seq'",
        )
      ).rowCount;
    for (const built of ["develop", "branch"]) {
      const fresh = `${schema}_0002_${built}`;
      await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
      await pool.query(`CREATE SCHEMA ${fresh}`);
      const old = poolFor(fresh, 1);
      try {
        await migrate(old, 0, MIGRATIONS.slice(0, 2));
        if (built === "branch")
          await old.query("CREATE INDEX catalog_type_seq ON catalog (type, seq)");
        expect(await typeIndex(old), built).toBe(built === "branch" ? 1 : 0);
        expect(await migrate(old), built).toEqual([
          "0003_catalog_type_seq",
          "0004_spend_window",
          "0005_settlement_attempts",
          "0006_catalog_seller_check",
          "0007_settlement_reopened",
          "0008_lease_token",
          "0009_spend_budgets",
          "0010_settlement_failure",
          "0011_settlement_in_flight",
          "0012_settlement_inner_hash",
          "0013_api_keys",
          "0014_api_key_copies",
          "0015_settlement_refused",
          "0016_catalog_seed",
          "0017_catalog_search",
          "0018_account_plans",
          "0019_settlement_listing",
          "0020_catalog_search_vector",
          "0021_catalog_search_host",
          "0022_catalog_curation",
          "0023_payto_owners",
          "0024_catalog_schemes",
          "0025_payto_challenges",
          "0026_payto_proof_c_verifier",
        ]);
        expect(await typeIndex(old), built).toBe(1);
      } finally {
        await old.end();
        await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
      }
    }
  });

  it("copies each reservation's time and amount to its scopes on a database that has some", async () => {
    // Written by a release before `0004_spend_window`: the reservation and its scope rows only.
    const fresh = `${schema}_0003`;
    await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
    await pool.query(`CREATE SCHEMA ${fresh}`);
    const old = poolFor(fresh, 2);
    try {
      expect(await migrate(old, 0, MIGRATIONS.slice(0, 3))).toHaveLength(3);
      await old.query(
        `INSERT INTO spend_reservations (id, amount, at, state) VALUES ('a', 60, 5, 'committed');
         INSERT INTO spend_reservation_scopes (id, scope) VALUES ('a', 'global'), ('a', 'payer:P')`,
      );
      expect(await migrate(old)).toEqual([
        "0004_spend_window",
        "0005_settlement_attempts",
        "0006_catalog_seller_check",
        "0007_settlement_reopened",
        "0008_lease_token",
        "0009_spend_budgets",
        "0010_settlement_failure",
        "0011_settlement_in_flight",
        "0012_settlement_inner_hash",
        "0013_api_keys",
        "0014_api_key_copies",
        "0015_settlement_refused",
        "0016_catalog_seed",
        "0017_catalog_search",
        "0018_account_plans",
        "0019_settlement_listing",
        "0020_catalog_search_vector",
        "0021_catalog_search_host",
        "0022_catalog_curation",
        "0023_payto_owners",
        "0024_catalog_schemes",
        "0025_payto_challenges",
        "0026_payto_proof_c_verifier",
      ]);
      const { rows } = await old.query(
        "SELECT scope, at, amount FROM spend_reservation_scopes ORDER BY scope",
      );
      expect(rows).toEqual([
        { scope: "global", at: "5", amount: "60" },
        { scope: "payer:P", at: "5", amount: "60" },
      ]);
      expect(await postgresStores(old).spend.used("payer:P", 10, 6)).toBe(60n);
      // 0006's state CHECK is added NOT VALID, so no scan, and still holds every new row.
      await old.query(
        "INSERT INTO spend_reservations (id, amount, at, state) VALUES ('b', 1, 5, 'released')",
      );
      await expect(
        old.query(
          "INSERT INTO spend_reservations (id, amount, at, state) VALUES ('c', 1, 5, 'spent')",
        ),
      ).rejects.toThrow(/spend_reservations_state_check/);
    } finally {
      await old.end();
      await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
    }
  });

  it("sums a window from the scope rows' covering index, without reading the reservations", async () => {
    const { spend } = await stores();
    const limits = [{ scope: "global" as const, maxStroops: 1_000n, windowMs: 100 }];
    await spend.reserve({ id: "a", amount: 60n, limits, now: 0 });
    await spend.commit("a", 20n);
    const { rows } = await pool.query<{ indexdef: string }>(
      "SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = 'spend_reservation_scopes_window'",
      [schema],
    );
    expect(rows[0]?.indexdef).toMatch(/\(scope, at\) INCLUDE \(amount\)$/);
    // The sum runs under the global scope's lock: it must not wait on anything that writes or
    // prunes `spend_reservations`.
    await holding(async (client) => {
      await client.query("LOCK TABLE spend_reservations IN ACCESS EXCLUSIVE MODE");
      // A sum that waits fails here, and the rollback then lets it finish.
      const blocked = new Promise((resolve) => setTimeout(() => resolve("blocked"), 1_000));
      expect(await Promise.race([spend.used("global", 100, 50), blocked])).toBe(20n);
    });
  });

  it("gives up a success count rather than wait on a locked scope row (0024)", async () => {
    const { spend } = await stores();
    const scope = "asset:CONE" as const;
    await spend.recordFailure(scope, 0, 60_000); // creates the row
    await holding(async (client) => {
      // `reserve` holds this scope row FOR UPDATE: a success write that waited would hold a
      // main-pool connection until the lock cleared, starving claim/addHash. It gives up instead.
      await client.query("SELECT 1 FROM spend_scopes WHERE scope = $1 FOR UPDATE", [scope]);
      const blocked = new Promise((resolve) => setTimeout(() => resolve("blocked"), 1_500));
      expect(
        await Promise.race([spend.recordSuccess(scope, 1, 60_000).then(() => "done"), blocked]),
      ).toBe("done");
    });
    // Best-effort: the contended success wasn't counted, which only makes the breaker more eager.
    expect(await spend.recordFailure(scope, 2, 60_000)).toMatchObject({
      failures: 2,
      successes: 0,
    });
  });

  it("prunes quiescent spend_scopes rows and keeps the active ones (0024)", async () => {
    const { spend } = await stores();
    // A lock row a reserve left long ago: no failure, no breaker — safe to forget.
    await pool.query("INSERT INTO spend_scopes (scope, window_start) VALUES ('payer:OLD', 100)");
    // A breaker still open in the future must survive.
    await pool.query(
      "INSERT INTO spend_scopes (scope, window_start, breaker_until) VALUES ('asset:OPEN', 100, 9999999)",
    );
    // Recent strikes must survive, so the backoff escalation isn't lost.
    await pool.query(
      "INSERT INTO spend_scopes (scope, window_start, strikes, last_opened_at) VALUES ('payer:STRIKING', 100, 2, 5000)",
    );
    // A failure count whose window is still running must survive, with no breaker or strike.
    await pool.query(
      "INSERT INTO spend_scopes (scope, window_start) VALUES ('payer:COUNTING', 5000)",
    );
    // A budget-only scope: `reserve` never sets `window_start`, so only its reservations in the
    // horizon keep it.
    await pool.query("INSERT INTO spend_scopes (scope) VALUES ('global')");
    await pool.query(
      `INSERT INTO spend_reservations (id, amount, at) VALUES ('r', 10, 5000);
       INSERT INTO spend_reservation_scopes (id, scope, at, amount) VALUES ('r', 'global', 5000, 10)`,
    );
    expect(await spend.pruneScopes(1_000, 100)).toBe(1);
    const { rows } = await pool.query<{ scope: string }>(
      "SELECT scope FROM spend_scopes ORDER BY scope",
    );
    expect(rows.map((r) => r.scope)).toEqual([
      "asset:OPEN",
      "global",
      "payer:COUNTING",
      "payer:STRIKING",
    ]);
  });

  it("keeps a scope row a reserve has locked from the pruner until it commits (0024)", async () => {
    const { spend } = await stores();
    // An existing, quiescent row: `reserve`'s insert finds it, the case where `ON CONFLICT DO
    // NOTHING` took no lock and a prune between the insert and the lock let two reserves through.
    await pool.query("INSERT INTO spend_scopes (scope) VALUES ('global')");
    let pruned: number | undefined;
    let inserted = false;
    const reservePool = {
      connect: async () => {
        const client = await pool.connect();
        const query = client.query.bind(client) as (...args: unknown[]) => Promise<unknown>;
        return Object.assign(Object.create(client) as pg.PoolClient, {
          query: async (...args: unknown[]) => {
            // Right after the scope rows' insert, before anything else: a prune now must skip.
            if (inserted && pruned === undefined)
              pruned = await spend.pruneScopes(Number.MAX_SAFE_INTEGER, 100);
            if (String(args[0]).includes("INSERT INTO spend_scopes")) inserted = true;
            return query(...args);
          },
          release: (error?: Error | boolean) => client.release(error),
        });
      },
    } as unknown as pg.Pool;
    const store = new PostgresSpendStore(pool, reservePool);
    const limits = [{ scope: "global" as const, maxStroops: 100n, windowMs: 1_000 }];
    expect(await store.reserve({ id: "a", amount: 60n, limits, now: 0 })).toMatchObject({
      reserved: true,
    });
    expect(pruned).toBe(0);
    // And the second reserve, serialized on the same row, sees the first.
    expect(await spend.reserve({ id: "b", amount: 60n, limits, now: 1 })).toEqual({
      reserved: false,
      scope: "global",
      limit: "stroops",
    });
  });

  it("lets exactly maxCount of concurrent reserves past a count limit (0107)", async () => {
    const { spend } = await stores();
    // The account's scope alone, so only its lock serializes them: the count must run under it.
    const scope = "account:discord:1" as const;
    const limits = [{ scope, maxCount: 5, since: 0 }];
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        spend.reserve({ id: `r${i}`, amount: 1n, limits, now: 1 }),
      ),
    );
    expect(results.filter((result) => result.reserved)).toHaveLength(5);
    expect(results.filter((result) => !result.reserved)).toEqual(
      Array.from({ length: 15 }, () => ({ reserved: false, scope, limit: "count" })),
    );
    const { rows } = await pool.query("SELECT id FROM spend_reservation_scopes WHERE scope = $1", [
      scope,
    ]);
    expect(rows).toHaveLength(5);
  });

  it("prunes a reservation with its scope rows, and skips rows another transaction holds", async () => {
    const { spend } = await stores();
    const limits = [
      { scope: "global" as const, maxStroops: 1_000n, windowMs: 100 },
      { scope: "payer:P" as const, maxStroops: 1_000n, windowMs: 100 },
    ];
    await spend.reserve({ id: "a", amount: 10n, limits, now: 1 });
    await spend.reserve({ id: "b", amount: 10n, limits, now: 2 });
    await holding(async (client) => {
      // A commit or release in flight on `a`: the pruner takes `b` and doesn't wait on `a`.
      await client.query("SELECT 1 FROM spend_reservations WHERE id = 'a' FOR UPDATE");
      const blocked = new Promise((resolve) => setTimeout(() => resolve("blocked"), 1_000));
      expect(await Promise.race([spend.prune(10, 10), blocked])).toBe(1);
    });
    const { rows } = await pool.query(
      "SELECT id, scope FROM spend_reservation_scopes ORDER BY scope",
    );
    expect(rows).toEqual([
      { id: "a", scope: "global" },
      { id: "a", scope: "payer:P" },
    ]);
  });

  it("prunes rate-limit windows without waiting on a key a hit holds", async () => {
    const { rateLimits } = await stores();
    await rateLimits.hit("a", 1_000, 0);
    await rateLimits.hit("b", 1_000, 0);
    await holding(async (client) => {
      await client.query("SELECT 1 FROM rate_limits WHERE key = 'a' FOR UPDATE");
      const blocked = new Promise((resolve) => setTimeout(() => resolve("blocked"), 1_000));
      expect(await Promise.race([rateLimits.prune(5_000, 10), blocked])).toBe(1);
    });
  });

  it("rolls back a whole run when one migration fails, then applies it again", async () => {
    const fresh = `${schema}_fail`;
    await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
    await pool.query(`CREATE SCHEMA ${fresh}`);
    const migrating = poolFor(fresh, 1);
    const first = { name: "0001_first", sql: "CREATE TABLE first (id int)" };
    const broken = { name: "0002_broken", sql: "SELECT 1 / 0" };
    try {
      await expect(migrate(migrating, 0, [first, broken])).rejects.toThrow(/division by zero/);
      const { rows } = await pool.query<{ tablename: string }>(
        "SELECT tablename FROM pg_tables WHERE schemaname = $1",
        [fresh],
      );
      // Neither the first migration's table nor `schema_migrations` survived.
      expect(rows).toEqual([]);
      expect(await migrate(migrating, 0, [first])).toEqual(["0001_first"]);
    } finally {
      await migrating.end();
      await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
    }
  });

  it("stores the catalog key version", async () => {
    const { catalog } = await stores();
    await catalog.upsert(catalogEntry());
    const { rows } = await pool.query("SELECT key_version FROM catalog");
    expect(rows).toEqual([{ key_version: CATALOG_KEY_VERSION }]);
  });

  describe("the listing of a settlement (0154)", () => {
    const listing = { method: "GET", resourceUrl: "https://seller.example.com/data" };
    /** Every settlements row, every column, in key order. */
    const rows = async (on = pool) =>
      (await on.query<Record<string, unknown>>("SELECT * FROM settlements ORDER BY key")).rows;
    /** Each settlement's listing columns, in key order. */
    const listings = async () =>
      (
        await pool.query<Record<string, unknown>>(
          "SELECT key, listing_method, listing_url FROM settlements ORDER BY key",
        )
      ).rows;

    it("adds nullable listing_method and listing_url to settlements, NULL on rows written before it (0154)", async () => {
      const fresh = `${schema}_0018`;
      await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
      await pool.query(`CREATE SCHEMA ${fresh}`);
      const old = poolFor(fresh, 2);
      try {
        const before = MIGRATIONS.findIndex((m) => m.name === "0019_settlement_listing");
        expect(before).toBe(18);
        await migrate(old, 0, MIGRATIONS.slice(0, before));
        // Two rows as the release before it wrote them: a success and a claimed one, copied
        // column by column into the older table, which has no listing columns.
        const { settlements } = await stores();
        await settlements.claim(settlement("1"));
        await settlements.transition(settlement("1").key, "claimed", {
          state: "success",
          updatedAt: 3_000,
        });
        await settlements.claim(settlement("2"));
        const { rows: oldColumns } = await old.query<{ column_name: string }>(
          `SELECT column_name FROM information_schema.columns
           WHERE table_schema = current_schema() AND table_name = 'settlements'
             AND is_generated = 'NEVER'`,
        );
        const columns = oldColumns.map(({ column_name }) => `"${column_name}"`).join(", ");
        await pool.query(
          `INSERT INTO ${fresh}.settlements (${columns})
           SELECT ${columns} FROM ${schema}.settlements`,
        );
        expect(await migrate(old, 0, MIGRATIONS.slice(0, before + 1))).toEqual([
          "0019_settlement_listing",
        ]);
        expect(
          (await rows(old)).map(({ key, listing_method, listing_url }) => ({
            key,
            listing_method,
            listing_url,
          })),
        ).toEqual([
          { key: settlement("1").key, listing_method: null, listing_url: null },
          { key: settlement("2").key, listing_method: null, listing_url: null },
        ]);
        const { rows: added } = await old.query(
          `SELECT column_name, data_type, is_nullable FROM information_schema.columns
           WHERE table_schema = current_schema() AND table_name = 'settlements'
             AND column_name IN ('listing_method', 'listing_url')
           ORDER BY column_name`,
        );
        expect(added).toEqual([
          { column_name: "listing_method", data_type: "text", is_nullable: "YES" },
          { column_name: "listing_url", data_type: "text", is_nullable: "YES" },
        ]);
      } finally {
        await old.end();
        await pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
      }
    });

    it("writes a claim's listing to listing_method and listing_url, and NULL for a claim without one (0154)", async () => {
      const { settlements } = await stores();
      await settlements.claim({ ...settlement("1"), listing });
      await settlements.claim(settlement("2"));
      expect(await listings()).toEqual([
        {
          key: settlement("1").key,
          listing_method: "GET",
          listing_url: "https://seller.example.com/data",
        },
        { key: settlement("2").key, listing_method: null, listing_url: null },
      ]);
    });

    it("keeps the winning claim's listing: a claim that loses to the key changes nothing on its row (0154)", async () => {
      const { settlements } = await stores();
      const results = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          settlements.claim({
            ...settlement("1"),
            listing: { method: `M${i}`, resourceUrl: `https://seller.example.com/${i}` },
          }),
        ),
      );
      const winner = results.findIndex((result) => result.claimed);
      expect(results.filter((result) => result.claimed)).toHaveLength(1);
      const [won] = await rows();
      expect(won).toMatchObject({
        listing_method: `M${winner}`,
        listing_url: `https://seller.example.com/${winner}`,
      });

      // A later claim of the key, with another listing or none, finds the row as it was.
      await settlements.claim({ ...settlement("1"), listing });
      await settlements.claim(settlement("1"));
      expect(await rows()).toEqual([won]);
    });

    it("keeps a record's listing when it is reopened (0154)", async () => {
      const { settlements } = await stores();
      const s = settlement("1");
      await settlements.claim({ ...s, listing });
      await settlements.transition(s.key, "claimed", {
        state: "rejected",
        errorReason: SETTLE_REASONS.noChannelInTime,
        updatedAt: 2_000,
      });
      const reopened = await settlements.reopen(
        s.key,
        s.fingerprint,
        [SETTLE_REASONS.noChannelInTime],
        3_000,
      );
      expect(reopened).toMatchObject({ state: "claimed", reopened: 1 });
      expect(await listings()).toEqual([
        { key: s.key, listing_method: "GET", listing_url: "https://seller.example.com/data" },
      ]);
    });
  });
});
