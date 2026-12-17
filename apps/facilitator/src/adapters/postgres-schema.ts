import { setTimeout as sleep } from "node:timers/promises";
import type pg from "pg";
import type { Logger } from "../logger.js";

/**
 * The PostgreSQL schema of the ports (ADR 0012), as ordered migrations that `migrate` applies
 * once each.
 *
 * Expand/contract: a deploy runs the new migrations while the previous release still serves, so a
 * migration only expands the schema (new tables, nullable or defaulted columns, new indexes) in a
 * way that release still works with. Removing or renaming what it relies on (contract) waits for a
 * later migration, once no running release uses it. An applied migration is never edited or
 * reordered: add a new one.
 *
 * A migration whose transaction would hold write-blocking locks for 500 ms or more on the largest
 * database it meets is online (`OnlineMigration`, 0067); every other one is transactional. A
 * transaction that runs past `WRITE_LOCK_TRANSACTION_TIMEOUT_MS` fails the run instead of every
 * `reserve` queued behind it. A group locks `reserve`'s tables in `reserve`'s order
 * (`spend_reservations`, `spend_scopes`, `spend_reservation_scopes`): in any other, a `reserve` in
 * flight and the group wait on each other until the group gives up, on every retry (ADR 0012).
 *
 * No migration here is online until 0080 hardens the runner; a test holds that.
 *
 * Every time is the app's clock, stored as `bigint` milliseconds; the SQL never reads the
 * database's clock.
 */
export const MIGRATIONS: readonly Migration[] = [
  {
    name: "0001_init",
    sql: `
CREATE TABLE settlements (
  key text PRIMARY KEY,
  network text NOT NULL,
  payer text NOT NULL,
  nonce text NOT NULL,
  fingerprint text NOT NULL,
  state text NOT NULL,
  payment_payload jsonb NOT NULL,
  payment_requirements jsonb NOT NULL,
  channel text,
  ledger bigint,
  fee_charged bigint,
  error_reason text,
  created_at bigint NOT NULL,
  updated_at bigint NOT NULL
);
CREATE INDEX settlements_non_final ON settlements (network, created_at)
  WHERE state IN ('claimed', 'signed', 'pending');

-- seq keeps a record's hashes oldest first.
CREATE TABLE settlement_hashes (
  hash text PRIMARY KEY,
  key text NOT NULL REFERENCES settlements (key) ON DELETE CASCADE,
  seq bigint GENERATED ALWAYS AS IDENTITY
);
CREATE INDEX settlement_hashes_key ON settlement_hashes (key, seq);

CREATE TABLE leases (
  name text PRIMARY KEY,
  holder text NOT NULL,
  expires_at bigint NOT NULL
);

-- seq is the insertion order the listing pages by; an update keeps it. type and extension_keys
-- copy the resource's filter fields, so a listing filters without reading resource.
CREATE TABLE catalog (
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  network text NOT NULL,
  pay_to text NOT NULL,
  method text NOT NULL,
  resource_url text NOT NULL,
  key_version integer NOT NULL,
  ledger bigint NOT NULL CHECK (ledger >= 0),
  resource jsonb NOT NULL,
  type text,
  extension_keys text[] NOT NULL,
  PRIMARY KEY (network, pay_to, method, resource_url)
);
CREATE INDEX catalog_extension_keys ON catalog USING gin (extension_keys);

CREATE TABLE rate_limits (
  key text PRIMARY KEY,
  count integer NOT NULL,
  reset_at bigint NOT NULL
);

-- A committed reservation's amount is a fee paid on-chain, which release keeps. A status rather
-- than a flag, so refusing a reserve after its release (0024) can add 'released'.
CREATE TABLE spend_reservations (
  id text PRIMARY KEY,
  amount bigint NOT NULL,
  at bigint NOT NULL,
  state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved', 'committed'))
);
CREATE INDEX spend_reservations_at ON spend_reservations (at);
CREATE TABLE spend_reservation_scopes (
  scope text NOT NULL,
  id text NOT NULL REFERENCES spend_reservations (id) ON DELETE CASCADE,
  PRIMARY KEY (scope, id)
);
-- release's cascade finds a reservation's scopes by id, which the primary key can't look up.
CREATE INDEX spend_reservation_scopes_id ON spend_reservation_scopes (id);
-- One row per scope: its failure count and breaker, and the row a reservation locks.
CREATE TABLE spend_scopes (
  scope text PRIMARY KEY,
  failures integer NOT NULL DEFAULT 0,
  breaker_until bigint
);
`,
  },
  {
    // 0009: when `/settle` first answered a record's `success` (AD-6). Nullable, so the release
    // before it keeps working.
    name: "0002_success_answered",
    sql: "ALTER TABLE settlements ADD COLUMN success_answered_at bigint;",
  },
  {
    // 0032: answers a listing's type filter, matched or not, without scanning the catalog. IF NOT
    // EXISTS for a database built from 0032's branch, whose 0001_init carried it.
    name: "0003_catalog_type_seq",
    sql: "CREATE INDEX IF NOT EXISTS catalog_type_seq ON catalog (type, seq);",
  },
  {
    // 0050: each scope row carries its reservation's time and amount, so a window's sum reads only
    // the window's index entries instead of joining every reservation the scope ever had. `reserve`
    // and `commit` write both copies in one statement. NOT NULL is safe because no release writes
    // spend rows yet (0024 wires the store); one that wrote scope rows without the copy would
    // fail, never under-count. In one transaction: every database holds few rows (0050, E17).
    name: "0004_spend_window",
    sql: `
ALTER TABLE spend_reservation_scopes ADD COLUMN at bigint, ADD COLUMN amount bigint;
UPDATE spend_reservation_scopes rs SET at = r.at, amount = r.amount
  FROM spend_reservations r WHERE r.id = rs.id;
ALTER TABLE spend_reservation_scopes ALTER COLUMN at SET NOT NULL, ALTER COLUMN amount SET NOT NULL;
CREATE INDEX spend_reservation_scopes_window ON spend_reservation_scopes (scope, at) INCLUDE (amount);
`,
  },
  {
    // 0019: each hash's attempt state and the bounds reconciliation resolves it by (decisions 6,
    // 7). Nullable, so the release before it keeps working; a null state reads as `stored`, and a
    // hash without bounds falls back to the auth entry's expiry in `payment_payload`. `version`
    // counts the hashes `addHash` appended (decision 26) and defaults to 0. A release before it
    // doesn't bump it, but its hashes have no bounds, so they all expire with the auth entry and
    // no rebuild outlives them.
    name: "0005_settlement_attempts",
    sql: `
ALTER TABLE settlements ADD COLUMN version integer NOT NULL DEFAULT 0;
ALTER TABLE settlement_hashes
  ADD COLUMN state text CHECK (state IN ('stored', 'sent', 'unknown', 'landed', 'dead')),
  ADD COLUMN max_time bigint,
  ADD COLUMN max_ledger bigint,
  ADD COLUMN channel text,
  ADD COLUMN error_code text,
  ADD COLUMN updated_at bigint;
`,
  },
  {
    // 0063: a listing comes from the seller's own 402, so writes are ordered by when the check
    // that read it started; nullable, so the release before it keeps working, and a null reads as
    // 0. Every attempt to change a listing is a row, pruned after 30 days; the pruner deletes by
    // `at`.
    name: "0006_catalog_seller_check",
    sql: `
ALTER TABLE catalog ADD COLUMN checked_at bigint;
CREATE TABLE catalog_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at bigint NOT NULL,
  network text NOT NULL,
  pay_to text NOT NULL,
  method text,
  resource_url text,
  url text,
  payer text NOT NULL,
  transaction text,
  stage text NOT NULL CHECK (stage IN ('payment', 'seller')),
  outcome text NOT NULL,
  reason text,
  detail text,
  field_bytes integer,
  content_hash text,
  copy jsonb,
  answer jsonb
);
CREATE INDEX catalog_attempts_at ON catalog_attempts (at);
`,
  },
  {
    // 0073: how many times a record nothing was sent for was reopened by the identical payload
    // (decisions 5, 14). -1 for the rows already there and for the ones a release before 0073
    // still inserts during the deploy, which leaves the column out: their answer was "sign a new
    // payment", so they never reopen. `claim()` writes 0 (decision 25). After #89's
    // `0006_catalog_seller_check` (decision 27).
    name: "0007_settlement_reopened",
    sql: "ALTER TABLE settlements ADD COLUMN reopened integer NOT NULL DEFAULT -1;",
  },
  {
    // 0071: the lease's fencing token, new on every acquire (decisions 1, 2). The default fills
    // the row a running release holds and every row it inserts. A release before it takes over
    // without changing the token, so until every process runs this one, a takeover by an older
    // process doesn't fence the newer one's earlier calls (decision 11). Unique, so an update
    // that changes it takes the row's `FOR UPDATE` lock and waits for `addHash`'s `FOR KEY SHARE`,
    // while a renewal, which changes only `expires_at`, doesn't (decision 16).
    name: "0008_lease_token",
    sql: "ALTER TABLE leases ADD COLUMN token uuid NOT NULL UNIQUE DEFAULT gen_random_uuid();",
  },
  {
    // 0024: a released reservation keeps its row, so a `reserve` after its release is refused, and
    // `spend_scopes` gains the columns the breaker windows count in. All nullable or defaulted, so
    // the release before it keeps working. Locks in `reserve`'s order.
    name: "0009_spend_budgets",
    sql: `
ALTER TABLE spend_reservations DROP CONSTRAINT spend_reservations_state_check;
-- NOT VALID skips a scan of every row under the write lock: the CHECK it replaces implied it.
ALTER TABLE spend_reservations
  ADD CONSTRAINT spend_reservations_state_check
  CHECK (state IN ('reserved', 'committed', 'released')) NOT VALID;
ALTER TABLE spend_scopes
  ADD COLUMN window_start bigint,
  ADD COLUMN successes integer NOT NULL DEFAULT 0,
  ADD COLUMN strikes integer NOT NULL DEFAULT 0,
  ADD COLUMN last_opened_at bigint;
`,
  },
  {
    // 0024: why an included settlement failed (operation code, contract error, addresses), for the
    // breakers to blame. Nullable, so the release before it keeps working.
    name: "0010_settlement_failure",
    sql: `ALTER TABLE settlements ADD COLUMN failure jsonb;`,
  },
  {
    // 0024: the one non-final settlement of each (network, payer, asset), by key. `claim` takes
    // the row and a move to a final state deletes it. A table of its own, not a unique index on
    // `settlements`, whose build would hold the write lock too long on a large database. A new
    // table, so the release before it keeps working: it never reads, writes or deletes these
    // rows. A record that release ends leaves its row behind, and `claim` replaces a row whose
    // record is final or missing, so such a row holds nothing up.
    name: "0011_settlement_in_flight",
    sql: `
CREATE TABLE settlement_in_flight (
  network text NOT NULL,
  payer text NOT NULL,
  asset text NOT NULL,
  key text NOT NULL,
  PRIMARY KEY (network, payer, asset)
);
`,
  },
  {
    // 0087: the inner transaction's hash next to each fee bump's, so a sweep can find our inner
    // transaction under someone else's fee bump before it calls our hash dead. Nullable, so the
    // release before it keeps working: a hash it stores has none and is resolved by its own hash
    // alone, as before. A row a rewrap adds copies its inner hash from ours.
    name: "0012_settlement_inner_hash",
    sql: "ALTER TABLE settlement_hashes ADD COLUMN inner_hash text;",
  },
  {
    // 0105: the API key registry. A key's SHA-256, never the key; its owner (`operator:<name>`,
    // or `discord:<id>` from 0106); active or revoked. The partial unique index gives an owner one
    // active key, whoever writes the row: the operator's script or the portal. A revoked key keeps
    // its row. The CHECKs repeat `assertApiKey`, so a row written past the adapter can't put a key
    // in the hash column. A new table, so the release before it keeps working: it reads no key.
    name: "0013_api_keys",
    sql: `
CREATE TABLE api_keys (
  key_hash text PRIMARY KEY CHECK (key_hash ~ '^[0-9a-f]{64}$'),
  owner text NOT NULL
    CHECK (owner ~ '^[a-z]+:[a-z0-9][a-z0-9_-]*$' AND char_length(owner) <= 128),
  state text NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'revoked')),
  created_at bigint NOT NULL,
  revoked_at bigint,
  CHECK ((state = 'revoked') = (revoked_at IS NOT NULL))
);
CREATE UNIQUE INDEX api_keys_one_active ON api_keys (owner) WHERE state = 'active';
`,
  },
  {
    // 0106: the portal shows an owner its key again, and the registry holds a hash, so each key
    // the portal issues has a copy here, sealed with a key only the portal holds. The portal
    // deletes it when the key is revoked. Nothing in the facilitator reads the table, and a key
    // the operator's script issues has no row. A new table, so the release before it keeps
    // working.
    name: "0014_api_key_copies",
    sql: `
CREATE TABLE api_key_copies (
  key_hash text PRIMARY KEY REFERENCES api_keys (key_hash),
  sealed bytea NOT NULL CHECK (octet_length(sealed) BETWEEN 1 AND 1024)
);
`,
  },
  {
    // 0086: a check refusal is recorded as a `refused` record, with the checks' message, our
    // own code next to upstream's reason (`extra.reason`) and the payer's expiration ledger, so
    // the same payment never settles here once it would pass; the pruner deletes it once that
    // ledger has closed, through the partial index. Transactional, as online migrations wait for
    // 0080: `ADD COLUMN` takes ACCESS EXCLUSIVE until the group commits, so reads and writes of
    // `settlements` wait for as long as one scan of it, milliseconds on testnet's few thousand
    // rows and nothing on a new mainnet database. The group has 1 s a statement and 1.5 s in all,
    // and one that runs out fails the run (`25P04`, not retried). Nullable columns and a new
    // index, so the release before keeps working: it never writes `refused`, and reads such a
    // record as not final, so it answers a repeat `settlement_pending` and never settles it.
    name: "0015_settlement_refused",
    sql: `
ALTER TABLE settlements ADD COLUMN error_message text;
ALTER TABLE settlements ADD COLUMN error_detail text;
ALTER TABLE settlements ADD COLUMN expiration_ledger bigint;
CREATE INDEX settlements_refused ON settlements (created_at) WHERE state = 'refused';
`,
  },
  {
    // 0155: a seeded listing has no settlement behind it, so neither a ledger nor a payer. Each
    // statement only changes the catalog, without a scan. The release before keeps working: it
    // always writes both, and never reads either.
    name: "0016_catalog_seed",
    sql: `
ALTER TABLE catalog ALTER COLUMN ledger DROP NOT NULL;
ALTER TABLE catalog_attempts ALTER COLUMN payer DROP NOT NULL;
`,
  },
  {
    // 0120: each listing's search card (ADR 0014): its four fields, built by `searchFields` in
    // `@stellar-x402/bazaar`, and their weighted words. A table of its own, which the catalog's
    // write fills along with the listing, and which each release rewrites once as it starts, so a
    // change to the field rules never rewrites `catalog` under its lock. A new table, so the
    // release before keeps working: it never reads it. The GIN index lets a query read only the
    // cards that hold its words: over CDP's 39,579 real listings and 0134's 40 queries it took the
    // median from 23.8 ms to 10.3 ms, and a query of rare words from about 10 ms to under 2 ms
    // (measured locally on 18, 2026-11-24).
    name: "0017_catalog_search",
    sql: `
CREATE TABLE catalog_search (
  seq bigint PRIMARY KEY REFERENCES catalog (seq) ON DELETE CASCADE,
  name text NOT NULL,
  tags text NOT NULL,
  description text NOT NULL,
  parameters text NOT NULL,
  -- Weights A to D; search ranks them 1.0, 0.67, 0.5, 0.33.
  words tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', name), 'A')
      || setweight(to_tsvector('english', tags), 'B')
      || setweight(to_tsvector('english', description), 'C')
      || setweight(to_tsvector('english', parameters), 'D')
  ) STORED
);
CREATE INDEX catalog_search_words ON catalog_search USING gin (words);
`,
  },
  {
    // 0107: the plan the operator gives an account (a key's owner) by hand; one without a row is
    // on `free`, and the plans themselves are config. `account_usage` is the account's payments as
    // `reserve` counts them: each `account:<owner>` scope row, which `release` deletes. It finds
    // the account's scope in `spend_scopes`, whose row `reserve` writes with the scope rows, so
    // the window index serves one owner's scope rows: over the scope rows alone the owner is an
    // expression no index serves, and the read scanned them all (about 90 ms at 3,000,000 rows).
    // The owner's own row is still found by a scan of `spend_scopes`, for the same reason: 0.5 ms
    // at 72 rows, 1.5 ms at 3,500 and 5.5 ms at 50,000 (measured in the review of #236), on a
    // table that holds a row per account and per breaker scope on a network that requires a key.
    // A view that also gave `scope` would let the read name it and use the primary key (0.4 ms at
    // any size). `pruneScopes` keeps the row while the scope has a reservation in the
    // pruner's horizon, which the quota's own count needs to cover the month. One race is left:
    // a `pruneScopes` statement that began before the next `reserve` of an account idle for the
    // whole horizon committed still deletes the account's row, and the view then misses its
    // payments until a later `reserve` writes the row again; the store's count, which enforces
    // the quota, reads the scope rows and is unaffected. The portal reads the two with `SELECT`
    // on them alone: the view reads its tables as the view's owner. A new table and a view, so
    // the release before keeps working: it reads neither. The view takes ACCESS SHARE on the two
    // spend tables, which no write waits for and which waits for none. A later migration that
    // changes a column it reads must drop the view and make it again.
    name: "0018_account_plans",
    sql: `
CREATE TABLE account_plans (
  owner text PRIMARY KEY,
  plan text NOT NULL,
  set_at bigint NOT NULL,
  set_by text NOT NULL,
  note text
);
CREATE VIEW account_usage AS
  SELECT substr(s.scope, length('account:') + 1) AS owner, rs.at
  FROM spend_scopes s JOIN spend_reservation_scopes rs ON rs.scope = s.scope
  WHERE s.scope LIKE 'account:%';
`,
  },
  {
    // 0154: the listing a settled payment paid for, so the search's quality score counts its payer
    // (ADR 0014). The rest of the key, the payer and the asset are already in the row. Nullable
    // columns without a default change only the table's metadata (16.5 ms under its lock at
    // 600,000 rows, measured locally on 18), and the release before never reads them.
    name: "0019_settlement_listing",
    sql: `
ALTER TABLE settlements ADD COLUMN listing_method text, ADD COLUMN listing_url text;
`,
  },
  {
    // 0120: each card's vector (ADR 0014), the model that made it, and the hash of the text it was
    // made from. The database keeps `text_hash` of the card's current text itself, whatever writes
    // it (the release before included), and `model`, the model of a vector of that text, empty
    // otherwise: readers read `model` alone, no writer clears an old vector, and `model` can't be
    // written. A generated column can't read another, so `model` repeats the hash beside it. pgvector's extension lives in
    // `public`, so every schema sees the type. The vector is kept in the row (`PLAIN`), as
    // pgvector's README suggests for an exact scan: a 384-number vector fits a page. The generated
    // column rewrites the table once: 1 listing in production (2026-11-23).
    name: "0020_catalog_search_vector",
    sql: `
CREATE EXTENSION IF NOT EXISTS vector SCHEMA public;
ALTER TABLE catalog_search
  ADD COLUMN text_hash text GENERATED ALWAYS AS (
    md5(name || E'\n' || tags || E'\n' || description || E'\n' || parameters)
  ) STORED,
  ADD COLUMN embedded_model text,
  ADD COLUMN embedded_hash text,
  ADD COLUMN embedding public.vector(384),
  ADD COLUMN model text GENERATED ALWAYS AS (
    CASE WHEN embedded_hash = md5(name || E'\n' || tags || E'\n' || description || E'\n' || parameters)
         THEN embedded_model END
  ) STORED;
ALTER TABLE catalog_search ALTER COLUMN embedding SET STORAGE PLAIN;
`,
  },
  {
    // 0154: the listing's host on its card, which the search's quality factor reads for a tunnel
    // (ADR 0014); the card's writers take it from the WHATWG URL parser. A column with a constant
    // default changes only the table's metadata. A card written before it, or by the release
    // before, holds '' and gets no tunnel penalty until the card rewrite at start writes it.
    name: "0021_catalog_search_host",
    sql: `
ALTER TABLE catalog_search ADD COLUMN host text NOT NULL DEFAULT '';
`,
  },
  {
    // 0070: each host's `stellar.toml` proof of the account it is paid to, which a paid call
    // checks at most once per 6 h. A table of its own: the proof is about a host and an account,
    // which many listings share. A new table, so the release before keeps working: it never
    // reads it.
    name: "0022_catalog_curation",
    sql: `
CREATE TABLE catalog_curation (
  network text NOT NULL,
  host text NOT NULL,
  pay_to text NOT NULL,
  curated boolean NOT NULL,
  checked_at bigint CHECK (checked_at >= 0),
  PRIMARY KEY (network, host, pay_to)
);
`,
  },
  {
    // 0015 slice 4, ADR 0018: who may settle a facilitator-delegated `upto` payment to a payTo.
    // The payTo is the key, so it has one owner; the owner is an API key owner, like
    // `api_keys.owner`, with no foreign key, as the link outlives the owner's revoked key. `proof`
    // says how the link was proved: only `operator` (by hand, testnet) until slice 5 adds the
    // seller's proofs. The CHECKs repeat the adapter's. Each network has its own database
    // (ADR 0016), so no network column. A new table, so the release before keeps working: it
    // never reads it.
    name: "0023_payto_owners",
    sql: `
CREATE TABLE payto_owners (
  pay_to text PRIMARY KEY CHECK (pay_to ~ '^[GC][A-Z2-7]{55}$'),
  owner text NOT NULL
    CHECK (owner ~ '^[a-z]+:[a-z0-9][a-z0-9_-]*$' AND char_length(owner) <= 128),
  proof text NOT NULL CHECK (proof IN ('operator')),
  linked_at bigint NOT NULL CHECK (linked_at >= 0)
);
`,
  },
  {
    // 0178: the schemes of an entry's offers, so `scheme` filters on them like `extensions` on
    // `extension_keys`. The database keeps the column, unlike `extension_keys`, which the upsert
    // writes: the release before never writes it, during the deploy or after a rollback, and its
    // rows would keep `{}` and drop out of `scheme=exact`. `catalog_schemes` is the only
    // definition: the schemes that are strings of 1 to 256 characters, distinct and sorted, `{}`
    // when `accepts` isn't an array. A query's value is at most 256 characters too, and a seller's
    // offer may name a scheme of any length: one over about 2.7 KB would fail the GIN index, and
    // with it the seller's listing, or this migration over a stored one. The fill is one
    // statement, and the trigger comes after it so a row isn't computed twice: the column's ACCESS
    // EXCLUSIVE lock holds to the commit, so no write slips between them. Measured locally on 18
    // with ~6 KB listings, it took 83 ms at mainnet's 1,553 entries, about 450 ms at 10,000 and
    // 949 ms at 20,000, near the 1 s statement timeout. Past about 10,000 entries it holds the
    // lock past the 500 ms above, and a catalog that size needs an online backfill (0080).
    name: "0024_catalog_schemes",
    sql: `
CREATE FUNCTION catalog_schemes(resource jsonb) RETURNS text[] LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN ARRAY(SELECT DISTINCT offer->>'scheme'
               FROM jsonb_array_elements(CASE jsonb_typeof(resource->'accepts')
                                           WHEN 'array' THEN resource->'accepts' ELSE '[]' END) offer
              WHERE jsonb_typeof(offer->'scheme') = 'string'
                AND char_length(offer->>'scheme') BETWEEN 1 AND 256
              ORDER BY 1);
ALTER TABLE catalog ADD COLUMN schemes text[] NOT NULL DEFAULT '{}';
UPDATE catalog SET schemes = catalog_schemes(resource);
CREATE FUNCTION catalog_keep_schemes() RETURNS trigger LANGUAGE plpgsql SET search_path FROM CURRENT
AS $$ BEGIN NEW.schemes := catalog_schemes(NEW.resource); RETURN NEW; END $$;
CREATE TRIGGER catalog_schemes BEFORE INSERT OR UPDATE OF resource, schemes ON catalog
  FOR EACH ROW EXECUTE FUNCTION catalog_keep_schemes();
CREATE INDEX catalog_schemes ON catalog USING gin (schemes);
`,
  },
  {
    // 0015 slice 5, ADR 0018 decision 4: a seller links its payTo by a proof. `payto_owners` takes
    // `sep53` beside `operator`; the release before reads a `sep53` link as a proven one, as it
    // reads any link that isn't `operator`. `payto_challenges` holds each open challenge: one per
    // owner and payTo (slice 5 decision 6), deleted when a proof uses it, and expired rows when
    // the next challenge is issued, so no pruning job. `nonce` is 32 random bytes in hex and sits
    // in `text`, the exact text the payTo signs. `seen_owner` is the payTo's owner when the
    // challenge was issued (NULL for none): a proof links only while it still is, so a move never
    // happens without the warning the text carried. The CHECKs repeat the adapter's. A small table
    // and a new one, so one transaction.
    name: "0025_payto_challenges",
    sql: `
ALTER TABLE payto_owners DROP CONSTRAINT payto_owners_proof_check;
ALTER TABLE payto_owners ADD CONSTRAINT payto_owners_proof_check
  CHECK (proof IN ('operator', 'sep53'));
CREATE TABLE payto_challenges (
  nonce text PRIMARY KEY CHECK (nonce ~ '^[0-9a-f]{64}$'),
  owner text NOT NULL
    CHECK (owner ~ '^[a-z]+:[a-z0-9][a-z0-9_-]*$' AND char_length(owner) <= 128),
  pay_to text NOT NULL CHECK (pay_to ~ '^[GC][A-Z2-7]{55}$'),
  text text NOT NULL CHECK (char_length(text) BETWEEN 1 AND 1024),
  expires_at bigint NOT NULL CHECK (expires_at >= 0),
  seen_owner text
    CHECK (seen_owner ~ '^[a-z]+:[a-z0-9][a-z0-9_-]*$' AND char_length(seen_owner) <= 128),
  UNIQUE (owner, pay_to)
);
CREATE INDEX payto_challenges_expires_at ON payto_challenges (expires_at);
`,
  },
  {
    // 0015 slice 5 PR 2: a contract payTo links by authorizing the challenge through the link
    // verifier, `c_verifier`. The release before reads it as a proven link, as it reads any link
    // that isn't `operator`, so a rollback keeps these links counting.
    name: "0026_payto_proof_c_verifier",
    sql: `
ALTER TABLE payto_owners DROP CONSTRAINT payto_owners_proof_check;
ALTER TABLE payto_owners ADD CONSTRAINT payto_owners_proof_check
  CHECK (proof IN ('operator', 'sep53', 'c_verifier'));
`,
  },
  {
    // 0112: the rows whose client data the pruner has yet to clear, and the listings without the
    // path values an earlier release stored. A column, as an index on the payload itself reads every
    // payload while it is built (4 s against 0.3 s at 600,000 rows, measured locally on 18). The
    // catalog goes first: `settlements`' lock, which payments wait on, then lasts milliseconds. One
    // UPDATE, as each rewrites every listing with path values and runs 0024's trigger on it.
    name: "0027_client_data",
    sql: `
-- A listing whose URL holds an e-mail address: one the validator now refuses (\`email_in_url\`).
-- Its card goes with it (ON DELETE CASCADE).
DELETE FROM catalog
  WHERE replace(replace(resource_url, '%40', '@'), '%2540', '@')
        ~ '[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\\.[A-Za-z0-9-]+)*\\.[A-Za-z]{2,}';
UPDATE catalog SET resource =
    CASE jsonb_typeof(resource #> '{extensions,bazaar,schema,properties,input,required}')
      WHEN 'array' THEN jsonb_set(resource #- '{extensions,bazaar,info,input,pathParams}',
        '{extensions,bazaar,schema,properties,input,required}',
        (resource #> '{extensions,bazaar,schema,properties,input,required}') - 'pathParams')
      ELSE resource #- '{extensions,bazaar,info,input,pathParams}' END
  WHERE resource #> '{extensions,bazaar,info,input,pathParams}' IS NOT NULL
     OR resource #> '{extensions,bazaar,schema,properties,input,required}' ? 'pathParams';
UPDATE catalog_attempts SET url = NULL WHERE resource_url IS NOT NULL;
ALTER TABLE settlements ADD COLUMN IF NOT EXISTS client_data_cleared boolean NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS settlements_payload ON settlements (updated_at)
  WHERE NOT client_data_cleared AND state IN ('success', 'failed', 'rejected', 'expired');
CREATE INDEX IF NOT EXISTS settlements_listing ON settlements (created_at) WHERE listing_url IS NOT NULL;
`,
  },
];

/** Runs in one transaction with the transactional migrations next to it, as before 0067. */
export interface TransactionalMigration {
  name: string;
  sql: string;
}

/**
 * Too large for one transaction (ADR 0012): steps, each committed with a `name#<i>` marker in
 * `schema_migrations`, so a run that stops part way resumes at the first unmarked step. The
 * migration's own row is written after its last step. The previous release must keep working
 * after every step, and a migration that started anywhere is never edited: markers count steps.
 */
export interface OnlineMigration {
  name: string;
  online: true;
  steps: readonly OnlineStep[];
}

export type Migration = TransactionalMigration | OnlineMigration;

export type OnlineStep =
  /**
   * One statement that holds ACCESS EXCLUSIVE for milliseconds: an `ALTER TABLE` that changes only
   * the catalog (`ADD COLUMN` without a default, `SET DEFAULT`, `ADD CONSTRAINT … NOT VALID`). It
   * commits with its marker, so it applies exactly once.
   */
  | { kind: "sql"; sql: string }
  /** `VALIDATE CONSTRAINT`: scans under SHARE UPDATE EXCLUSIVE, so writes go on meanwhile. */
  | { kind: "validate"; table: string; constraint: string }
  /**
   * `CREATE INDEX CONCURRENTLY <name> ON <table> <definition>`. A build that stopped leaves an
   * INVALID index, which is dropped and built again.
   */
  | { kind: "index"; name: string; table: string; definition: string }
  /**
   * `UPDATE <table> t SET <set> WHERE <where>`, one keyset pass over `key` in batches of `batch`
   * (5 000), each in its own transaction, `pauseMs` (250) apart. `key`'s columns are NOT NULL and
   * lead an index in that order, as a primary key's do: otherwise each batch scans the table, and
   * the pass skips a row whose key is NULL, which then fails it. `set` and `where` see the row as
   * `t`. `where` must match only rows still to fill (`t.c IS NULL`), so a pass repeated after an
   * interruption skips what is done; rows written meanwhile need a default, set in an earlier
   * step (never in `ADD COLUMN`, which fills every row at once). A default fits a constant; a
   * value computed from the row needs a trigger an earlier step creates, or the rows the previous
   * release writes keep the default. Fails if a row still matches.
   */
  | {
      kind: "backfill";
      table: string;
      key: readonly string[];
      set: string;
      where: string;
      batch?: number;
      pauseMs?: number;
    };

export interface MigrateOptions {
  /** Logs each online step and the backfills' progress. */
  logger?: Pick<Logger, "info">;
  /** How long to wait for another run on the same schema (30 minutes). */
  lockWaitMs?: number;
}

/**
 * Serializes `migrate` runs on one schema, e.g. two tasks of one deploy: the first key of the
 * session lock, the schema's `hashtext` the second.
 */
export const MIGRATE_LOCK = 0x78343032; // "x402"
const LOCK_POLL_MS = 250;

/**
 * How long a statement that takes ACCESS EXCLUSIVE waits for it. While it waits, every `reserve`
 * on the table queues behind it, so it gives up well before `reserve` does
 * (`RESERVE_LOCK_TIMEOUT_MS`) and tries again later.
 */
export const STEP_LOCK_TIMEOUT_MS = 500;
/** `lock_timeout` and a deadlock: the statement did nothing, so trying again is safe. */
const RETRYABLE: ReadonlySet<string> = new Set(["55P03", "40P01"]);
/**
 * A batch also retries its statement timeout: a batch takes a fraction of a second, so one that
 * ran out of time waited on the disk (0067), and it did nothing either. The pass repeats only the
 * rows still to fill.
 */
const BATCH_RETRYABLE: ReadonlySet<string> = new Set([...RETRYABLE, "57014"]);
const LOCK_ATTEMPTS = 20;

/**
 * A transactional group and a `sql` step hold ACCESS EXCLUSIVE until they commit, and a backfill
 * batch holds the rows it updates, so a `reserve` queued behind one waits its length. Each
 * statement gets a lock wait and this; a group's or a `sql` step's whole transaction, lock waits
 * included, gets `WRITE_LOCK_TRANSACTION_TIMEOUT_MS`, after which PostgreSQL ends the session
 * (`25P04`) and the run fails, unretried. Either way `reserve` keeps 500 ms of its 2 s.
 */
export const WRITE_LOCK_STATEMENT_TIMEOUT_MS = 1_000;
export const WRITE_LOCK_TRANSACTION_TIMEOUT_MS = 1_500;
/** `VALIDATE`, index builds and a backfill's last check: they scan the table but block no writes. */
const LONG_STATEMENT_TIMEOUT_MS = 30 * 60_000;

const BACKFILL_BATCH = 5_000;
/** Between batches: each batch's WAL delays every `COMMIT` after it, `reserve`'s included (0067). */
const BACKFILL_PAUSE_MS = 250;
const BACKFILL_LOG_EVERY = 50;

const CREATE_SCHEMA_MIGRATIONS =
  "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at bigint NOT NULL)";

/**
 * Applies the pending migrations in order and resolves the names it applied (`[]` when the schema
 * is current). Consecutive transactional migrations share one Read Committed transaction, so a
 * failure among them rolls all of them back. An online migration runs its unmarked steps; one
 * that fails leaves the steps before it applied, and the next run continues from there.
 *
 * Runs on one connection of `pool`, which comes from `createPool`, holding a session lock per
 * schema, and closes it at the end, so no other caller inherits its settings. `now` stamps
 * `applied_at`. Tests pass their own `migrations`.
 */
export async function migrate(
  pool: pg.Pool,
  now = Date.now(),
  migrations: readonly Migration[] = MIGRATIONS,
  options: MigrateOptions = {},
): Promise<string[]> {
  const client = await pool.connect();
  try {
    await client.query("SET application_name = 'x402-migrate'");
    // A run whose client died ends within seconds instead of holding the lock against the next
    // deploy.
    await client.query("SET client_connection_check_interval = '5s'");
    await lock(client, options.lockWaitMs ?? 30 * 60_000);
    const done = await markers(client);
    const pending = migrations.filter((migration) => !done.has(migration.name));
    const applied: string[] = [];
    for (let i = 0; i < pending.length;) {
      const next = pending[i]!;
      if (isOnline(next)) {
        await runOnline(client, next, done, now, options.logger);
        applied.push(next.name);
        i++;
        continue;
      }
      const group: TransactionalMigration[] = [];
      for (let m = pending[i]; m && !isOnline(m); m = pending[++i]) group.push(m);
      await retryingLocks(() =>
        writeLocking(client, async () => {
          await client.query(CREATE_SCHEMA_MIGRATIONS);
          for (const migration of group) {
            await client.query(migration.sql);
            await mark(client, migration.name, now);
          }
        }),
      );
      applied.push(...group.map((migration) => migration.name));
    }
    return applied;
  } finally {
    // The session lock goes with the connection.
    client.release(true);
  }
}

function isOnline(migration: Migration): migration is OnlineMigration {
  return "online" in migration && migration.online;
}

/**
 * Polls, never waits in `pg_advisory_lock`: a session blocked there holds a snapshot that every
 * `CREATE INDEX CONCURRENTLY` waits for, the running migration's included (0067).
 */
async function lock(client: pg.PoolClient, waitMs: number): Promise<void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const { rows } = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock($1, hashtext(coalesce(current_schema(), ''))) AS locked",
      [MIGRATE_LOCK],
    );
    if (rows[0]!.locked) return;
    if (Date.now() >= deadline)
      throw new Error(`another migrate run held the lock for ${waitMs} ms`);
    await sleep(LOCK_POLL_MS);
  }
}

/**
 * The names of `migrations` the schema hasn't applied, in order: `[]` when it is current, or ahead
 * of the code, as after a rollback to an earlier image (0026).
 */
export async function pendingMigrations(
  pool: pg.Pool,
  migrations: readonly Migration[] = MIGRATIONS,
): Promise<string[]> {
  const client = await pool.connect();
  try {
    const done = await markers(client);
    return migrations.map((migration) => migration.name).filter((name) => !done.has(name));
  } finally {
    client.release();
  }
}

/** Every row of `schema_migrations`: applied migrations, and `name#<i>` for done online steps. */
async function markers(client: pg.PoolClient): Promise<Set<string>> {
  const { rows } = await client.query<{ present: boolean }>(
    "SELECT to_regclass('schema_migrations') IS NOT NULL AS present",
  );
  if (!rows[0]!.present) return new Set();
  const names = await client.query<{ name: string }>("SELECT name FROM schema_migrations");
  return new Set(names.rows.map((row) => row.name));
}

async function mark(client: pg.PoolClient, name: string, now: number): Promise<void> {
  await client.query("INSERT INTO schema_migrations (name, applied_at) VALUES ($1, $2)", [
    name,
    now,
  ]);
}

async function runOnline(
  client: pg.PoolClient,
  migration: OnlineMigration,
  done: ReadonlySet<string>,
  now: number,
  logger: MigrateOptions["logger"],
): Promise<void> {
  await client.query(CREATE_SCHEMA_MIGRATIONS);
  for (const [index, step] of migration.steps.entries()) {
    const marker = `${migration.name}#${index + 1}`;
    if (done.has(marker)) continue;
    const started = Date.now();
    const retries = await runStep(client, step, marker, now, (fields) =>
      logger?.info("migration_backfill", { migration: migration.name, step: index + 1, ...fields }),
    );
    logger?.info("migration_step", {
      migration: migration.name,
      step: index + 1,
      kind: step.kind,
      ms: Date.now() - started,
      retries,
    });
  }
  await mark(client, migration.name, now);
}

/** Runs one step and writes its marker; resolves how many lock waits it retried. */
async function runStep(
  client: pg.PoolClient,
  step: OnlineStep,
  marker: string,
  now: number,
  progress: (fields: Record<string, number>) => void,
): Promise<number> {
  switch (step.kind) {
    case "sql":
      return retryingLocks(() =>
        writeLocking(client, async () => {
          await client.query(step.sql);
          await mark(client, marker, now);
        }),
      );
    case "validate":
      await long(client, `ALTER TABLE ${step.table} VALIDATE CONSTRAINT ${step.constraint}`);
      await mark(client, marker, now);
      return 0;
    case "index": {
      const { rows } = await client.query<{ valid: boolean }>(
        `SELECT i.indisvalid AND i.indisready AS valid FROM pg_index i
         WHERE i.indexrelid = to_regclass(quote_ident(current_schema()) || '.' || $1)`,
        [step.name],
      );
      if (rows[0] && !rows[0].valid) await long(client, `DROP INDEX CONCURRENTLY ${step.name}`);
      if (!rows[0]?.valid)
        await long(
          client,
          `CREATE INDEX CONCURRENTLY ${step.name} ON ${step.table} ${step.definition}`,
        );
      await mark(client, marker, now);
      return 0;
    }
    case "backfill": {
      const retries = await backfill(client, step, progress);
      await mark(client, marker, now);
      return retries;
    }
  }
}

async function backfill(
  client: pg.PoolClient,
  step: Extract<OnlineStep, { kind: "backfill" }>,
  progress: (fields: Record<string, number>) => void,
): Promise<number> {
  const keys = step.key.join(", ");
  const params = step.key.map((_, i) => `$${i + 1}`).join(", ");
  const join = step.key.map((column) => `t.${column} = b.${column}`).join(" AND ");
  const last = step.key.map((column) => `${column} DESC`).join(", ");
  const batch = step.batch ?? BACKFILL_BATCH;
  const started = Date.now();
  let cursor: unknown[] | undefined;
  let retries = 0;
  let batches = 0;
  let rows = 0;
  for (;;) {
    // The batch's last key comes from the batch, not from the rows updated, so the pass moves on
    // past rows that need nothing.
    const sql = `WITH b AS (
        SELECT ${keys} FROM ${step.table} ${cursor ? `WHERE (${keys}) > (${params})` : ""}
        ORDER BY ${keys} LIMIT ${batch}
      ), u AS (
        UPDATE ${step.table} t SET ${step.set} FROM b WHERE ${join} AND (${step.where}) RETURNING 1
      )
      SELECT (SELECT count(*) FROM u)::int AS updated, ${keys}
      FROM (SELECT ${keys} FROM b ORDER BY ${last} LIMIT 1) l`;
    let row: Record<string, unknown> | undefined;
    retries += await retryingLocks(
      () =>
        transaction(client, STEP_LOCK_TIMEOUT_MS, WRITE_LOCK_STATEMENT_TIMEOUT_MS, async () => {
          row = (await client.query(sql, cursor ?? [])).rows[0];
        }),
      BATCH_RETRYABLE,
    );
    if (!row) break;
    batches++;
    rows += row.updated as number;
    cursor = step.key.map((column) => row![column]);
    if (batches % BACKFILL_LOG_EVERY === 0) progress({ batches, rows, ms: Date.now() - started });
    await sleep(step.pauseMs ?? BACKFILL_PAUSE_MS);
  }
  progress({ batches, rows, ms: Date.now() - started });
  const { rows: left } = await long<{ left: boolean }>(
    client,
    `SELECT EXISTS (SELECT 1 FROM ${step.table} t WHERE ${step.where}) AS left`,
  );
  if (left[0]!.left) throw new Error(`backfill of ${step.table} left rows where ${step.where}`);
  return retries;
}

/**
 * Retries `run` while it fails on a lock wait (or another of `codes`), backing off so the queue it
 * let through drains. Resolves the number of retries.
 */
async function retryingLocks(
  run: () => Promise<void>,
  codes: ReadonlySet<string> = RETRYABLE,
): Promise<number> {
  for (let attempt = 1; ; attempt++) {
    try {
      await run();
      return attempt - 1;
    } catch (error) {
      const code = (error as { code?: unknown }).code;
      if (typeof code !== "string" || !codes.has(code) || attempt === LOCK_ATTEMPTS) throw error;
      const backoff = Math.min(5_000, STEP_LOCK_TIMEOUT_MS * 2 ** Math.min(attempt, 4));
      await sleep(backoff * (0.5 + Math.random()));
    }
  }
}

/**
 * One Read Committed transaction with its own lock and statement bounds. A connection that can't
 * roll back fails the run's next query; `migrate` closes it either way.
 */
async function transaction(
  client: pg.PoolClient,
  lockTimeoutMs: number,
  statementTimeoutMs: number,
  run: () => Promise<void>,
  transactionTimeoutMs = 0,
): Promise<void> {
  await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
  try {
    await client.query(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);
    await client.query(`SET LOCAL statement_timeout = '${statementTimeoutMs}ms'`);
    // Counts from here, which is the transaction's start.
    await client.query(`SET LOCAL transaction_timeout = '${transactionTimeoutMs}ms'`);
    await run();
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/**
 * A transaction that takes ACCESS EXCLUSIVE: a transactional group or a `sql` step. A `reserve`
 * queued behind it holds the shared scope rows meanwhile (`global`), so the reserves behind those
 * queue too. It then waits as long as it ran before the next one locks, so they drain first:
 * without the wait, back-to-back steps add up in that queue past `reserve`'s 2 s (0067).
 */
async function writeLocking(client: pg.PoolClient, run: () => Promise<void>): Promise<void> {
  const started = Date.now();
  await transaction(
    client,
    STEP_LOCK_TIMEOUT_MS,
    WRITE_LOCK_STATEMENT_TIMEOUT_MS,
    run,
    WRITE_LOCK_TRANSACTION_TIMEOUT_MS,
  );
  await sleep(Date.now() - started);
}

/**
 * A statement outside any transaction (`CREATE INDEX CONCURRENTLY` can't run in one) that takes no
 * lock blocking writes, so it waits for locks without a timeout: a `lock_timeout` would abort an
 * index build and leave it INVALID (0067). `createPool`'s client-side timeout is raised with it.
 */
async function long<R extends pg.QueryResultRow = pg.QueryResultRow>(
  client: pg.PoolClient,
  text: string,
): Promise<pg.QueryResult<R>> {
  await client.query(`SET lock_timeout = 0; SET statement_timeout = ${LONG_STATEMENT_TIMEOUT_MS}`);
  // pg reads `query_timeout` per query too; its types know only the client's.
  const query = { text, query_timeout: LONG_STATEMENT_TIMEOUT_MS + 5_000 } as pg.QueryConfig;
  try {
    return await client.query<R>(query);
  } finally {
    // Fails only on a broken connection, which then fails the run's next query.
    await client.query("RESET lock_timeout; RESET statement_timeout").catch(() => {});
  }
}
