import { apiKeyHash, newApiKey } from "@stellar-x402/api-keys";
import { RpcUnavailableError } from "@stellar-x402/signer-pool";
import { Address, Keypair, StrKey, xdr } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import type { LinkDeps } from "../src/http/links.js";
import { AUTH_ENTRY_LEDGERS, proveInvocation, type CProofOutcome } from "../src/links/c-proof.js";
import { supportedResponse } from "../src/http/supported.js";
import { jsonLogger } from "../src/logger.js";
import { memoryMetrics } from "../src/metrics.js";
import { start, type Started } from "../src/start.js";
import { testDatabase } from "./database.js";
import { signerEnv } from "./fake-openbao.js";
import { accountEntry } from "./link-fixtures.js";
import { noSearchModel } from "./vectors.js";

const db = testDatabase();
beforeEach(db.empty);

let app: Started | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

type Network = "stellar:pubnet" | "stellar:testnet";

/**
 * A facilitator serving the link routes on `network`, on the test database, with a clock the test
 * moves and an account reader it sets. The verifier and settler are never reached.
 */
async function serve(
  network: Network,
  env: Record<string, string> = {},
  opts: { contracts?: NonNullable<LinkDeps["contracts"]> } = {},
) {
  const config = {
    ...parseConfig({
      ...signerEnv(Keypair.random().publicKey()),
      DATABASE_URL: db.urlFor(db.schema),
      CLIENT_IP: "socket",
      RPC_URLS: "http://127.0.0.1:9",
      SEARCH_MODEL_URL: "http://127.0.0.1:9",
      CHANNELS: Keypair.random().publicKey(),
      PORT: "0",
      LISTEN_HOST: "127.0.0.1",
      RATE_LIMIT_WINDOW_MS: "3600000",
      ...env,
    }),
    network,
  };
  const stores = db.stores();
  let clock = Date.UTC(2026, 11, 18, 10, 0, 0);
  const entries = new Map<string, xdr.AccountEntry>();
  const account = vi.fn(async (address: string) => entries.get(address));
  const lines: string[] = [];
  app = await start({
    config,
    embedder: noSearchModel,
    logger: jsonLogger("debug", (line) => lines.push(line)),
    metrics: memoryMetrics(),
    stores,
    verify: vi.fn(),
    settle: vi.fn(),
    extensionResponses: () => undefined,
    supported: supportedResponse(config.network, Keypair.random().publicKey()),
    links: { account, now: () => clock, ...(opts.contracts && { contracts: opts.contracts }) },
  });
  const url = `http://127.0.0.1:${app.port}`;
  const post = async (path: string, body: unknown, key?: string) => {
    const response = await fetch(`${url}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(key !== undefined && { authorization: `Bearer ${key}` }),
      },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const issue = async (owner: string): Promise<string> => {
    const key = newApiKey();
    expect(await stores.apiKeys.issue({ hash: apiKeyHash(key), owner, now: clock })).toBe(true);
    return key;
  };
  /** A G payTo whose account exists with its master key at `master`, medium at `medium`. */
  const payTo = (master = 1, medium = 0) => {
    const keypair = Keypair.random();
    entries.set(keypair.publicKey(), accountEntry(keypair.publicKey(), master, medium));
    return keypair;
  };
  /** Asks for a challenge, signs it with `signer`, and sends the proof. */
  const link = async (key: string, seller: Keypair, signer: Keypair = seller) => {
    const challenge = await post("/links/challenge", { network, payTo: seller.publicKey() }, key);
    expect(challenge.status).toBe(200);
    const text = challenge.body.challenge as string;
    return post(
      "/links/proof",
      {
        network,
        payTo: seller.publicKey(),
        nonce: challenge.body.nonce,
        signature: Buffer.from(signer.signMessage(text)).toString("base64"),
      },
      key,
    );
  };
  const events = (event: string) =>
    lines.map((line) => JSON.parse(line)).filter((entry) => entry.event === event);
  return {
    post,
    issue,
    payTo,
    link,
    events,
    lines,
    stores,
    account,
    entries,
    network,
    tick: (ms: number) => (clock += ms),
  };
}

describe.each<Network>(["stellar:pubnet", "stellar:testnet"])(
  "linking a payTo by its SEP-53 proof on %s (task 0015 slice 5)",
  (network) => {
    it("issues a challenge naming everything it binds, then links the payTo to the key's owner", async () => {
      const t = await serve(network);
      const key = await t.issue("discord:111");
      const seller = t.payTo();

      const challenge = await t.post(
        "/links/challenge",
        { network, payTo: seller.publicKey() },
        key,
      );
      expect(challenge.status).toBe(200);
      expect(challenge.body.expiresAt).toBe("2026-12-18T10:05:00.000Z");
      const text = challenge.body.challenge as string;
      expect(text).toContain(`Network: ${network}`);
      expect(text).toContain(`payTo: ${seller.publicKey()}`);
      expect(text).toContain("Owner: discord:111");
      expect(text).toContain(`Nonce: ${challenge.body.nonce as string}`);
      expect(text).not.toContain("replaces");

      const proof = await t.post(
        "/links/proof",
        {
          network,
          payTo: seller.publicKey(),
          nonce: challenge.body.nonce,
          signature: Buffer.from(seller.signMessage(text)).toString("base64"),
        },
        key,
      );
      expect(proof).toEqual({
        status: 200,
        body: { linked: true, payTo: seller.publicKey(), owner: "discord:111", moved: false },
      });
      expect(await t.stores.payToOwners.linkOf(seller.publicKey())).toMatchObject({
        owner: "discord:111",
        proof: "sep53",
      });
    });

    it("needs an API key on both routes, whatever the network (decision 7)", async () => {
      const t = await serve(network);
      const seller = t.payTo();
      for (const path of ["/links/challenge", "/links/proof"]) {
        const missing = await t.post(path, { network, payTo: seller.publicKey() });
        expect([missing.status, missing.body]).toEqual([401, { error: "missing_api_key" }]);
        const unknown = await t.post(path, { network, payTo: seller.publicKey() }, newApiKey());
        expect([unknown.status, unknown.body]).toEqual([401, { error: "invalid_api_key" }]);
      }
      expect(await t.stores.payToOwners.list()).toEqual([]);
    });
  },
);

describe("what a link proof refuses (stellar:pubnet)", () => {
  const network = "stellar:pubnet";

  it("refuses the same proof twice: the challenge is used up (decision 3)", async () => {
    const t = await serve(network);
    const key = await t.issue("discord:111");
    const seller = t.payTo();
    const challenge = await t.post("/links/challenge", { network, payTo: seller.publicKey() }, key);
    const proof = {
      network,
      payTo: seller.publicKey(),
      nonce: challenge.body.nonce,
      signature: Buffer.from(seller.signMessage(challenge.body.challenge as string)).toString(
        "base64",
      ),
    };
    expect((await t.post("/links/proof", proof, key)).status).toBe(200);
    expect(await t.post("/links/proof", proof, key)).toEqual({
      status: 400,
      body: { error: "link_challenge_unknown" },
    });
  });

  it("keeps only the newest challenge of an owner for a payTo (decision 6)", async () => {
    const t = await serve(network);
    const key = await t.issue("discord:111");
    const seller = t.payTo();
    const first = await t.post("/links/challenge", { network, payTo: seller.publicKey() }, key);
    await t.post("/links/challenge", { network, payTo: seller.publicKey() }, key);
    const proof = await t.post(
      "/links/proof",
      {
        network,
        payTo: seller.publicKey(),
        nonce: first.body.nonce,
        signature: Buffer.from(seller.signMessage(first.body.challenge as string)).toString(
          "base64",
        ),
      },
      key,
    );
    expect(proof).toEqual({ status: 400, body: { error: "link_challenge_unknown" } });
  });

  it("refuses a proof after the challenge's 5 minutes, and links nothing", async () => {
    const t = await serve(network);
    const key = await t.issue("discord:111");
    const seller = t.payTo();
    const challenge = await t.post("/links/challenge", { network, payTo: seller.publicKey() }, key);
    t.tick(5 * 60_000);
    const proof = await t.post(
      "/links/proof",
      {
        network,
        payTo: seller.publicKey(),
        nonce: challenge.body.nonce,
        signature: Buffer.from(seller.signMessage(challenge.body.challenge as string)).toString(
          "base64",
        ),
      },
      key,
    );
    expect(proof).toEqual({ status: 400, body: { error: "link_challenge_expired" } });
    expect(await t.stores.payToOwners.linkOf(seller.publicKey())).toBeUndefined();
  });

  it("refuses another owner's challenge with 403: a captured proof can't link for its sender", async () => {
    const t = await serve(network);
    const seller = t.payTo();
    const victim = await t.issue("discord:111");
    const thief = await t.issue("discord:999");
    const challenge = await t.post(
      "/links/challenge",
      { network, payTo: seller.publicKey() },
      victim,
    );
    const proof = await t.post(
      "/links/proof",
      {
        network,
        payTo: seller.publicKey(),
        nonce: challenge.body.nonce,
        signature: Buffer.from(seller.signMessage(challenge.body.challenge as string)).toString(
          "base64",
        ),
      },
      thief,
    );
    expect(proof).toEqual({ status: 403, body: { error: "link_owner_mismatch" } });
    expect(await t.stores.payToOwners.linkOf(seller.publicKey())).toBeUndefined();
  });

  it("refuses a proof naming another payTo than its challenge's", async () => {
    const t = await serve(network);
    const key = await t.issue("discord:111");
    const seller = t.payTo();
    const other = t.payTo();
    const challenge = await t.post("/links/challenge", { network, payTo: seller.publicKey() }, key);
    const proof = await t.post(
      "/links/proof",
      {
        network,
        payTo: other.publicKey(),
        nonce: challenge.body.nonce,
        signature: Buffer.from(other.signMessage(challenge.body.challenge as string)).toString(
          "base64",
        ),
      },
      key,
    );
    expect(proof).toEqual({ status: 400, body: { error: "link_payto_mismatch" } });
  });

  it("refuses a signature by any key but the payTo's", async () => {
    const t = await serve(network);
    const key = await t.issue("discord:111");
    expect(await t.link(key, t.payTo(), Keypair.random())).toEqual({
      status: 400,
      body: { error: "link_signature_invalid" },
    });
  });

  it("refuses a payTo whose master key is below its medium threshold", async () => {
    const t = await serve(network);
    const key = await t.issue("discord:111");
    expect(await t.link(key, t.payTo(1, 2))).toEqual({
      status: 400,
      body: { error: "link_master_key_too_weak" },
    });
  });

  it("refuses a payTo with no account on chain", async () => {
    const t = await serve(network);
    const key = await t.issue("discord:111");
    expect(await t.link(key, Keypair.random())).toEqual({
      status: 400,
      body: { error: "link_payto_not_found" },
    });
  });

  it("refuses a contract payTo on a network with no link verifier, at both routes", async () => {
    const t = await serve(network);
    const key = await t.issue("discord:111");
    const contract = StrKey.encodeContract(Buffer.alloc(32, 7));
    expect(await t.post("/links/challenge", { network, payTo: contract }, key)).toEqual({
      status: 400,
      body: { error: "link_payto_not_supported" },
    });
    expect(
      await t.post(
        "/links/proof",
        { network, payTo: contract, nonce: "0".repeat(64), authEntry: "c2ln" },
        key,
      ),
    ).toEqual({ status: 400, body: { error: "link_payto_not_supported" } });
  });

  it("refuses a request for another network than its own", async () => {
    const t = await serve(network);
    const key = await t.issue("discord:111");
    const seller = t.payTo();
    expect(
      await t.post(
        "/links/challenge",
        { network: "stellar:testnet", payTo: seller.publicKey() },
        key,
      ),
    ).toEqual({ status: 400, body: { error: "invalid_network" } });
  });

  it("answers 503 rpc_unavailable when the account can't be read, and the proof may come again", async () => {
    const t = await serve(network);
    const key = await t.issue("discord:111");
    const seller = t.payTo();
    const challenge = await t.post("/links/challenge", { network, payTo: seller.publicKey() }, key);
    const proof = {
      network,
      payTo: seller.publicKey(),
      nonce: challenge.body.nonce,
      signature: Buffer.from(seller.signMessage(challenge.body.challenge as string)).toString(
        "base64",
      ),
    };
    t.account.mockRejectedValueOnce(new RpcUnavailableError("every RPC failed"));
    expect(await t.post("/links/proof", proof, key)).toEqual({
      status: 503,
      body: { error: "rpc_unavailable" },
    });
    expect((await t.post("/links/proof", proof, key)).status).toBe(200);
  });

  it("moves a link from another owner, and the challenge says so (decision 8)", async () => {
    const t = await serve(network);
    const seller = t.payTo();
    await t.stores.payToOwners.link({
      payTo: seller.publicKey(),
      owner: "discord:111",
      proof: "operator",
      now: 1,
    });
    const key = await t.issue("discord:222");
    const challenge = await t.post("/links/challenge", { network, payTo: seller.publicKey() }, key);
    const text = challenge.body.challenge as string;
    expect(text).toContain("This replaces the payTo's current owner.");
    expect(text).not.toContain("discord:111");
    const proof = await t.post(
      "/links/proof",
      {
        network,
        payTo: seller.publicKey(),
        nonce: challenge.body.nonce,
        signature: Buffer.from(seller.signMessage(text)).toString("base64"),
      },
      key,
    );
    expect(proof.body).toEqual({
      linked: true,
      payTo: seller.publicKey(),
      owner: "discord:222",
      moved: true,
    });
    expect((await t.stores.payToOwners.linkOf(seller.publicKey()))?.owner).toBe("discord:222");
    // Whose link the move took, for a dispute afterwards.
    expect(t.events("link_proof").at(-1)).toMatchObject({ moved: true, previous: "discord:111" });
  });

  // Review of slice 5 PR 1, D1: the text the seller signed said the payTo had no owner, so a link
  // written since must not move without the warning.
  it("refuses with 409 when the payTo got an owner after the challenge, and keeps that link", async () => {
    const t = await serve(network);
    const seller = t.payTo();
    const key = await t.issue("discord:222");
    const challenge = await t.post("/links/challenge", { network, payTo: seller.publicKey() }, key);
    expect(challenge.body.challenge as string).not.toContain("replaces");
    await t.stores.payToOwners.link({
      payTo: seller.publicKey(),
      owner: "discord:111",
      proof: "operator",
      now: 1,
    });
    const proof = await t.post(
      "/links/proof",
      {
        network,
        payTo: seller.publicKey(),
        nonce: challenge.body.nonce,
        signature: Buffer.from(seller.signMessage(challenge.body.challenge as string)).toString(
          "base64",
        ),
      },
      key,
    );
    expect(proof).toEqual({ status: 409, body: { error: "link_owner_changed" } });
    expect((await t.stores.payToOwners.linkOf(seller.publicKey()))?.owner).toBe("discord:111");
    // A new challenge carries the warning, and its proof moves the link.
    expect((await t.link(key, seller)).body).toMatchObject({ linked: true, moved: true });
  });

  it("relinks a payTo its own owner holds with no warning, and answers moved: false", async () => {
    const t = await serve(network);
    const seller = t.payTo();
    await t.stores.payToOwners.link({
      payTo: seller.publicKey(),
      owner: "discord:111",
      proof: "operator",
      now: 1,
    });
    const key = await t.issue("discord:111");
    const challenge = await t.post("/links/challenge", { network, payTo: seller.publicKey() }, key);
    expect(challenge.body.challenge as string).not.toContain("replaces");
    const proof = await t.post(
      "/links/proof",
      {
        network,
        payTo: seller.publicKey(),
        nonce: challenge.body.nonce,
        signature: Buffer.from(seller.signMessage(challenge.body.challenge as string)).toString(
          "base64",
        ),
      },
      key,
    );
    expect(proof.body).toMatchObject({ linked: true, moved: false });
    expect(await t.stores.payToOwners.linkOf(seller.publicKey())).toMatchObject({
      owner: "discord:111",
      proof: "sep53",
    });
  });

  it("links a challenge that expires while its account is read", async () => {
    const t = await serve(network);
    const key = await t.issue("discord:111");
    const seller = t.payTo();
    const challenge = await t.post("/links/challenge", { network, payTo: seller.publicKey() }, key);
    t.tick(5 * 60_000 - 1);
    const entry = t.entries.get(seller.publicKey());
    t.account.mockImplementationOnce(async () => {
      t.tick(1);
      return entry;
    });
    const proof = await t.post(
      "/links/proof",
      {
        network,
        payTo: seller.publicKey(),
        nonce: challenge.body.nonce,
        signature: Buffer.from(seller.signMessage(challenge.body.challenge as string)).toString(
          "base64",
        ),
      },
      key,
    );
    expect(proof.body).toMatchObject({ linked: true });
  });

  it("logs no nonce that isn't of the issued form", async () => {
    const t = await serve(network);
    const key = await t.issue("discord:111");
    const seller = t.payTo();
    const proof = await t.post(
      "/links/proof",
      { network, payTo: seller.publicKey(), nonce: "x".repeat(5_000), signature: "AA==" },
      key,
    );
    expect(proof).toEqual({ status: 400, body: { error: "link_challenge_unknown" } });
    expect(t.events("link_proof")[0]).toMatchObject({ error: "link_challenge_unknown" });
    expect(t.events("link_proof")[0].nonce).toBeUndefined();
    expect(t.lines.join("\n")).not.toContain("xxxx");
  });

  it.each<[string, string, Record<string, unknown>]>([
    ["/links/challenge", "no network", { payTo: "PAYTO" }],
    ["/links/challenge", "no payTo", { network }],
    ["/links/challenge", "a payTo that isn't an address", { network, payTo: "GABC" }],
    ["/links/challenge", "a network that isn't a string", { network: 1, payTo: "PAYTO" }],
    ["/links/proof", "no nonce", { network, payTo: "PAYTO", signature: "AA==" }],
    ["/links/proof", "no signature", { network, payTo: "PAYTO", nonce: "0".repeat(64) }],
    ["/links/proof", "no network", { payTo: "PAYTO", nonce: "0".repeat(64), signature: "AA==" }],
  ])("answers %s with bad_request for %s", async (path, _case, body) => {
    const t = await serve(network);
    const key = await t.issue("discord:111");
    const seller = t.payTo().publicKey();
    const filled = Object.fromEntries(
      Object.entries(body).map(([k, v]) => [k, v === "PAYTO" ? seller : v]),
    );
    expect(await t.post(path, filled, key)).toEqual({
      status: 400,
      body: { error: "bad_request" },
    });
  });

  it("refuses a proof for another network than its own", async () => {
    const t = await serve(network);
    const key = await t.issue("discord:111");
    const seller = t.payTo();
    expect(
      await t.post(
        "/links/proof",
        {
          network: "stellar:testnet",
          payTo: seller.publicKey(),
          nonce: "0".repeat(64),
          signature: "AA==",
        },
        key,
      ),
    ).toEqual({ status: 400, body: { error: "invalid_network" } });
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["/links/challenge", { payTo: "PAYTO" }, "bad_request"],
    ["/links/challenge", { network: "stellar:foo", payTo: "PAYTO" }, "invalid_network"],
    ["/links/proof", { payTo: "PAYTO", nonce: "0".repeat(64), signature: "AA==" }, "bad_request"],
    [
      "/links/proof",
      { network: "eip155:8453", payTo: "PAYTO", nonce: "0".repeat(64), signature: "AA==" },
      "invalid_network",
    ],
  ])(
    "refuses %s for a body that names no Stellar network (%j) with %s, and reads no key",
    async (path, body, error) => {
      const t = await serve(network);
      const seller = t.payTo().publicKey();
      const filled = Object.fromEntries(
        Object.entries(body).map(([k, v]) => [k, v === "PAYTO" ? seller : v]),
      );
      // Without a key, and with one the registry doesn't know: the answer is the body's refusal.
      expect(await t.post(path, filled)).toEqual({ status: 400, body: { error } });
      expect(await t.post(path, filled, newApiKey())).toEqual({ status: 400, body: { error } });
      expect(t.events("link_challenge")).toEqual([]);
      expect(await t.stores.payToOwners.list()).toEqual([]);
    },
  );

  it("counts a body that names no Stellar network under its IP, apart from every owner", async () => {
    const t = await serve(network, { RATE_LIMIT_LINKS: "2" });
    const key = await t.issue("discord:111");
    const seller = t.payTo();
    const unnamed = { payTo: seller.publicKey() };
    expect((await t.post("/links/challenge", unnamed)).status).toBe(400);
    expect((await t.post("/links/proof", unnamed, key)).status).toBe(400);
    const third = await t.post("/links/challenge", unnamed, key);
    expect([third.status, third.body]).toEqual([429, { error: "too_many_requests" }]);
    // The owner's own budget is untouched: its key was never read for those.
    expect((await t.link(key, seller)).status).toBe(200);
  });

  it("counts both routes against one RATE_LIMIT_LINKS budget per owner", async () => {
    const t = await serve(network, { RATE_LIMIT_LINKS: "2" });
    const key = await t.issue("discord:111");
    const other = await t.issue("discord:222");
    const seller = t.payTo();
    expect((await t.link(key, seller)).status).toBe(200);
    const third = await t.post("/links/challenge", { network, payTo: seller.publicKey() }, key);
    expect([third.status, third.body]).toEqual([429, { error: "too_many_requests" }]);
    // Another owner has its own budget.
    const theirs = await t.post("/links/challenge", { network, payTo: seller.publicKey() }, other);
    expect(theirs.status).toBe(200);
  });

  it("logs the owner, payTo and nonce, never the text or the signature", async () => {
    const t = await serve(network);
    const key = await t.issue("discord:111");
    const seller = t.payTo();
    expect((await t.link(key, seller)).status).toBe(200);
    expect(t.events("link_challenge")).toHaveLength(1);
    expect(t.events("link_proof")[0]).toMatchObject({
      owner: "discord:111",
      payTo: seller.publicKey(),
      linked: true,
    });
    expect(t.lines.join("\n")).not.toContain("asks you to link");
  });
});

describe("linking a contract payTo through the link verifier (slice 5 PR 2)", () => {
  const network: Network = "stellar:pubnet";
  const VERIFIER = StrKey.encodeContract(Buffer.alloc(32, 1));
  const contractPayTo = () => StrKey.encodeContract(Keypair.random().rawPublicKey());

  const ENDPOINT = "RPC_URLS[1]#0a1b2c3d";

  /**
   * A fake verifier check that answers `outcome` from `ENDPOINT`, and records what it was asked.
   */
  const contracts = (
    outcome: () => Promise<CProofOutcome> = async () => undefined,
    latestLedger: () => Promise<number> = async () => 5_000,
  ) => ({
    verifier: VERIFIER,
    latestLedger: vi.fn(latestLedger),
    check: vi.fn<NonNullable<LinkDeps["contracts"]>["check"]>(async () => ({
      outcome: await outcome(),
      endpoint: ENDPOINT,
    })),
  });

  const challengeFor = async (t: Awaited<ReturnType<typeof serve>>, key: string, payTo: string) => {
    const challenge = await t.post("/links/challenge", { network, payTo }, key);
    expect(challenge.status).toBe(200);
    return challenge.body;
  };

  it("answers the challenge with the unsigned entry for the verifier's prove(challenge)", async () => {
    const c = contracts();
    const t = await serve(network, {}, { contracts: c });
    const key = await t.issue("discord:111");
    const payTo = contractPayTo();
    const body = await challengeFor(t, key, payTo);
    const entry = xdr.SorobanAuthorizationEntry.fromXDR(body.authEntry as string, "base64");
    const credentials = xdr.expectUnionVariant(
      entry.credentials,
      "sorobanCredentialsAddress",
    ).address;
    expect(Address.fromScAddress(credentials.address).toString()).toBe(payTo);
    expect(credentials.signatureExpirationLedger).toBe(5_000 + AUTH_ENTRY_LEDGERS);
    expect(entry.rootInvocation.toXDR("base64")).toBe(
      proveInvocation(VERIFIER, body.challenge as string).toXDR("base64"),
    );
    expect(body.challenge).toContain(`payTo: ${payTo}`);
  });

  it("links the payTo as c_verifier when the verifier's simulation passes", async () => {
    const c = contracts();
    const t = await serve(network, {}, { contracts: c });
    const key = await t.issue("discord:111");
    const payTo = contractPayTo();
    const body = await challengeFor(t, key, payTo);
    const proof = await t.post(
      "/links/proof",
      { network, payTo, nonce: body.nonce, authEntry: "c2lnbmVk" },
      key,
    );
    expect(proof).toEqual({
      status: 200,
      body: { linked: true, payTo, owner: "discord:111", moved: false },
    });
    expect(c.check).toHaveBeenCalledWith({ payTo, text: body.challenge, authEntry: "c2lnbmVk" });
    expect(await t.stores.payToOwners.linkOf(payTo)).toEqual(
      expect.objectContaining({ owner: "discord:111", proof: "c_verifier" }),
    );
    // The link rests on that endpoint's word, so the log names it (review of #416).
    expect(t.events("link_proof").at(-1)).toEqual(
      expect.objectContaining({ linked: true, endpoint: ENDPOINT }),
    );
  });

  it("answers link_auth_entry_invalid for an entry that isn't the call issued, and links nothing", async () => {
    const t = await serve(
      network,
      {},
      { contracts: contracts(async () => ({ refusal: "link_auth_entry_invalid" })) },
    );
    const key = await t.issue("discord:111");
    const payTo = contractPayTo();
    const body = await challengeFor(t, key, payTo);
    expect(
      await t.post("/links/proof", { network, payTo, nonce: body.nonce, authEntry: "c2ln" }, key),
    ).toEqual({ status: 400, body: { error: "link_auth_entry_invalid" } });
    expect(await t.stores.payToOwners.linkOf(payTo)).toBeUndefined();
  });

  it("needs authEntry, not signature, from a contract payTo", async () => {
    const t = await serve(network, {}, { contracts: contracts() });
    const key = await t.issue("discord:111");
    const payTo = contractPayTo();
    const body = await challengeFor(t, key, payTo);
    expect(
      await t.post("/links/proof", { network, payTo, nonce: body.nonce, signature: "c2ln" }, key),
    ).toEqual({ status: 400, body: { error: "bad_request" } });
  });

  it("answers the check's refusal and logs its detail, never the entry", async () => {
    const c = contracts(async () => ({
      refusal: "link_signature_invalid",
      detail: "HostError: Error(Auth, InvalidAction)",
    }));
    const t = await serve(network, {}, { contracts: c });
    const key = await t.issue("discord:111");
    const payTo = contractPayTo();
    const body = await challengeFor(t, key, payTo);
    expect(
      await t.post(
        "/links/proof",
        { network, payTo, nonce: body.nonce, authEntry: "c2lnbmVk" },
        key,
      ),
    ).toEqual({ status: 400, body: { error: "link_signature_invalid" } });
    expect(t.events("link_proof").at(-1)).toEqual(
      expect.objectContaining({
        error: "link_signature_invalid",
        detail: "HostError: Error(Auth, InvalidAction)",
        endpoint: ENDPOINT,
      }),
    );
    expect(t.lines.join("\n")).not.toContain("c2lnbmVk");
    expect(await t.stores.payToOwners.linkOf(payTo)).toBeUndefined();
  });

  it("answers 503 rpc_unavailable for a success no real simulation gives, logs it as an error, and links nothing", async () => {
    let broken = true;
    const c = contracts(async () =>
      broken
        ? { unavailable: "rpc_unavailable", detail: "a simulation success without a result" }
        : undefined,
    );
    const t = await serve(network, {}, { contracts: c });
    const key = await t.issue("discord:111");
    const payTo = contractPayTo();
    const body = await challengeFor(t, key, payTo);
    const proof = { network, payTo, nonce: body.nonce, authEntry: "c2lnbmVk" };
    const response = await fetch(`http://127.0.0.1:${app!.port}/links/proof`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(proof),
    });
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("5");
    expect(await response.json()).toEqual({ error: "rpc_unavailable" });
    expect(t.events("link_simulation_unexpected")).toEqual([
      expect.objectContaining({
        level: "error",
        owner: "discord:111",
        payTo,
        detail: "a simulation success without a result",
        endpoint: ENDPOINT,
      }),
    ]);
    expect(await t.stores.payToOwners.linkOf(payTo)).toBeUndefined();
    // The challenge stays open: the same proof links once an endpoint answers properly.
    broken = false;
    expect((await t.post("/links/proof", proof, key)).status).toBe(200);
  });

  it("answers 503 link_verifier_unavailable with no Retry-After, logging why, and keeps the challenge open", async () => {
    let missing = true;
    const c = contracts(async () =>
      missing
        ? { unavailable: "link_verifier_unavailable", detail: "the verifier isn't on the ledger" }
        : undefined,
    );
    const t = await serve(network, {}, { contracts: c });
    const key = await t.issue("discord:111");
    const payTo = contractPayTo();
    const body = await challengeFor(t, key, payTo);
    const proof = { network, payTo, nonce: body.nonce, authEntry: "c2lnbmVk" };
    const response = await fetch(`http://127.0.0.1:${app!.port}/links/proof`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(proof),
    });
    expect(response.status).toBe(503);
    // Only the operator can fix it, so nothing tells the seller to come back in seconds.
    expect(response.headers.get("retry-after")).toBeNull();
    expect(await response.json()).toEqual({ error: "link_verifier_unavailable" });
    expect(t.events("link_verifier_unavailable")).toEqual([
      expect.objectContaining({ payTo, detail: "the verifier isn't on the ledger" }),
    ]);
    // Within the challenge's five minutes the same proof still links.
    missing = false;
    expect((await t.post("/links/proof", proof, key)).status).toBe(200);
  });

  it("answers 503 rpc_unavailable when the ledger can't be read for the challenge, and issues nothing", async () => {
    const c = contracts(undefined, async () => Promise.reject(new RpcUnavailableError("down")));
    const t = await serve(network, {}, { contracts: c });
    const key = await t.issue("discord:111");
    expect(await t.post("/links/challenge", { network, payTo: contractPayTo() }, key)).toEqual({
      status: 503,
      body: { error: "rpc_unavailable" },
    });
    expect(t.events("link_challenge")).toHaveLength(0);
  });

  it("answers 503 rpc_unavailable when the proof's simulation can't be run", async () => {
    const c = contracts(async () => Promise.reject(new RpcUnavailableError("down")));
    const t = await serve(network, {}, { contracts: c });
    const key = await t.issue("discord:111");
    const payTo = contractPayTo();
    const body = await challengeFor(t, key, payTo);
    expect(
      await t.post(
        "/links/proof",
        { network, payTo, nonce: body.nonce, authEntry: "c2lnbmVk" },
        key,
      ),
    ).toEqual({ status: 503, body: { error: "rpc_unavailable" } });
  });

  it("still answers a G payTo's challenge without an entry", async () => {
    const t = await serve(network, {}, { contracts: contracts() });
    const key = await t.issue("discord:111");
    const body = await challengeFor(t, key, t.payTo().publicKey());
    expect(body.authEntry).toBeUndefined();
  });
});
