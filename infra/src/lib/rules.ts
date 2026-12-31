// The Prometheus rules for the monitoring VM (ADR 0011 "Monitoring stack", lore 0139 step 6), built
// from the same alarm rows as the CloudWatch alarms: `RuleSet` takes the factory's calls and turns
// each one that moves to Prometheus into a rule, with `network` a label instead of a matcher, so
// pubnet adds alert instances, not rules. A row with a `network` is judged on each network alone:
// its rule groups and joins by that label, which collection adds to the series the catalog has
// without one (the agent's scrape, the host probe). Every Event row becomes one branch of a single
// rule. The rules the CloudWatch shapes can't express (liveness, the gauges' stamps, the textfiles'
// ages, the agent, a pending reboot) are `serverRules`. Every series is the agent's, so every selector has
// `project="x402"` (deploy/metrics/prometheus.yml, `external_labels`), and every rule sets it as a
// label too: an aggregation drops it, and the VM's routes tell projects apart by it.
import type { StellarNetwork } from "@stellar-x402/config";
import { byName, type MetricName } from "@stellar-x402/metrics-catalog";
import { addAvailabilityAlarms } from "./alarms/availability.js";
import { addCostSilenceAlarms, watchedGauges } from "./alarms/cost-silence.js";
import {
  type Alarms,
  type Description,
  describe,
  type EventSpec,
  type LevelSpec,
  type MathSignal,
  type Severity,
  type Shape,
  type Signal,
  type SilenceSpec,
} from "./alarms/factory.js";
import { addHostAlarms } from "./alarms/host.js";
import { addMoneyAlarms } from "./alarms/money.js";
import { addProtocolAlarms } from "./alarms/protocol.js";
import { addSettlementAlarms } from "./alarms/settlement.js";
import { addUpstreamAlarms } from "./alarms/upstream.js";
import type { AlarmGroup, EnvironmentConfig } from "./config.js";
import { networkSuffix } from "./names.js";

export interface Rule {
  readonly alert: string;
  readonly expr: string;
  readonly for?: string;
  /** No `check` or `severity` on the Event rule: a rule's label overrides its branches'. */
  readonly labels: {
    readonly check?: string;
    readonly severity?: Severity;
    readonly shape: Shape | "server";
    readonly project: typeof PROJECT_NAME;
  };
  readonly annotations: { readonly description: string };
}

/**
 * Where `route` sends a row: a rule of its own, CloudWatch, or a server rule that replaces it.
 * Typed, so the split never hangs on a reason's wording (Oskar's review of #242).
 */
export type Target = "rule" | "cloudwatch" | "replaced";

/** Why a row makes no rule: it stays in CloudWatch, or a server rule (`why`) replaces it. */
export type Skip = {
  readonly check: string;
  readonly to: Exclude<Target, "rule">;
  readonly why: string;
};

const PROJECT_NAME = "x402";
const PROJECT = `project="${PROJECT_NAME}"`;
/** The facilitator process's liveness series, written once it has started. */
const STARTED = `facilitator_started_timestamp_seconds{${PROJECT}}`;
/** The namespace of the counters the facilitator process writes (the catalog's). */
const FACILITATOR = "x402-facilitator";
/** The agent's scrape interval (deploy/metrics/prometheus.yml). */
const SCRAPE = "15s";

/**
 * Rows on a server-side metric that stay in CloudWatch all the same (ADR 0011, "Alerts"): the log
 * path's two, and OpenBao's audit disk, which must page when the VM can't.
 */
const STAYS = new Set(["audit-disk", "certificate", "credentials-stale"]);

/** CloudWatch rows on a series' arrival, which Prometheus reads another way (`serverRules`). */
const REPLACED: Record<string, string> = {
  "facilitator-silent": "x402-facilitator-silent",
  "gauges-silent": "x402-gauge-stale",
  "probe-silent": "x402-textfile-stale",
};

/** Silence rows with no Prometheus counterpart, which stay in CloudWatch. */
const SILENCE_STAYS: Record<string, string> = {
  "telemetry-silent": "stays in CloudWatch: it watches the CloudWatch agent",
};

/** The rule that covers here what a row's no-data text names (`serverRules`). */
const SILENCE_HERE: Record<string, string> = {
  "probe-silent": "textfile-stale",
  "telemetry-silent": "server-silent",
};

/**
 * A row's description with its no-data text as it holds in Prometheus (Karol's point 2 on #211):
 * CloudWatch keeps an alarm's state without data, while a rule resolves once its series goes
 * stale, so a resolved message can mean the series stopped, not that the cause went away.
 */
function here(d: Description): Description {
  let noData = d.noData.replace(
    /^Keeps its state;/,
    "Resolves once its series stops, which is no recovery;",
  );
  for (const [cw, rule] of Object.entries(SILENCE_HERE)) noData = noData.replaceAll(cw, rule);
  return { ...d, noData };
}

/** The CloudWatch agent's two host metrics, as node_exporter's series give them. */
const NODE: Partial<Record<MetricName, (dims: Readonly<Record<string, string>>) => string>> = {
  mem_used_percent: () =>
    `100 * (1 - node_memory_MemAvailable_bytes{${PROJECT}} / node_memory_MemTotal_bytes{${PROJECT}})`,
  // ponytail: reserved blocks count as used here and not in the CloudWatch agent's figure, so it
  // reads a few points higher; the threshold stays.
  disk_used_percent: (d) => {
    const on = `${PROJECT},mountpoint="${d["path"]}"`;
    return `100 * (1 - node_filesystem_avail_bytes{${on}} / node_filesystem_size_bytes{${on}})`;
  },
};

const AGG = { Maximum: "max", Minimum: "min", Sum: "sum" } as const;
const isMath = (s: Signal | MathSignal): s is MathSignal => "expression" in s;
const minutes = (m: number) => `${m}m`;

/** `sum by (a, b) (x)`, or `sum(x)` with no labels. */
const agg = (op: string, by: readonly string[], x: string) =>
  by.length ? `${op} by (${by.join(", ")}) (${x})` : `${op}(${x})`;

/** An alert's network as the server's units and directories name it: `testnet`. */
const UNIT = '{{ reReplaceAll "^stellar:" "" $labels.network }}';

/**
 * The text for any network: the row's own network becomes the alert's `network` label, in both
 * spellings, the CAIP-2 id and the short name in units, paths and commands.
 */
function anyNetwork(text: string, network?: StellarNetwork): string {
  if (!network) return text;
  return text.replaceAll(network, "{{ $labels.network }}").replaceAll(networkSuffix(network), UNIT);
}

interface Series {
  /** An instant-vector selector or expression. */
  readonly inner: string;
  readonly counter: boolean;
  /** The labels the alert keeps: the row's network and its dims. */
  readonly by: readonly string[];
}

/**
 * Where an alarm row goes: a rule under `check`, or, with `why`, no rule, because it stays in
 * CloudWatch ("stays …") or a server rule replaces it (that rule's name). The one place the split
 * lives: `RuleSet` and `keptInCloudWatch` both read it (Karol's point 1 on #211).
 */
export function route(
  base: string,
  spec: { qualifier?: string; signal: unknown },
  silence = false,
): { check: string; to: "rule" } | Skip {
  const check = spec.qualifier ? `${base}-${spec.qualifier}` : base;
  const stays = (why: string) => ({ check, to: "cloudwatch" as const, why });
  if (STAYS.has(base)) return stays("stays in CloudWatch (ADR 0011, Alerts)");
  if (base === "gauges-silent") return { check, to: "replaced", why: REPLACED[base]! };
  const off = allSignals(spec.signal as Signal | MathSignal).find(
    (s) => !("catalog" in s) || byName(s.catalog)?.namespace === "x402-watch",
  );
  if (off) return stays("stays in CloudWatch: off the server or AWS's own metric");
  if (!silence) return { check, to: "rule" };
  if (SILENCE_STAYS[base]) return stays(SILENCE_STAYS[base]);
  const by = REPLACED[base];
  if (!by) throw new Error(`${check}: a silence row needs a Prometheus replacement`);
  return { check, to: "replaced", why: by };
}

/**
 * CloudWatch's half since the switch (0139 step 7): `alarms` builds only the rows that stay, and
 * every other row is a Prometheus rule, so no check is both.
 */
export function keptInCloudWatch(alarms: Alarms): Alarms {
  const keeps = (base: string, spec: { qualifier?: string; signal: unknown }, silence = false) =>
    route(base, spec, silence).to === "cloudwatch";
  return {
    event: (base, spec) => void (keeps(base, spec) && alarms.event(base, spec)),
    level: (base, spec) => void (keeps(base, spec) && alarms.level(base, spec)),
    silence: (base, spec) => void (keeps(base, spec, true) && alarms.silence(base, spec)),
  };
}

export class RuleSet implements Alarms {
  readonly rules: Rule[] = [];
  readonly skipped: Skip[] = [];
  private readonly events = new Map<string, { expr: string; text: string }>();

  constructor(private readonly groups: Readonly<Record<AlarmGroup, boolean>>) {}

  event(base: string, spec: EventSpec): void {
    const check = this.take(base, spec);
    if (!check) return;
    if ((spec.statistic ?? "Sum") !== "Sum") throw new Error(`${check}: an Event rule sums`);
    const p = spec.periodMinutes ?? 1;
    const n = spec.periods ?? 15;
    const t = spec.threshold ?? 1;
    // One branch per term: a sum of FILLed counters fires when either term does.
    const signals = isMath(spec.signal) ? terms(check, spec.signal) : [spec.signal];
    const branches = signals.map((s) => {
      const { inner, by } = this.series(check, s, spec.network);
      const inc = (m: number) => agg("sum", by, `increase(${inner}[${minutes(m)}])`);
      // "t in 1 of n periods": any increase in the window, or a period's at t or over. The
      // subquery steps at the scrape interval: at 1m it missed t events spread over most of a
      // period, which CloudWatch counts (Karol's point 5 on #211).
      const counted =
        t === 1
          ? `${inc(n * p)} > 0`
          : `max_over_time((${inc(p)})[${minutes(n * p)}:${SCRAPE}]) >= ${t}`;
      // A facilitator counter starts at 0 in each process, so above 0 in a process started
      // within the window means events since that start. increase() misses them when the new
      // process's first sample equals the old one's: an event the facilitator reports at every
      // start, as history-gone (Karol's point 4 on #211). Only for t = 1: a count since the start
      // isn't t in one period, and resyncs at a pool's start would page every deploy. The host
      // probe's counters keep their totals across restarts, so they don't take this either. The
      // start is the same network's: the other facilitator's old count says nothing new.
      const restarted =
        t === 1 && byName((s as { catalog: MetricName }).catalog)?.namespace === FACILITATOR
          ? ` or (${agg("sum", by, inner)} > 0 and on(network) (time() - max by (network) (${STARTED}) < ${n * p * 60}))`
          : "";
      const expr = `${counted}${restarted}`;
      const labelled = `label_replace(${expr}, "check", "${check}", "", "")`;
      return `label_replace(${labelled}, "severity", "${spec.severity ?? "warning"}", "", "")`;
    });
    const expr = branches.join(" or ");
    const text = anyNetwork(describe(base, here(spec.description), "event"), spec.network);
    const seen = this.events.get(check);
    if (seen && (seen.expr !== expr || seen.text !== text))
      throw new Error(`${check}: the networks' rows differ`);
    this.events.set(check, { expr, text });
  }

  level(base: string, spec: LevelSpec): void {
    const check = this.take(base, spec);
    if (!check) return;
    if (isMath(spec.signal)) throw new Error(`${check}: no Prometheus form for this expression`);
    if ((spec.datapoints ?? spec.periods) !== spec.periods || spec.missing)
      throw new Error(`${check}: only M of M periods, missing data ignored, carries over`);
    if (spec.statistic === "SampleCount") throw new Error(`${check}: SampleCount is CloudWatch's`);
    const { inner, counter, by } = this.series(check, spec.signal, spec.network);
    const op = AGG[spec.statistic];
    const { periods: m, periodMinutes: p } = spec;
    // A counter's sum over the whole window; a gauge's statistic per period, held for M of them.
    const range = (w: number) =>
      inner.includes(" ") ? `(${inner})[${minutes(w)}:15s]` : `${inner}[${minutes(w)}]`;
    const value = counter
      ? agg("sum", by, `increase(${range(m * p)})`)
      : agg(op, by, `${op}_over_time(${range(p)})`);
    this.add(base, spec, "level", `${value} ${spec.comparison} ${spec.threshold}`, {
      ...(!counter && m > 1 && { for: minutes((m - 1) * p) }),
    });
  }

  silence(base: string, spec: SilenceSpec): void {
    // A silence row is never a rule: it stays in CloudWatch or a server rule replaces it.
    this.take(base, spec, true);
  }

  /** The single Event rule, every Event row a branch, its text chosen by `check`. */
  eventRule(): Rule | undefined {
    if (this.events.size === 0) return undefined;
    const entries = [...this.events];
    const text = entries
      .map(([check, e], i) => `{{ ${i ? "else if" : "if"} eq $labels.check "${check}" }}${e.text}`)
      .join("");
    return {
      alert: "x402-event",
      expr: entries.map(([, e]) => e.expr).join(" or "),
      labels: { shape: "event", project: PROJECT_NAME },
      annotations: { description: `${text}{{ end }}` },
    };
  }

  /** The row's name, or undefined for a row that makes no rule (recorded in `skipped`). */
  private take(
    base: string,
    spec: { group: AlarmGroup; qualifier?: string; signal: unknown },
    silence = false,
  ): string | undefined {
    if (!this.groups[spec.group]) return undefined;
    const routed = route(base, spec, silence);
    if (routed.to === "rule") return routed.check;
    if (!this.skipped.some((s) => s.check === routed.check)) this.skipped.push(routed);
    return undefined;
  }

  private series(check: string, s: Signal, network?: StellarNetwork): Series {
    if (!("catalog" in s)) throw new Error(`${check}: not a catalog series`);
    const def = byName(s.catalog);
    if (!def) throw new Error(`${check}: ${s.catalog} is not in the catalog`);
    const dims = s.dims ?? {};
    const node = NODE[s.catalog];
    if (node) return { inner: node(dims), counter: false, by: [] };
    const labels = Object.keys(dims).filter((k) => k !== "network");
    const matchers = labels.map((k) => `${k}="${dims[k]}"`);
    return {
      inner: `${s.catalog}{${[PROJECT, ...matchers].join(",")}}`,
      counter: def.kind === "counter",
      by: network ? ["network", ...labels] : labels,
    };
  }

  private add(
    base: string,
    spec: {
      network?: StellarNetwork;
      qualifier?: string;
      description: Description;
      severity?: Severity;
    },
    shape: Shape,
    expr: string,
    extra: { for?: string },
  ): void {
    const check = spec.qualifier ? `${base}-${spec.qualifier}` : base;
    const alert = `x402-${check}`;
    const rule: Rule = {
      alert,
      expr,
      ...extra,
      labels: { check, severity: spec.severity ?? "warning", shape, project: PROJECT_NAME },
      annotations: {
        description: anyNetwork(describe(base, here(spec.description), shape), spec.network),
      },
    };
    const seen = this.rules.find((r) => r.alert === alert);
    if (!seen) this.rules.push(rule);
    else if (
      seen.expr !== rule.expr ||
      seen.annotations.description !== rule.annotations.description
    )
      throw new Error(`${alert}: the networks' rows differ`);
  }
}

function allSignals(s: Signal | MathSignal | { each: Record<string, Signal> }): Signal[] {
  if ("expression" in s) return Object.values(s.using);
  if ("each" in s) return Object.values(s.each);
  return [s];
}

/** `FILL(a, 0) + FILL(b, 0)`'s terms; any other expression has no Event form here. */
function terms(check: string, m: MathSignal): Signal[] {
  if (!/^FILL\(\w+, 0\)( \+ FILL\(\w+, 0\))*$/.test(m.expression))
    throw new Error(`${check}: no Event form for ${m.expression}`);
  return Object.values(m.using);
}

/** Only the textfiles the host probe writes (deploy/libexec/x402-host-probe). */
const TEXTFILES = ["host-probe", "watchdog_restarts_total", "facilitator_failures_total"];

/**
 * The rules a CloudWatch shape can't express: each needs a series the Prometheus side writes
 * (ADR 0011, "Metrics" and "Host metrics").
 */
export function serverRules(c: EnvironmentConfig): Rule[] {
  const on = c.alarmGroups;
  const rules: Rule[] = [];
  const rule = (
    check: string,
    group: AlarmGroup,
    expr: string,
    d: Description,
    wait?: number,
    severity: Severity = "warning",
    shape: Shape | "server" = "server",
  ): void => {
    if (!on[group]) return;
    rules.push({
      alert: `x402-${check}`,
      expr,
      ...(wait && { for: minutes(wait) }),
      labels: { check, severity, shape, project: PROJECT_NAME },
      annotations: { description: describe(check, d) },
    });
  };
  const nodeUp = `up{${PROJECT},job="node"}`;

  // An absence per network we serve: the series of one that never started, or is gone, can't say
  // which network is missing, and the other's would hide it.
  const silent = c.networks.map(
    (n) => `absent(facilitator_started_timestamp_seconds{${PROJECT},network="${n}"})`,
  );
  rule(
    "facilitator-silent",
    "facilitator",
    silent.join(" or "),
    {
      what: "The liveness series of the facilitator on {{ $labels.network }} has been missing for 10 minutes: the process is down, its /metrics isn't scraped, or the agent's samples don't reach the VM. uptime reads the same process from outside.",
      next: `Check x402@${UNIT} on the server first, then server-silent and target-down for the agent.`,
      noData: "Absence is what this rule is for.",
    },
    10,
    // 0138's D2: the money rules can't see without it.
    "critical",
  );

  // Each gauge's stamp moves at each successful read; a read that keeps throwing stops it while
  // the process runs (0138, "What doesn't carry over"). A stamp exists only after the first good
  // read, so each network has its absent() too (Adam's review of #200). 10 minutes old plus the
  // rule's 5 is gauges-silent's 15; the 5 keep a starting process's absent() quiet. Only beside
  // the same network's process: a stopped one is facilitator-silent's, whatever the other does.
  const gauges = Object.values(watchedGauges(c));
  const stale = gauges.map((g) => {
    const stamp = `${g}_last_read_timestamp_seconds{${PROJECT}}`;
    const old = `label_replace(time() - ${stamp} > 600, "gauge", "${g}", "", "")`;
    const none = c.networks.map(
      (n) =>
        `label_replace(absent(${g}_last_read_timestamp_seconds{${PROJECT},network="${n}"}), "gauge", "${g}", "", "")`,
    );
    return [old, ...none].join(" or ");
  });
  rule(
    "gauge-stale",
    "facilitator",
    `(${stale.join(" or ")}) and on(network) ${STARTED}`,
    {
      what: "A facilitator gauge on {{ $labels.network }} has had no successful read for 15 minutes, or none since the start, while the process runs: its read keeps failing, and the rules on it see its last value or nothing. Gauge: {{ $labels.gauge }}.",
      next: "Find the gauge's read error in the app logs (metric_issue, read-failed).",
      noData: "With the process down, facilitator-silent fires instead.",
    },
    5,
    // 0138's D2, as facilitator-silent: a stale gauge blinds the rules on it.
    "critical",
  );

  // The collector keeps serving a file's last values when nobody writes it, so each file has an
  // age (ADR 0011, "Host metrics"); a missing file reads as a probe that never ran.
  const mtime = `node_textfile_mtime_seconds{${PROJECT}}`;
  const absentFiles = TEXTFILES.map(
    (f) =>
      `label_replace(absent(node_textfile_mtime_seconds{${PROJECT},file=~"(.*/)?${f}\\\\.prom"}), "file", "${f}.prom", "", "")`,
  );
  rule(
    "textfile-stale",
    "host",
    `time() - ${mtime} > 300 or node_textfile_scrape_error{${PROJECT}} > 0 or ((${absentFiles.join(" or ")}) and on() ${nodeUp} == 1)`,
    {
      what: "A host probe textfile ({{ $labels.file }}) is over 5 minutes old, missing, or unreadable, so the probe's rules read stale values: OpenBao, WAL, the backups, the snapshot, the certificates and the pending reboot.",
      next: "On the server: the x402-host-probe timer and its journal, and the files in /var/lib/x402/textfile.",
      noData: "A stopped agent sends nothing; server-silent fires instead.",
    },
  );

  rule("server-silent", "host", `absent_over_time(${nodeUp}[5m])`, {
    what: "No sample from ch-prod-01's metrics agent for 5 minutes: the agent, the server or its way out is down, or the VM refuses its writes. The metrics from before are kept.",
    next: "On the server: systemctl status x402-metrics and /var/log/x402/metrics/agent.log (docs/runbook.md, The metrics agent), then the agent's certificate.",
    noData: "Absence is what this rule is for.",
  });

  rule(
    "target-down",
    "host",
    `up{${PROJECT}} == 0`,
    {
      what: "The metrics agent on ch-prod-01 has failed to scrape {{ $labels.job }}{{ with $labels.network }} on {{ . }}{{ end }} for 5 minutes, so its rules see nothing new.",
      next: "On the server: the target's container in /srv/x402/metrics, or the facilitator's /metrics on its x402-metrics-<network> network.",
      noData: "A stopped agent sends nothing; server-silent fires instead.",
    },
    5,
  );

  // The agent's own sending (Karol's point 2 on #211): a dead agent is server-silent, but one that
  // falls behind or has samples refused still looks up while the rules read old or missing data.
  // These series reach the VM through the queue they measure, so a sample saying "L seconds
  // behind" arrives about L seconds late: the threshold stays under the VM's 5-minute lookback
  // (Prometheus's default), or the rule would read nothing when it is true (Oskar's review of #242).
  const agent = `${PROJECT},job="agent"`;
  rule(
    "agent-behind",
    "host",
    `max(prometheus_remote_storage_queue_highest_timestamp_seconds{${agent}} - prometheus_remote_storage_queue_highest_sent_timestamp_seconds{${agent}}) > 120 or sum(increase(prometheus_remote_storage_samples_failed_total{${agent}}[15m])) > 0`,
    {
      what: "The metrics agent on ch-prod-01 is over 2 minutes behind in sending to the VM, or the VM refused samples it then dropped: the rules read old or missing data while the agent still looks up. Past 5 minutes behind, its samples land outside the rules' lookback and server-silent fires instead.",
      next: "On the server: /var/log/x402/metrics/agent.log for remote_write errors (a 4xx names refused samples, a 5xx or timeout the VM or the way to it), then Caddy's log on the VM.",
      noData: "An agent that sends nothing is server-silent.",
    },
    5,
  );

  rule(
    "agent-certificate",
    "host",
    `certificate_days_left{${PROJECT},certificate="metrics-agent"} < ${c.thresholds.certificateDaysLeft}`,
    {
      what: `The metrics agent's client certificate has under ${c.thresholds.certificateDaysLeft} days left, or its check fails. When it expires, the VM refuses the agent's writes and server-silent fires with no cause shown.`,
      next: "Renew it as docs/runbook.md, The metrics agent, says.",
      noData: "textfile-stale covers a stopped probe.",
    },
  );

  // One message when an update starts waiting: it fires for the 15 minutes after the 0 turns to 1,
  // and as an Event it neither repeats nor posts a resolved. The dashboard shows it until the reboot.
  // It compares with the last value of the hour before, so a shorter break in the metric is no new wait.
  const reboot = `reboot_required{${PROJECT}}`;
  rule(
    "reboot-required",
    "host",
    `${reboot} == 1 unless last_over_time(${reboot}[1h] offset 15m) == 1`,
    {
      what: "An Ubuntu update on ch-prod-01 is installed and waits for a reboot to take effect, or the server has no script left that reports one. This is the only message; the dashboard's Reboot stays red until that is done.",
      next: "See which packages wait (cat /var/run/reboot-required.pkgs) and agree a reboot with the teams on the server: Planned reboot in soroban-block-explorer's infra-hetzner/README.md. With no such file don't reboot: the script is missing, and the runbook says how to bring it back.",
      noData: "textfile-stale covers a stopped probe.",
    },
    undefined,
    "warning",
    "event",
  );

  return rules;
}

/** Every rule for an environment, and why each row that makes none doesn't. */
export function buildRules(c: EnvironmentConfig): { rules: Rule[]; skipped: Skip[] } {
  const set = new RuleSet(c.alarmGroups);
  addAvailabilityAlarms(set, c);
  addMoneyAlarms(set, c);
  addProtocolAlarms(set, c);
  addSettlementAlarms(set, c);
  addHostAlarms(set, c);
  addCostSilenceAlarms(set, c);
  addUpstreamAlarms(set);
  const event = set.eventRule();
  return {
    rules: [...set.rules, ...(event ? [event] : []), ...serverRules(c)],
    skipped: set.skipped,
  };
}

/** The rule file Prometheus reads: JSON is YAML, so no YAML library. */
export function ruleFile(c: EnvironmentConfig): string {
  const { rules } = buildRules(c);
  const doc = { groups: [{ name: `x402-${c.envName}`, rules }] };
  return `# Generated by \`make rules\` in infra/ from the alarm rows (lore 0139 step 6). Don't edit.\n${JSON.stringify(doc, null, 2)}\n`;
}
