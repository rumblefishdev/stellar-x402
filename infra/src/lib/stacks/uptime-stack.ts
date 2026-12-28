// The uptime probes (0027 decision 5, ADR 0011 "Uptime"; 0106 decision 21): small Lambdas in this
// region, one per target, each reading one URL through its public hostname every minute and
// publishing one metric to `x402-watch`. They run apart from #115's off-server check, so that
// check's dependencies (RPC, Horizon) can't stop them, and apart from each other, so one target's
// probe failing can't silence another's. Their alarms are in the Alarms stack and find each
// metric by name.
//
// The sellers probe (task 0042) is one more function of the same kind with its own code: every 5
// minutes it reads the sellers the MCP CLI's README promises in the testnet catalog.
import { join } from "node:path";
import type { StellarNetwork } from "@stellar-x402/config";
import type { MetricName } from "@stellar-x402/metrics-catalog";
import * as cdk from "aws-cdk-lib";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as scheduler from "aws-cdk-lib/aws-scheduler";
import * as targets from "aws-cdk-lib/aws-scheduler-targets";
import type { Construct } from "constructs";
import type { EnvironmentConfig } from "../config.js";
import { INFRA_ROOT, names, networkSuffix } from "../names.js";

/** The probe's code, plain ES modules: no bundling, so synth stays offline and fast. */
export const UPTIME_PROBE_DIR = join(INFRA_ROOT, "lambdas", "uptime-probe");
/** The sellers probe's code (task 0042), plain ES modules too, in its own asset. */
export const SELLERS_PROBE_DIR = join(INFRA_ROOT, "lambdas", "sellers-probe");
/** The only namespace the probes may publish to. */
export const PROBE_NAMESPACE = "x402-watch";

/** What one probe reads and publishes: the same code, its own function (0106 decision 21). */
export interface ProbeTarget {
  /** Starts the construct ids. */
  readonly idPrefix: string;
  readonly functionName: string;
  readonly url: string;
  readonly metric: Extract<MetricName, "ready" | "portal_ready" | "hub_ready">;
  /** The fields a ready answer's JSON body holds, each compared with `===`. */
  readonly expect: Readonly<Record<string, string | number | boolean | null>>;
  /** Whose part of the router's `/health` it reads, and the metric's dimension. */
  readonly network?: StellarNetwork;
  /** The task that added it, for the function's description. */
  readonly task: string;
}

/**
 * The targets. The portal backend's `/health` answers `{"ready": true}` when it can serve. Each
 * network's part of the router's answers `{"ready": true, "signer": "ok"}`: a facilitator that
 * can't sign can't settle, although its process is up. The API hub's backend is read end to end
 * through the explorer's CloudFront distribution, at `/api/hub/me`: unauthenticated, it answers
 * 200 with `{"authenticated": false}`, while that distribution answers a path it doesn't route
 * with a redirect, or 200 or 403 with the explorer's HTML, so the status alone proves nothing.
 */
export function probeTargets(config: EnvironmentConfig): readonly ProbeTarget[] {
  const n = names(config.envName);
  return [
    ...config.networks.map((network) => ({
      idPrefix: networkSuffix(network),
      functionName: `${n.uptimeProbe}-${networkSuffix(network)}`,
      url: config.uptime.url,
      metric: "ready" as const,
      expect: { ready: true, signer: "ok" },
      network,
      task: "0171",
    })),
    {
      idPrefix: "Portal",
      functionName: n.portalUptimeProbe,
      url: config.uptime.portalUrl,
      metric: "portal_ready",
      expect: { ready: true },
      task: "0106",
    },
    {
      idPrefix: "Hub",
      functionName: n.hubUptimeProbe,
      url: config.uptime.hubUrl,
      metric: "hub_ready",
      expect: { authenticated: false },
      task: "0106",
    },
  ];
}

export interface UptimeStackProps extends cdk.StackProps {
  readonly config: EnvironmentConfig;
}

/** One scheduled function of this stack: what it runs, how long, and when. */
interface ProbeFunction {
  readonly idPrefix: string;
  readonly functionName: string;
  readonly description: string;
  readonly code: lambda.Code;
  readonly timeout: cdk.Duration;
  readonly environment: Readonly<Record<string, string>>;
  /** The cron minutes it runs at, and the same in words for the schedule's description. */
  readonly minute: string;
  readonly every: string;
  readonly task: string;
}

export class UptimeStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: UptimeStackProps) {
    super(scope, id, props);
    const code = lambda.Code.fromAsset(UPTIME_PROBE_DIR);
    for (const t of probeTargets(props.config))
      this.probe({
        idPrefix: t.idPrefix,
        functionName: t.functionName,
        description: `Reads ${t.url} every minute and publishes ${t.network ? `${t.network}'s ` : ""}${t.metric} to ${PROBE_NAMESPACE} (task ${t.task})`,
        code,
        // The read gives up after 10 s (probe.mjs); the rest is for the publish.
        timeout: cdk.Duration.seconds(30),
        environment: {
          HEALTH_URL: t.url,
          METRIC: t.metric,
          EXPECT: JSON.stringify(t.expect),
          ...(t.network && { NETWORK: t.network }),
        },
        // At the start of every minute: a rate counts from the schedule's creation, and a run near
        // a minute's edge can then land in the next one, leaving a minute with no point (down).
        minute: "*",
        every: "every minute",
        task: t.task,
      });

    // The sellers the README's reader is promised (task 0042): one function for all of them, so
    // one point says whether the promise holds, and its log names the seller that broke it.
    const { sellers } = props.config.uptime;
    this.probe({
      idPrefix: "Sellers",
      functionName: names(props.config.envName).sellersProbe,
      description: `Reads ${sellers.targets.map((t) => t.name).join(", ")} as a paying agent would, every 5 minutes, and publishes sellers_ready to ${PROBE_NAMESPACE} (task 0042)`,
      code: lambda.Code.fromAsset(SELLERS_PROBE_DIR),
      // Four reads in a row per seller, 10 s each at most (probe.mjs); the rest is for the publish.
      timeout: cdk.Duration.seconds(60),
      // The variable's name is the probe's SELLERS_ENV (a test reads it back through the probe).
      environment: { SELLERS: JSON.stringify(sellers) },
      // On the clock, so each point lands in its own 5-minute period of the alarm.
      minute: "0/5",
      every: "every 5 minutes",
      task: "0042",
    });
  }

  private probe(p: ProbeFunction): void {
    const id = (name: string) => `${p.idPrefix}${name}`;
    const fn = new lambda.Function(this, id("UptimeProbe"), {
      functionName: p.functionName,
      description: p.description,
      runtime: lambda.Runtime.NODEJS_22_X,
      architecture: lambda.Architecture.ARM_64,
      handler: "index.handler",
      code: p.code,
      timeout: p.timeout,
      memorySize: 128,
      // The next run is the retry; a retry would only put two points in one period.
      retryAttempts: 0,
      environment: { ...p.environment },
      logGroup: new logs.LogGroup(this, id("UptimeProbeLogGroup"), {
        logGroupName: `/aws/lambda/${p.functionName}`,
        retention: logs.RetentionDays.ONE_MONTH,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
    });

    // PutMetricData has no resource-level scoping: `*`, limited to the probes' namespace.
    fn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["cloudwatch:PutMetricData"],
        resources: ["*"],
        conditions: { StringEquals: { "cloudwatch:namespace": PROBE_NAMESPACE } },
      }),
    );

    new scheduler.Schedule(this, id("UptimeProbeSchedule"), {
      scheduleName: p.functionName,
      description: `Runs ${p.functionName} ${p.every} (task ${p.task})`,
      schedule: scheduler.ScheduleExpression.cron({ minute: p.minute, hour: "*" }),
      target: new targets.LambdaInvoke(fn, { retryAttempts: 0 }),
    });
  }
}
