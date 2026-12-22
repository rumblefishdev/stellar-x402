import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { DEFAULT_ACCOUNT_PLANS, parseAccountPlans } from "@stellar-x402/api-keys";
import { afterAll, describe, expect, it } from "vitest";
import {
  type Config,
  ConfigError,
  MAX_RPC_URLS,
  parseConfig,
  parseMigrateConfig,
  parseMoveKeyConfig,
  parseSeedConfig,
} from "../src/config.js";
import { signerEnv } from "./fake-openbao.js";

const keypair = (byte: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, byte));
const ADDRESS = keypair(1).publicKey();
const CHANNEL_A = keypair(2).publicKey();
const CHANNEL_B = keypair(3).publicKey();
const SIGNER = {
  address: ADDRESS,
  socketPath: "/nonexistent/openbao.sock",
  key: "stellar-testnet",
  keyVersion: 1,
  roleId: "role",
  secretId: "secret-id",
};

const minimal = {
  ...signerEnv(ADDRESS),
  CHANNELS: `${CHANNEL_A}, ${CHANNEL_B}`,
  CLIENT_IP: "socket",
  DATABASE_URL: "postgres://db.internal/x402",
  RPC_URLS: "https://rpc.example",
  SEARCH_MODEL_URL: "http://search-model:8080",
};
const pubnet = { NETWORK: "stellar:pubnet" };
/** The free plan's shared budget above `global`, whose value is `global` (0107). */
const freeAboveGlobal = (global: string) =>
  `SPEND_FREE_STROOPS must be at most SPEND_GLOBAL_STROOPS (${global}): the free plan's settlements count in global too`;

function problems(
  env: Record<string, string | undefined>,
  parse: (env: Record<string, string | undefined>) => unknown = parseConfig,
): string[] {
  try {
    parse(env);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).problems;
  }
  throw new Error("expected a ConfigError");
}

describe("parseConfig", () => {
  it("applies testnet defaults to a minimal environment", () => {
    expect(parseConfig(minimal)).toEqual<Config>({
      network: "stellar:testnet",
      port: 4021,
      logLevel: "info",
      rpcUrls: ["https://rpc.example"],
      signer: SIGNER,
      channels: [CHANNEL_A, CHANNEL_B],
      databaseUrl: "postgres://db.internal/x402",
      fees: { maxFeeStroops: 250_000n, inclusionFeeStroops: 1_000n },
      settlement: {
        minValidityLedgers: 4,
        maxValidityLedgers: 66,
        settleTimeoutMs: 20_000,
        settleBudgetMs: 30_000,
        leaseTtlMs: 30_000,
      },
      http: {
        bodyLimitBytes: 65_536,
        clientIp: "socket",
        rateLimit: { windowMs: 60_000, verify: 120, settle: 120, discovery: 120, links: 30 },
      },
      links: { domain: "x402-facilitator.sorobanscan.com" },
      spend: {
        windowMs: 86_400_000,
        globalStroops: 500_000_000n,
        perPayerStroops: 20_000_000n,
        perPayToStroops: 100_000_000n,
        perAssetStroops: 250_000_000n,
        perOtherAssetStroops: 20_000_000n,
        tierOtherStroops: 100_000_000n,
        freeStroops: 250_000_000n,
        accountPlans: parseAccountPlans(DEFAULT_ACCOUNT_PLANS),
        floorStroops: 50_000_000n,
        balanceIntervalMs: 30_000,
      },
      searchModel: { url: "http://search-model:8080", timeoutMs: 2_000 },
      catalog: { listLocal: false },
      upto: { verify: false, maxFeeStroops: 500_000 },
    });
  });

  it("maps every setting to its own field", () => {
    // Distinct values, so two settings swapped in the mapping would fail.
    const config = parseConfig({
      SEARCH_MODEL_URL: "http://search-model:8080",
      NETWORK: "stellar:testnet",
      PORT: "8080",
      LOG_LEVEL: "debug",
      RPC_URLS: "https://a.example, https://b.example",
      ...signerEnv(ADDRESS),
      CHANNELS: CHANNEL_B,
      DATABASE_URL: "postgres://db.internal/x402",
      MAX_FEE_STROOPS: "300001",
      INCLUSION_FEE_STROOPS: "201",
      MIN_VALIDITY_LEDGERS: "13",
      MAX_VALIDITY_LEDGERS: "70",
      SETTLE_TIMEOUT_MS: "31000",
      SETTLE_BUDGET_MS: "60000",
      LEASE_TTL_MS: "32000",
      BODY_LIMIT_BYTES: "70000",
      CLIENT_IP: "cloudflare",
      RATE_LIMIT_WINDOW_MS: "61000",
      RATE_LIMIT_VERIFY: "121",
      RATE_LIMIT_SETTLE: "122",
      RATE_LIMIT_DISCOVERY: "123",
      RATE_LIMIT_LINKS: "124",
      LINK_DOMAIN: "pay.example.org",
      LINK_VERIFIER_CONTRACT_ID: "CAEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQTD2L",
      SPEND_WINDOW_MS: "3600000",
      SPEND_GLOBAL_STROOPS: "300011",
      SPEND_PER_PAYER_STROOPS: "300012",
      SPEND_PER_PAY_TO_STROOPS: "300013",
      SPEND_PER_ASSET_STROOPS: "300014",
      SPEND_PER_ASSET_OTHER_STROOPS: "300015",
      SPEND_TIER_OTHER_STROOPS: "300016",
      SPEND_FREE_STROOPS: "300010",
      ACCOUNT_PLANS: "free:7:300020, gold:8:300021",
      SPEND_FLOOR_STROOPS: "17",
      SPEND_BALANCE_INTERVAL_MS: "18000",
      CATALOG_LIST_LOCAL: "true",
    });
    expect(config).toEqual<Config>({
      network: "stellar:testnet",
      port: 8080,
      logLevel: "debug",
      rpcUrls: ["https://a.example", "https://b.example"],
      signer: SIGNER,
      channels: [CHANNEL_B],
      databaseUrl: "postgres://db.internal/x402",
      fees: { maxFeeStroops: 300_001n, inclusionFeeStroops: 201n },
      settlement: {
        minValidityLedgers: 13,
        maxValidityLedgers: 70,
        settleTimeoutMs: 31_000,
        settleBudgetMs: 60_000,
        leaseTtlMs: 32_000,
      },
      http: {
        bodyLimitBytes: 70_000,
        clientIp: "cloudflare",
        rateLimit: { windowMs: 61_000, verify: 121, settle: 122, discovery: 123, links: 124 },
      },
      links: {
        domain: "pay.example.org",
        verifierOverride: "CAEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQTD2L",
      },
      spend: {
        windowMs: 3_600_000,
        globalStroops: 300_011n,
        perPayerStroops: 300_012n,
        perPayToStroops: 300_013n,
        perAssetStroops: 300_014n,
        perOtherAssetStroops: 300_015n,
        tierOtherStroops: 300_016n,
        freeStroops: 300_010n,
        accountPlans: new Map([
          ["free", { name: "free", payments: 7, dailyFeeStroops: 300_020n }],
          ["gold", { name: "gold", payments: 8, dailyFeeStroops: 300_021n }],
        ]),
        floorStroops: 17n,
        balanceIntervalMs: 18_000,
      },
      searchModel: { url: "http://search-model:8080", timeoutMs: 2_000 },
      catalog: { listLocal: true },
      upto: { verify: false, maxFeeStroops: 500_000 },
    });
  });

  it("trims values and treats blank ones as unset", () => {
    const config = parseConfig({
      ...signerEnv(ADDRESS),
      FACILITATOR_ADDRESS: `${ADDRESS}\n`,
      CHANNELS: ` ${CHANNEL_A} `,
      CLIENT_IP: " socket ",
      DATABASE_URL: " postgres://db.internal/x402 ",
      SEARCH_MODEL_URL: " http://search-model:8080 ",
      RPC_URLS: " https://rpc.example ",
      LISTEN_HOST: "",
      PORT: " ",
    });
    expect(config.signer).toEqual(SIGNER);
    expect(config.channels).toEqual([CHANNEL_A]);
    expect(config.http.clientIp).toBe("socket");
    expect(config.rpcUrls).toEqual(["https://rpc.example"]);
    expect(config.host).toBeUndefined();
    expect(config.port).toBe(4021);
  });

  it("names missing required values", () => {
    expect(problems({})).toEqual([
      "RPC_URLS is required",
      "FACILITATOR_ADDRESS is required",
      "OPENBAO_SOCKET is required",
      "OPENBAO_KEY is required",
      "OPENBAO_KEY_VERSION is required",
      "OPENBAO_ROLE_ID is required",
      "OPENBAO_SECRET_ID is required",
      "CHANNELS is required",
      "DATABASE_URL is required",
      "CLIENT_IP is required",
      "SEARCH_MODEL_URL is required",
    ]);
  });

  it("names invalid values without echoing them", () => {
    const secret = keypair(9).secret(); // a secret key pasted in place of the address
    const found = problems({ ...minimal, FACILITATOR_ADDRESS: secret, LOG_LEVEL: "verbose-xyz" });
    expect(found).toEqual([
      "LOG_LEVEL must be one of debug, info, warn, error",
      "FACILITATOR_ADDRESS must be a Stellar account address (G…)",
    ]);
    expect(found.join(" ")).not.toContain(secret);
    expect(found.join(" ")).not.toContain("verbose-xyz");
  });

  it("checks channel addresses", () => {
    expect(problems({ ...minimal, CHANNELS: `G${"A".repeat(55)}` })).toEqual([
      "CHANNELS must be Stellar account addresses (G…)",
    ]);
    expect(problems({ ...minimal, CHANNELS: `${CHANNEL_A},${CHANNEL_A}` })).toEqual([
      "CHANNELS must not repeat a channel",
    ]);
    expect(problems({ ...minimal, CHANNELS: "," })).toEqual([
      "CHANNELS must list at least one channel",
    ]);
  });

  it("accepts PORT 0, which lets the system pick a free port", () => {
    expect(parseConfig({ ...minimal, PORT: "0" }).port).toBe(0);
  });

  it("takes LISTEN_HOST as an address or a name, and leaves it unset for every interface (0175)", () => {
    expect(parseConfig(minimal).host).toBeUndefined();
    expect(parseConfig({ ...minimal, LISTEN_HOST: "127.0.0.1" }).host).toBe("127.0.0.1");
    expect(parseConfig({ ...minimal, LISTEN_HOST: "::1" }).host).toBe("::1");
    expect(parseConfig({ ...minimal, LISTEN_HOST: "facilitator-testnet-router" }).host).toBe(
      "facilitator-testnet-router",
    );
  });

  it("puts /metrics on METRICS_HOST alone, and on every interface without it", () => {
    expect(parseConfig(minimal).metricsHost).toBeUndefined();
    expect(parseConfig({ ...minimal, LISTEN_HOST: "127.0.0.1" }).metricsHost).toBeUndefined();
    expect(problems({ ...minimal, LISTEN_HOST: "127.0.0.1", METRICS_PORT: "9464" })).toEqual([
      "METRICS_HOST is required when LISTEN_HOST and METRICS_PORT are set",
    ]);
    expect(parseConfig({ ...minimal, METRICS_PORT: "9464" }).metricsHost).toBeUndefined();
    expect(
      parseConfig({ ...minimal, LISTEN_HOST: "a-router", METRICS_HOST: "a-metrics" }).metricsHost,
    ).toBe("a-metrics");
  });

  it("keeps the settle budget below the seller's 90 s and the repeat wait within the budget", () => {
    expect(problems({ ...minimal, SETTLE_BUDGET_MS: "80001" })).toEqual([
      "SETTLE_BUDGET_MS must be between 1000 and 80000",
    ]);
    expect(problems({ ...minimal, SETTLE_BUDGET_MS: "10000", SETTLE_TIMEOUT_MS: "10001" })).toEqual(
      ["SETTLE_TIMEOUT_MS must be at most SETTLE_BUDGET_MS"],
    );
    expect(
      parseConfig({ ...minimal, SETTLE_BUDGET_MS: "80000", SETTLE_TIMEOUT_MS: "80000" }),
    ).toMatchObject({ settlement: { settleBudgetMs: 80_000, settleTimeoutMs: 80_000 } });
  });

  it("defaults the repeat wait to 20 s, or to a shorter budget, and needs at least 1 s", () => {
    expect(parseConfig(minimal).settlement).toMatchObject({
      settleBudgetMs: 30_000,
      settleTimeoutMs: 20_000,
    });
    // Only the budget set: the default wait follows it instead of failing startup.
    expect(parseConfig({ ...minimal, SETTLE_BUDGET_MS: "15000" }).settlement).toMatchObject({
      settleBudgetMs: 15_000,
      settleTimeoutMs: 15_000,
    });
    expect(problems({ ...minimal, SETTLE_TIMEOUT_MS: "999" })).toEqual([
      "SETTLE_TIMEOUT_MS must be between 1000 and 2147483647",
    ]);
  });

  it("accepts only plain decimal numbers in range", () => {
    expect(problems({ ...minimal, PORT: "0x10" })).toEqual(["PORT must be a whole number"]);
    expect(problems({ ...minimal, PORT: "70000" })).toEqual(["PORT must be between 0 and 65535"]);
    expect(problems({ ...minimal, SETTLE_TIMEOUT_MS: "1e20" })).toEqual([
      "SETTLE_TIMEOUT_MS must be a whole number",
    ]);
    expect(problems({ ...minimal, LEASE_TTL_MS: "99999999999" })).toEqual([
      "LEASE_TTL_MS must be between 1000 and 2147483647",
    ]);
    expect(problems({ ...minimal, INCLUSION_FEE_STROOPS: "99" })).toEqual([
      "INCLUSION_FEE_STROOPS must be at least 100",
    ]);
    // The pool keeps one spare ledger, so 1 lets `/verify` accept what `/settle` refuses.
    expect(problems({ ...minimal, MIN_VALIDITY_LEDGERS: "1" })).toEqual([
      "MIN_VALIDITY_LEDGERS must be at least 2",
    ]);
    // A cap at or below the floor would refuse every payment.
    expect(
      problems({ ...minimal, MIN_VALIDITY_LEDGERS: "10", MAX_VALIDITY_LEDGERS: "10" }),
    ).toEqual(["MAX_VALIDITY_LEDGERS must be above MIN_VALIDITY_LEDGERS"]);
    // About 10 minutes at most, so a typo can't reopen days-long signatures.
    expect(problems({ ...minimal, MAX_VALIDITY_LEDGERS: "121" })).toEqual([
      "MAX_VALIDITY_LEDGERS must be between 3 and 120",
    ]);
  });

  it("keeps twice the inclusion bid below the fee ceiling, as the fee bump pays it twice", () => {
    for (const bid of ["500", "999", "5000"]) {
      expect(problems({ ...minimal, MAX_FEE_STROOPS: "1000", INCLUSION_FEE_STROOPS: bid })).toEqual(
        ["INCLUSION_FEE_STROOPS must be below half of MAX_FEE_STROOPS"],
      );
    }
    expect(
      parseConfig({ ...minimal, MAX_FEE_STROOPS: "1000", INCLUSION_FEE_STROOPS: "499" }).fees,
    ).toMatchObject({ maxFeeStroops: 1000n, inclusionFeeStroops: 499n });
  });

  it("holds the default bid to the same rule when only the ceiling is lowered", () => {
    expect(problems({ ...minimal, MAX_FEE_STROOPS: "2000" })).toEqual([
      "INCLUSION_FEE_STROOPS must be below half of MAX_FEE_STROOPS",
    ]);
    expect(parseConfig({ ...minimal, MAX_FEE_STROOPS: "2001" }).fees).toMatchObject({
      maxFeeStroops: 2_001n,
      inclusionFeeStroops: 1_000n,
    });
  });

  it("keeps the /settle budget at or above /verify's: the seller calls both, settle after serving", () => {
    expect(problems({ ...minimal, RATE_LIMIT_VERIFY: "100", RATE_LIMIT_SETTLE: "99" })).toEqual([
      "RATE_LIMIT_SETTLE must be at least RATE_LIMIT_VERIFY",
    ]);
    expect(problems({ ...minimal, RATE_LIMIT_VERIFY: "700" })).toEqual([
      "RATE_LIMIT_SETTLE must be at least RATE_LIMIT_VERIFY",
    ]);
    expect(
      parseConfig({ ...minimal, RATE_LIMIT_VERIFY: "100", RATE_LIMIT_SETTLE: "100" }).http
        .rateLimit,
    ).toMatchObject({ verify: 100, settle: 100 });
  });

  it("requires CLIENT_IP: cloudflare behind the tunnel, socket with no proxy in front", () => {
    // Forgotten behind a proxy, every client would share the proxy's address and one budget.
    expect(problems({ ...minimal, CLIENT_IP: undefined })).toEqual(["CLIENT_IP is required"]);
    for (const value of ["cf-connecting-ip", "x-forwarded-for", "Cloudflare"]) {
      expect(problems({ ...minimal, CLIENT_IP: value })).toEqual([
        "CLIENT_IP must be one of cloudflare, socket",
      ]);
    }
    expect(parseConfig({ ...minimal, CLIENT_IP: "cloudflare" }).http.clientIp).toBe("cloudflare");
  });

  it("refuses a leftover TRUSTED_PROXY_HOPS", () => {
    // Left set, it would look like the client IP still came from X-Forwarded-For.
    expect(problems({ ...minimal, TRUSTED_PROXY_HOPS: "1" })).toEqual([
      "TRUSTED_PROXY_HOPS is replaced by CLIENT_IP",
    ]);
  });

  it("ignores a leftover CATALOG_ALLOW_HTTP: every network catalogs http now (0053)", () => {
    expect(parseConfig({ ...minimal, CATALOG_ALLOW_HTTP: "true" })).toEqual(parseConfig(minimal));
    expect(parseConfig({ ...minimal, ...pubnet, CATALOG_ALLOW_HTTP: "true" })).toEqual(
      parseConfig({ ...minimal, ...pubnet }),
    );
  });

  it("lists local resource URLs on testnet only, and only when asked (0054)", () => {
    expect(parseConfig({ ...minimal, CATALOG_LIST_LOCAL: "false" }).catalog.listLocal).toBe(false);
    expect(problems({ ...minimal, CATALOG_LIST_LOCAL: "yes" })).toEqual([
      "CATALOG_LIST_LOCAL must be one of true, false",
    ]);
    expect(
      problems({
        ...minimal,
        ...pubnet,
        RPC_URLS: "https://rpc.example",
        CATALOG_LIST_LOCAL: "true",
      }),
    ).toEqual(["CATALOG_LIST_LOCAL is only allowed on testnet"]);
  });

  it("takes LINK_VERIFIER_CONTRACT_ID on testnet only, as a contract address with its checksum", () => {
    const verifier = "CAEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQTD2L";
    expect(
      parseConfig({ ...minimal, LINK_VERIFIER_CONTRACT_ID: verifier }).links.verifierOverride,
    ).toBe(verifier);
    // The right shape with a wrong checksum: `new Address()` would throw at every challenge.
    expect(
      problems({ ...minimal, LINK_VERIFIER_CONTRACT_ID: `${verifier.slice(0, -1)}A` }),
    ).toEqual(["LINK_VERIFIER_CONTRACT_ID must be a contract address (C…)"]);
    // Mainnet's verifier is the reviewed constant (slice 5 PR 2, decision 3).
    expect(problems({ ...minimal, ...pubnet, LINK_VERIFIER_CONTRACT_ID: verifier })).toEqual([
      "LINK_VERIFIER_CONTRACT_ID is only allowed on testnet",
    ]);
  });

  it("judges upto at /verify on testnet only, and only when asked (0015)", () => {
    expect(parseConfig(minimal).upto.verify).toBe(false);
    expect(parseConfig({ ...minimal, UPTO_VERIFY: "true" }).upto.verify).toBe(true);
    expect(problems({ ...minimal, UPTO_VERIFY: "yes" })).toEqual([
      "UPTO_VERIFY must be one of true, false",
    ]);
    expect(problems({ ...minimal, ...pubnet, UPTO_VERIFY: "true" })).toEqual([
      "UPTO_VERIFY is only allowed on testnet",
    ]);
  });

  it("keeps upto's fee ceiling at least MAX_FEE_STROOPS only while UPTO_VERIFY is on (0015)", () => {
    const fees = { MAX_FEE_STROOPS: "600000", UPTO_MAX_FEE_STROOPS: "500000" };
    expect(problems({ ...minimal, ...fees, UPTO_VERIFY: "true" })).toEqual([
      "UPTO_MAX_FEE_STROOPS must be at least MAX_FEE_STROOPS",
    ]);
    expect(
      parseConfig({ ...minimal, ...fees, UPTO_VERIFY: "true", UPTO_MAX_FEE_STROOPS: "600000" })
        .upto,
    ).toEqual({ verify: true, maxFeeStroops: 600_000 });
    // Elsewhere the setting does nothing, so raising MAX_FEE_STROOPS alone still starts.
    expect(parseConfig({ ...minimal, MAX_FEE_STROOPS: "600000" }).upto.maxFeeStroops).toBe(500_000);
  });

  it("requires a postgres:// DATABASE_URL, without echoing it", () => {
    expect(problems({ ...minimal, DATABASE_URL: undefined })).toEqual(["DATABASE_URL is required"]);
    expect(problems({ ...minimal, DATABASE_URL: "mysql://u:secret@db/x" })).toEqual([
      "DATABASE_URL must be a postgres:// URL",
    ]);
    expect(() => parseConfig({ ...minimal, DATABASE_URL: "mysql://u:secret@db/x" })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("secret") }),
    );
  });

  it("refuses a leftover STORE", () => {
    // Left set, it would look like it still picked a store; every store is PostgreSQL now.
    for (const STORE of ["postgres", "memory"])
      expect(problems({ ...minimal, STORE })).toEqual([
        "STORE is no longer read: the stores are always PostgreSQL",
      ]);
  });

  it("refuses a leftover FEE_ESCALATION_FACTOR or FEE_ESCALATION_MAX_STROOPS", () => {
    // Left set, either would look like it still raised the bid under a queue.
    expect(
      problems({ ...minimal, FEE_ESCALATION_FACTOR: "2", FEE_ESCALATION_MAX_STROOPS: "1000" }),
    ).toEqual([
      "FEE_ESCALATION_FACTOR is no longer read: the bid no longer rises with the queue (task 0010)",
      "FEE_ESCALATION_MAX_STROOPS is no longer read: the bid no longer rises with the queue (task 0010)",
    ]);
  });

  it("refuses a leftover BREAKER_FAILURES or BREAKER_COOLDOWN_MS", () => {
    // Left set, either would look like it still tuned the breakers, whose policy is fixed now.
    expect(problems({ ...minimal, BREAKER_FAILURES: "5", BREAKER_COOLDOWN_MS: "600000" })).toEqual([
      'BREAKER_FAILURES is no longer read: the breakers are fixed in code, see "Breakers" in the facilitator README (task 0024)',
      'BREAKER_COOLDOWN_MS is no longer read: the breakers are fixed in code, see "Breakers" in the facilitator README (task 0024)',
    ]);
  });

  it("bounds every spend budget and the floor to int64, the store's column", () => {
    const max = "9223372036854775807";
    // The free plan's budget must fit in `global`, so `global` is at the maximum too.
    const globalAtMax = { ...minimal, SPEND_GLOBAL_STROOPS: max };
    for (const name of [
      "SPEND_GLOBAL_STROOPS",
      "SPEND_PER_PAYER_STROOPS",
      "SPEND_PER_PAY_TO_STROOPS",
      "SPEND_PER_ASSET_STROOPS",
      "SPEND_PER_ASSET_OTHER_STROOPS",
      "SPEND_TIER_OTHER_STROOPS",
      "SPEND_FREE_STROOPS",
      "SPEND_FLOOR_STROOPS",
    ]) {
      expect(() => parseConfig({ ...globalAtMax, [name]: max })).not.toThrow();
      expect(problems({ ...globalAtMax, [name]: "9223372036854775808" })).toEqual([
        `${name} must be at most ${max}`,
        // The free plan's budget past int64 is above any `global` as well.
        ...(name === "SPEND_FREE_STROOPS" ? [freeAboveGlobal(max)] : []),
      ]);
      // A budget at 0 is also below the fee ceiling, and says so.
      expect(problems({ ...minimal, [name]: "0" })[0]).toBe(`${name} must be at least 1`);
    }
    expect(problems({ ...minimal, SPEND_BALANCE_INTERVAL_MS: "999" })).toEqual([
      "SPEND_BALANCE_INTERVAL_MS must be between 1000 and 2147483647",
    ]);
  });

  it("refuses a spend budget below MAX_FEE_STROOPS, which would refuse every settlement", () => {
    // A settlement reserves the fee ceiling, so a budget below it can't hold a single one. The free
    // plan's budget is at the ceiling too, so a `global` at the ceiling still holds it.
    const atCeiling = { ...minimal, MAX_FEE_STROOPS: "300000", SPEND_FREE_STROOPS: "300000" };
    for (const name of [
      "SPEND_GLOBAL_STROOPS",
      "SPEND_PER_PAYER_STROOPS",
      "SPEND_PER_PAY_TO_STROOPS",
      "SPEND_PER_ASSET_STROOPS",
      "SPEND_PER_ASSET_OTHER_STROOPS",
      "SPEND_TIER_OTHER_STROOPS",
      "SPEND_FREE_STROOPS",
    ]) {
      expect(problems({ ...atCeiling, [name]: "299999" })).toEqual([
        `${name} must be at least MAX_FEE_STROOPS (300000): a settlement reserves the fee ceiling`,
        // A `global` below the ceiling is below the free plan's budget as well.
        ...(name === "SPEND_GLOBAL_STROOPS" ? [freeAboveGlobal("299999")] : []),
      ]);
      expect(() => parseConfig({ ...atCeiling, [name]: "300000" })).not.toThrow();
    }
    // The floor is not a budget: nothing is reserved against it.
    expect(() => parseConfig({ ...minimal, SPEND_FLOOR_STROOPS: "1" })).not.toThrow();
  });

  it("refuses a budget or plan below UPTO_MAX_FEE_STROOPS while UPTO_VERIFY is on (second review of #391)", () => {
    // An `upto` settlement reserves its own ceiling, the higher one, so a budget between the two
    // would refuse every `upto` payment for good, after /verify passed it.
    const upto = { ...minimal, UPTO_VERIFY: "true", UPTO_MAX_FEE_STROOPS: "500000" };
    expect(problems({ ...upto, SPEND_PER_PAYER_STROOPS: "300000" })).toEqual([
      "SPEND_PER_PAYER_STROOPS must be at least UPTO_MAX_FEE_STROOPS (500000): a settlement reserves the fee ceiling",
    ]);
    expect(problems({ ...upto, ACCOUNT_PLANS: "free:1000:20000000,tiny:5:499999" })).toEqual([
      "ACCOUNT_PLANS must give every plan a fee budget of at least UPTO_MAX_FEE_STROOPS (500000): a settlement reserves the fee ceiling",
    ]);
    expect(() => parseConfig({ ...upto, SPEND_PER_PAYER_STROOPS: "500000" })).not.toThrow();
    // With `upto` off, its ceiling reserves nothing.
    expect(() => parseConfig({ ...minimal, SPEND_PER_PAYER_STROOPS: "300000" })).not.toThrow();
  });

  it.each([
    ["stellar:testnet", minimal],
    ["stellar:pubnet", { ...minimal, ...pubnet }],
  ])("keeps the free plan's shared budget within global on %s (0107)", (_network, env) => {
    // `global` counts the same settlements.
    expect(problems({ ...env, SPEND_FREE_STROOPS: "500000001" })).toEqual([
      freeAboveGlobal("500000000"),
    ]);
    expect(() => parseConfig({ ...env, SPEND_FREE_STROOPS: "500000000" })).not.toThrow();
    // A `global` lowered below the free plan's default is refused too.
    expect(problems({ ...env, SPEND_GLOBAL_STROOPS: "250000" })).toEqual([
      freeAboveGlobal("250000"),
    ]);
  });

  it("reads the account plans the portal reads too, refusing bad text without echoing it (0107)", () => {
    expect(parseConfig({ ...minimal, ACCOUNT_PLANS: "free:5:300000" }).spend.accountPlans).toEqual(
      new Map([["free", { name: "free", payments: 5, dailyFeeStroops: 300_000n }]]),
    );
    // The portal's own message for the same setting.
    for (const text of ["basic:10", "free:x:1", "free:1:1,free:2:2", "pro:1:300000", "secret!"]) {
      const found = problems({ ...minimal, ACCOUNT_PLANS: text });
      expect(found, text).toEqual([
        "ACCOUNT_PLANS must be <name>:<payments a month>:<fee stroops per 24 h>, comma-separated, with a free plan",
      ]);
      expect(found.join(" "), text).not.toContain(text);
    }
  });

  it("refuses a plan whose daily fee budget is below MAX_FEE_STROOPS, as any budget (0107)", () => {
    // An account's settlement reserves the fee ceiling against its plan's budget too.
    expect(problems({ ...minimal, ACCOUNT_PLANS: "free:1000:20000000,tiny:5:249999" })).toEqual([
      "ACCOUNT_PLANS must give every plan a fee budget of at least MAX_FEE_STROOPS (250000): a settlement reserves the fee ceiling",
    ]);
    expect(() =>
      parseConfig({ ...minimal, ACCOUNT_PLANS: "free:1000:20000000,tiny:5:250000" }),
    ).not.toThrow();
  });

  it("starts on stellar:pubnet with testnet's defaults", () => {
    expect(parseConfig({ ...minimal, ...pubnet })).toEqual({
      ...parseConfig(minimal),
      network: "stellar:pubnet",
    });
  });

  it("checks RPC URLs", () => {
    for (const url of ["ftp://rpc.example", "not a url", "https://user:pass@rpc.example"]) {
      expect(problems({ ...minimal, RPC_URLS: url })).toEqual([
        "RPC_URLS must be http(s) URLs without credentials",
      ]);
    }
    // Upstream's client allows http on testnet only.
    expect(parseConfig({ ...minimal, RPC_URLS: "http://rpc:8000" }).rpcUrls).toEqual([
      "http://rpc:8000",
    ]);
    expect(
      problems({ ...minimal, ...pubnet, RPC_URLS: "https://a.example,http://rpc:8000" }),
    ).toEqual(["RPC_URLS must be https outside testnet"]);
    expect(problems({ ...minimal, ...pubnet, RPC_URLS: "," })).toEqual([
      "RPC_URLS must list at least one URL",
    ]);
    // Testnet has no default either.
    for (const missing of [undefined, ""])
      for (const network of [{}, pubnet])
        expect(problems({ ...minimal, ...network, RPC_URLS: missing })).toEqual([
          "RPC_URLS is required",
        ]);
  });
});

describe("parseMigrateConfig", () => {
  it("requires DATABASE_URL", () => {
    for (const env of [{}, { DATABASE_URL: " " }]) {
      const error = (() => {
        try {
          parseMigrateConfig(env);
        } catch (thrown) {
          return thrown;
        }
      })();
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).problems).toEqual(["DATABASE_URL is required"]);
    }
  });

  it("trims a postgres:// URL", () => {
    expect(parseMigrateConfig({ DATABASE_URL: " postgresql://db/x402\n" })).toEqual({
      databaseUrl: "postgresql://db/x402",
    });
  });

  it(`lists at most ${MAX_RPC_URLS} RPC URLs, as each adds 10 s to upstream verify's deadline`, () => {
    const urls = (n: number) =>
      Array.from({ length: n }, (_, i) => `https://rpc-${i}.example`).join(",");
    expect(parseConfig({ ...minimal, RPC_URLS: urls(MAX_RPC_URLS) }).rpcUrls).toHaveLength(
      MAX_RPC_URLS,
    );
    expect(problems({ ...minimal, RPC_URLS: urls(MAX_RPC_URLS + 1) })).toEqual([
      `RPC_URLS must list at most ${MAX_RPC_URLS} URLs`,
    ]);
  });
});

describe("parseSeedConfig (0126)", () => {
  it("takes pubnet", () => {
    expect(
      parseSeedConfig({ DATABASE_URL: "postgres://db/x402", NETWORK: "stellar:pubnet" }),
    ).toEqual({
      databaseUrl: "postgres://db/x402",
      network: "stellar:pubnet",
    });
  });

  it("refuses to run without NETWORK, so no run writes a network nobody named", () => {
    expect(() => parseSeedConfig({ DATABASE_URL: "postgres://db/x402" })).toThrow(/NETWORK/);
  });
});

describe("parseMoveKeyConfig (0099)", () => {
  const fee = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).publicKey();
  const channel = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 8)).publicKey();
  const env = {
    NETWORK: "stellar:testnet",
    RPC_URLS: "https://rpc.example",
    FACILITATOR_ADDRESS: fee,
    OPENBAO_SOCKET: "/run/openbao/testnet.sock",
    OPENBAO_KEY: "stellar-testnet",
    OPENBAO_KEY_VERSION: "1",
    CHANNELS: channel,
  };

  it("reads only what the move needs: no database and no AppRole", () => {
    expect(parseMoveKeyConfig(env)).toEqual({
      network: "stellar:testnet",
      rpcUrls: ["https://rpc.example"],
      facilitatorAddress: fee,
      openBao: { socketPath: "/run/openbao/testnet.sock", key: "stellar-testnet", keyVersion: 1 },
      channels: [channel],
    });
  });

  it("refuses to run without NETWORK, so a move names its network", () => {
    expect(() => parseMoveKeyConfig({ ...env, NETWORK: undefined })).toThrow(/NETWORK/);
  });

  it("checks the channels as the service does", () => {
    expect(() => parseMoveKeyConfig({ ...env, CHANNELS: `${channel},${channel}` })).toThrow(
      /must not repeat a channel/,
    );
  });
});

describe("settings read from files", () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-config-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, value: string) => {
    const path = join(dir, name);
    writeFileSync(path, value);
    return path;
  };
  const withoutDatabaseUrl = { ...minimal, DATABASE_URL: undefined };
  const NAMES = ["DATABASE_URL", "RPC_URLS"] as const;
  const plain = { DATABASE_URL: "postgres://db.internal/x402", RPC_URLS: "https://rpc-0.example" };

  it("reads DATABASE_URL_FILE and RPC_URLS_FILE, trimming the file's newline", () => {
    const config = parseConfig({
      ...withoutDatabaseUrl,
      RPC_URLS: undefined,
      DATABASE_URL_FILE: file("database-url", "postgres://db.internal/x402\n"),
      RPC_URLS_FILE: file("rpc-urls", "https://rpc-0.example, https://rpc-1.example\n"),
    });
    expect(config.databaseUrl).toBe("postgres://db.internal/x402");
    expect(config.rpcUrls).toEqual(["https://rpc-0.example", "https://rpc-1.example"]);
    expect(
      parseMigrateConfig({ DATABASE_URL_FILE: file("migrate-url", "postgres://db/x402\n") }),
    ).toEqual({ databaseUrl: "postgres://db/x402" });
  });

  it("reads RPC_URLS_FILE kept one URL per line, each ending with a comma, in its order", () => {
    // deploy/<network>/rpc-urls.<network> (0117): every image reads it as a comma list.
    const config = parseConfig({
      ...minimal,
      RPC_URLS: undefined,
      RPC_URLS_FILE: file("rpc-urls-lines", "https://rpc-1.example,\nhttps://rpc-0.example,\n"),
    });
    expect(config.rpcUrls).toEqual(["https://rpc-1.example", "https://rpc-0.example"]);
  });

  it("falls back to the plain values when no _FILE is set", () => {
    const config = parseConfig({ ...minimal, ...plain, DATABASE_URL_FILE: " ", RPC_URLS_FILE: "" });
    expect(config.databaseUrl).toBe(plain.DATABASE_URL);
    expect(config.rpcUrls).toEqual([plain.RPC_URLS]);
  });

  it("reads the file beside a blank plain value, as the deploy env examples ship them", () => {
    const config = parseConfig({
      ...minimal,
      DATABASE_URL: " ",
      DATABASE_URL_FILE: file("blank-database-url", `${plain.DATABASE_URL}\n`),
      RPC_URLS: "",
      RPC_URLS_FILE: file("blank-rpc-urls", `${plain.RPC_URLS}\n`),
    });
    expect(config.databaseUrl).toBe(plain.DATABASE_URL);
    expect(config.rpcUrls).toEqual([plain.RPC_URLS]);
  });

  it.each(NAMES)("refuses %s set both ways", (name) => {
    expect(
      problems({ ...minimal, ...plain, [`${name}_FILE`]: file(`both-${name}`, plain[name]) }),
    ).toEqual([`${name} and ${name}_FILE must not both be set`]);
  });

  it.each(NAMES)("refuses an empty %s_FILE rather than read it as unset", (name) => {
    expect(
      problems({ ...minimal, [name]: undefined, [`${name}_FILE`]: file(`empty-${name}`, "\n") }),
    ).toEqual([`${name}_FILE is empty`]);
  });

  it.each(NAMES)("names a %s_FILE it can't read, without echoing its path", (name) => {
    const found = problems({
      ...minimal,
      [name]: undefined,
      [`${name}_FILE`]: join(dir, "missing-secret"),
    });
    expect(found).toEqual([`${name}_FILE can't be read (ENOENT)`]);
    expect(found.join(" ")).not.toContain("missing-secret");
  });

  it("refuses a bad DATABASE_URL_FILE for pnpm migrate too", () => {
    expect(
      problems({ DATABASE_URL_FILE: file("empty-migrate-url", "") }, parseMigrateConfig),
    ).toEqual(["DATABASE_URL_FILE is empty"]);
  });

  it("checks a file's value as the plain one, without echoing it", () => {
    const found = problems({
      ...withoutDatabaseUrl,
      DATABASE_URL_FILE: file("mysql-url", "mysql://u:secret@db/x"),
    });
    expect(found).toEqual(["DATABASE_URL must be a postgres:// URL"]);
    expect(found.join(" ")).not.toContain("secret");
  });
});

describe("the signer (0036)", () => {
  const dir = mkdtempSync(join(tmpdir(), "x402-signer-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, value: string) => {
    const path = join(dir, name);
    writeFileSync(path, value);
    return path;
  };

  it("reads the OpenBao settings, the AppRole's from files", () => {
    const config = parseConfig({
      ...minimal,
      OPENBAO_ROLE_ID_FILE: file("approle-role-id", "role\n"),
      OPENBAO_SECRET_ID_FILE: file("approle-secret-id", "secret-id\n"),
    });
    expect(config.signer).toEqual(SIGNER);
  });

  it.each(["OPENBAO_ROLE_ID", "OPENBAO_SECRET_ID"])("refuses a plain %s", (name) => {
    const refused = [`${name} is read only from ${name}_FILE`];
    expect(problems({ ...minimal, [name]: "plain" })).toEqual(refused);
    expect(problems({ ...minimal, [name]: "plain", [`${name}_FILE`]: undefined })).toEqual(refused);
  });

  const leftover = "FACILITATOR_SECRET is no longer read: the key signs in OpenBao (ADR 0013)";

  it("refuses a leftover FACILITATOR_SECRET, so it can't look like it signs", () => {
    expect(problems({ ...minimal, FACILITATOR_SECRET: "S-leftover" })).toEqual([leftover]);
  });

  it("names a leftover FACILITATOR_SECRET in an old environment with no OpenBao settings", () => {
    const found = problems({
      FACILITATOR_SECRET: "S-leftover",
      CHANNELS: CHANNEL_A,
      CLIENT_IP: "socket",
      DATABASE_URL: "postgres://db.internal/x402",
    });
    expect(found).toContain(leftover);
    expect(found).toContain("FACILITATOR_ADDRESS is required");
    expect(found.join(" ")).not.toContain("S-leftover");
  });

  it.each([
    ["FACILITATOR_ADDRESS", "S-not-an-address", "must be a Stellar account address (G…)"],
    ["OPENBAO_KEY_VERSION", "0", "must be at least 1"],
  ])("checks %s", (name, value, message) => {
    expect(problems({ ...minimal, [name]: value })).toEqual([`${name} ${message}`]);
  });
});
