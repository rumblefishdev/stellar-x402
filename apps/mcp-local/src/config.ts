import type { ServerConfig } from "./server.js";
import { STELLAR_NETWORKS } from "@stellar-x402/config";
import { createEd25519Signer, getUsdcAddress } from "@x402/stellar";
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { z } from "zod";

/** What `createServer` needs, read from the environment; only the log is added by the caller. */
export type CliConfig = Omit<ServerConfig, "log">;

/** An unset variable and an empty one mean the same: not given. */
const blank = (value: unknown) => (value === "" ? undefined : value);
const optional = <T extends z.ZodTypeAny>(schema: T) => z.preprocess(blank, schema.optional());
/** The default goes inside the preprocessing, so an empty value gets it too. */
const orDefault = <T extends z.ZodTypeAny>(schema: T, value: z.input<T>) =>
  z.preprocess(blank, schema.default(value));

/** Plain decimal digits only, like the amounts: no `1e3`, hex or spaces. */
const POSITIVE = z
  .string()
  .regex(/^\d+$/, "must be a positive integer")
  .transform(Number)
  .refine((value) => value > 0, "must be a positive integer");
/** An amount in the asset's smallest unit: 10000 is 0.001 USDC. */
const ATOMIC = z
  .string()
  .regex(/^\d+$/, "must be an amount in atomic units (10000 = 0.001 USDC)")
  .transform(BigInt);

/**
 * An MCP client passes env values as written, with no shell to expand `~`; it is expanded here, as
 * the reference MCP servers do.
 */
const PATH = z
  .string()
  .transform((path) => (path === "~" || path.startsWith("~/") ? homedir() + path.slice(1) : path))
  .refine(isAbsolute, "must be an absolute path or start with ~/");

const ENV = z.object({
  // No default: the one who sets the server up says whether it spends real money.
  STELLAR_X402_NETWORK: z.enum([STELLAR_NETWORKS.testnet, STELLAR_NETWORKS.pubnet], {
    message: `must be ${STELLAR_NETWORKS.testnet} or ${STELLAR_NETWORKS.pubnet} (mainnet, real money)`,
  }),
  STELLAR_X402_DISCOVERY_URL: z
    .string({ required_error: "is required" })
    .min(1, "is required")
    .url("must be a URL, such as https://catalog.example.com"),
  // The MCP client gives up on a request after 60 s (SDK default); a tool call's requests, the unpaid
  // one and the paid retry together, end within this. Signing is not cut off by it.
  STELLAR_X402_TIMEOUT_MS: orDefault(POSITIVE, "30000"),
  // A response body goes into the model's context: 100 kB is about 25k tokens.
  STELLAR_X402_MAX_RESPONSE_BYTES: orDefault(POSITIVE, "100000"),
  STELLAR_X402_ALLOW_INSECURE_LOCAL: optional(z.enum(["0", "1"], { message: "must be 0 or 1" })),
  STELLAR_X402_SECRET_KEY: optional(z.string()),
  // The payment library refuses http on mainnet, and a user name or password in the URL, but only at
  // the first payment, with an error that quotes the URL into the log. Testnet allows http, as the
  // library does, for an RPC run on the developer's own machine.
  STELLAR_X402_RPC_URL: optional(
    z
      .string()
      .url("must be a URL")
      .regex(
        /^https?:\/\/[^/?#@]+([/?#]|$)/,
        "must start with https:// or http:// and carry no user name or password",
      ),
  ),
  STELLAR_X402_MAX_PER_CALL: optional(ATOMIC),
  STELLAR_X402_DAILY_BUDGET: optional(ATOMIC),
  // A relative path would follow each server's working directory, giving every project its own
  // daily budget.
  STELLAR_X402_STATE_DIR: optional(PATH),
  STELLAR_X402_SECRET_KEY_FILE: optional(PATH),
});

/** Outside any project, so every Claude session of the user counts against the same day. */
const DEFAULT_STATE_DIR = join(homedir(), ".stellar-x402-mcp");

/**
 * Reads the server's settings from environment variables, as an MCP client such as Claude Desktop
 * passes them. Any missing, wrong or unknown `STELLAR_X402_` value stops the start with a message
 * naming the variable.
 */
export function loadConfig(env: NodeJS.ProcessEnv): CliConfig {
  // A misspelt name would otherwise leave its setting at the default without a word.
  const unknown = Object.keys(env).find(
    (name) => name.startsWith("STELLAR_X402_") && !(name in ENV.shape),
  );
  if (unknown) throw new Error(`${unknown} is not a setting of this server.`);
  const parsed = ENV.safeParse(env);
  if (!parsed.success) {
    const [issue] = parsed.error.issues;
    throw new Error(`${issue!.path.join(".")} ${issue!.message}.`);
  }
  const vars = parsed.data;
  const network = vars.STELLAR_X402_NETWORK;
  if (network === STELLAR_NETWORKS.pubnet && vars.STELLAR_X402_RPC_URL?.startsWith("http://")) {
    throw new Error(`STELLAR_X402_RPC_URL must start with https:// on ${network}.`);
  }
  // http to this machine is for a seller run in tests; on mainnet it would carry real payments.
  if (network === STELLAR_NETWORKS.pubnet && vars.STELLAR_X402_ALLOW_INSECURE_LOCAL === "1") {
    throw new Error(`STELLAR_X402_ALLOW_INSECURE_LOCAL must be 0 on ${network}.`);
  }
  const config: CliConfig = {
    network,
    discoveryUrl: vars.STELLAR_X402_DISCOVERY_URL,
    timeoutMs: vars.STELLAR_X402_TIMEOUT_MS,
    maxResponseBytes: vars.STELLAR_X402_MAX_RESPONSE_BYTES,
    allowInsecureLocal: vars.STELLAR_X402_ALLOW_INSECURE_LOCAL === "1",
  };
  const secretKey = readSecretKey(vars);
  if (secretKey === undefined) return config;
  // Spending needs both limits: the server never guesses how much it may pay.
  if (vars.STELLAR_X402_MAX_PER_CALL === undefined) {
    throw new Error("STELLAR_X402_MAX_PER_CALL is required.");
  }
  if (vars.STELLAR_X402_DAILY_BUDGET === undefined) {
    throw new Error("STELLAR_X402_DAILY_BUDGET is required.");
  }
  // Testnet has a public RPC the library falls back to; mainnet has none.
  if (network === STELLAR_NETWORKS.pubnet && vars.STELLAR_X402_RPC_URL === undefined) {
    throw new Error(`STELLAR_X402_RPC_URL is required on ${network}.`);
  }
  let signer;
  try {
    signer = createEd25519Signer(secretKey.value, network);
  } catch {
    // The library's message could quote the key, so it is not passed on.
    throw new Error(`${secretKey.setting} is not a Stellar secret key.`);
  }
  return {
    ...config,
    payment: {
      signer,
      rpcUrl: vars.STELLAR_X402_RPC_URL,
      assets: {
        // The one asset paid in.
        [getUsdcAddress(network)]: {
          maxPerCall: vars.STELLAR_X402_MAX_PER_CALL,
          daily: vars.STELLAR_X402_DAILY_BUDGET,
        },
      },
      dailyDir: vars.STELLAR_X402_STATE_DIR ?? DEFAULT_STATE_DIR,
    },
  };
}

/**
 * The buyer's key: from a file only its owner can read, or on testnet also from the variable. On
 * mainnet the key stays out of the MCP client's config, where every program of the user reads it.
 */
function readSecretKey(vars: z.infer<typeof ENV>) {
  const file = vars.STELLAR_X402_SECRET_KEY_FILE;
  const inline = vars.STELLAR_X402_SECRET_KEY;
  if (file !== undefined && inline !== undefined) {
    throw new Error("Set STELLAR_X402_SECRET_KEY_FILE or STELLAR_X402_SECRET_KEY, not both.");
  }
  if (inline !== undefined) {
    if (vars.STELLAR_X402_NETWORK === STELLAR_NETWORKS.pubnet) {
      throw new Error(
        `STELLAR_X402_SECRET_KEY is not taken on ${vars.STELLAR_X402_NETWORK}: put the key in a file and set STELLAR_X402_SECRET_KEY_FILE.`,
      );
    }
    return { setting: "STELLAR_X402_SECRET_KEY", value: inline };
  }
  if (file === undefined) return undefined;
  // One open file is checked and read, so it cannot be swapped between the two. Without waiting:
  // opening a named pipe would otherwise hang the start.
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    throw new Error(
      `STELLAR_X402_SECRET_KEY_FILE cannot be read (${(error as NodeJS.ErrnoException).code}).`,
      { cause: error },
    );
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new Error("STELLAR_X402_SECRET_KEY_FILE is not a file.");
    // Mode 0600: group and others may not read, change or run it.
    if ((stats.mode & 0o077) !== 0) {
      throw new Error(
        "STELLAR_X402_SECRET_KEY_FILE can be read or changed by other users: run chmod 600 on it.",
      );
    }
    const value = readFileSync(fd, "utf8").trim();
    return { setting: "STELLAR_X402_SECRET_KEY_FILE", value };
  } finally {
    closeSync(fd);
  }
}
