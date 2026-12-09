// The fixed names of what the stacks create (0027 decision 24). Stacks never pass resources to each
// other (decision 27): an alarm finds a log group or a function by these names.
import type { StellarNetwork } from "@stellar-x402/config";
import { fileURLToPath } from "node:url";

/** `infra/`, from `src/lib/` or `dist/lib/` alike. */
export const INFRA_ROOT = fileURLToPath(new URL("../../", import.meta.url));

export const stackPrefix = (envName: string) => `X402-${envName}`;

export const names = (envName: string) => ({
  /** App lines of our units: the facilitator, Postgres, `cloudflared`, OpenBao, the deploy. */
  appLogGroup: `/x402/${envName}/app`,
  /** EMF lines, which CloudWatch turns into metrics. */
  metricsLogGroup: `/x402/${envName}/metrics`,
  loggingRole: `x402-${envName}-logging`,
  trustAnchor: `x402-${envName}-logging`,
  rolesAnywhereProfile: `x402-${envName}-logging`,
  alarmTopic: `x402-${envName}-alarms`,
  slackChannel: `x402-${envName}-alarms`,
  uptimeProbe: `x402-${envName}-uptime-probe`,
  /** The same probe on the portal's backend and on the API hub's backend (0106 decision 21). */
  portalUptimeProbe: `x402-${envName}-portal-uptime-probe`,
  hubUptimeProbe: `x402-${envName}-hub-uptime-probe`,
  /** The probe of the sellers the README promises in the testnet catalog (task 0042). */
  sellersProbe: `x402-${envName}-sellers-probe`,
  /** #115's off-server check: the `watch-*` alarms read `AWS/Lambda` by this name. */
  watchFunction: `x402-${envName}-watch`,
  /** The topic Alertmanager's Watchdog reaches every minute, and its alarm (ADR 0011, 0139). */
  heartbeatTopic: `x402-${envName}-monitoring-heartbeat`,
  heartbeatAlarm: `x402-${envName}-monitoring-heartbeat`,
  /** The monitoring VM's identity: its own anchor, role and profile. */
  monitoringVm: `x402-${envName}-monitoring-vm`,
});

/** `stellar:testnet` -> `testnet`: the suffix of a network-scoped alarm's name. */
export function networkSuffix(network: StellarNetwork): string {
  const short = network.split(":")[1];
  if (!short) throw new Error(`not a CAIP-2 network: ${network}`);
  return short;
}

/**
 * `testnet`, or `testnet or pubnet`: the facilitators' unit instances and server directories, one
 * per network and named by it, for an alarm text that isn't one network's.
 */
export function facilitatorInstances(networks: readonly StellarNetwork[]): string {
  return networks.map(networkSuffix).join(" or ");
}
