import { isIP } from "node:net";
import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import type { SellerConfig } from "./app.js";
import { NETWORKS, type Network } from "./network.js";

export type Config = Required<Pick<SellerConfig, "network" | "payTo">> &
  Pick<SellerConfig, "facilitatorUrl" | "apiKey"> & {
    port: number;
    /** The IP address to listen on; every interface when unset. */
    host?: string;
    /** The network's RPC, for the trustline check at start; testnet's public one when unset. */
    rpcUrl?: string;
  };

/** An unset variable and an empty one mean the same. */
const blankAsUnset = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((given) => (given === "" ? undefined : given), schema);

/** What the seller and the buyer both read. */
const CHAIN = {
  // Testnet by default, so that nobody moves real money by accident.
  STELLAR_NETWORK: blankAsUnset(
    z
      .enum(Object.keys(NETWORKS) as [Network, ...Network[]], {
        message: "must be stellar:testnet or stellar:pubnet (mainnet, real money)",
      })
      .default("stellar:testnet"),
  ),
  STELLAR_RPC_URL: blankAsUnset(z.string().url("must be a URL").optional()),
};

const ENV = z.object({
  ...CHAIN,
  SELLER_ADDRESS: z
    .string({ required_error: "is required: the Stellar account that receives payments" })
    .refine(StrKey.isValidEd25519PublicKey, "must be a Stellar account address (G…)"),
  // Unset: the SDK's default, this project's facilitator.
  FACILITATOR_URL: blankAsUnset(z.string().url("must be a URL").optional()),
  X402_API_KEY: blankAsUnset(z.string().optional()),
  PORT: blankAsUnset(
    z
      .string()
      .regex(/^\d+$/, "must be a port number")
      .transform(Number)
      // 0 lets the system pick a free port; the start line names the one it bound.
      .refine((port) => port <= 65_535, "must be between 0 and 65535")
      .default("4021"),
  ),
  // An IP address, as the facilitator's: `localhost` can resolve to ::1 while a client dials
  // 127.0.0.1. Unset, every interface; then on macOS another process that binds 127.0.0.1 on the
  // same port takes the connections to it (0175), so the tests set 127.0.0.1.
  LISTEN_HOST: blankAsUnset(
    z
      .string()
      .refine((host) => isIP(host) !== 0, "must be an IP address")
      .optional(),
  ),
});

const BUYER_ENV = z.object({
  ...CHAIN,
  BUYER_SECRET: z
    .string({ required_error: "is required: the secret key of an account that holds USDC" })
    .refine(StrKey.isValidEd25519SecretSeed, "must be a Stellar secret key (S…)"),
  SELLER_URL: blankAsUnset(
    z.string().url("must be a URL").default("http://localhost:4021/weather?city=Warsaw"),
  ),
});

/** The settings `schema` reads; a wrong value throws, naming its variable and never the value. */
function parse<T extends z.ZodTypeAny>(schema: T, env: NodeJS.ProcessEnv): z.output<T> {
  const parsed = schema.safeParse(env);
  if (parsed.success) return parsed.data;
  const [issue] = parsed.error.issues;
  throw new Error(`${issue!.path.join(".")} ${issue!.message}.`);
}

/** Testnet has a public RPC to fall back to; mainnet has none, and is read over https only. */
function checkRpcUrl(network: Network, rpcUrl: string | undefined): void {
  if (network !== "stellar:pubnet") return;
  if (rpcUrl === undefined) throw new Error(`STELLAR_RPC_URL is required on ${network}.`);
  if (!rpcUrl.startsWith("https://")) {
    throw new Error(`STELLAR_RPC_URL must start with https:// on ${network}.`);
  }
}

/** Reads the buyer's settings (`buy.ts`) from the environment. */
export function loadBuyerConfig(env: NodeJS.ProcessEnv) {
  const { STELLAR_NETWORK, STELLAR_RPC_URL, BUYER_SECRET, SELLER_URL } = parse(BUYER_ENV, env);
  checkRpcUrl(STELLAR_NETWORK, STELLAR_RPC_URL);
  return {
    network: STELLAR_NETWORK,
    rpcUrl: STELLAR_RPC_URL,
    secret: BUYER_SECRET,
    url: SELLER_URL,
  };
}

/** Reads the seller's settings from the environment; a wrong value stops the start. */
export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const {
    STELLAR_NETWORK,
    SELLER_ADDRESS,
    FACILITATOR_URL,
    X402_API_KEY,
    STELLAR_RPC_URL,
    PORT,
    LISTEN_HOST,
  } = parse(ENV, env);
  checkRpcUrl(STELLAR_NETWORK, STELLAR_RPC_URL);
  // Without it the facilitator refuses every payment, and only a buyer would find out.
  if (STELLAR_NETWORK === "stellar:pubnet" && X402_API_KEY === undefined) {
    throw new Error(`X402_API_KEY is required on ${STELLAR_NETWORK}.`);
  }
  return {
    network: STELLAR_NETWORK,
    payTo: SELLER_ADDRESS,
    facilitatorUrl: FACILITATOR_URL,
    apiKey: X402_API_KEY,
    rpcUrl: STELLAR_RPC_URL,
    port: PORT,
    host: LISTEN_HOST,
  };
}
