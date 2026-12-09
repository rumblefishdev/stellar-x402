// The environment's config (`envs/<env>.json`), typed and checked with zod before any construct
// exists, as in the explorer's and the Prices API's `validateConfig`: every error at once, then one
// throw.
// Thresholds live here; names, namespaces and dimensions live in @stellar-x402/metrics-catalog.
import { isStellarNetwork, type StellarNetwork } from "@stellar-x402/config";
import { isDimValue } from "@stellar-x402/metrics-catalog";
import { Asset, Networks, StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import { isHttpsUrl } from "./https-url.js";

/**
 * An alarm group is created whole or not at all (0027 decision 26): a group goes on once every
 * series its alarms read has data (`make check-series`), and no alarm exists without its actions.
 */
export const ALARM_GROUPS = [
  /**
   * `uptime`: the probe's `ready` (this repo's Uptime stack). Off until the probe has published
   * for a while: with missing data breaching, an alarm made before that pages at once (decision 37).
   */
  "uptime",
  /**
   * `portalUptime`: the portal backend's probe, `portal_ready` (0106 decision 21). Off until that
   * probe has published for a while, as `uptime`.
   */
  "portalUptime",
  /**
   * `hubUptime`: the API hub's backend read through the explorer's CloudFront, `hub_ready` (0106
   * decision 21). Off until the hub's backend is in the explorer's distribution (the hub's runbook,
   * step 4) and its probe reads 1: until then the distribution answers `/api/hub/me` with a
   * redirect, and the alarm would page at once.
   */
  "hubUptime",
  /**
   * `sellers`: the sellers probe's `sellers_ready` (task 0042). Off until that probe has published
   * for a while, as `uptime`: a missing point counts as down.
   */
  "sellers",
  /** The EMF error alarms on the metrics log group. */
  "telemetry",
  /** Every `x402-facilitator` alarm but `channel-held`; their lines reach CloudWatch with #113. */
  "facilitator",
  /** `channel-held`, once 0089 emits its gauge. */
  "channelHeld",
  /**
   * The host probe's alarms, `facilitator-failed` from x402@'s stop hook, and the agent's
   * `telemetry-silent` and `audit-disk` (#113).
   */
  "host",
  /** `wal-failing`, `wal-stale` and `backup-age`, once pgBackRest runs (0026; decision 40). */
  "backups",
  /** `snapshot-age`, once OpenBao's daily snapshot runs (0026; decision 40). */
  "snapshots",
  /** `disk`, once its threshold is read against the first numbers. */
  "disk",
  /** `memory`, after a week of data. */
  "memory",
  /**
   * `log-volume`, a coarse ceiling on each log group's bytes, on with `host` (#113): EMF lines can
   * create custom metrics in any namespace, so it is the only bound on what a flood costs.
   */
  "logVolume",
  /**
   * The off-server check's balance alarms and its own `AWS/Lambda` health, once the Watch stack's
   * Lambda publishes `spendable_stroops` (#115).
   */
  "watch",
  /**
   * The check's theft and secret-read alarms (`account-state`, `account-effects`,
   * `backup-secret-read`), once its sections for them publish. Apart from `watch` so the balance
   * alarms, which M1 needs, go on first.
   */
  "watchSecurity",
  /**
   * `protocol-changed` and `protocol-upgrade-coming`, from the check's protocol section, once its
   * two series have data (decision 70).
   */
  "protocol",
  /**
   * `upstream-changed` and `upstream-silent`, from the check's daily upstream section (task 0029),
   * once its 08:00 UTC run has published: until then `upstream-silent` sees no point and fires.
   */
  "upstream",
  /**
   * `monitoring-heartbeat`, on the monitoring VM's heartbeat topic (ADR 0011, "Heartbeat"; 0139),
   * once Alertmanager's Watchdog publishes to it: missing data breaches, so it fires until then.
   */
  "heartbeat",
] as const;
export type AlarmGroup = (typeof ALARM_GROUPS)[number];

export interface Thresholds {
  /**
   * `uptime`: failing minutes in a row, above a deploy's worst downtime (ADR 0011). `portal-uptime`
   * and `hub-uptime` take the same run.
   */
  readonly uptimeFailingMinutes: number;
  /**
   * `uptime-flapping`: failing minutes in the window that fire it though none of them run for
   * `uptimeFailingMinutes`, so a crash loop that comes up between restarts is seen.
   */
  readonly uptimeFlapFailingMinutes: number;
  readonly uptimeFlapWindowMinutes: number;
  readonly rpcStalledSeconds: number;
  /** Tied to the balance floor's `maxStaleMs` at its default interval (0027 decision 17). */
  readonly balanceStaleSeconds: number;
  readonly pendingSeconds: number;
  readonly channelHeldSeconds: number;
  /** `pool-health`: `sequence-resync` events in 5 minutes. */
  readonly sequenceResyncCount: number;
  /** `balance-low` and `balance-critical`, in stroops (0027 decision 7). */
  readonly balanceLowStroops: number;
  readonly balanceCriticalStroops: number;
  readonly auditDiskUsedPercent: number;
  readonly walStaleSeconds: number;
  readonly backupAgeSeconds: number;
  readonly snapshotAgeSeconds: number;
  readonly certificateDaysLeft: number;
  /** `credentials-stale`: the agent's credentials file, written hourly by the signing helper. */
  readonly credentialsAgeSeconds: number;
  /** Measured before the group goes on; `null` until then. */
  readonly diskUsedPercent: number | null;
  readonly memoryUsedPercent: number | null;
  readonly logVolumeBytesPerHour: number | null;
}

export interface EnvironmentConfig {
  /** `production`: the AWS names, and the shared unit's instance (`x402-portal@production`). */
  readonly envName: string;
  readonly awsRegion: string;
  /** The networks the facilitator serves: each network-scoped alarm is made once per entry. */
  readonly networks: readonly StellarNetwork[];
  readonly logging: {
    /** The CN the logging role's trust policy accepts, the agent's certificate's. */
    readonly certificateCn: string;
    /** The trust anchor's CA certificate, a path relative to `infra/`. */
    readonly trustAnchorCertificate: string;
    /** SSM parameter holding the server's public IPv4, resolved at deploy. */
    readonly serverIpSsmParam: string;
    /** The longest session the profile and the role allow (#113's helper asks for 12). */
    readonly sessionHours: number;
  };
  /**
   * The monitoring VM's AWS identity (ADR 0011, "The VM's AWS identity"; 0139): a certificate
   * from the same CA as `logging`, whose role may only publish to the heartbeat and alarm topics.
   */
  readonly monitoringVm: {
    /** The CN its role's trust policy accepts, the VM's certificate's. */
    readonly certificateCn: string;
    /** SSM parameter holding the VM's public IPv4, resolved at deploy. */
    readonly ipSsmParam: string;
  };
  readonly uptime: {
    /** The facilitator's `/health` URL the probe reads, through Cloudflare. */
    readonly url: string;
    /** The portal backend's `/health`, through Cloudflare (0106 decision 21). */
    readonly portalUrl: string;
    /**
     * The API hub backend's `/api/hub/me`, through the explorer's CloudFront: the whole path a
     * member's browser takes to it (0106 decision 21).
     */
    readonly hubUrl: string;
    /**
     * The sellers a reader of the MCP CLI's README is promised in the catalog (task 0042), and
     * what the sellers probe reads for each: its unpaid 402, its listing and its `payTo` account.
     */
    readonly sellers: {
      /** The network the CLI pays on. */
      readonly network: StellarNetwork;
      /** The catalog's base URL, the README's `STELLAR_X402_DISCOVERY_URL`. */
      readonly catalogUrl: string;
      /** That network's Horizon, for the `payTo` accounts' trustlines. */
      readonly horizonUrl: string;
      /** That network's RPC, for the asset's contract, which a testnet reset removes too. */
      readonly rpcUrl: string;
      /**
       * The asset paid: the contract a 402 names, and the classic asset a `payTo` account holds a
       * trustline to. Checked here to be one asset, so a typo in either can't pass as a seller's
       * fault.
       */
      readonly asset: { readonly contract: string; readonly code: string; readonly issuer: string };
      /**
       * One GET route per seller, with the `payTo` its 402 and its listing must name. A route whose
       * 402 comes before any lookup, so a testnet reset leaves the URL valid. `name` is the
       * seller's name in the probe's log.
       */
      readonly targets: readonly {
        readonly name: string;
        readonly url: string;
        readonly payTo: string;
      }[];
    };
  };
  /**
   * The fee account per network, `G...`: the balance alarms name it (ADR 0013). Public, since
   * `/supported` lists it as the signer; checked here so a typo can't send a top-up elsewhere.
   */
  readonly feeAccounts: Readonly<Partial<Record<StellarNetwork, string>>>;
  readonly watch: {
    /**
     * The RPC the off-server check reads each network's fee account through: one per served
     * network, https only. A provider's key never goes here (a public repo); it would come from
     * SSM.
     */
    readonly rpcUrls: Readonly<Partial<Record<StellarNetwork, string>>>;
    /**
     * The networks whose protocol the check reads, served or not, so an upgrade on mainnet is
     * seen before we serve it (decision 70): Horizon's root URL, the protocol the network runs
     * that we have checked (`expected`, `protocol-changed`'s threshold), and the highest version
     * of the Stellar Core behind its Horizon that we have checked the SDK and the RPC against
     * (`supported`, `protocol-upgrade-coming`'s), never below `expected`. Each
     * is raised in a PR once acted on, so each alarm re-arms for the next version on its own.
     */
    readonly protocol: Readonly<
      Partial<
        Record<
          StellarNetwork,
          { readonly horizonUrl: string; readonly expected: number; readonly supported: number }
        >
      >
    >;
  };
  readonly slack: {
    /** SSM parameter names (plain String): the IDs stay out of this public repo. */
    readonly workspaceIdSsmParam: string;
    readonly channelIdSsmParam: string;
  };
  readonly host: {
    /** The `path` values (mount points) of `disk_used_percent` the `disk` alarm reads (#113). */
    readonly diskMounts: readonly string[];
    /** OpenBao's audit volume, `audit-disk`'s series. */
    readonly auditDiskMount: string | null;
  };
  readonly alarmGroups: Readonly<Record<AlarmGroup, boolean>>;
  readonly thresholds: Thresholds;
}

/** Roles Anywhere's longest session: a profile's `durationSeconds` stops at 43,200. */
const MAX_SESSION_HOURS = 12;
/** An alarm's evaluation range must fit in a day (CloudWatch, checked at deploy, not synth). */
const MAX_ALARM_MINUTES = 24 * 60;

/** A Stellar account address (`G...`) whose checksum holds (SEP-23), as the facilitator checks. */
export const isAccountAddress = (v: unknown): v is string =>
  typeof v === "string" && StrKey.isValidEd25519PublicKey(v);

/** The passphrase a classic asset's contract address follows from. */
const PASSPHRASE: Readonly<Record<StellarNetwork, string>> = {
  "stellar:testnet": Networks.TESTNET,
  "stellar:pubnet": Networks.PUBLIC,
};

const ACCOUNT = "must be a G... address";
const account = z.custom<string>(isAccountAddress, ACCOUNT);
const SELLER_NAME = "must be lower-case letters, digits and dashes, at most 32";

const SSM = "must be an absolute SSM parameter name";
const ssmName = z
  .string({ message: SSM })
  .max(2048, SSM)
  .regex(/^\/[\x21-\x7e]+$/, SSM);
const dimValue = z
  .string({ message: "must be a CloudWatch dimension value" })
  .refine(isDimValue, "is no CloudWatch dimension value");

const POSITIVE = "must be a positive number";
const positive = z.number({ message: POSITIVE }).finite(POSITIVE).positive(POSITIVE);
const count = positive.int("must be an integer");
const percent = positive.max(100, "is a percentage, at most 100");

const thresholds = z
  .object({
    uptimeFailingMinutes: count.max(MAX_ALARM_MINUTES, `must fit in a day (${MAX_ALARM_MINUTES})`),
    uptimeFlapFailingMinutes: count,
    uptimeFlapWindowMinutes: count.max(
      MAX_ALARM_MINUTES,
      `must fit in a day (${MAX_ALARM_MINUTES})`,
    ),
    rpcStalledSeconds: positive,
    balanceStaleSeconds: positive,
    pendingSeconds: positive,
    channelHeldSeconds: positive,
    sequenceResyncCount: count,
    balanceLowStroops: count,
    balanceCriticalStroops: count,
    auditDiskUsedPercent: percent,
    walStaleSeconds: positive,
    backupAgeSeconds: positive,
    snapshotAgeSeconds: positive,
    certificateDaysLeft: positive,
    credentialsAgeSeconds: positive,
    // Measured before the group goes on; `null` until then.
    diskUsedPercent: percent.nullable(),
    memoryUsedPercent: percent.nullable(),
    logVolumeBytesPerHour: positive.nullable(),
  } satisfies Record<keyof Thresholds, z.ZodTypeAny>)
  .strict();

const LOWER = "must be lowercase letters, digits and '-'";
const REGION = "must be a region like eu-central-1";
const NETWORKS = "must list at least one CAIP-2 network";
const CRT = "must be a .crt path inside infra/";
const SESSION = `must be an integer from 1 to ${MAX_SESSION_HOURS}`;
const HTTPS = "must be an https:// URL";

const schema = z.object({
  envName: z.string({ message: LOWER }).regex(/^[a-z][a-z0-9-]*$/, LOWER),
  awsRegion: z.string({ message: REGION }).regex(/^[a-z]{2}-[a-z]+-\d$/, REGION),
  networks: z
    .array(z.custom<StellarNetwork>(isStellarNetwork, "is not one of STELLAR_NETWORKS"), {
      message: NETWORKS,
    })
    .min(1, NETWORKS)
    .refine((ns) => new Set(ns).size === ns.length, "lists a network twice"),
  logging: z.object({
    certificateCn: z.string({ message: LOWER }).regex(/^[a-z0-9][a-z0-9-]{0,63}$/, LOWER),
    trustAnchorCertificate: z
      .string({ message: CRT })
      .regex(/^[\w./-]+\.crt$/, CRT)
      .refine((p) => !p.includes(".."), CRT),
    serverIpSsmParam: ssmName,
    sessionHours: z
      .number({ message: SESSION })
      .int(SESSION)
      .min(1, SESSION)
      .max(MAX_SESSION_HOURS, SESSION),
  }),
  monitoringVm: z.object({
    certificateCn: z.string({ message: LOWER }).regex(/^[a-z0-9][a-z0-9-]{0,63}$/, LOWER),
    ipSsmParam: ssmName,
  }),
  uptime: z.object({
    url: z.string({ message: HTTPS }).refine(isHttpsUrl, HTTPS),
    portalUrl: z.string({ message: HTTPS }).refine(isHttpsUrl, HTTPS),
    hubUrl: z.string({ message: HTTPS }).refine(isHttpsUrl, HTTPS),
    sellers: z
      .object({
        network: z.custom<StellarNetwork>(isStellarNetwork, "is not one of STELLAR_NETWORKS"),
        catalogUrl: z.string({ message: HTTPS }).refine(isHttpsUrl, HTTPS),
        horizonUrl: z.string({ message: HTTPS }).refine(isHttpsUrl, HTTPS),
        rpcUrl: z.string({ message: HTTPS }).refine(isHttpsUrl, HTTPS),
        // The contract is checked against the code and the issuer in crossChecks.
        asset: z
          .object({
            contract: z.string({ message: "must be a C... address" }),
            // Fatal, as `issuer` is: crossChecks builds the asset from it.
            code: z.custom<string>(
              (v) => typeof v === "string" && /^[A-Za-z0-9]{1,12}$/.test(v),
              "must be an asset code",
            ),
            issuer: account,
          })
          .strict(),
        targets: z
          .array(
            z
              .object({
                name: z
                  .string({ message: SELLER_NAME })
                  .regex(/^[a-z0-9][a-z0-9-]{0,31}$/, SELLER_NAME),
                url: z.string({ message: HTTPS }).refine(isHttpsUrl, HTTPS),
                payTo: account,
              })
              .strict(),
          )
          .min(1, "must name at least one seller"),
      })
      .strict(),
  }),
  // Each entry is checked against `networks` in crossChecks, where both are known.
  feeAccounts: z.record(z.string(), z.unknown(), { message: "must map networks to addresses" }),
  // Each entry is checked against `networks` in crossChecks.
  watch: z.object({
    rpcUrls: z.record(z.string(), z.unknown(), { message: "must map networks to URLs" }),
    protocol: z.record(
      z.custom<StellarNetwork>(isStellarNetwork, "is not one of STELLAR_NETWORKS"),
      z
        .object({
          horizonUrl: z.string({ message: HTTPS }).refine(isHttpsUrl, HTTPS),
          expected: count,
          supported: count,
        })
        .strict(),
      { message: "must map networks to their Horizon and protocol version" },
    ),
  }),
  slack: z.object({ workspaceIdSsmParam: ssmName, channelIdSsmParam: ssmName }),
  host: z.object({
    diskMounts: z.array(dimValue, { message: "must be a list of the catalog's disk paths" }),
    auditDiskMount: dimValue.nullable(),
  }),
  alarmGroups: z
    .object(
      Object.fromEntries(
        ALARM_GROUPS.map((g) => [g, z.boolean({ message: "must be true or false" })]),
      ) as Record<AlarmGroup, z.ZodBoolean>,
    )
    .strict(),
  thresholds,
});

/** The checks across fields: each fee account, and a group whose threshold or series isn't known. */
function crossChecks(c: z.infer<typeof schema>, ctx: z.RefinementCtx): void {
  const fail = (path: string[], message: string) =>
    ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  for (const n of c.networks)
    if (!isAccountAddress(c.feeAccounts[n]))
      fail(
        ["feeAccounts", n],
        `must be the fee account's G... address, got: ${String(c.feeAccounts[n])}`,
      );
  for (const n of Object.keys(c.feeAccounts))
    if (!c.networks.includes(n as StellarNetwork)) fail(["feeAccounts", n], "is not in networks");
  // One CA signs both, and each role trusts a CN: the same one would let the server's agent
  // publish to SNS and the VM write our logs.
  if (c.monitoringVm.certificateCn === c.logging.certificateCn)
    fail(["monitoringVm", "certificateCn"], "must differ from logging.certificateCn");

  const { asset, network, targets } = c.uptime.sellers;
  // Runs only once the code, the issuer and the network passed their own checks above.
  if (new Asset(asset.code, asset.issuer).contractId(PASSPHRASE[network]) !== asset.contract)
    fail(
      ["uptime", "sellers", "asset", "contract"],
      `is not ${asset.code}:${asset.issuer}'s contract on ${network}`,
    );
  targets.forEach((t, i) => {
    if (targets.findIndex((other) => other.name === t.name) !== i)
      fail(["uptime", "sellers", "targets", String(i), "name"], "is used twice");
  });

  for (const n of c.networks)
    if (!isHttpsUrl(c.watch.rpcUrls[n]))
      fail(["watch", "rpcUrls", n], `${HTTPS}, the RPC the off-server check reads`);
  for (const n of Object.keys(c.watch.rpcUrls))
    if (!c.networks.includes(n as StellarNetwork))
      fail(["watch", "rpcUrls", n], "is not in networks");

  for (const [n, p] of Object.entries(c.watch.protocol))
    if (p && p.supported < p.expected)
      fail(
        ["watch", "protocol", n, "supported"],
        "must be at least expected: Core runs the protocol",
      );
  if (c.alarmGroups.protocol && Object.keys(c.watch.protocol).length === 0)
    fail(["alarmGroups", "protocol"], "needs watch.protocol, the networks it reads");

  const t = c.thresholds;
  // Below uptime's run, a plain outage would fire uptime-flapping first; at the window, never.
  if (
    t.uptimeFlapFailingMinutes <= t.uptimeFailingMinutes ||
    t.uptimeFlapFailingMinutes >= t.uptimeFlapWindowMinutes
  )
    fail(
      ["thresholds", "uptimeFlapFailingMinutes"],
      "must be above uptimeFailingMinutes and below uptimeFlapWindowMinutes",
    );
  if (t.balanceCriticalStroops >= t.balanceLowStroops)
    fail(["thresholds", "balanceCriticalStroops"], "must be below balanceLowStroops");
  // A group whose threshold or series isn't known yet can't go on (decision 26).
  const on = c.alarmGroups;
  if (on.disk && (t.diskUsedPercent === null || c.host.diskMounts.length === 0))
    fail(["alarmGroups", "disk"], "needs thresholds.diskUsedPercent and host.diskMounts");
  if (on.memory && t.memoryUsedPercent === null)
    fail(["alarmGroups", "memory"], "needs thresholds.memoryUsedPercent");
  if (on.logVolume && t.logVolumeBytesPerHour === null)
    fail(["alarmGroups", "logVolume"], "needs thresholds.logVolumeBytesPerHour");
  if (on.host && c.host.auditDiskMount === null)
    fail(["alarmGroups", "host"], "needs host.auditDiskMount for audit-disk");
  // The cost ceiling goes on with #113's lines (Karol's review of #114, point 6): an EMF line can
  // name any namespace and create custom metrics without limit, and only log-volume bounds it.
  if (on.host && !on.logVolume)
    fail(["alarmGroups", "host"], "needs alarmGroups.logVolume, the cost ceiling on our lines");
}

/** What an unknown key is, by the object it sits in. */
const UNKNOWN: Readonly<Record<string, string>> = {
  alarmGroups: "a group",
  thresholds: "a threshold",
};

function messages(error: z.ZodError): string[] {
  return error.issues.flatMap((i) => {
    const path = i.path.join(".");
    if (i.code === z.ZodIssueCode.unrecognized_keys)
      return i.keys.map((k) => `${path}.${k} is not ${UNKNOWN[path] ?? "a known key"}`);
    return [`${path} ${i.message}`];
  });
}

/**
 * Throws with every problem in `config`, or returns it typed. The checks across fields run once
 * every field has its type, so a config with a wrong type reports those first.
 */
export function validateConfig(config: EnvironmentConfig): EnvironmentConfig {
  const result = schema.superRefine(crossChecks).safeParse(config);
  if (!result.success) {
    const envName = (config as { envName?: unknown } | undefined)?.envName;
    throw new Error(
      `Invalid infra config (envs/${String(envName)}.json):\n- ${messages(result.error).join("\n- ")}`,
    );
  }
  return config;
}
