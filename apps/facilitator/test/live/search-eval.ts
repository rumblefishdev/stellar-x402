/**
 * The Bazaar search's nDCG@10 on the graded set (0135): the 25 listings of `search-eval/` in an
 * empty catalog, their vectors from the real search model, then each of the 50 queries through
 * `/discovery/search` with the first 10 results scored against the team's grades.
 *
 * Env: DATABASE_URL (default, also when blank: the compose database, schema `search_eval`,
 * recreated). Build the search model first: `pnpm --filter @stellar-x402/search-model build`.
 *
 *   cd apps/facilitator && npx tsx test/live/search-eval.ts
 *
 * The result goes to `test/live/results/search-eval.json` and stdout; the facilitator's and the
 * model's log lines go to stderr.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { CATALOG_KEY_VERSION } from "@stellar-x402/bazaar";
import { SEARCH_MODEL_ID, STELLAR_NETWORKS } from "@stellar-x402/config";
import type { DiscoveryResource } from "@x402/extensions/bazaar";
import pg from "pg";
import { postgresStores } from "../../src/adapters/postgres.js";
import { migrate } from "../../src/adapters/postgres-schema.js";
import { createSearchModelClient, searchModelReady } from "../../src/adapters/search-model.js";
import { createSearchVectors } from "../../src/catalog/search-vectors.js";
import { parseConfig } from "../../src/config.js";
import { supportedResponse } from "../../src/http/supported.js";
import { jsonLogger } from "../../src/logger.js";
import { memoryMetrics } from "../../src/metrics.js";
import { start } from "../../src/start.js";
import { databaseUrlOrCompose } from "../compose-database.js";
import { signerEnv } from "../fake-openbao.js";
import { startSearchModel } from "../search-model.js";

interface Listing {
  id: string;
  method: string;
  resource: DiscoveryResource;
}
interface Query {
  id: string;
  class: string;
  query: string;
}

const read = (name: string) =>
  JSON.parse(readFileSync(new URL(`search-eval/${name}`, import.meta.url), "utf8"));
const listings: Listing[] = read("listings.json");
const queries: Query[] = read("queries.json");
const grades: Record<string, Record<string, number>> = read("grades.json").grades;

const SCHEMA = "search_eval";
const base = databaseUrlOrCompose();
const databaseUrl = (() => {
  const url = new URL(base);
  url.searchParams.set("options", `-c search_path=${SCHEMA}`);
  return url.toString();
})();
const admin = new pg.Pool({ connectionString: base, max: 1 });
await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE; CREATE SCHEMA ${SCHEMA}`);
await admin.end();
const db = new pg.Pool({ connectionString: databaseUrl, max: 4 });
await migrate(db);
const stores = postgresStores(db);

for (const { method, resource } of listings) {
  const offer = resource.accepts[0]!;
  await stores.catalog.upsert({
    keyVersion: CATALOG_KEY_VERSION,
    ledger: null,
    checkedAt: 1,
    key: {
      network: STELLAR_NETWORKS.testnet,
      payTo: offer.payTo,
      method,
      resourceUrl: resource.resource,
    },
    resource,
  });
}

const logger = jsonLogger("info", (line) => process.stderr.write(line));
const model = await startSearchModel();
const env = {
  ...signerEnv(Keypair.random().publicKey()),
  DATABASE_URL: databaseUrl,
  CHANNELS: Keypair.random().publicKey(),
  CLIENT_IP: "socket",
  // Required by the config; a search reads no RPC, so nothing listens here.
  RPC_URLS: "http://127.0.0.1:9",
  SEARCH_MODEL_URL: model.url,
};
const config = { ...parseConfig(env), port: 0, host: "127.0.0.1" };
// Wired as main() wires it, with the deployed deadline for each call to the model.
const embedder = createSearchModelClient({ ...config.searchModel, model: SEARCH_MODEL_ID });
// One run of the loop main() starts: it embeds every card without a vector, then stops.
const vectors = createSearchVectors({
  store: stores.searchCards,
  embedder,
  ready: () => searchModelReady(config.searchModel),
  logger,
  metrics: memoryMetrics(),
});
await vectors.start();
await vectors.close();
if (vectors.up() !== 1) throw new Error("the search model did not answer its health check");
const refuse = () => {
  throw new Error("the evaluation neither verifies nor settles");
};
const started = await start({
  config,
  logger,
  metrics: memoryMetrics(),
  stores,
  embedder,
  verify: refuse,
  settle: refuse,
  extensionResponses: () => undefined,
  supported: supportedResponse(config.network, Keypair.random().publicKey()),
} as Parameters<typeof start>[0]);

const idByUrl = new Map(listings.map((l) => [l.resource.resource, l.id]));

/** nDCG@10 with gain `gain(grade)`, the ideal from all 25 grades; a listing not returned scores 0. */
function ndcg(ranked: string[], graded: Record<string, number>, gain: (g: number) => number) {
  const dcg = (gs: number[]) =>
    gs.slice(0, 10).reduce((sum, g, i) => sum + gain(g) / Math.log2(i + 2), 0);
  const ideal = dcg(Object.values(graded).sort((a, b) => b - a));
  return dcg(ranked.map((id) => graded[id]!)) / ideal;
}
const linear = (g: number) => g;
const exponential = (g: number) => 2 ** g - 1;

const rows: { id: string; class: string; n: number; lin: number; exp: number; top: string }[] = [];
for (const q of queries) {
  const url = `http://127.0.0.1:${started.port}/discovery/search?query=${encodeURIComponent(q.query)}&limit=10`;
  const response = await fetch(url);
  if (response.status !== 200)
    throw new Error(`${q.id}: ${response.status} ${await response.text()}`);
  const body = (await response.json()) as {
    resources: DiscoveryResource[];
    partialResults: boolean;
  };
  // Words alone, or a listing without its vector, is not the ranking under evaluation.
  if (body.partialResults) throw new Error(`${q.id}: partialResults is true`);
  const ranked = body.resources.map((r) => {
    const id = idByUrl.get(r.resource);
    if (id === undefined) throw new Error(`${q.id}: ${r.resource} is not one of the 25 listings`);
    return id;
  });
  const graded = grades[q.id]!;
  rows.push({
    id: q.id,
    class: q.class,
    n: ranked.length,
    lin: ndcg(ranked, graded, linear),
    exp: ndcg(ranked, graded, exponential),
    top: ranked
      .slice(0, 3)
      .map((id) => `${id}:${graded[id]}`)
      .join(" "),
  });
}

await started.close();
await model.stop();
await db.end();

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const f = (x: number) => x.toFixed(3);
console.log("query  class       results  linear  exponential  top 3 (listing:grade)");
for (const r of rows)
  console.log(
    `${r.id}    ${r.class.padEnd(10)}  ${String(r.n).padStart(7)}  ${f(r.lin)}   ${f(r.exp)}        ${r.top}`,
  );
console.log("");
for (const c of [...new Set(rows.map((r) => r.class))]) {
  const of = rows.filter((r) => r.class === c);
  console.log(
    `${c.padEnd(10)} (${of.length})  linear ${f(mean(of.map((r) => r.lin)))}  exponential ${f(mean(of.map((r) => r.exp)))}`,
  );
}
console.log(
  `\nall (${rows.length})  nDCG@10 linear ${f(mean(rows.map((r) => r.lin)))}  exponential ${f(mean(rows.map((r) => r.exp)))}`,
);

// The run's report, kept beside the other live scripts' results.
const results = {
  ranAt: new Date().toISOString(),
  script: "apps/facilitator/test/live/search-eval.ts",
  commit: execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim(),
  model: SEARCH_MODEL_ID,
  ndcg10: {
    linear: Number(f(mean(rows.map((r) => r.lin)))),
    exponential: Number(f(mean(rows.map((r) => r.exp)))),
  },
  queries: rows.map((r) => ({
    id: r.id,
    class: r.class,
    results: r.n,
    linear: Number(f(r.lin)),
    exponential: Number(f(r.exp)),
    top3: r.top,
  })),
};
mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
writeFileSync(
  new URL("./results/search-eval.json", import.meta.url),
  `${JSON.stringify(results, null, 2)}\n`,
);
