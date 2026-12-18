import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { beforeEach, describe, expect, it } from "vitest";
import { MIGRATIONS, migrate } from "../src/adapters/postgres-schema.js";
import { ConfigError } from "../src/config.js";
import { PostgresAccountPlanStore, apiKeyHash } from "@stellar-x402/api-keys";
import { KeysError, keysMain } from "../src/main.js";
import { testDatabase } from "./database.js";

const db = testDatabase();
beforeEach(db.empty);

/** Runs the script on the test database and resolves what it printed, line by line. */
async function keys(...argv: string[]): Promise<string[]> {
  return keysAs(undefined, ...argv);
}

/** {@link keys}, run by the login `user` (`$USER`). */
async function keysAs(user: string | undefined, ...argv: string[]): Promise<string[]> {
  const lines: string[] = [];
  const env = { DATABASE_URL: db.urlFor(db.schema), ...(user !== undefined && { USER: user }) };
  await keysMain(argv, env, (line) => lines.push(line));
  return lines;
}

/** The key `issue` printed. */
const keyOf = (lines: string[]): string => {
  const key = lines.find((line) => line.startsWith("key: "))?.slice("key: ".length);
  if (!key) throw new Error(`no key in: ${lines.join(" | ")}`);
  return key;
};

/** Every row of the registry, each as one JSON text: what a dump of the table would show. */
const rows = async (): Promise<string[]> =>
  (
    await db.pool.query<{ row: string }>(
      "SELECT row_to_json(api_keys)::text AS row FROM api_keys ORDER BY created_at, key_hash",
    )
  ).rows.map(({ row }) => row);

/** An instant as the script prints it (`toISOString`), as regular expression text. */
const ISO = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z";

describe("the operator's API key script (0105)", () => {
  it("issues an operator a key, prints it once, and stores only its hash", async () => {
    const printed = await keys("issue", "acme-weather");
    const key = keyOf(printed);
    expect(key).toMatch(/^x402_[A-Za-z0-9_-]{43}$/);
    expect(printed).toContain("owner: operator:acme-weather");
    // Once: no other line repeats it.
    expect(printed.filter((line) => line.includes(key))).toHaveLength(1);

    const stored = await rows();
    expect(stored).toHaveLength(1);
    expect(JSON.parse(stored[0]!)).toEqual({
      key_hash: apiKeyHash(key),
      owner: "operator:acme-weather",
      state: "active",
      created_at: expect.any(Number),
      revoked_at: null,
    });
    // Neither the key nor the part of it after the prefix is anywhere in the row.
    expect(stored[0]).not.toContain(key);
    expect(stored[0]).not.toContain(key.slice("x402_".length));
    expect(await db.stores().apiKeys.ownerOf(apiKeyHash(key))).toBe("operator:acme-weather");
  });

  it("gives every issue a new key", async () => {
    const first = keyOf(await keys("issue", "a"));
    const second = keyOf(await keys("issue", "b"));
    expect(second).not.toBe(first);
  });

  it("refuses a second key for an owner that has an active one, and stores nothing", async () => {
    await keys("issue", "acme");
    const before = await rows();
    await expect(keys("issue", "acme")).rejects.toThrow(
      new KeysError("operator:acme has an active key: revoke it first"),
    );
    expect(await rows()).toEqual(before);
  });

  it("revokes an owner's key, after which the owner can be issued a new one", async () => {
    const first = keyOf(await keys("issue", "acme"));
    expect(await keys("revoke", "acme")).toEqual(["revoked: operator:acme"]);
    const { apiKeys } = db.stores();
    expect(await apiKeys.ownerOf(apiKeyHash(first))).toBeUndefined();
    await expect(keys("revoke", "acme")).rejects.toThrow(
      new KeysError("operator:acme has no active key"),
    );

    const second = keyOf(await keys("issue", "acme"));
    expect(await apiKeys.ownerOf(apiKeyHash(second))).toBe("operator:acme");
    expect(await apiKeys.ownerOf(apiKeyHash(first))).toBeUndefined();
    expect((await apiKeys.list()).map((key) => key.state)).toEqual(["revoked", "active"]);
  });

  it("revokes a key the portal issued, named by its whole owner", async () => {
    const { apiKeys } = db.stores();
    await apiKeys.issue({ hash: "a".repeat(64), owner: "discord:412345678901234567", now: 1 });
    expect(await keys("revoke", "discord:412345678901234567")).toEqual([
      "revoked: discord:412345678901234567",
    ]);
    expect(await apiKeys.ownerOf("a".repeat(64))).toBeUndefined();
  });

  it("lists every key with its owner, state and times, oldest first, and no key", async () => {
    expect(await keys("list")).toEqual(["no keys"]);
    const first = keyOf(await keys("issue", "acme"));
    await keys("revoke", "acme");
    const second = keyOf(await keys("issue", "acme"));
    const listed = await keys("list");
    expect(listed).toHaveLength(2);
    expect(listed[0]).toMatch(
      new RegExp(
        `^operator:acme\\trevoked\\tissued ${ISO}\\trevoked ${ISO}\\tsha256 [0-9a-f]{12}$`,
      ),
    );
    expect(listed[1]).toMatch(
      new RegExp(`^operator:acme\\tactive\\tissued ${ISO}\\t-\\tsha256 [0-9a-f]{12}$`),
    );
    // The start of each hash tells two keys of one owner apart.
    expect(listed[0]).toContain(apiKeyHash(first).slice(0, 12));
    expect(listed[1]).toContain(apiKeyHash(second).slice(0, 12));
    for (const key of [first, second]) expect(listed.join("\n")).not.toContain(key);
  });

  it.each([
    [["issue"], "no name"],
    [["issue", ""], "an empty name"],
    [["issue", "Acme"], "an upper-case name"],
    [["issue", "acme weather"], "a name with a space"],
    [["issue", "-acme"], "a name that starts with a hyphen"],
    [["issue", "a".repeat(120)], "a name too long for an owner"],
    [["issue", "discord:412345678901234567"], "a portal owner: only the portal issues those"],
    [["issue", "operator:acme"], "a name that already carries the prefix"],
    [["issue", "acme", "extra"], "an argument too many"],
    [["revoke"], "no owner"],
    [["revoke", "Acme"], "an owner that can't be in the registry"],
    [["revoke", "acme", "extra"], "an argument too many"],
    [["list", "extra"], "an argument too many"],
    [["plan"], "no owner"],
    [["plan", "discord:1"], "no plan"],
    [["plan", "discord:1", "gold"], "a plan the config doesn't name"],
    [["plan", "Discord:1", "basic"], "an owner that can't be in the registry"],
    [["plan", "acme", "basic"], "a bare name: a plan takes the whole owner"],
    [["plans", "extra"], "an argument too many"],
    [["rotate", "acme"], "a command it doesn't have"],
    [[], "no command"],
  ])("refuses %j (%s) with its usage, before it connects", async (argv) => {
    // No `DATABASE_URL`: a usage error must not need one.
    const error = await keysMain(argv, {}, () => {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(KeysError);
    expect((error as KeysError).message).toMatch(/^usage:/);
    expect(await rows()).toEqual([]);
  });

  it("names the missing setting when DATABASE_URL isn't set", async () => {
    const error = await keysMain(["list"], {}, () => {}).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).problems.join(" ")).toContain("DATABASE_URL");
  });

  it("refuses to run on a schema without the registry, naming the migrations it lacks", async () => {
    const fresh = `${db.schema}_keys_behind`;
    await db.pool.query(`CREATE SCHEMA ${fresh}`);
    const pool = db.poolFor(fresh, 1);
    try {
      const before = MIGRATIONS.findIndex((migration) => migration.name === "0013_api_keys");
      await migrate(pool, 0, MIGRATIONS.slice(0, before));
      const lacks = MIGRATIONS.slice(before).map((migration) => migration.name);
      await expect(
        keysMain(["issue", "acme"], { DATABASE_URL: db.urlFor(fresh) }, () => {}),
      ).rejects.toThrow(new KeysError(`the schema lacks migrations: ${lacks.join(", ")}`));
    } finally {
      await pool.end();
      await db.pool.query(`DROP SCHEMA IF EXISTS ${fresh} CASCADE`);
    }
  });
});

describe("the operator's plan commands (0107)", () => {
  const plans = () => new PostgresAccountPlanStore(db.pool).listPlans();

  it("sets an account's plan, with who set it, when and why, and prints the row", async () => {
    // The portal issues a Discord account's key; the warning below is for an owner without one.
    await db.stores().apiKeys.issue({ hash: "a".repeat(64), owner: "discord:1", now: 1 });
    const printed = await keysAs("akot", "plan", "discord:1", "basic", "asked", "on", "Discord");
    expect(printed).toEqual([
      expect.stringMatching(
        new RegExp(`^discord:1\\tbasic\\tset ${ISO}\\tby operator:akot\\tasked on Discord$`),
      ),
    ]);
    expect(await plans()).toEqual([
      {
        owner: "discord:1",
        plan: "basic",
        setAt: expect.any(Number),
        setBy: "operator:akot",
        note: "asked on Discord",
      },
    ]);
    // A plan set again replaces the row, note included.
    expect(await keysAs("akot", "plan", "discord:1", "pro")).toEqual([
      expect.stringMatching(new RegExp(`^discord:1\\tpro\\tset ${ISO}\\tby operator:akot\\t-$`)),
    ]);
    expect(await plans()).toEqual([
      { owner: "discord:1", plan: "pro", setAt: expect.any(Number), setBy: "operator:akot" },
    ]);
  });

  it("warns after the row when the owner never had a key, and sets the plan all the same", async () => {
    // A typo in the id: nobody holds this account, so the seller meant stays on free.
    expect(await keysAs("akot", "plan", "discord:2", "pro")).toEqual([
      expect.stringMatching(new RegExp(`^discord:2\\tpro\\tset ${ISO}\\tby operator:akot\\t-$`)),
      "warning: no API key was ever issued to discord:2; the plan is set anyway. " +
        "keys list shows every owner that had one.",
    ]);
    expect(await plans()).toMatchObject([{ owner: "discord:2", plan: "pro" }]);
  });

  it("sets nothing when the keys can't be read: they are read before the plan is set", async () => {
    await db.pool.query("ALTER TABLE api_keys RENAME TO api_keys_away");
    try {
      await expect(keysAs("akot", "plan", "discord:2", "pro")).rejects.toThrow(/api_keys/);
      expect(await plans()).toEqual([]);
    } finally {
      await db.pool.query("ALTER TABLE api_keys_away RENAME TO api_keys");
    }
  });

  it("doesn't warn for an owner whose only key is revoked: it had one", async () => {
    await keys("issue", "acme");
    await keys("revoke", "acme");
    expect(await keysAs("akot", "plan", "operator:acme", "basic")).toEqual([
      expect.stringMatching(/^operator:acme\tbasic\t/),
    ]);
  });

  it.each([
    ["no login", undefined],
    ["an empty login", ""],
    ["a login no owner could carry", "Adam Kot"],
  ])(
    "records the setter as operator:unknown for %s, and still sets the plan",
    async (_why, user) => {
      await keysAs(user, "plan", "operator:acme", "pro");
      expect(await plans()).toMatchObject([
        { owner: "operator:acme", plan: "pro", setBy: "operator:unknown" },
      ]);
    },
  );

  it("refuses a plan the config doesn't name with its usage, and stores nothing", async () => {
    const error = await keys("plan", "discord:1", "gold").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(KeysError);
    expect((error as KeysError).message).toMatch(/^usage:/);
    expect((error as KeysError).message).toContain("free, basic, pro");
    expect(await plans()).toEqual([]);
  });

  it("lists every account's plan by owner", async () => {
    expect(await keys("plans")).toEqual(["no plans"]);
    await keysAs("akot", "plan", "operator:acme", "pro", "partner");
    await keysAs("akot", "plan", "discord:1", "basic");
    expect(await keys("plans")).toEqual([
      expect.stringMatching(new RegExp(`^discord:1\\tbasic\\tset ${ISO}\\tby operator:akot\\t-$`)),
      expect.stringMatching(
        new RegExp(`^operator:acme\\tpro\\tset ${ISO}\\tby operator:akot\\tpartner$`),
      ),
    ]);
  });
});

describe("the operator's payTo link commands (0015 slice 4, ADR 0018)", () => {
  const PAY_TO = Keypair.random().publicKey();
  const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7));

  /** {@link keys} with `NETWORK` set, which `link` and `unlink` need. */
  async function keysOn(network: string, ...argv: string[]): Promise<string[]> {
    const lines: string[] = [];
    const env = { DATABASE_URL: db.urlFor(db.schema), NETWORK: network };
    await keysMain(argv, env, (line) => lines.push(line));
    return lines;
  }
  const onTestnet = (...argv: string[]) => keysOn("stellar:testnet", ...argv);

  it("links a payTo to an owner with an active key, and lists it", async () => {
    await keys("issue", "acme");
    expect(await onTestnet("link", "acme", PAY_TO)).toEqual([`linked: ${PAY_TO} to operator:acme`]);
    expect((await db.stores().payToOwners.linkOf(PAY_TO))?.owner).toBe("operator:acme");
    // A contract payTo and a whole owner name work too.
    expect(await onTestnet("link", "operator:acme", CONTRACT)).toEqual([
      `linked: ${CONTRACT} to operator:acme`,
    ]);
    const listed = await keys("links");
    expect(listed).toHaveLength(2);
    expect(listed.find((line) => line.startsWith(PAY_TO))).toMatch(
      new RegExp(`^${PAY_TO}\\toperator:acme\\tproof operator\\tlinked ${ISO}$`),
    );
  });

  it("refuses an owner without an active key, a typo's link nobody could use", async () => {
    await expect(onTestnet("link", "acme", PAY_TO)).rejects.toThrow(
      new KeysError("operator:acme has no active key: issue one first"),
    );
    await keys("issue", "acme");
    await keys("revoke", "acme");
    await expect(onTestnet("link", "acme", PAY_TO)).rejects.toThrow(KeysError);
    expect(await keys("links")).toEqual(["no links"]);
  });

  it("refuses a payTo another owner holds until it is unlinked", async () => {
    await keys("issue", "acme");
    await keys("issue", "evil");
    await onTestnet("link", "acme", PAY_TO);
    await expect(onTestnet("link", "evil", PAY_TO)).rejects.toThrow(
      new KeysError(`${PAY_TO} is linked to operator:acme: unlink it first`),
    );
    expect(await onTestnet("unlink", PAY_TO)).toEqual([`unlinked: ${PAY_TO} from operator:acme`]);
    await expect(onTestnet("unlink", PAY_TO)).rejects.toThrow(
      new KeysError(`${PAY_TO} has no link`),
    );
    await onTestnet("link", "evil", PAY_TO);
    expect((await db.stores().payToOwners.linkOf(PAY_TO))?.owner).toBe("operator:evil");
  });

  it("refuses link and unlink on pubnet, where a seller proves its payTo", async () => {
    await keys("issue", "acme");
    await expect(keysOn("stellar:pubnet", "link", "acme", PAY_TO)).rejects.toThrow(
      new KeysError("link is for testnet only: on stellar:pubnet a seller proves its payTo"),
    );
    await expect(keysOn("stellar:pubnet", "unlink", PAY_TO)).rejects.toThrow(KeysError);
    expect(await keys("links")).toEqual(["no links"]);
  });

  it("refuses link without NETWORK, naming the setting", async () => {
    await keys("issue", "acme");
    await expect(keys("link", "acme", PAY_TO)).rejects.toThrow(ConfigError);
  });

  it.each([
    [
      "a payTo with a bad checksum",
      ["link", "acme", `${PAY_TO.slice(0, -1)}${PAY_TO.endsWith("A") ? "B" : "A"}`],
    ],
    ["a muxed payTo", ["link", "acme", StrKey.encodeMed25519PublicKey(Buffer.alloc(40, 1))]],
    ["a missing payTo", ["link", "acme"]],
    ["an extra word", ["link", "acme", PAY_TO, "x"]],
    ["an unlink without a payTo", ["unlink"]],
  ])("refuses %s with its usage", async (_name, argv) => {
    await expect(onTestnet(...argv)).rejects.toThrow(/^usage: keys issue/);
  });
});
