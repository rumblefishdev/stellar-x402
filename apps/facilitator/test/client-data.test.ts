// What the facilitator keeps of a client's URL, and for how long (0112).
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { validateDiscoveryExtension } from "@x402/extensions/bazaar";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createCataloger } from "../src/catalog/cataloger.js";
import { jsonLogger } from "../src/logger.js";
import { memoryMetrics } from "../src/metrics.js";
import { createPruner } from "../src/pruner.js";
import { fingerprintOf } from "../src/settlement/settle.js";
import { testDatabase } from "./database.js";
import { startSeller, type Seller } from "./seller.js";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-16T12:00:00Z");
const requirements = {
  scheme: "exact",
  network: "stellar:testnet",
  asset: "CASSET",
  amount: "10000",
  payTo: "GPAYTO",
  maxTimeoutSeconds: 60,
  extra: {},
} as PaymentRequirements;
const bazaar = (email: string) => ({
  info: { input: { type: "http", method: "GET", pathParams: { email } } },
  routeTemplate: "/screen/email/:email",
  schema: {
    type: "object",
    properties: {
      input: {
        type: "object",
        properties: {
          type: { const: "http" },
          method: { type: "string" },
          pathParams: { type: "object", required: ["email"] },
        },
        required: ["type", "method", "pathParams"],
      },
    },
  },
});
const db = testDatabase();
let seller: Seller;
beforeEach(async () => {
  await db.empty();
  seller = await startSeller((url) => ({
    x402Version: 2,
    resource: { url, description: "Screening" },
    accepts: [requirements],
    // As upstream's enrichDeclaration does: the caller's own value.
    extensions: {
      bazaar: bazaar(decodeURIComponent(new URL(url, "http://s").pathname.split("/").at(-1)!)),
    },
  }));
});
afterEach(() => void seller.server.close());

const payloadFor = (email: string, path = `/screen/email/${email}`) =>
  ({
    x402Version: 2,
    accepted: requirements,
    payload: { transaction: "AAAAsigned" },
    resource: { url: `${seller.url}${path}?ref=${email}`, description: "Screening" },
    extensions: { bazaar: bazaar(email) },
  }) as unknown as PaymentPayload;

function setup(over: Partial<Parameters<typeof createCataloger>[0]> = {}) {
  const stores = db.stores();
  const lines: string[] = [];
  const clock = { now: NOW };
  const cataloger = createCataloger({
    store: stores.catalog,
    attempts: stores.catalogAttempts,
    rateLimits: stores.rateLimits,
    metrics: memoryMetrics(),
    logger: jsonLogger("debug", (l) => lines.push(l)),
    listLocal: true,
    now: () => clock.now,
    ...over,
  });
  let n = 0;
  const pay = async (email: string, at = clock.now, payload = payloadFor(email)) => {
    const nonce = String(++n);
    const key = `stellar:testnet:GPAYER:${nonce}` as const;
    await stores.settlements.claim({
      key,
      network: "stellar:testnet",
      payer: "GPAYER",
      nonce,
      fingerprint: fingerprintOf(payload, requirements),
      paymentPayload: payload,
      paymentRequirements: { ...requirements, resource: payload.resource!.url } as never,
      createdAt: at,
      listing: cataloger.listingOf(payload, requirements),
    });
    const record = (await stores.settlements.transition(key, "claimed", {
      state: "success",
      ledger: 5,
      updatedAt: at,
    }))!;
    await cataloger.onSuccess(record, "settle");
    return key;
  };
  const prune = () =>
    createPruner({
      settlements: stores.settlements,
      ledger: { network: "stellar:testnet", latest: async () => 1 },
      spend: stores.spend,
      rateLimits: stores.rateLimits,
      catalogAttempts: stores.catalogAttempts,
      spendWindowMs: DAY,
      rateLimitWindowMs: 60_000,
      logger: jsonLogger("error"),
      metrics: memoryMetrics(),
      now: () => NOW,
    }).runOnce();
  const listing = async () => (await stores.catalog.list({ limit: 10, offset: 0 }, NOW)).items;
  return { stores, lines, pay, prune, listing, clock, cataloger };
}
const holds = async (table: string, text: string) =>
  (
    await db.pool.query(
      `SELECT count(*)::int n FROM ${table} t WHERE t::text LIKE '%' || $1 || '%'`,
      [text],
    )
  ).rows[0].n;

it("lists a templated route without the payer's e-mail", async () => {
  const t = setup();
  await t.pay("jan@x.pl");
  expect(JSON.stringify(await t.listing())).not.toContain("jan@x.pl");
});
it("writes no client value to a log line", async () => {
  const t = setup();
  await t.pay("jan@x.pl");
  await t.pay("ola@x.pl");
  expect(t.lines.filter((l) => /jan@x|ola@x/.test(l))).toEqual([]);
});
it("clears a final record's payload a day after it ended", async () => {
  const t = setup();
  await t.pay("jan@x.pl", NOW - 25 * 3_600_000);
  await t.prune();
  expect(await holds("settlements", "jan@x.pl")).toBe(0);
});
it("clears a record's listing URL after 31 days, past the search's 30", async () => {
  const t = setup();
  const flat = (e: string) =>
    ({
      ...payloadFor(e, `/u/${e}`),
      extensions: { bazaar: { info: { input: { type: "http", method: "GET" } } } },
    }) as unknown as PaymentPayload;
  await t.pay("84051712345", NOW - 31 * DAY - 1, flat("84051712345"));
  await t.pay("90010154321", NOW - 30 * DAY, flat("90010154321"));
  await t.prune();
  const { rows } = await db.pool.query("SELECT listing_url FROM settlements ORDER BY created_at");
  expect(rows.map((r) => r.listing_url?.split("/").at(-1) ?? null)).toEqual([null, "90010154321"]);
});
it("keeps no query in a listing attempt", async () => {
  const t = setup();
  await t.pay("jan@x.pl");
  const { rows } = await db.pool.query("SELECT url FROM catalog_attempts");
  expect(rows[0].url ?? "").not.toContain("?");
});
it("takes a second client of the route for the same listing: no row, no request", async () => {
  const t = setup();
  await t.pay("jan@x.pl");
  t.clock.now += 61_000;
  await t.pay("ola@x.pl");
  expect([seller.requests.length, await holds("catalog_attempts", "")]).toEqual([1, 1]);
});
it("lists a block that passes its own schema without the path values", async () => {
  const t = setup();
  await t.pay("jan@x.pl");
  const block = (await t.listing())[0]!.extensions!.bazaar as never;
  expect(validateDiscoveryExtension(block)).toMatchObject({ valid: true });
});
it("relists a removed templated route without the e-mail on its next payment", async () => {
  const t = setup();
  await t.pay("jan@x.pl");
  await db.pool.query("DELETE FROM catalog");
  t.clock.now += 61_000;
  await t.pay("jan@x.pl");
  expect(await t.listing()).toHaveLength(1);
  expect(JSON.stringify(await t.listing())).not.toContain("jan@x.pl");
});
const flat = (e: string) =>
  ({
    ...payloadFor(e, `/u/${e}`),
    extensions: { bazaar: { info: { input: { type: "http", method: "GET" } } } },
  }) as unknown as PaymentPayload;
it("never lists an untemplated URL with an e-mail, so a removed one can't come back", async () => {
  const t = setup();
  seller.paymentRequired = (url) =>
    ({
      x402Version: 2,
      resource: { url, description: "Screening" },
      accepts: [requirements],
      extensions: { bazaar: { info: { input: { type: "http", method: "GET" } } } },
    }) as never;
  await t.pay("jan@x.pl", undefined, flat("jan@x.pl"));
  await db.pool.query("DELETE FROM catalog");
  t.clock.now += 61_000;
  await t.pay("jan@x.pl", undefined, flat("jan@x.pl"));
  expect(await t.listing()).toEqual([]);
  expect(seller.requests).toHaveLength(0);
});
const guessOf = (row: { paymentPayload: unknown }) => {
  // What an attacker knows: the seller's 402 and the guess; the rest must come from the row.
  const left = (row.paymentPayload as { payload?: unknown }).payload;
  return fingerprintOf(
    { ...payloadFor("jan@x.pl"), payload: left } as PaymentPayload,
    requirements,
  );
};
it("leaves no payload that confirms a guessed e-mail against the fingerprint", async () => {
  const t = setup();
  const key = await t.pay("jan@x.pl", NOW - 25 * 3_600_000);
  await t.prune();
  const row = (await t.stores.settlements.get(key))!;
  expect(guessOf(row)).not.toBe(row.fingerprint);
});
const claim = (t: ReturnType<typeof setup>, nonce: string, at: number) => {
  const payload = payloadFor("jan@x.pl");
  const key = `stellar:testnet:GPAYER:${nonce}` as const;
  return t.stores.settlements
    .claim({
      key,
      network: "stellar:testnet",
      payer: "GPAYER",
      nonce,
      fingerprint: "fp",
      paymentPayload: payload,
      paymentRequirements: { ...requirements, asset: `C${nonce}` },
      createdAt: at,
    })
    .then(() => key);
};
it("reads a cleared success without a header, a listing or a throw", async () => {
  const t = setup();
  const key = await claim(t, "1", NOW);
  await t.stores.settlements.transition(key, "claimed", {
    state: "success",
    ledger: 5,
    updatedAt: NOW - 25 * 3_600_000,
  });
  await t.prune();
  const reread = (await t.stores.settlements.get(key))!;
  expect(reread.paymentPayload).toEqual({});
  expect(t.cataloger.extensionResponses(reread)).toBeUndefined();
  await t.cataloger.onSuccess(reread, "resolved");
  expect(await t.listing()).toEqual([]);
});
it("still catalogs a success read back within the day", async () => {
  const t = setup();
  const key = await claim(t, "1", NOW);
  await t.stores.settlements.transition(key, "claimed", {
    state: "success",
    ledger: 5,
    updatedAt: NOW - 23 * 3_600_000,
  });
  await t.prune();
  await t.cataloger.onSuccess((await t.stores.settlements.get(key))!, "resolved");
  expect(await t.listing()).toHaveLength(1);
});
it("reopens a rejected record with its payload within the day, empty after", async () => {
  const t = setup();
  const S = t.stores.settlements;
  const a = await claim(t, "1", NOW);
  const b = await claim(t, "2", NOW);
  await S.transition(a, "claimed", {
    state: "rejected",
    errorReason: "r",
    updatedAt: NOW - 23 * 3_600_000,
  });
  await S.transition(b, "claimed", {
    state: "rejected",
    errorReason: "r",
    updatedAt: NOW - 25 * 3_600_000,
  });
  await t.prune();
  const payload = async (k: typeof a) =>
    ((await S.reopen(k, "fp", ["r"], NOW)) as { paymentPayload: object }).paymentPayload;
  expect(Object.keys(await payload(a))).toContain("extensions");
  expect(await payload(b)).toEqual({});
});
it("keeps a record that isn't final, and moves no version or updated_at", async () => {
  const t = setup();
  const S = t.stores.settlements;
  const open = await claim(t, "900", NOW - 40 * DAY);
  const done = await t.pay("ola@x.pl", NOW - 2 * DAY);
  const before = (await S.get(done))!;
  await t.prune();
  expect(JSON.stringify((await S.get(open))!.paymentPayload)).toContain("jan@x.pl");
  const after = (await S.get(done))!;
  expect([after.version, after.updatedAt, after.fingerprint]).toEqual([
    before.version,
    before.updatedAt,
    before.fingerprint,
  ]);
  expect(Object.keys(after.paymentRequirements).sort()).toEqual([
    "amount",
    "asset",
    "network",
    "payTo",
    "scheme",
  ]);
});
it("ranks the search the same before and after clearing", async () => {
  const t = setup();
  for (let d = 0; d < 5; d++) await t.pay("jan@x.pl", NOW - (d * 7 + 2) * DAY);
  await db.pool.query("UPDATE settlements SET payer = payer || nonce");
  const rank = async () =>
    (await t.stores.catalog.search({ text: "screening", limit: 5 } as never, NOW)).map(
      (h) => h.rank,
    );
  const before = await rank();
  await t.prune();
  expect(before).toHaveLength(1);
  expect(await rank()).toEqual(before);
});
it("clears 2,500 due rows in one tick while claims go on", async () => {
  const t = setup();
  await claim(t, "1", NOW);
  await db.pool
    .query(`INSERT INTO settlements (key, network, payer, nonce, fingerprint, state, payment_payload, payment_requirements, created_at, updated_at)
    SELECT 'k'||g, 'stellar:testnet', 'P', 'n'||g, 'f', 'success', payment_payload, payment_requirements, 1, 1 FROM settlements, generate_series(1,2500) g`);
  const claims = Promise.all(Array.from({ length: 50 }, (_, i) => claim(t, String(100 + i), NOW)));
  await Promise.all([t.prune(), t.prune(), claims]);
  const { rows } = await db.pool.query(
    "SELECT count(*) FILTER (WHERE payment_payload = '{}')::int cleared, count(*)::int n FROM settlements",
  );
  expect(rows[0]).toEqual({ cleared: 2500, n: 2551 });
});
it("removes a client on request with the runbook's SQL, keeping the records", async () => {
  const t = setup();
  await t.pay("jan@x.pl");
  seller.paymentRequired = (url) =>
    ({
      x402Version: 2,
      resource: { url, description: "Screening" },
      accepts: [requirements],
      extensions: { bazaar: { info: { input: { type: "http", method: "GET" } } } },
    }) as never;
  t.clock.now += 61_000;
  await t.pay("84051712345", undefined, flat("84051712345"));
  t.clock.now += 61_000;
  await t.pay("90010154321", undefined, flat("90010154321"));
  const forms = ["jan@x.pl", "jan%40x.pl", "84051712345"];
  const any =
    "EXISTS (SELECT 1 FROM unnest($1::text[]) f WHERE position(lower(f) IN lower(t::text)) > 0)";
  await db.pool.query(`DELETE FROM catalog t WHERE ${any}`, [forms]);
  await db.pool.query(`DELETE FROM catalog_attempts t WHERE ${any}`, [forms]);
  await db.pool.query(
    `UPDATE settlements t SET client_data_cleared = true, payment_payload = '{}', listing_method = NULL, listing_url = NULL,
      payment_requirements = (SELECT jsonb_object_agg(k, v) FROM jsonb_each(t.payment_requirements) e(k, v) WHERE k IN ('scheme','network','asset','amount','payTo'))
    WHERE state IN ('success','failed','rejected','expired') AND ${any}`,
    [forms],
  );
  for (const table of ["catalog", "catalog_search", "catalog_attempts", "settlements"])
    for (const f of forms) expect([table, f, await holds(table, f)]).toEqual([table, f, 0]);
  expect(await holds("settlements", "")).toBe(3);
  expect(JSON.stringify(await t.listing())).toContain("90010154321");
  // The case a block list would close: an untemplated ID is its own listing again on its next
  // payment (no list at the start, 0112).
  t.clock.now += 61_000;
  await t.pay("84051712345", undefined, flat("84051712345"));
  expect(JSON.stringify(await t.listing())).toContain("84051712345");
});
it("keeps no client value in a templated payment's attempt", async () => {
  const t = setup();
  await t.pay("jan@x.pl");
  t.clock.now += 61_000;
  await t.pay("ola@x.pl");
  expect(await holds("catalog_attempts", "jan@x.pl")).toBe(0);
  expect(await holds("catalog_attempts", "ola@x.pl")).toBe(0);
  const { rows } = await db.pool.query(
    "SELECT url, resource_url, answer->'resource'->>'url' AS answered FROM catalog_attempts",
  );
  expect(rows[0]).toMatchObject({ url: null, answered: rows[0].resource_url });
  expect(rows[0].resource_url).toMatch(/\/screen\/email\/:$/);
});
it("keeps an attempt refused before its key for a week, without the query", async () => {
  const t = setup();
  t.clock.now = NOW - 7 * 86_400_000 - 1;
  await t.pay("jan@x.pl", undefined, flat("jan@x.pl"));
  t.clock.now = NOW - 7 * 86_400_000;
  await t.pay("ola@x.pl", undefined, {
    ...flat("ola@x.pl"),
    extensions: { bazaar: { info: {} } },
  } as unknown as PaymentPayload);
  const before = (
    await db.pool.query("SELECT outcome, reason, url FROM catalog_attempts ORDER BY id")
  ).rows;
  expect(before.map((r) => [r.outcome, r.reason])).toEqual([
    ["rejected", "email_in_url"],
    ["rejected", "invalid_info"],
  ]);
  expect(before[1].url).toMatch(/\/u\/ola@x\.pl$/);
  await t.prune();
  const { rows } = await db.pool.query("SELECT url FROM catalog_attempts");
  expect(rows.map((r) => r.url.split("/").at(-1))).toEqual(["ola@x.pl"]);
});
it("keeps only the host of a URL in an attempt's detail", async () => {
  const stores = db.stores();
  const t = setup({
    store: {
      ...stores.catalog,
      get: async () => {
        throw new Error(`boom at ${seller.url}/screen/email/jan@x.pl?x=1`);
      },
    } as never,
  });
  await t.pay("jan@x.pl");
  const { rows } = await db.pool.query("SELECT outcome, reason, detail FROM catalog_attempts");
  expect(rows).toMatchObject([{ outcome: "internal_error", reason: "compare" }]);
  expect(rows[0].detail).toContain("127.0.0.1");
  expect(rows[0].detail).not.toContain("jan@");
});
it("settles an untemplated URL with an e-mail and says email_in_url", async () => {
  const t = setup();
  const key = await t.pay("jan@x.pl", undefined, flat("jan@x.pl"));
  const record = (await t.stores.settlements.get(key))!;
  expect(record.state).toBe("success");
  expect(t.cataloger.extensionResponses(record)).toEqual({
    bazaar: { status: "rejected", rejectedReason: "email_in_url" },
  });
  expect([await t.listing(), seller.requests.length]).toEqual([[], 0]);
});
it("migrates away stored listings with an e-mail, and stored path values", async () => {
  const t = setup();
  await t.pay("jan@x.pl");
  // As an earlier release stored it: the caller's value, and the schema requiring it.
  await db.pool.query(
    `UPDATE catalog SET resource = jsonb_set(jsonb_set(resource,
       '{extensions,bazaar,info,input,pathParams}', '{"email": "jan@x.pl"}'),
       '{extensions,bazaar,schema,properties,input,required}', '["type", "method", "pathParams"]')`,
  );
  const row = (n: number, url: string) =>
    db.pool.query(
      `INSERT INTO catalog (network, pay_to, method, resource_url, key_version, ledger, resource, extension_keys)
     VALUES ('stellar:testnet', 'G${n}', 'GET', $1, 1, 1, '{}', '{}')`,
      [url],
    );
  await row(1, "https://s.example.com/u/jan@x.pl");
  await row(2, "https://s.example.com/u/ola%40x.pl");
  await row(3, "https://s.example.com/npm/pkg@1.2.3");
  await row(4, "https://s.example.com/@user");
  // A seller's schema may hold anything: a `required` that is no list doesn't stop the migration.
  await db.pool.query(
    `UPDATE catalog SET resource =
       '{"extensions": {"bazaar": {"schema": {"properties": {"input": {"required": "pathParams"}}}}}}'
     WHERE pay_to = 'G4'`,
  );
  const { MIGRATIONS } = await import("../src/adapters/postgres-schema.js");
  await db.pool.query(
    (MIGRATIONS.find((m) => m.name === "0027_client_data") as { sql: string }).sql,
  );
  const { rows } = await db.pool.query("SELECT resource_url FROM catalog ORDER BY pay_to");
  expect(rows.map((r) => r.resource_url.replace(/^https?:\/\/[^/]+/, ""))).toEqual([
    "/npm/pkg@1.2.3",
    "/@user",
    "/screen/email/:",
  ]);
  const [listed] = await t.listing();
  expect(JSON.stringify(listed)).not.toContain("jan@x.pl");
  expect(listed!.extensions!.bazaar).toMatchObject({
    schema: { properties: { input: { required: ["type", "method"] } } },
  });
});
