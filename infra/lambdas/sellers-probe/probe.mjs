// @ts-check
// The sellers probe's logic (task 0042), apart from the AWS SDK so tests run it with a fake fetch.
// Every 5 minutes it reads what a paying agent depends on, for each seller the README's reader is
// promised in the testnet catalog, and publishes one metric: 1 only when every seller is payable.
//
// A seller is payable when four answers agree, read in this order:
//   1. the seller: an unpaid GET answers 402, offering `exact` in the asset on the network to the
//      expected `payTo`;
//   2. the catalog: it lists that route for that `payTo`, at a price the 402 does not exceed (the
//      MCP CLI refuses a 402 above its listing, and lets a lower one pass);
//   3. Horizon: the `payTo` account exists and holds the asset's trustline. A testnet reset removes
//      it while the first two stay as they were, and every payment then fails;
//   4. RPC: the asset's contract exists. A reset removes it too, and the issuer coming back with
//      the trustline restored doesn't bring it back: someone has to deploy it again.
// Nothing is paid, so the facilitator's settlement is not read here: its own alarms cover it.

/** The catalog's `x402-watch` metric this probe publishes: process-scoped, unit None. */
export const NAMESPACE = "x402-watch";
export const METRIC = "sellers_ready";
export const UNIT = "None";
export const SELLERS_ENV = "SELLERS";

/** Per request. Four in a row per seller stay below the function's 60 s with room to publish. */
export const TIMEOUT_MS = 10_000;

/**
 * @typedef {{ name: string, url: string, payTo: string }} Target
 * @typedef {{ contract: string, code: string, issuer: string }} Asset
 * @typedef {{
 *   network: string, catalogUrl: string, horizonUrl: string, rpcUrl: string, asset: Asset,
 *   targets: Target[],
 * }} Sellers
 * @typedef {{ ok: boolean, reason: string }} Reading
 * @typedef {(url: string, init: RequestInit) => Promise<Response>} Fetch
 * @typedef {Record<string, unknown>} Json
 */

/** A step's failure, with the reason the log and the alarm's reader see. */
class Failed extends Error {}

/** @param {unknown} value @returns {Json} */
const object = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? /** @type {Json} */ (value)
    : {};

/**
 * One GET, without a payment and without following a redirect: a redirect isn't the answer.
 * @param {Fetch} fetch @param {string} url @param {number} timeoutMs
 */
const get = (fetch, url, timeoutMs) =>
  fetch(url, {
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "manual",
    headers: { accept: "application/json", "user-agent": "x402-sellers-probe" },
  });

/**
 * The offer among `accepts` a testnet buyer of the asset would pay.
 * @param {unknown} accepts @param {Sellers} sellers @returns {Json | undefined}
 */
function exactOffer(accepts, sellers) {
  return (Array.isArray(accepts) ? accepts : [])
    .map(object)
    .find(
      (a) =>
        a["scheme"] === "exact" &&
        a["network"] === sellers.network &&
        a["asset"] === sellers.asset.contract,
    );
}

/**
 * Step 1: the amount the seller's live 402 asks of a testnet buyer, in atomic units.
 * @param {Target} target @param {Sellers} sellers @param {Fetch} fetch @param {number} timeoutMs
 */
async function liveAmount(target, sellers, fetch, timeoutMs) {
  const res = await get(fetch, target.url, timeoutMs);
  // Unread, the body would hold its socket open in a warm container.
  await res.body?.cancel();
  if (res.status !== 402) throw new Failed(`status ${res.status}`);
  const header = res.headers.get("payment-required");
  if (!header) throw new Failed("a 402 with no PAYMENT-REQUIRED header");
  /** @type {Json} */
  let required;
  try {
    required = object(JSON.parse(Buffer.from(header, "base64").toString("utf8")));
  } catch {
    throw new Failed("PAYMENT-REQUIRED does not decode");
  }
  const offer = exactOffer(required["accepts"], sellers);
  if (!offer)
    throw new Failed(`the 402 has no exact offer in ${sellers.asset.code} on ${sellers.network}`);
  if (offer["payTo"] !== target.payTo)
    throw new Failed(`the 402 names payTo ${String(offer["payTo"])}, not ${target.payTo}`);
  const amount = offer["amount"];
  if (typeof amount !== "string" || !/^[0-9]+$/.test(amount))
    throw new Failed(`the 402's amount is ${JSON.stringify(amount)}, not atomic units`);
  return BigInt(amount);
}

/**
 * Whether a called URL is a listing's resource, by the rule of the MCP CLI
 * (apps/mcp-local/src/listing.ts, ADR 0008): the same origin and path, the query dropped, and a
 * template's `:` segment taking any one segment. Not the CLI's code: that canonicalizes both URLs
 * first, which this doesn't, so the two agree only for URLs already canonical, as the config's
 * are. Repeated here because this code ships unbundled.
 * @param {unknown} listed @param {string} called
 */
export function sameResource(listed, called) {
  if (typeof listed !== "string") return false;
  let a, b;
  try {
    a = new URL(listed);
    b = new URL(called);
  } catch {
    return false;
  }
  const wanted = a.pathname.split("/");
  const actual = b.pathname.split("/");
  return (
    a.origin === b.origin &&
    wanted.length === actual.length &&
    wanted.every((segment, i) => (segment === ":" ? actual[i] !== "" : segment === actual[i]))
  );
}

/**
 * Step 2: the catalog lists the route for this `payTo`, at no less than the 402 asks.
 * @param {Target} target @param {Sellers} sellers @param {bigint} asked
 * @param {Fetch} fetch @param {number} timeoutMs
 */
async function checkListing(target, sellers, asked, fetch, timeoutMs) {
  const url = new URL("/discovery/resources", sellers.catalogUrl);
  url.search = new URLSearchParams({
    type: "http",
    network: sellers.network,
    payTo: target.payTo,
    // The catalog's largest page: a seller with more routes than this would need paging.
    limit: "100",
  }).toString();
  const res = await get(fetch, url.href, timeoutMs);
  if (res.status !== 200) {
    await res.body?.cancel();
    throw new Failed(`status ${res.status}`);
  }
  const items = object(await res.json())["items"];
  if (!Array.isArray(items)) throw new Failed("no items in the answer");
  const listing = items.map(object).find((item) => {
    const input = object(object(object(object(item["extensions"])["bazaar"])["info"])["input"]);
    return (
      item["type"] === "http" &&
      sameResource(item["resource"], target.url) &&
      typeof input["method"] === "string" &&
      input["method"].toUpperCase() === "GET"
    );
  });
  if (!listing) throw new Failed(`not listed for payTo ${target.payTo}`);
  const offer = exactOffer(listing["accepts"], sellers);
  const listed = offer?.["amount"];
  if (!offer || offer["payTo"] !== target.payTo || typeof listed !== "string")
    throw new Failed(`lists no exact offer in ${sellers.asset.code} to ${target.payTo}`);
  if (!/^[0-9]+$/.test(listed) || BigInt(listed) < asked)
    throw new Failed(`lists ${listed}, the 402 asks ${asked}: the CLI refuses a raised price`);
}

/**
 * Step 3: the `payTo` account exists and can receive the asset.
 * @param {Target} target @param {Sellers} sellers @param {Fetch} fetch @param {number} timeoutMs
 */
async function checkAccount(target, sellers, fetch, timeoutMs) {
  const { code, issuer } = sellers.asset;
  const res = await get(
    fetch,
    new URL(`/accounts/${target.payTo}`, sellers.horizonUrl).href,
    timeoutMs,
  );
  if (res.status === 404) {
    await res.body?.cancel();
    throw new Failed(`the payTo account does not exist: after a testnet reset, restore it`);
  }
  if (res.status !== 200) {
    await res.body?.cancel();
    throw new Failed(`status ${res.status}`);
  }
  const balances = object(await res.json())["balances"];
  const line = (Array.isArray(balances) ? balances : [])
    .map(object)
    .find((b) => b["asset_code"] === code && b["asset_issuer"] === issuer);
  if (!line) throw new Failed(`the payTo account has no ${code} trustline`);
  if (line["is_authorized"] === false)
    throw new Failed(`the payTo account's ${code} trustline is not authorized`);
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/**
 * The base64 XDR `LedgerKey` of a contract's instance, which RPC's `getLedgerEntries` takes:
 * CONTRACT_DATA (6), a contract address (1) and its 32 bytes, the instance key (ScVal 20),
 * PERSISTENT (1). Written out because this code ships without the Stellar SDK; a test compares it
 * with the SDK's. The contract's checksum isn't read: the config checked the address.
 * @param {string} contract a `C...` address
 */
export function instanceKey(contract) {
  const bytes = [];
  let bits = 0;
  let value = 0;
  for (const char of contract) {
    const digit = BASE32.indexOf(char);
    if (digit < 0) throw new Error(`${contract} is not a contract address`);
    value = (value << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >> bits) & 0xff);
    }
  }
  // A version byte, the 32-byte id and a 2-byte checksum.
  if (bytes.length !== 35) throw new Error(`${contract} is not a contract address`);
  const word = (/** @type {number} */ n) => [0, 0, 0, n];
  return Buffer.from([
    ...word(6),
    ...word(1),
    ...bytes.slice(1, 33),
    ...word(20),
    ...word(1),
  ]).toString("base64");
}

/**
 * Step 4: the asset's contract exists on the network, read through RPC's `getLedgerEntries`.
 * @param {Sellers} sellers @param {Fetch} fetch @param {number} timeoutMs
 */
async function checkContract(sellers, fetch, timeoutMs) {
  const res = await fetch(sellers.rpcUrl, {
    method: "POST",
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "manual",
    headers: { "content-type": "application/json", "user-agent": "x402-sellers-probe" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getLedgerEntries",
      params: { keys: [instanceKey(sellers.asset.contract)] },
    }),
  });
  if (res.status !== 200) {
    await res.body?.cancel();
    throw new Failed(`status ${res.status}`);
  }
  const answer = object(await res.json());
  if (answer["error"] !== undefined)
    throw new Failed(`error ${JSON.stringify(object(answer["error"])["message"])}`);
  const entries = object(answer["result"])["entries"];
  if (!Array.isArray(entries)) throw new Failed("no entries in the answer");
  if (entries.length === 0)
    throw new Failed(
      `${sellers.asset.code}'s contract ${sellers.asset.contract} does not exist: after a testnet ` +
        "reset, deploy it again",
    );
}

/**
 * Reads one seller. Never throws: any failure reads as not payable, with the step and the reason.
 * @param {{ target: Target, sellers: Sellers, fetch: Fetch, timeoutMs?: number }} opts
 * @returns {Promise<Reading>}
 */
export async function readSeller({ target, sellers, fetch, timeoutMs = TIMEOUT_MS }) {
  let step = "seller";
  try {
    const asked = await liveAmount(target, sellers, fetch, timeoutMs);
    step = "catalog";
    await checkListing(target, sellers, asked, fetch, timeoutMs);
    step = "horizon";
    await checkAccount(target, sellers, fetch, timeoutMs);
    step = "contract";
    await checkContract(sellers, fetch, timeoutMs);
    return { ok: true, reason: "payable" };
  } catch (error) {
    const e = /** @type {{ name?: string, message?: string }} */ (error);
    const reason =
      error instanceof Failed ? e.message : `${e?.name ?? "Error"}: ${e?.message ?? String(error)}`;
    return { ok: false, reason: `${step}: ${reason}` };
  }
}

/** @param {unknown} value */
const isHttps = (value) => typeof value === "string" && /^https:\/\/[^\s/]+/.test(value);

/**
 * The sellers from the function's environment, which the Uptime stack sets as one JSON value.
 * Throws on anything the stack wouldn't have written, so a bad setting fails every run and the
 * alarm reads the missing points as down rather than a wrong check as up.
 * @param {Readonly<Record<string, string | undefined>>} env
 * @returns {Sellers}
 */
export function sellersFromEnv(env) {
  const raw = env[SELLERS_ENV];
  if (!raw) throw new Error(`${SELLERS_ENV} is not set`);
  const value = object(JSON.parse(raw));
  /** @param {boolean} ok @param {string} field */
  const need = (ok, field) => {
    if (!ok) throw new Error(`${SELLERS_ENV}.${field} is missing or malformed`);
  };
  const text = (/** @type {unknown} */ v) => typeof v === "string" && v !== "";
  const asset = object(value["asset"]);
  const targets = Array.isArray(value["targets"]) ? value["targets"].map(object) : [];
  need(text(value["network"]), "network");
  need(isHttps(value["catalogUrl"]), "catalogUrl");
  need(isHttps(value["horizonUrl"]), "horizonUrl");
  need(isHttps(value["rpcUrl"]), "rpcUrl");
  for (const field of ["contract", "code", "issuer"]) need(text(asset[field]), `asset.${field}`);
  need(targets.length > 0, "targets");
  targets.forEach((t, i) => {
    need(text(t["name"]), `targets[${i}].name`);
    need(isHttps(t["url"]), `targets[${i}].url`);
    need(text(t["payTo"]), `targets[${i}].payTo`);
  });
  return /** @type {Sellers} */ (/** @type {unknown} */ (value));
}

/**
 * One run: read every seller at once, log each, publish. A failed publish throws, so the run
 * fails and the point is missing, which the alarm counts as down.
 * @param {{
 *   sellers: Sellers,
 *   fetch: Fetch,
 *   publish: (input: {
 *     Namespace: string,
 *     MetricData: { MetricName: string, Value: 0 | 1, Unit: string, Timestamp: Date }[],
 *   }) => Promise<unknown>,
 *   log: (line: Record<string, unknown>) => void,
 *   now?: () => Date,
 *   timeoutMs?: number,
 * }} deps
 * @returns {Promise<{ ready: 0 | 1, readings: Reading[] }>}
 */
export async function runSellers({
  sellers,
  fetch,
  publish,
  log,
  now = () => new Date(),
  timeoutMs,
}) {
  // Stamped when the run starts, so a slow read still counts for the period it was scheduled in.
  const at = now();
  const readings = await Promise.all(
    sellers.targets.map((target) => readSeller({ target, sellers, fetch, timeoutMs })),
  );
  sellers.targets.forEach((target, i) =>
    log({ msg: "sellers_probe", seller: target.name, url: target.url, ...readings[i] }),
  );
  const ready = readings.every((r) => r.ok) ? 1 : 0;
  await publish({
    Namespace: NAMESPACE,
    MetricData: [{ MetricName: METRIC, Value: ready, Unit: UNIT, Timestamp: at }],
  });
  return { ready, readings };
}
