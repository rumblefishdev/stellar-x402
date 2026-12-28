// @ts-check
// The uptime probe's logic (0027 decision 5), apart from the AWS SDK so tests run it with a fake
// fetch. Every minute it reads one URL through its public hostname and publishes one metric: 1
// only when the answer is a 200 whose JSON body holds every field of its expectation, 0 for
// anything else (a 502 before the first deploy, a redirect, a timeout, a body it can't parse); for
// a network's facilitator the router's 503 is read too (see `readReady`). Its alarm also treats a
// missing point as down, so a probe that fails to publish alarms too.
//
// One function per target, each with its own target (0106 decision 21): each network's facilitator
// (`ready`, `{"ready":true,"signer":"ok"}` under it in the router's `/health`), the portal backend's
// `/health` (`portal_ready`, `{"ready":true}`), and the API hub's backend through the explorer's
// CloudFront (`hub_ready`, `{"authenticated":false}`: that distribution answers other paths 200
// with the explorer's HTML, so a status proves nothing).

/** The catalog's `x402-watch` metrics a probe may publish, unit None; `ready` is per network. */
export const NAMESPACE = "x402-watch";
export const METRICS = /** @type {const} */ (["ready", "portal_ready", "hub_ready"]);
export const UNIT = "None";

/** Below the function's 30 s timeout, with room left to publish. */
export const TIMEOUT_MS = 10_000;

/**
 * @typedef {{ ready: 0 | 1, reason: string }} Reading
 * @typedef {(url: string, init: RequestInit) => Promise<Response>} Fetch
 * @typedef {string | number | boolean | null} Primitive
 * @typedef {Readonly<Record<string, Primitive>>} Expectation
 * @typedef {(typeof METRICS)[number]} Metric
 * @typedef {{ url: string, metric: Metric, expect: Expectation, network?: string | undefined }} Target
 */

/**
 * Reads one answer. Never throws: any failure reads as 0, with the reason. With a `network`, it
 * reads that network's part of the router's `/health`, with a 200 or a 503: the status is the
 * default network's (ADR 0016), so one network's 503 would read the other as down.
 * @param {Pick<Target, "url" | "expect" | "network"> & { fetch: Fetch, timeoutMs?: number }} opts
 * @returns {Promise<Reading>}
 */
export async function readReady({ url, expect, network, fetch, timeoutMs = TIMEOUT_MS }) {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      // A redirect isn't the service answering: read it as down.
      redirect: "manual",
      headers: { accept: "application/json", "user-agent": "x402-uptime-probe" },
    });
    const read = network ? [200, 503] : [200];
    if (!read.includes(res.status)) {
      // Unread, the body would hold its socket open in a warm container.
      await res.body?.cancel();
      return { ready: 0, reason: `status ${res.status}` };
    }
    /** @type {unknown} */
    const body = await res.json();
    const answer = network ? field(field(body, "networks"), network) : body;
    for (const [key, want] of Object.entries(expect)) {
      const got = field(answer, key);
      if (got !== want) return { ready: 0, reason: `${key} is ${JSON.stringify(got)}` };
    }
    return { ready: 1, reason: "ready" };
  } catch (error) {
    const e = /** @type {{ name?: string, message?: string }} */ (error);
    return { ready: 0, reason: `${e?.name ?? "Error"}: ${e?.message ?? String(error)}` };
  }
}

/**
 * A JSON object's own field; undefined without one, or for a value that isn't an object.
 * @param {unknown} value
 * @param {string} key
 * @returns {unknown}
 */
function field(value, key) {
  if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) return undefined;
  return /** @type {Record<string, unknown>} */ (value)[key];
}

/**
 * The `PutMetricData` input for one reading: the catalog's unit, and the network if it is one's.
 * @param {Metric} metric
 * @param {0 | 1} ready
 * @param {Date} at
 * @param {string} [network]
 */
export function readyMetricData(metric, ready, at, network) {
  const point = { MetricName: metric, Value: ready, Unit: UNIT, Timestamp: at };
  const Dimensions = [{ Name: "network", Value: network }];
  return { Namespace: NAMESPACE, MetricData: [network ? { ...point, Dimensions } : point] };
}

/**
 * The target from the function's environment, which the Uptime stack sets: `HEALTH_URL`, `METRIC`
 * (one of {@link METRICS}), `EXPECT`, a JSON object of the fields a ready answer holds, each a
 * string, number, boolean or null, and `NETWORK`, for `ready` alone. Throws on anything else, so a
 * bad setting fails every run and the alarm reads the missing points as down rather than a wrong
 * check as up.
 * @param {Readonly<Record<string, string | undefined>>} env
 * @returns {Target}
 */
export function targetFromEnv(env) {
  const url = env["HEALTH_URL"];
  if (!url) throw new Error("HEALTH_URL is not set");
  const metric = env["METRIC"];
  if (!METRICS.includes(/** @type {Metric} */ (metric)))
    throw new Error(`METRIC must be one of ${METRICS.join(", ")}, got: ${String(metric)}`);
  const network = env["NETWORK"];
  if ((metric === "ready") !== Boolean(network))
    throw new Error(`NETWORK must be set for ready and for nothing else, got: ${String(network)}`);
  const raw = env["EXPECT"];
  if (!raw) throw new Error("EXPECT is not set");
  /** @type {unknown} */
  const expect = JSON.parse(raw);
  if (
    expect === null ||
    typeof expect !== "object" ||
    Array.isArray(expect) ||
    Object.keys(expect).length === 0 ||
    !Object.values(expect).every((v) => v === null || typeof v !== "object")
  )
    throw new Error(`EXPECT must be a JSON object of at least one plain field, got: ${raw}`);
  return {
    url,
    metric: /** @type {Metric} */ (metric),
    expect: /** @type {Expectation} */ (expect),
    network,
  };
}

/**
 * One run: read, log, publish. A failed publish throws, so the run fails and the point is missing,
 * which the alarm counts as down.
 * @param {Target & {
 *   fetch: Fetch,
 *   publish: (input: ReturnType<typeof readyMetricData>) => Promise<unknown>,
 *   log: (line: Record<string, unknown>) => void,
 *   now?: () => Date,
 *   timeoutMs?: number,
 * }} deps
 * @returns {Promise<Reading>}
 */
export async function runProbe({
  url,
  metric,
  expect,
  network,
  fetch,
  publish,
  log,
  now = () => new Date(),
  timeoutMs,
}) {
  // Stamped when the run starts: a read that takes its full 10 s must still count for the
  // minute it was scheduled in, or one minute gets no point (down) and the next gets two.
  const at = now();
  const reading = await readReady({ url, expect, network, fetch, timeoutMs });
  log({ msg: "uptime_probe", url, metric, network, ready: reading.ready, reason: reading.reason });
  await publish(readyMetricData(metric, reading.ready, at, network));
  return reading;
}
