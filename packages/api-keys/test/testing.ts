import { beforeEach, describe, expect, it } from "vitest";
import {
  assertApiKey,
  assertApiKeyOwner,
  assertChallenge,
  assertPayTo,
  assertSealedKey,
  type AccountPlanRecord,
  type AccountPlanStore,
  type AccountUsageReader,
  type ApiKeyRecord,
  type ApiKeyStore,
  type OwnerKeys,
  type PayToChallenge,
  type PayToChallengeStore,
  type PayToLink,
  type PayToOwnerStore,
  type SealedKeyStore,
} from "../src/index.js";

/**
 * Both stores in memory, on one set of keys, for tests of what uses them. It passes the same
 * contracts as the PostgreSQL adapters.
 */
export class MemoryKeyStore implements ApiKeyStore, SealedKeyStore {
  private readonly keys: ApiKeyRecord[] = [];
  private readonly copies = new Map<string, Buffer>();

  ownerOf(hash: string): Promise<string | undefined> {
    return Promise.resolve(
      this.keys.find((key) => key.hash === hash && key.state === "active")?.owner,
    );
  }

  issue(key: { hash: string; owner: string; sealed?: Buffer; now: number }): Promise<boolean> {
    try {
      assertApiKey(key.hash, key.owner);
      if (key.sealed !== undefined) assertSealedKey(key.sealed);
      if (this.keys.some((held) => held.hash === key.hash))
        throw new Error("the registry holds this hash");
    } catch (error) {
      return Promise.reject(error as Error);
    }
    if (this.active(key.owner)) return Promise.resolve(false);
    this.keys.push({ hash: key.hash, owner: key.owner, state: "active", createdAt: key.now });
    if (key.sealed !== undefined) this.copies.set(key.hash, Buffer.from(key.sealed));
    return Promise.resolve(true);
  }

  revoke(owner: string, now: number): Promise<boolean> {
    // As PostgreSQL's: revoke, then delete the copies of the owner's revoked keys only.
    const active = this.active(owner);
    if (active) {
      active.state = "revoked";
      active.revokedAt = now;
    }
    for (const key of this.keys)
      if (key.owner === owner && key.state === "revoked") this.copies.delete(key.hash);
    return Promise.resolve(active !== undefined);
  }

  list(): Promise<ApiKeyRecord[]> {
    return Promise.resolve(
      this.keys
        .map((key) => ({ ...key }))
        .sort((a, b) => a.createdAt - b.createdAt || a.hash.localeCompare(b.hash)),
    );
  }

  keysOf(owner: string): Promise<OwnerKeys> {
    const keys: OwnerKeys = {};
    for (const key of this.keys.filter((held) => held.owner === owner)) {
      if (key.state === "active") {
        const sealed = this.copies.get(key.hash);
        keys.active = { hash: key.hash, createdAt: key.createdAt, ...(sealed && { sealed }) };
      } else {
        keys.lastRevokedAt = Math.max(keys.lastRevokedAt ?? 0, key.revokedAt ?? 0);
      }
    }
    return Promise.resolve(keys);
  }

  private active(owner: string): ApiKeyRecord | undefined {
    return this.keys.find((key) => key.owner === owner && key.state === "active");
  }
}

/** Account plans in memory, for tests of what reads them. It passes PostgreSQL's contract. */
export class MemoryAccountPlanStore implements AccountPlanStore {
  private readonly rows = new Map<string, AccountPlanRecord>();

  planOf(owner: string): Promise<string | undefined> {
    return Promise.resolve(this.rows.get(owner)?.plan);
  }

  setPlan(row: Parameters<AccountPlanStore["setPlan"]>[0]): Promise<void> {
    try {
      assertApiKeyOwner(row.owner);
    } catch (error) {
      return Promise.reject(error as Error);
    }
    this.rows.set(row.owner, {
      owner: row.owner,
      plan: row.plan,
      setAt: row.now,
      setBy: row.setBy,
      ...(row.note !== undefined && { note: row.note }),
    });
    return Promise.resolve();
  }

  listPlans(): Promise<AccountPlanRecord[]> {
    return Promise.resolve(
      [...this.rows.values()]
        .map((row) => ({ ...row }))
        .sort((a, b) => (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0)),
    );
  }
}

/**
 * Accounts' payments in memory, for tests of what reads them. `pay` stands for a reservation the
 * spend store keeps; it passes the contract PostgreSQL's view does.
 */
export class MemoryAccountUsage implements AccountUsageReader {
  private readonly payments: { owner: string; at: number }[] = [];

  pay(owner: string, at: number): void {
    this.payments.push({ owner, at });
  }

  paymentsSince(owner: string, since: number): Promise<number> {
    return Promise.resolve(
      this.payments.filter((payment) => payment.owner === owner && payment.at >= since).length,
    );
  }
}

/**
 * Behaviour every `ApiKeyStore` must have. `make` must return an empty store. The facilitator
 * runs it against the PostgreSQL adapter on its own schema, which this package doesn't hold.
 */
export function apiKeyStoreContract(make: () => ApiKeyStore | Promise<ApiKeyStore>) {
  describe("ApiKeyStore contract (0105)", () => {
    const HASH_A = "a".repeat(64);
    const HASH_B = "b".repeat(64);
    let store: ApiKeyStore;
    beforeEach(async () => {
      store = await make();
    });

    it("knows an issued key's owner by its hash, and no other hash", async () => {
      expect(await store.issue({ hash: HASH_A, owner: "operator:acme", now: 1_000 })).toBe(true);
      expect(await store.ownerOf(HASH_A)).toBe("operator:acme");
      expect(await store.ownerOf(HASH_B)).toBeUndefined();
    });

    it("gives an owner one active key: a second is refused and stores nothing", async () => {
      expect(await store.issue({ hash: HASH_A, owner: "operator:acme", now: 1_000 })).toBe(true);
      expect(await store.issue({ hash: HASH_B, owner: "operator:acme", now: 2_000 })).toBe(false);
      expect(await store.ownerOf(HASH_A)).toBe("operator:acme");
      expect(await store.ownerOf(HASH_B)).toBeUndefined();
      expect(await store.list()).toHaveLength(1);
      // Another owner is not held up.
      expect(await store.issue({ hash: HASH_B, owner: "operator:other", now: 2_000 })).toBe(true);
    });

    it("gives two concurrent issues for one owner to exactly one", async () => {
      const issued = await Promise.all(
        [HASH_A, HASH_B].map((hash) => store.issue({ hash, owner: "operator:acme", now: 1_000 })),
      );
      expect(issued.filter(Boolean)).toHaveLength(1);
      expect(await store.list()).toHaveLength(1);
    });

    it("revokes an owner's active key at once and keeps its row", async () => {
      await store.issue({ hash: HASH_A, owner: "operator:acme", now: 1_000 });
      expect(await store.revoke("operator:acme", 2_000)).toBe(true);
      expect(await store.ownerOf(HASH_A)).toBeUndefined();
      expect(await store.list()).toEqual([
        {
          hash: HASH_A,
          owner: "operator:acme",
          state: "revoked",
          createdAt: 1_000,
          revokedAt: 2_000,
        },
      ]);
      // Nothing is active any more, so a second revoke changes nothing.
      expect(await store.revoke("operator:acme", 3_000)).toBe(false);
      expect((await store.list())[0]?.revokedAt).toBe(2_000);
      expect(await store.revoke("operator:nobody", 3_000)).toBe(false);
    });

    it("issues a new key after a revoke, and the revoked one stays revoked", async () => {
      await store.issue({ hash: HASH_A, owner: "operator:acme", now: 1_000 });
      await store.revoke("operator:acme", 2_000);
      expect(await store.issue({ hash: HASH_B, owner: "operator:acme", now: 3_000 })).toBe(true);
      expect(await store.ownerOf(HASH_A)).toBeUndefined();
      expect(await store.ownerOf(HASH_B)).toBe("operator:acme");
      // Oldest first.
      expect(await store.list()).toEqual([
        {
          hash: HASH_A,
          owner: "operator:acme",
          state: "revoked",
          createdAt: 1_000,
          revokedAt: 2_000,
        },
        { hash: HASH_B, owner: "operator:acme", state: "active", createdAt: 3_000 },
      ]);
    });

    it("never takes a hash twice, whoever asks and whatever its state", async () => {
      await store.issue({ hash: HASH_A, owner: "operator:acme", now: 1_000 });
      await expect(
        store.issue({ hash: HASH_A, owner: "operator:other", now: 2_000 }),
      ).rejects.toThrow();
      await store.revoke("operator:acme", 2_000);
      await expect(
        store.issue({ hash: HASH_A, owner: "operator:acme", now: 3_000 }),
      ).rejects.toThrow();
      expect(await store.ownerOf(HASH_A)).toBeUndefined();
    });

    it.each([
      ["a hash that is not 64 hex digits", { hash: "x402_plain-key", owner: "operator:acme" }],
      ["an upper-case hash", { hash: "A".repeat(64), owner: "operator:acme" }],
      ["an empty owner", { hash: HASH_A, owner: "" }],
      ["an owner over 128 characters", { hash: HASH_A, owner: `operator:${"a".repeat(120)}` }],
      ["an owner with a space", { hash: HASH_A, owner: "operator:ac me" }],
    ])("refuses %s and stores nothing", async (_name, key) => {
      await expect(store.issue({ ...key, now: 1_000 })).rejects.toThrow(RangeError);
      expect(await store.list()).toEqual([]);
    });
  });
}

/** Behaviour every `AccountPlanStore` must have. `make` must return an empty store. */
export function accountPlanStoreContract(make: () => AccountPlanStore | Promise<AccountPlanStore>) {
  describe("AccountPlanStore contract (0107)", () => {
    const OWNER = "discord:412345678901234567";
    let store: AccountPlanStore;
    beforeEach(async () => {
      store = await make();
    });

    it("has no plan for an owner it never saw, which the caller reads as free", async () => {
      expect(await store.planOf(OWNER)).toBeUndefined();
      expect(await store.listPlans()).toEqual([]);
    });

    it("keeps the last plan set, with who set it, when and why", async () => {
      await store.setPlan({ owner: OWNER, plan: "basic", now: 1, setBy: "operator:a", note: "x" });
      await store.setPlan({ owner: OWNER, plan: "pro", now: 2, setBy: "operator:b", note: "y" });
      expect(await store.planOf(OWNER)).toBe("pro");
      expect(await store.listPlans()).toEqual([
        { owner: OWNER, plan: "pro", setAt: 2, setBy: "operator:b", note: "y" },
      ]);
      // A plan set without a note keeps none of the one before.
      await store.setPlan({ owner: OWNER, plan: "basic", now: 3, setBy: "operator:a" });
      expect(await store.listPlans()).toEqual([
        { owner: OWNER, plan: "basic", setAt: 3, setBy: "operator:a" },
      ]);
    });

    it("keeps one row per owner, listed by owner", async () => {
      await store.setPlan({ owner: "operator:acme", plan: "pro", now: 2_000, setBy: "operator:a" });
      await store.setPlan({ owner: OWNER, plan: "basic", now: 1_000, setBy: "operator:a" });
      expect(await store.planOf("operator:acme")).toBe("pro");
      expect(await store.planOf(OWNER)).toBe("basic");
      expect((await store.listPlans()).map((row) => row.owner)).toEqual([OWNER, "operator:acme"]);
    });

    it.each([
      ["an empty owner", ""],
      ["an owner without a kind", "412345678901234567"],
      ["an owner with a space", "discord:1 2"],
      ["an owner over 128 characters", `discord:${"1".repeat(121)}`],
    ])("refuses %s and stores nothing", async (_name, owner) => {
      await expect(
        store.setPlan({ owner, plan: "basic", now: 1_000, setBy: "operator:a" }),
      ).rejects.toThrow(RangeError);
      expect(await store.listPlans()).toEqual([]);
    });
  });
}

/**
 * Behaviour every `AccountUsageReader` must have. `make` must return a reader on no payments, and
 * `pay`, which counts one payment of `owner` at `at` as the spend store does.
 */
export function accountUsageReaderContract(
  make: () =>
    | { reader: AccountUsageReader; pay: (owner: string, at: number) => Promise<void> }
    | Promise<{ reader: AccountUsageReader; pay: (owner: string, at: number) => Promise<void> }>,
) {
  describe("AccountUsageReader contract (0107)", () => {
    const SINCE = Date.UTC(2026, 10, 1);

    it("counts an owner's payments from the instant it is given, that instant included", async () => {
      const { reader, pay } = await make();
      expect(await reader.paymentsSince("discord:1", SINCE)).toBe(0);
      await pay("discord:1", SINCE - 1);
      await pay("discord:1", SINCE);
      await pay("discord:1", SINCE + 86_400_000);
      await pay("discord:2", SINCE + 1);
      expect(await reader.paymentsSince("discord:1", SINCE)).toBe(2);
      expect(await reader.paymentsSince("discord:2", SINCE)).toBe(1);
      expect(await reader.paymentsSince("discord:3", SINCE)).toBe(0);
    });
  });
}

/**
 * Behaviour every `SealedKeyStore` must have, beside the registry it writes. `make` must return
 * the two on one empty set of keys.
 */
export function sealedKeyStoreContract(
  make: () =>
    | { registry: ApiKeyStore; sealed: SealedKeyStore }
    | Promise<{ registry: ApiKeyStore; sealed: SealedKeyStore }>,
) {
  describe("SealedKeyStore contract (0106)", () => {
    const HASH_A = "a".repeat(64);
    const HASH_B = "b".repeat(64);
    const COPY_A = Buffer.from("sealed copy of a");
    const COPY_B = Buffer.from("sealed copy of b");
    const OWNER = "discord:412345678901234567";
    let registry: ApiKeyStore;
    let store: SealedKeyStore;
    beforeEach(async () => {
      ({ registry, sealed: store } = await make());
    });

    it("has nothing for an owner the registry never saw", async () => {
      expect(await store.keysOf(OWNER)).toEqual({});
    });

    it("issues a key the registry knows, and keeps its copy", async () => {
      expect(await store.issue({ hash: HASH_A, owner: OWNER, sealed: COPY_A, now: 1_000 })).toBe(
        true,
      );
      expect(await registry.ownerOf(HASH_A)).toBe(OWNER);
      expect(await store.keysOf(OWNER)).toEqual({
        active: { hash: HASH_A, createdAt: 1_000, sealed: COPY_A },
      });
      expect(await store.keysOf("discord:1")).toEqual({});
    });

    it("gives an owner one active key: a second is refused, and the first copy stays", async () => {
      await store.issue({ hash: HASH_A, owner: OWNER, sealed: COPY_A, now: 1_000 });
      expect(await store.issue({ hash: HASH_B, owner: OWNER, sealed: COPY_B, now: 2_000 })).toBe(
        false,
      );
      expect(await registry.ownerOf(HASH_B)).toBeUndefined();
      expect((await store.keysOf(OWNER)).active).toEqual({
        hash: HASH_A,
        createdAt: 1_000,
        sealed: COPY_A,
      });
    });

    it("gives two concurrent issues for one owner to exactly one, with that one's copy", async () => {
      const issued = await Promise.all(
        (
          [
            [HASH_A, COPY_A],
            [HASH_B, COPY_B],
          ] as const
        ).map(([hash, sealed]) => store.issue({ hash, owner: OWNER, sealed, now: 1_000 })),
      );
      expect(issued.filter(Boolean)).toHaveLength(1);
      const { active } = await store.keysOf(OWNER);
      expect(active?.sealed).toEqual(issued[0] ? COPY_A : COPY_B);
      expect(active?.hash).toBe(issued[0] ? HASH_A : HASH_B);
      expect(await registry.list()).toHaveLength(1);
    });

    it("revokes the key at once and keeps no copy of it", async () => {
      await store.issue({ hash: HASH_A, owner: OWNER, sealed: COPY_A, now: 1_000 });
      expect(await store.revoke(OWNER, 2_000)).toBe(true);
      expect(await registry.ownerOf(HASH_A)).toBeUndefined();
      expect(await store.keysOf(OWNER)).toEqual({ lastRevokedAt: 2_000 });
      expect(await store.revoke(OWNER, 3_000)).toBe(false);
      expect(await store.revoke("discord:1", 3_000)).toBe(false);
    });

    it("issues a new key after a revoke, and remembers the last revocation", async () => {
      await store.issue({ hash: HASH_A, owner: OWNER, sealed: COPY_A, now: 1_000 });
      await store.revoke(OWNER, 2_000);
      expect(await store.issue({ hash: HASH_B, owner: OWNER, sealed: COPY_B, now: 3_000 })).toBe(
        true,
      );
      expect(await store.keysOf(OWNER)).toEqual({
        active: { hash: HASH_B, createdAt: 3_000, sealed: COPY_B },
        lastRevokedAt: 2_000,
      });
      await store.revoke(OWNER, 4_000);
      expect(await store.keysOf(OWNER)).toEqual({ lastRevokedAt: 4_000 });
    });

    it("shows a key the registry issued without a copy as active, with none", async () => {
      await registry.issue({ hash: HASH_A, owner: OWNER, now: 1_000 });
      expect(await store.keysOf(OWNER)).toEqual({ active: { hash: HASH_A, createdAt: 1_000 } });
      expect(await store.issue({ hash: HASH_B, owner: OWNER, sealed: COPY_B, now: 2_000 })).toBe(
        false,
      );
    });

    it("never shows the copy of a key the registry revoked, and issues over it", async () => {
      await store.issue({ hash: HASH_A, owner: OWNER, sealed: COPY_A, now: 1_000 });
      await registry.revoke(OWNER, 2_000);
      expect(await store.keysOf(OWNER)).toEqual({ lastRevokedAt: 2_000 });
      expect(await store.issue({ hash: HASH_B, owner: OWNER, sealed: COPY_B, now: 3_000 })).toBe(
        true,
      );
      expect((await store.keysOf(OWNER)).active?.sealed).toEqual(COPY_B);
    });

    it("stores neither half when the hash is one the registry holds", async () => {
      await store.issue({ hash: HASH_A, owner: OWNER, sealed: COPY_A, now: 1_000 });
      await expect(
        store.issue({ hash: HASH_A, owner: "discord:1", sealed: COPY_B, now: 2_000 }),
      ).rejects.toThrow();
      expect(await store.keysOf("discord:1")).toEqual({});
      expect((await store.keysOf(OWNER)).active?.sealed).toEqual(COPY_A);
    });

    it.each([
      [
        "a hash that is not 64 hex digits",
        { hash: "x402_plain-key", owner: OWNER, sealed: COPY_A },
      ],
      ["an owner with a space", { hash: HASH_A, owner: "discord:1 2", sealed: COPY_A }],
      ["an empty copy", { hash: HASH_A, owner: OWNER, sealed: Buffer.alloc(0) }],
      ["a copy over 1024 bytes", { hash: HASH_A, owner: OWNER, sealed: Buffer.alloc(1025) }],
    ])("refuses %s and stores nothing", async (_name, key) => {
      await expect(store.issue({ ...key, now: 1_000 })).rejects.toThrow(RangeError);
      expect(await registry.list()).toEqual([]);
      expect(await store.keysOf(key.owner).catch(() => ({}))).toEqual({});
    });
  });
}

/** The payTo links in memory, for tests of what reads them; it passes PostgreSQL's contract. */
export class MemoryPayToOwnerStore implements PayToOwnerStore {
  private readonly links = new Map<string, PayToLink>();

  linkOf(payTo: string): Promise<PayToLink | undefined> {
    const link = this.links.get(payTo);
    return Promise.resolve(link && { ...link });
  }

  link(link: Parameters<PayToOwnerStore["link"]>[0]): ReturnType<PayToOwnerStore["link"]> {
    try {
      assertPayTo(link.payTo);
      assertApiKeyOwner(link.owner);
    } catch (error) {
      return Promise.reject(error as Error);
    }
    const current = this.links.get(link.payTo);
    if (current && current.owner !== link.owner)
      return Promise.resolve({ linked: false, owner: current.owner });
    if (!current)
      this.links.set(link.payTo, {
        payTo: link.payTo,
        owner: link.owner,
        proof: link.proof,
        linkedAt: link.now,
      });
    return Promise.resolve({ linked: true });
  }

  /** Sets the payTo's link, replacing any other owner's: a proof's write, for the challenge fake. */
  put(link: PayToLink): void {
    this.links.set(link.payTo, { ...link });
  }

  unlink(payTo: string): Promise<string | undefined> {
    const owner = this.links.get(payTo)?.owner;
    this.links.delete(payTo);
    return Promise.resolve(owner);
  }

  list(): Promise<PayToLink[]> {
    return Promise.resolve(
      [...this.links.values()]
        .map((link) => ({ ...link }))
        .sort((a, b) => (a.payTo < b.payTo ? -1 : a.payTo > b.payTo ? 1 : 0)),
    );
  }
}

/** Behaviour every `PayToOwnerStore` must have; `make` must return one with no links. */
export function payToOwnerStoreContract(make: () => PayToOwnerStore | Promise<PayToOwnerStore>) {
  describe("PayToOwnerStore contract (ADR 0018)", () => {
    const PAY_TO = `G${"A".repeat(55)}`;
    const OTHER = `C${"B".repeat(55)}`;
    let store: PayToOwnerStore;
    beforeEach(async () => {
      store = await make();
    });

    it("has no owner for a payTo nobody linked", async () => {
      expect(await store.linkOf(PAY_TO)).toBeUndefined();
      expect(await store.list()).toEqual([]);
    });

    it("links a payTo to one owner, and an owner to several payTos", async () => {
      const proof = "operator" as const;
      expect(await store.link({ payTo: PAY_TO, owner: "operator:acme", proof, now: 1 })).toEqual({
        linked: true,
      });
      await store.link({ payTo: OTHER, owner: "operator:acme", proof, now: 2 });
      expect(await store.linkOf(PAY_TO)).toEqual({
        payTo: PAY_TO,
        owner: "operator:acme",
        proof,
        linkedAt: 1,
      });
      expect(await store.list()).toEqual([
        { payTo: OTHER, owner: "operator:acme", proof, linkedAt: 2 },
        { payTo: PAY_TO, owner: "operator:acme", proof, linkedAt: 1 },
      ]);
    });

    it("refuses a payTo another owner holds, and keeps the first link", async () => {
      const proof = "operator" as const;
      await store.link({ payTo: PAY_TO, owner: "operator:acme", proof, now: 1 });
      expect(await store.link({ payTo: PAY_TO, owner: "operator:evil", proof, now: 2 })).toEqual({
        linked: false,
        owner: "operator:acme",
      });
      // The same owner again is no change: the first link's time stays.
      expect(await store.link({ payTo: PAY_TO, owner: "operator:acme", proof, now: 3 })).toEqual({
        linked: true,
      });
      expect(await store.list()).toEqual([
        { payTo: PAY_TO, owner: "operator:acme", proof, linkedAt: 1 },
      ]);
    });

    it("unlinks, naming the owner it had, so another owner may link", async () => {
      const proof = "operator" as const;
      await store.link({ payTo: PAY_TO, owner: "operator:acme", proof, now: 1 });
      expect(await store.unlink(PAY_TO)).toBe("operator:acme");
      expect(await store.unlink(PAY_TO)).toBeUndefined();
      expect(await store.linkOf(PAY_TO)).toBeUndefined();
      await store.link({ payTo: PAY_TO, owner: "operator:other", proof, now: 2 });
      expect((await store.linkOf(PAY_TO))?.owner).toBe("operator:other");
    });

    // Each payTo answers with its own owner: a read or a delete that misses its payTo would let a
    // stranger settle for someone else's account, or drop every link (review of #393, decision 11).
    it("keeps two payTos' owners apart, in its reads and its unlink", async () => {
      const proof = "operator" as const;
      await store.link({ payTo: PAY_TO, owner: "operator:acme", proof, now: 1 });
      await store.link({ payTo: OTHER, owner: "operator:other", proof, now: 2 });
      expect((await store.linkOf(PAY_TO))?.owner).toBe("operator:acme");
      expect((await store.linkOf(OTHER))?.owner).toBe("operator:other");
      expect(await store.unlink(OTHER)).toBe("operator:other");
      expect((await store.linkOf(PAY_TO))?.owner).toBe("operator:acme");
      expect(await store.list()).toEqual([
        { payTo: PAY_TO, owner: "operator:acme", proof, linkedAt: 1 },
      ]);
    });

    it.each([
      ["a lower-case payTo", `g${"a".repeat(55)}`, "operator:acme"],
      ["a muxed payTo", `M${"A".repeat(68)}`, "operator:acme"],
      ["a short payTo", "GABC", "operator:acme"],
      ["an owner without a kind", PAY_TO, "acme"],
    ])("refuses %s and stores nothing", async (_name, payTo, owner) => {
      await expect(store.link({ payTo, owner, proof: "operator", now: 1 })).rejects.toThrow(
        RangeError,
      );
      expect(await store.list()).toEqual([]);
    });
  });
}

/** The challenges in memory, linking into `owners`; it passes the PostgreSQL adapter's contract. */
export class MemoryPayToChallengeStore implements PayToChallengeStore {
  private readonly challenges = new Map<string, PayToChallenge>();

  constructor(private readonly owners: MemoryPayToOwnerStore) {}

  issue(challenge: PayToChallenge, now: number): Promise<void> {
    try {
      assertChallenge(challenge);
    } catch (error) {
      return Promise.reject(error as Error);
    }
    for (const [nonce, held] of this.challenges) {
      if (
        held.expiresAt <= now ||
        (held.owner === challenge.owner && held.payTo === challenge.payTo)
      )
        this.challenges.delete(nonce);
    }
    this.challenges.set(challenge.nonce, { ...challenge });
    return Promise.resolve();
  }

  challengeOf(nonce: string): Promise<PayToChallenge | undefined> {
    const challenge = this.challenges.get(nonce);
    return Promise.resolve(challenge && { ...challenge });
  }

  async prove({
    nonce,
    proof,
    now,
  }: Parameters<PayToChallengeStore["prove"]>[0]): ReturnType<PayToChallengeStore["prove"]> {
    const challenge = this.challenges.get(nonce);
    if (!challenge || challenge.expiresAt <= now) return { proved: false, reason: "gone" };
    this.challenges.delete(nonce);
    const current = (await this.owners.linkOf(challenge.payTo))?.owner;
    // A link that appeared or moved since the challenge was issued stays; one that went is
    // written afresh, replacing nobody.
    if (current !== undefined && current !== challenge.seenOwner)
      return { proved: false, reason: "owner_changed" };
    this.owners.put({ payTo: challenge.payTo, owner: challenge.owner, proof, linkedAt: now });
    return { proved: true, previous: current };
  }
}

/**
 * Behaviour every `PayToChallengeStore` must have, with the `PayToOwnerStore` its proofs link
 * into; `make` must return both empty.
 */
export function payToChallengeStoreContract(
  make: () =>
    | { challenges: PayToChallengeStore; owners: PayToOwnerStore }
    | Promise<{ challenges: PayToChallengeStore; owners: PayToOwnerStore }>,
) {
  describe("PayToChallengeStore contract (task 0015 slice 5)", () => {
    const PAY_TO = `G${"A".repeat(55)}`;
    const OTHER = `G${"B".repeat(55)}`;
    const CONTRACT_PAY_TO = `C${"C".repeat(55)}`;
    const nonce = (n: number) => n.toString(16).padStart(64, "0");
    const challenge = (over: Partial<PayToChallenge> = {}): PayToChallenge => ({
      nonce: nonce(1),
      owner: "discord:111",
      payTo: PAY_TO,
      text: "link this payTo",
      expiresAt: 1_000,
      seenOwner: undefined,
      ...over,
    });
    let challenges: PayToChallengeStore;
    let owners: PayToOwnerStore;
    beforeEach(async () => {
      ({ challenges, owners } = await make());
    });

    it("stores a challenge and reads it back by its nonce", async () => {
      await challenges.issue(challenge(), 0);
      expect(await challenges.challengeOf(nonce(1))).toEqual(challenge());
      expect(await challenges.challengeOf(nonce(2))).toBeUndefined();
    });

    it("keeps one open challenge per owner and payTo, the newest", async () => {
      await challenges.issue(challenge(), 0);
      await challenges.issue(challenge({ nonce: nonce(2), text: "again" }), 1);
      expect(await challenges.challengeOf(nonce(1))).toBeUndefined();
      expect((await challenges.challengeOf(nonce(2)))?.text).toBe("again");
      // Another owner, or another payTo, keeps its own.
      await challenges.issue(challenge({ nonce: nonce(3), owner: "discord:222" }), 2);
      await challenges.issue(challenge({ nonce: nonce(4), payTo: OTHER }), 3);
      expect(await challenges.challengeOf(nonce(2))).toBeDefined();
      expect(await challenges.challengeOf(nonce(3))).toBeDefined();
      expect(await challenges.challengeOf(nonce(4))).toBeDefined();
    });

    it("deletes the expired challenges when it issues one", async () => {
      await challenges.issue(challenge({ expiresAt: 100 }), 0);
      await challenges.issue(challenge({ nonce: nonce(2), payTo: OTHER, expiresAt: 500 }), 100);
      expect(await challenges.challengeOf(nonce(1))).toBeUndefined();
      expect(await challenges.challengeOf(nonce(2))).toBeDefined();
    });

    it("links the payTo to the challenge's owner, once", async () => {
      await challenges.issue(challenge(), 0);
      expect(await challenges.prove({ nonce: nonce(1), proof: "sep53", now: 10 })).toEqual({
        proved: true,
        previous: undefined,
      });
      expect(await owners.linkOf(PAY_TO)).toEqual({
        payTo: PAY_TO,
        owner: "discord:111",
        proof: "sep53",
        linkedAt: 10,
      });
      // The challenge is used up: the same proof again links nothing.
      expect(await challenges.challengeOf(nonce(1))).toBeUndefined();
      expect(await challenges.prove({ nonce: nonce(1), proof: "sep53", now: 11 })).toEqual({
        proved: false,
        reason: "gone",
      });
    });

    it("links a contract payTo by the link verifier's proof", async () => {
      await challenges.issue(challenge({ payTo: CONTRACT_PAY_TO }), 0);
      expect(await challenges.prove({ nonce: nonce(1), proof: "c_verifier", now: 10 })).toEqual({
        proved: true,
        previous: undefined,
      });
      expect(await owners.linkOf(CONTRACT_PAY_TO)).toEqual({
        payTo: CONTRACT_PAY_TO,
        owner: "discord:111",
        proof: "c_verifier",
        linkedAt: 10,
      });
    });

    it("moves a link from the owner the challenge saw, naming it", async () => {
      await owners.link({ payTo: PAY_TO, owner: "operator:acme", proof: "operator", now: 1 });
      await challenges.issue(challenge({ seenOwner: "operator:acme" }), 2);
      expect(await challenges.prove({ nonce: nonce(1), proof: "sep53", now: 3 })).toEqual({
        proved: true,
        previous: "operator:acme",
      });
      expect((await owners.linkOf(PAY_TO))?.owner).toBe("discord:111");
    });

    it("refuses a challenge that expired, and links nothing", async () => {
      await challenges.issue(challenge({ expiresAt: 100 }), 0);
      expect(await challenges.prove({ nonce: nonce(1), proof: "sep53", now: 100 })).toEqual({
        proved: false,
        reason: "gone",
      });
      expect(await owners.linkOf(PAY_TO)).toBeUndefined();
    });

    it("refuses a replaced challenge, and links nothing", async () => {
      await challenges.issue(challenge(), 0);
      await challenges.issue(challenge({ nonce: nonce(2) }), 1);
      expect(await challenges.prove({ nonce: nonce(1), proof: "sep53", now: 2 })).toEqual({
        proved: false,
        reason: "gone",
      });
      expect(await owners.linkOf(PAY_TO)).toBeUndefined();
    });

    // The signed text said whom the link replaces (slice 5 decision 8): a link that appeared or
    // moved since must not move without that warning (review of slice 5 PR 1, D1).
    it("refuses when a link appeared since the challenge saw none, and keeps it", async () => {
      await challenges.issue(challenge(), 0);
      await owners.link({ payTo: PAY_TO, owner: "operator:acme", proof: "operator", now: 1 });
      expect(await challenges.prove({ nonce: nonce(1), proof: "sep53", now: 2 })).toEqual({
        proved: false,
        reason: "owner_changed",
      });
      expect((await owners.linkOf(PAY_TO))?.owner).toBe("operator:acme");
      // The challenge is used up: the seller asks again and sees the warning.
      expect(await challenges.challengeOf(nonce(1))).toBeUndefined();
    });

    it("refuses when the link moved to another owner since the challenge", async () => {
      await owners.link({ payTo: PAY_TO, owner: "operator:acme", proof: "operator", now: 1 });
      await challenges.issue(challenge({ seenOwner: "operator:acme" }), 2);
      await owners.unlink(PAY_TO);
      await owners.link({ payTo: PAY_TO, owner: "operator:other", proof: "operator", now: 3 });
      expect(await challenges.prove({ nonce: nonce(1), proof: "sep53", now: 4 })).toEqual({
        proved: false,
        reason: "owner_changed",
      });
      expect((await owners.linkOf(PAY_TO))?.owner).toBe("operator:other");
    });

    it("links a payTo whose seen owner unlinked since, replacing nobody", async () => {
      await owners.link({ payTo: PAY_TO, owner: "operator:acme", proof: "operator", now: 1 });
      await challenges.issue(challenge({ seenOwner: "operator:acme" }), 2);
      await owners.unlink(PAY_TO);
      expect(await challenges.prove({ nonce: nonce(1), proof: "sep53", now: 3 })).toEqual({
        proved: true,
        previous: undefined,
      });
      expect((await owners.linkOf(PAY_TO))?.owner).toBe("discord:111");
    });

    it("relinks a payTo its own owner holds, replacing nobody else", async () => {
      await owners.link({ payTo: PAY_TO, owner: "discord:111", proof: "operator", now: 1 });
      await challenges.issue(challenge({ seenOwner: "discord:111" }), 2);
      expect(await challenges.prove({ nonce: nonce(1), proof: "sep53", now: 3 })).toEqual({
        proved: true,
        previous: "discord:111",
      });
      expect(await owners.linkOf(PAY_TO)).toMatchObject({ owner: "discord:111", proof: "sep53" });
    });

    it.each([
      ["a nonce that isn't 64 hex digits", { nonce: "abc" }],
      ["an owner without a kind", { owner: "acme" }],
      ["a lower-case payTo", { payTo: `g${"a".repeat(55)}` }],
      ["an empty text", { text: "" }],
      ["a text over the limit", { text: "x".repeat(1025) }],
      ["a seen owner without a kind", { seenOwner: "acme" }],
    ])("refuses %s and stores nothing", async (_name, over) => {
      await expect(challenges.issue(challenge(over), 0)).rejects.toThrow(RangeError);
      expect(await challenges.challengeOf(challenge(over).nonce)).toBeUndefined();
    });
  });
}
