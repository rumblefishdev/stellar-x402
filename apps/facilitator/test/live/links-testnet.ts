/**
 * Testnet run of linking a payTo by its SEP-53 proof (task 0015 slice 5), on the facilitator's
 * app with the real testnet RPC reading the payTo's account.
 *
 * 1. A fresh friendbot-funded account asks for a challenge with an operator's key, signs it with
 *    the SDK's SEP-53 `signMessage`, and sends the proof: linked, as `sep53`.
 * 2. The same proof again: `link_challenge_unknown`, the challenge is used up.
 * 3. A challenge of that owner, proved with another owner's key: 403 `link_owner_mismatch`.
 * 4. After a `set_options` that raises the account's medium threshold above its master key's
 *    weight, a fresh proof: `link_master_key_too_weak`, read from the chain.
 * 5. The key rule, by the network the body names: a body for testnet with no key is a 401
 *    `missing_api_key`; a body that names no Stellar network is refused on its body with a 400,
 *    with no key and with a made-up one alike, since its key is never read.
 *
 * Env: DATABASE_URL, optional: the compose database by default. The run uses a schema of its own,
 * `links_live`, made afresh and dropped at the end. Keys and the challenge text stay out of the output.
 *
 *   cd apps/facilitator && npx tsx test/live/links-testnet.ts
 *
 * The result goes to `test/live/results/links-testnet.json` and to stdout. Testnet only.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { apiKeyHash, newApiKey } from "@stellar-x402/api-keys";
import { Keypair, Networks, Operation, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import pg from "pg";
import { parseConfig } from "../../src/config.js";
import { postgresStores } from "../../src/adapters/postgres.js";
import { migrate } from "../../src/adapters/postgres-schema.js";
import { supportedResponse } from "../../src/http/supported.js";
import { jsonLogger } from "../../src/logger.js";
import { accountReader } from "../../src/main.js";
import { memoryMetrics } from "../../src/metrics.js";
import { start } from "../../src/start.js";
import { COMPOSE_DATABASE_URL } from "../compose-database.js";
import { signerEnv } from "../fake-openbao.js";
import { noSearchModel } from "../vectors.js";

const RPC_URL = "https://soroban-testnet.stellar.org";
const network = "stellar:testnet";
const SCHEMA = "links_live";
const server = new rpc.Server(RPC_URL);

async function main() {
  const base = new URL(process.env.DATABASE_URL || COMPOSE_DATABASE_URL);
  const admin = new pg.Pool({ connectionString: base.toString(), max: 1 });
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await admin.query(`CREATE SCHEMA ${SCHEMA}`);
  base.searchParams.set("options", `-c search_path=${SCHEMA}`);
  const pool = new pg.Pool({ connectionString: base.toString(), max: 5 });
  await migrate(pool);
  const stores = postgresStores(pool);

  const seller = Keypair.random();
  const funded = await fetch(`https://friendbot.stellar.org/?addr=${seller.publicKey()}`);
  if (!funded.ok) throw new Error(`friendbot: ${funded.status}`);

  const config = {
    ...parseConfig({
      ...signerEnv(Keypair.random().publicKey()),
      DATABASE_URL: base.toString(),
      CLIENT_IP: "socket",
      RPC_URLS: RPC_URL,
      SEARCH_MODEL_URL: "http://127.0.0.1:9",
      CHANNELS: Keypair.random().publicKey(),
      PORT: "0",
      LISTEN_HOST: "127.0.0.1",
    }),
    network: network as "stellar:testnet",
  };
  const app = await start({
    config,
    embedder: noSearchModel,
    logger: jsonLogger("info", (line) => process.stderr.write(line)),
    metrics: memoryMetrics(),
    stores,
    verify: async () => {
      throw new Error("not used");
    },
    settle: async () => {
      throw new Error("not used");
    },
    extensionResponses: () => undefined,
    supported: supportedResponse(network, Keypair.random().publicKey()),
    links: { account: accountReader(server) },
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
  const issue = async (owner: string) => {
    const key = newApiKey();
    await stores.apiKeys.issue({ hash: apiKeyHash(key), owner, now: Date.now() });
    return key;
  };
  const challenge = (key: string) =>
    post("/links/challenge", { network, payTo: seller.publicKey() }, key);
  const proofOf = (c: { body: Record<string, unknown> }) => ({
    network,
    payTo: seller.publicKey(),
    nonce: c.body.nonce,
    // `Buffer.from` first: from SDK 17 `signMessage` returns a `Uint8Array`, not a Buffer.
    signature: Buffer.from(seller.signMessage(c.body.challenge as string)).toString("base64"),
  });

  const steps: Record<string, unknown>[] = [];
  const record = (
    step: string,
    answer: { status: number; body: unknown },
    expected: string,
    status?: number,
  ) => {
    const ok =
      expected === "linked"
        ? answer.status === 200 && (answer.body as { linked?: boolean }).linked === true
        : (answer.body as { error?: string }).error === expected &&
          (status === undefined || answer.status === status);
    steps.push({ step, status: answer.status, body: answer.body, expected, ok });
  };

  try {
    const key = await issue("operator:links-live");
    const other = await issue("operator:links-other");

    const first = await challenge(key);
    const proof = proofOf(first);
    record("1. proof by the payTo's master key", await post("/links/proof", proof, key), "linked");
    const link = await stores.payToOwners.linkOf(seller.publicKey());
    steps.push({ step: "1a. the stored link", link, ok: link?.proof === "sep53" });

    record(
      "2. the same proof again",
      await post("/links/proof", proof, key),
      "link_challenge_unknown",
    );

    const second = await challenge(key);
    record(
      "3. that owner's challenge, proved with another key",
      await post("/links/proof", proofOf(second), other),
      "link_owner_mismatch",
    );

    // Medium threshold 2 above the master key's weight 1: the master key alone can't act.
    const account = await server.getAccount(seller.publicKey());
    const tx = new TransactionBuilder(account, { fee: "1000", networkPassphrase: Networks.TESTNET })
      .addOperation(Operation.setOptions({ medThreshold: 2 }))
      .setTimeout(60)
      .build();
    tx.sign(seller);
    const sent = await server.sendTransaction(tx);
    const landed = await server.pollTransaction(sent.hash, { attempts: 30 });
    steps.push({ step: "4a. set_options medThreshold 2", hash: sent.hash, result: landed.status });

    const third = await challenge(key);
    record(
      "4. a proof after the master key fell below medium",
      await post("/links/proof", proofOf(third), key),
      "link_master_key_too_weak",
    );

    // The key is asked by the network the body names, as on `/verify` and `/settle`.
    const payTo = seller.publicKey();
    record(
      "5a. a challenge for testnet with no key",
      await post("/links/challenge", { network, payTo }),
      "missing_api_key",
      401,
    );
    record(
      "5b. a challenge that names no network, with no key",
      await post("/links/challenge", { payTo }),
      "bad_request",
      400,
    );
    record(
      "5c. a challenge for a network that isn't Stellar's, with no key",
      await post("/links/challenge", { network: "stellar:foo", payTo }),
      "invalid_network",
      400,
    );
    record(
      "5d. a proof that names no network, with a made-up key",
      await post("/links/proof", { payTo, nonce: "0".repeat(64), signature: "AA==" }, newApiKey()),
      "bad_request",
      400,
    );
    const links = await stores.payToOwners.list();
    steps.push({ step: "5e. no link but step 1's", links: links.length, ok: links.length === 1 });
  } finally {
    await app.close();
    await pool.end();
    // Its keys and links leave the shared database with it.
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.end();
  }

  const result = {
    network,
    rpc: RPC_URL,
    seller: seller.publicKey(),
    ranAt: new Date().toISOString(),
    passed: steps.every((s) => s.ok !== false),
    steps,
  };
  mkdirSync("test/live/results", { recursive: true });
  writeFileSync("test/live/results/links-testnet.json", `${JSON.stringify(result, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.passed) process.exitCode = 1;
}

await main();
