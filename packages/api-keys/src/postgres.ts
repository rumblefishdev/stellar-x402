import type pg from "pg";
import type { AccountPlanRecord, AccountPlanStore, AccountUsageReader } from "./plans.js";
import {
  assertApiKey,
  assertApiKeyOwner,
  assertChallenge,
  assertPayTo,
  assertSealedKey,
} from "./rules.js";
import type {
  ApiKeyRecord,
  ApiKeyStore,
  OwnerKeys,
  PayToChallenge,
  PayToChallengeStore,
  PayToLink,
  PayToOwnerStore,
  PayToProof,
  SealedKeyStore,
} from "./store.js";

/** What a store runs its statements on: a pool, or one client inside a transaction. */
export interface Queryable {
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    values?: unknown[],
  ): Promise<pg.QueryResult<R>>;
}

interface ApiKeyRow {
  key_hash: string;
  owner: string;
  state: ApiKeyRecord["state"];
  created_at: string;
  revoked_at: string | null;
}

/**
 * The registry on PostgreSQL, in the table the facilitator's migration `0013_api_keys` makes.
 * `ownerOf` reads on `readPool`, the rest on `pool`: the facilitator gives the lookup it makes
 * before it lets a request in a pool of its own (0105 decision 18).
 */
export class PostgresApiKeyStore implements ApiKeyStore {
  constructor(
    private readonly readPool: Queryable,
    private readonly pool: Queryable = readPool,
  ) {}

  async ownerOf(hash: string): Promise<string | undefined> {
    const { rows } = await this.readPool.query<{ owner: string }>(
      "SELECT owner FROM api_keys WHERE key_hash = $1 AND state = 'active'",
      [hash],
    );
    return rows[0]?.owner;
  }

  /**
   * One statement: the partial unique index decides between two concurrent issues for one owner,
   * and the loser inserts nothing. A hash already there violates the primary key instead, which
   * `ON CONFLICT` doesn't name, so it throws.
   */
  async issue({
    hash,
    owner,
    now,
  }: {
    hash: string;
    owner: string;
    now: number;
  }): Promise<boolean> {
    assertApiKey(hash, owner);
    const { rowCount } = await this.pool.query(
      `INSERT INTO api_keys (key_hash, owner, created_at) VALUES ($1, $2, $3)
       ON CONFLICT (owner) WHERE state = 'active' DO NOTHING`,
      [hash, owner, now],
    );
    return rowCount === 1;
  }

  async revoke(owner: string, now: number): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `UPDATE api_keys SET state = 'revoked', revoked_at = $2
       WHERE owner = $1 AND state = 'active'`,
      [owner, now],
    );
    return rowCount === 1;
  }

  async list(): Promise<ApiKeyRecord[]> {
    const { rows } = await this.pool.query<ApiKeyRow>(
      `SELECT key_hash, owner, state, created_at, revoked_at FROM api_keys
       ORDER BY created_at, key_hash`,
    );
    return rows.map((row) => ({
      hash: row.key_hash,
      owner: row.owner,
      state: row.state,
      createdAt: Number(row.created_at),
      ...(row.revoked_at !== null && { revokedAt: Number(row.revoked_at) }),
    }));
  }
}

/**
 * Account plans on PostgreSQL, in the table the facilitator's migration `0018_account_plans`
 * makes. `planOf` reads that table alone, so the portal's role needs only `SELECT` on it.
 */
export class PostgresAccountPlanStore implements AccountPlanStore {
  constructor(private readonly pool: Queryable) {}

  async planOf(owner: string): Promise<string | undefined> {
    const { rows } = await this.pool.query<{ plan: string }>(
      "SELECT plan FROM account_plans WHERE owner = $1",
      [owner],
    );
    return rows[0]?.plan;
  }

  async setPlan({
    owner,
    plan,
    now,
    setBy,
    note,
  }: {
    owner: string;
    plan: string;
    now: number;
    setBy: string;
    note?: string;
  }): Promise<void> {
    assertApiKeyOwner(owner);
    await this.pool.query(
      `INSERT INTO account_plans (owner, plan, set_at, set_by, note) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (owner) DO UPDATE SET plan = excluded.plan, set_at = excluded.set_at,
         set_by = excluded.set_by, note = excluded.note`,
      [owner, plan, now, setBy, note ?? null],
    );
  }

  async listPlans(): Promise<AccountPlanRecord[]> {
    // Byte order, as the in-memory store's: the database's collation would order `:` and `_`
    // by other rules.
    const { rows } = await this.pool.query<{
      owner: string;
      plan: string;
      set_at: string;
      set_by: string;
      note: string | null;
    }>('SELECT owner, plan, set_at, set_by, note FROM account_plans ORDER BY owner COLLATE "C"');
    return rows.map((row) => ({
      owner: row.owner,
      plan: row.plan,
      setAt: Number(row.set_at),
      setBy: row.set_by,
      ...(row.note !== null && { note: row.note }),
    }));
  }
}

/**
 * Accounts' payments on PostgreSQL, through the view `account_usage` the facilitator's migration
 * `0018_account_plans` makes over the spend store's scope rows. It reads the view alone, so the
 * portal's role needs only `SELECT` on it.
 */
export class PostgresAccountUsageReader implements AccountUsageReader {
  constructor(private readonly pool: Queryable) {}

  async paymentsSince(owner: string, since: number): Promise<number> {
    const { rows } = await this.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM account_usage WHERE owner = $1 AND at >= $2",
      [owner, since],
    );
    return Number(rows[0]!.count);
  }
}

/**
 * {@link SealedKeyStore} on PostgreSQL: the registry's table and `api_key_copies`, which the
 * facilitator's migration `0014_api_key_copies` makes. A write runs in one transaction, and its
 * registry half is {@link PostgresApiKeyStore}'s own statement, so the registry's rules stay in
 * one place.
 */
export class PostgresSealedKeyStore implements SealedKeyStore {
  constructor(private readonly pool: pg.Pool) {}

  async issue({
    hash,
    owner,
    sealed,
    now,
  }: {
    hash: string;
    owner: string;
    sealed: Buffer;
    now: number;
  }): Promise<boolean> {
    assertApiKey(hash, owner);
    assertSealedKey(sealed);
    return this.transaction(async (client) => {
      if (!(await new PostgresApiKeyStore(client).issue({ hash, owner, now }))) return false;
      await client.query("INSERT INTO api_key_copies (key_hash, sealed) VALUES ($1, $2)", [
        hash,
        sealed,
      ]);
      return true;
    });
  }

  async revoke(owner: string, now: number): Promise<boolean> {
    return this.transaction(async (client) => {
      const revoked = await new PostgresApiKeyStore(client).revoke(owner, now);
      // The copy of every revoked key of the owner, not this one's alone: a key the operator's
      // script revoked left its copy behind, and this is where it goes. Never an active key's: in
      // READ COMMITTED this statement sees an issue that committed after the UPDATE above, whose
      // fresh copy would go, leaving its key active and unshowable. Such an issue finds no lock
      // when the UPDATE revoked nothing (0106 decision 34).
      await client.query(
        `DELETE FROM api_key_copies
         WHERE key_hash IN (SELECT key_hash FROM api_keys WHERE owner = $1 AND state = 'revoked')`,
        [owner],
      );
      return revoked;
    });
  }

  async keysOf(owner: string): Promise<OwnerKeys> {
    const { rows } = await this.pool.query<{
      key_hash: string;
      state: ApiKeyRecord["state"];
      created_at: string;
      revoked_at: string | null;
      sealed: Buffer | null;
    }>(
      `SELECT k.key_hash, k.state, k.created_at, k.revoked_at, c.sealed
       FROM api_keys k LEFT JOIN api_key_copies c ON c.key_hash = k.key_hash AND k.state = 'active'
       WHERE k.owner = $1`,
      [owner],
    );
    const keys: OwnerKeys = {};
    for (const row of rows) {
      if (row.state === "active") {
        keys.active = {
          hash: row.key_hash,
          createdAt: Number(row.created_at),
          ...(row.sealed !== null && { sealed: row.sealed }),
        };
      } else {
        keys.lastRevokedAt = Math.max(keys.lastRevokedAt ?? 0, Number(row.revoked_at));
      }
    }
    return keys;
  }

  /** Runs `work` on one client between BEGIN and COMMIT, or rolls back what it did and rethrows. */
  private transaction<T>(work: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    return inTransaction(this.pool, work);
  }
}

/** Runs `work` on one client of `pool` inside a transaction, committed when it resolves. */
async function inTransaction<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    // A connection that is gone can't roll back; its transaction ended with it.
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

interface LinkRow {
  pay_to: string;
  owner: string;
  proof: PayToProof;
  linked_at: string;
}

const toLink = (row: LinkRow): PayToLink => ({
  payTo: row.pay_to,
  owner: row.owner,
  proof: row.proof,
  linkedAt: Number(row.linked_at),
});

/**
 * The payTo links on PostgreSQL, in the table the facilitator's migration `0023_payto_owners`
 * makes. `linkOf` reads on `readPool`, once per facilitator-delegated `upto` settlement; the
 * operator's writes go to `pool`.
 */
export class PostgresPayToOwnerStore implements PayToOwnerStore {
  constructor(
    private readonly readPool: Queryable,
    private readonly pool: Queryable = readPool,
  ) {}

  async linkOf(payTo: string): Promise<PayToLink | undefined> {
    const { rows } = await this.readPool.query<LinkRow>(
      "SELECT pay_to, owner, proof, linked_at FROM payto_owners WHERE pay_to = $1",
      [payTo],
    );
    return rows[0] && toLink(rows[0]);
  }

  /**
   * One insert that the primary key decides: a payTo someone else holds inserts nothing, and the
   * read after it names who. A link removed between the two is reported as linked to nobody's
   * name, the empty string, and the operator runs the command again.
   */
  async link({
    payTo,
    owner,
    proof,
    now,
  }: {
    payTo: string;
    owner: string;
    proof: PayToProof;
    now: number;
  }): Promise<{ linked: true } | { linked: false; owner: string }> {
    assertPayTo(payTo);
    assertApiKeyOwner(owner);
    const { rowCount } = await this.pool.query(
      `INSERT INTO payto_owners (pay_to, owner, proof, linked_at) VALUES ($1, $2, $3, $4)
       ON CONFLICT (pay_to) DO NOTHING`,
      [payTo, owner, proof, now],
    );
    if (rowCount === 1) return { linked: true };
    const current = (await this.linkOf(payTo))?.owner;
    return current === owner ? { linked: true } : { linked: false, owner: current ?? "" };
  }

  async unlink(payTo: string): Promise<string | undefined> {
    const { rows } = await this.pool.query<{ owner: string }>(
      "DELETE FROM payto_owners WHERE pay_to = $1 RETURNING owner",
      [payTo],
    );
    return rows[0]?.owner;
  }

  async list(): Promise<PayToLink[]> {
    const { rows } = await this.pool.query<LinkRow>(
      'SELECT pay_to, owner, proof, linked_at FROM payto_owners ORDER BY pay_to COLLATE "C"',
    );
    return rows.map(toLink);
  }
}

interface ChallengeRow {
  nonce: string;
  owner: string;
  pay_to: string;
  text: string;
  expires_at: string;
  seen_owner: string | null;
}

const toChallenge = (row: ChallengeRow): PayToChallenge => ({
  nonce: row.nonce,
  owner: row.owner,
  payTo: row.pay_to,
  text: row.text,
  expiresAt: Number(row.expires_at),
  seenOwner: row.seen_owner ?? undefined,
});

/**
 * The link challenges on PostgreSQL, in the table the facilitator's migration
 * `0024_payto_challenges` makes, with the links of {@link PostgresPayToOwnerStore} in
 * `payto_owners`. Every statement runs on the primary: a challenge is read right after it is
 * written.
 */
export class PostgresPayToChallengeStore implements PayToChallengeStore {
  constructor(private readonly pool: pg.Pool) {}

  async issue(challenge: PayToChallenge, now: number): Promise<void> {
    assertChallenge(challenge);
    await inTransaction(this.pool, async (client) => {
      // Expired rows go here, so the table needs no pruning job (slice 5 decision 6).
      await client.query("DELETE FROM payto_challenges WHERE expires_at <= $1", [now]);
      await client.query(
        `INSERT INTO payto_challenges (nonce, owner, pay_to, text, expires_at, seen_owner)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (owner, pay_to)
         DO UPDATE SET nonce = EXCLUDED.nonce, text = EXCLUDED.text,
           expires_at = EXCLUDED.expires_at, seen_owner = EXCLUDED.seen_owner`,
        [
          challenge.nonce,
          challenge.owner,
          challenge.payTo,
          challenge.text,
          challenge.expiresAt,
          challenge.seenOwner ?? null,
        ],
      );
    });
  }

  async challengeOf(nonce: string): Promise<PayToChallenge | undefined> {
    const { rows } = await this.pool.query<ChallengeRow>(
      `SELECT nonce, owner, pay_to, text, expires_at, seen_owner
       FROM payto_challenges WHERE nonce = $1`,
      [nonce],
    );
    return rows[0] && toChallenge(rows[0]);
  }

  /**
   * The challenge's DELETE decides which of two proofs of one challenge links. The link's write
   * is one conditional upsert: it inserts when the payTo has no link, and replaces a link only
   * while its owner is still the challenge's `seen_owner`. A link written or moved since, by a
   * proof or the operator's `keys link`, makes it write nothing, so a move never happens without
   * the warning the signed text carried; `(xmax <> 0)` tells an update from an insert.
   */
  async prove({
    nonce,
    proof,
    now,
  }: {
    nonce: string;
    proof: PayToProof;
    now: number;
  }): Promise<
    | { proved: true; previous: string | undefined }
    | { proved: false; reason: "gone" | "owner_changed" }
  > {
    return inTransaction(this.pool, async (client) => {
      const { rows } = await client.query<{
        owner: string;
        pay_to: string;
        seen_owner: string | null;
      }>(
        `DELETE FROM payto_challenges WHERE nonce = $1 AND expires_at > $2
         RETURNING owner, pay_to, seen_owner`,
        [nonce, now],
      );
      const challenge = rows[0];
      if (!challenge) return { proved: false, reason: "gone" };
      const written = await client.query<{ updated: boolean }>(
        `INSERT INTO payto_owners AS current (pay_to, owner, proof, linked_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (pay_to) DO UPDATE
           SET owner = EXCLUDED.owner, proof = EXCLUDED.proof, linked_at = EXCLUDED.linked_at
           WHERE current.owner = $5
         RETURNING (xmax <> 0) AS updated`,
        [challenge.pay_to, challenge.owner, proof, now, challenge.seen_owner],
      );
      const row = written.rows[0];
      if (!row) return { proved: false, reason: "owner_changed" };
      return {
        proved: true,
        previous: row.updated ? (challenge.seen_owner ?? undefined) : undefined,
      };
    });
  }
}
