// The files table of the server-side spine (lore 0027 notes/S-pr113-spine.md, AD-2), as data: every
// file a unit or the host probe writes under /var/log/x402, the log group and stream the agent
// sends it to, and how the agent splits and joins its lines. The agent config, the units, the
// rotation and the playbook are each checked against this one copy.

// Today one word names two things: the environment's directory on the server (under /srv/x402,
// /var/log/x402 and /run/x402, and the instance of its units), and its name in AWS and in the
// agents' certificates (log groups, the logging role, the certificates' CN).
export const SERVER_DIR = "production";
export const AWS_ENV = "production";
export const LOG_ROOT = "/var/log/x402";
/** Testnet's own units run as instance `testnet`, in /srv/x402/testnet and /var/log/x402/testnet
 * (0126, ADR 0016); SERVER_DIR stays the shared unit's: the portal, the tunnel, the agent. */
export const TESTNET_DIR = "testnet";

/** Decision 24's two log groups, made by #114's Telemetry stack. */
export const GROUPS = { app: `/x402/${AWS_ENV}/app`, metrics: `/x402/${AWS_ENV}/metrics` } as const;

export interface FileRow {
  /** Under LOG_ROOT. */
  readonly path: string;
  readonly group: keyof typeof GROUPS;
  readonly stream: string;
  /** EMF lines only, or every line but EMF ones. */
  readonly filter?: "include-emf" | "exclude-emf";
  /** Whether the file can carry EMF lines, so every line starts an event (AD-3). */
  readonly emf: boolean;
  /** The symlink the metrics entry reads, so it keeps its own saved offset (decision 1). */
  readonly symlinkTo?: string;
}

export const FILES: readonly FileRow[] = [
  {
    path: `${TESTNET_DIR}/facilitator.log`,
    group: "app",
    stream: "facilitator",
    filter: "exclude-emf",
    emf: true,
  },
  {
    path: `${TESTNET_DIR}/emf/facilitator.log`,
    group: "metrics",
    stream: "facilitator",
    filter: "include-emf",
    emf: true,
    symlinkTo: "../facilitator.log",
  },
  {
    path: `${TESTNET_DIR}/facilitator.err.log`,
    group: "app",
    stream: "facilitator-stderr",
    emf: false,
  },
  {
    path: `${TESTNET_DIR}/postgres-testnet.log`,
    group: "app",
    stream: "postgres-testnet",
    emf: false,
  },
  { path: `${SERVER_DIR}/cloudflared.log`, group: "app", stream: "cloudflared", emf: false },
  { path: `${TESTNET_DIR}/deploy.log`, group: "app", stream: "deploy", emf: false },
  // Mainnet's own units (0126, ADR 0016), in /var/log/x402/pubnet, each to a stream named for it.
  // No EMF entry: the facilitator's metrics go to Prometheus (0139).
  {
    path: "pubnet/facilitator.log",
    group: "app",
    stream: "facilitator-pubnet",
    filter: "exclude-emf",
    emf: true,
  },
  {
    path: "pubnet/facilitator.err.log",
    group: "app",
    stream: "facilitator-stderr-pubnet",
    emf: false,
  },
  { path: "pubnet/postgres-pubnet.log", group: "app", stream: "postgres-pubnet", emf: false },
  { path: "pubnet/deploy.log", group: "app", stream: "deploy-pubnet", emf: false },
  // The portal's backend and its deploy (0106). The backend's lines carry jti, act, the outcome and
  // a short key_id, never the owner or a Discord id.
  { path: `${SERVER_DIR}/portal.log`, group: "app", stream: "portal", emf: false },
  { path: `${SERVER_DIR}/portal-deploy.log`, group: "app", stream: "portal-deploy", emf: false },
  // The router and its deploy (ADR 0016): a forward's failure, with the error, never a body.
  { path: `${SERVER_DIR}/router.log`, group: "app", stream: "router", emf: false },
  { path: `${SERVER_DIR}/router-deploy.log`, group: "app", stream: "router-deploy", emf: false },
  { path: "openbao/openbao.log", group: "app", stream: "openbao", emf: false },
  { path: "metrics/agent.log", group: "app", stream: "metrics-agent", emf: false },
  { path: "host/metrics.log", group: "metrics", stream: "host", filter: "include-emf", emf: true },
];

export const absolute = (row: FileRow): string => `${LOG_ROOT}/${row.path}`;
