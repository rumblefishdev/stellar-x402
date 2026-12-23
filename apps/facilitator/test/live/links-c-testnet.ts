/**
 * Testnet run of linking a contract payTo through the link verifier (task 0015 slice 5 PR 2, decision
 * 5), on the facilitator's app with the real testnet RPC simulating the proof.
 *
 * Setup: a friendbot-funded account deploys a `test-wallet` (one ed25519 key, `__check_auth`) as
 * the contract payTo, and stands in for the fee account, the simulation's source. The verifier is
 * testnet's `LINK_VERIFIER` constant, the one that ships, with `--canonical`; otherwise the run
 * deploys a fresh `link-verifier` and passes it as `LINK_VERIFIER_CONTRACT_ID`. The result records
 * the verifier's wasm hash, read from its instance.
 *
 * 1. The wallet's own key signs the entry the challenge answers with: linked, as `c_verifier`.
 * 2. The same proof again: `link_challenge_unknown`, the challenge is used up.
 * 3. Another key signs the entry: the wallet's `__check_auth` refuses it, `link_signature_invalid`.
 * 4. A signed entry for another challenge, sent with this one's nonce: `link_auth_entry_invalid`.
 * 5. A contract payTo that doesn't exist: `link_payto_not_found`.
 * 6. The entry as issued, signed by nobody: `link_signature_invalid` (the review of #416: only
 *    the simulation checks the signature, so this is the case a broken RPC must not pass).
 * 7. The wallet's key signs the entry upgraded to `AddressV2` credentials (CAP-71), as passkey-kit
 *    signs it: linked again, to the same owner.
 *
 * The wasm files must be built first (no stellar-cli needed; `link-verifier` only without
 * `--canonical`):
 *
 *   cd contracts && SOROBAN_SDK_BUILD_SYSTEM_SUPPORTS_SPEC_SHAKING_V2=1 cargo build --release \
 *     --target wasm32v1-none -p link-verifier -p test-wallet
 *
 * Env: DATABASE_URL, optional: the compose database by default. The run uses a schema of its own,
 * `links_c_live`, made afresh and dropped at the end. Keys, the challenge text and the entries
 * stay out of the output.
 *
 *   cd apps/facilitator && npx tsx test/live/links-c-testnet.ts [--canonical]
 *
 * The result goes to `test/live/results/links-c-testnet.json` and to stdout. Testnet only.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { apiKeyHash, newApiKey } from "@stellar-x402/api-keys";
import {
  Address,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  authorizeEntry,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import pg from "pg";
import { parseConfig } from "../../src/config.js";
import { postgresStores } from "../../src/adapters/postgres.js";
import { migrate } from "../../src/adapters/postgres-schema.js";
import { supportedResponse } from "../../src/http/supported.js";
import { jsonLogger } from "../../src/logger.js";
import { LINK_VERIFIER, linkVerifierFor } from "../../src/links/c-proof.js";
import { instanceKey } from "../../src/links/verifier-ttl.js";
import { accountReader, linkContracts } from "../../src/main.js";
import { memoryMetrics } from "../../src/metrics.js";
import { start } from "../../src/start.js";
import { COMPOSE_DATABASE_URL } from "../compose-database.js";
import { signerEnv } from "../fake-openbao.js";
import { noSearchModel } from "../vectors.js";

const RPC_URL = "https://soroban-testnet.stellar.org";
const network = "stellar:testnet";
const SCHEMA = "links_c_live";
const WASM_DIR = new URL("../../../../contracts/target/wasm32v1-none/release/", import.meta.url);
const server = new rpc.Server(RPC_URL);
const log = (message: string) => process.stderr.write(`[links-c] ${message}\n`);

/** One Soroban transaction from `source`, prepared, signed and waited for. */
async function submit(source: Keypair, operation: xdr.Operation, what: string) {
  const built = new TransactionBuilder(await server.getAccount(source.publicKey()), {
    fee: "10000",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(operation)
    .setTimeout(120)
    .build();
  const tx = await server.prepareTransaction(built);
  tx.sign(source);
  const sent = await server.sendTransaction(tx);
  if (sent.status !== "PENDING") throw new Error(`${what}: send ${sent.status}`);
  const done = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (done.status !== "SUCCESS") throw new Error(`${what}: ${done.status}`);
  return done;
}

/** Uploads `name`'s wasm and creates a contract of it, with a random salt. */
async function deploy(source: Keypair, name: string, constructorArgs: xdr.ScVal[] = []) {
  const wasm = readFileSync(new URL(`${name}.wasm`, WASM_DIR));
  const uploaded = await submit(source, Operation.uploadContractWasm({ wasm }), `upload ${name}`);
  const created = await submit(
    source,
    Operation.createCustomContract({
      address: Address.fromString(source.publicKey()),
      wasmHash: Buffer.from(scValToNative(uploaded.returnValue!) as Uint8Array),
      salt: randomBytes(32),
      constructorArgs,
    }),
    `create ${name}`,
  );
  return scValToNative(created.returnValue!) as string;
}

/**
 * `entry` (base64 XDR) signed by `key` the way the test wallet's `__check_auth` takes it. With
 * `v2`, its credentials are first upgraded to `AddressV2`, whose signature payload names the
 * address too; the SDK builds either payload.
 */
async function signEntry(entry: string, key: Keypair, v2 = false): Promise<string> {
  const issued = xdr.SorobanAuthorizationEntry.fromXDR(entry, "base64");
  const credentials = xdr.expectUnionVariant(
    issued.credentials,
    "sorobanCredentialsAddress",
  ).address;
  const until = credentials.signatureExpirationLedger;
  const unsigned = v2
    ? new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsAddressV2(credentials),
        rootInvocation: issued.rootInvocation,
      })
    : issued;
  const signed = await authorizeEntry(
    unsigned,
    async (_preimage, payload) => ({ signatureScVal: xdr.ScVal.scvBytes(key.sign(payload)) }),
    until,
    Networks.TESTNET,
  );
  return signed.toXDR("base64");
}

async function main() {
  const funder = Keypair.random();
  const funded = await fetch(`https://friendbot.stellar.org/?addr=${funder.publicKey()}`);
  if (!funded.ok) throw new Error(`friendbot: ${funded.status}`);
  const owner = Keypair.random();
  const stranger = Keypair.random();
  const canonical = process.argv.includes("--canonical");
  log(`deploying ${canonical ? "" : "link-verifier and "}test-wallet`);
  const verifier = canonical
    ? LINK_VERIFIER["stellar:testnet"]!
    : await deploy(funder, "link_verifier");
  const instance = await server.getLedgerEntries(instanceKey(verifier));
  const { val } = xdr.expectUnionVariant(instance.entries[0]!.val, "contractData").contractData;
  const { executable } = xdr.expectUnionVariant(val, "scvContractInstance").instance;
  const verifierWasm = xdr
    .expectUnionVariant(executable, "contractExecutableWasm")
    .wasmHash.toString();
  const wallet = await deploy(funder, "test_wallet", [xdr.ScVal.scvBytes(owner.rawPublicKey())]);

  const base = new URL(process.env.DATABASE_URL || COMPOSE_DATABASE_URL);
  const admin = new pg.Pool({ connectionString: base.toString(), max: 1 });
  await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
  await admin.query(`CREATE SCHEMA ${SCHEMA}`);
  base.searchParams.set("options", `-c search_path=${SCHEMA}`);
  const pool = new pg.Pool({ connectionString: base.toString(), max: 5 });
  await migrate(pool);
  const stores = postgresStores(pool);

  const config = {
    ...parseConfig({
      // The funded account stands in for the fee account: the simulation's source must exist.
      ...signerEnv(funder.publicKey()),
      DATABASE_URL: base.toString(),
      CLIENT_IP: "socket",
      RPC_URLS: RPC_URL,
      SEARCH_MODEL_URL: "http://127.0.0.1:9",
      CHANNELS: Keypair.random().publicKey(),
      PORT: "0",
      LISTEN_HOST: "127.0.0.1",
      ...(!canonical && { LINK_VERIFIER_CONTRACT_ID: verifier }),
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
    supported: supportedResponse(network, funder.publicKey()),
    links: {
      account: accountReader(server),
      // Resolved as `compose()` resolves it: the override, else the network's constant.
      contracts: linkContracts(
        config,
        server as never,
        linkVerifierFor(config.network, config.links.verifierOverride)!,
      ),
    },
  });
  const url = `http://127.0.0.1:${app.port}`;
  const post = async (path: string, body: unknown, key: string) => {
    const response = await fetch(`${url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const key = newApiKey();
  await stores.apiKeys.issue({
    hash: apiKeyHash(key),
    owner: "operator:links-c-live",
    now: Date.now(),
  });
  const challenge = async (payTo = wallet) => {
    const answer = await post("/links/challenge", { network, payTo }, key);
    if (answer.status !== 200) throw new Error(`challenge: ${answer.status}`);
    return answer.body as { nonce: string; authEntry: string };
  };
  const proof = (payTo: string, nonce: string, authEntry: string) =>
    post("/links/proof", { network, payTo, nonce, authEntry }, key);

  const steps: Record<string, unknown>[] = [];
  const record = (step: string, answer: { status: number; body: unknown }, expected: string) => {
    const ok =
      expected === "linked"
        ? answer.status === 200 && (answer.body as { linked?: boolean }).linked === true
        : (answer.body as { error?: string }).error === expected;
    steps.push({ step, status: answer.status, body: answer.body, expected, ok });
  };

  try {
    const first = await challenge();
    const signed = await signEntry(first.authEntry, owner);
    record(
      "1. the wallet's own key signs the issued entry",
      await proof(wallet, first.nonce, signed),
      "linked",
    );
    const link = await stores.payToOwners.linkOf(wallet);
    steps.push({ step: "1a. the stored link", link, ok: link?.proof === "c_verifier" });

    record(
      "2. the same proof again",
      await proof(wallet, first.nonce, signed),
      "link_challenge_unknown",
    );

    const second = await challenge();
    record(
      "3. another key signs the entry",
      await proof(wallet, second.nonce, await signEntry(second.authEntry, stranger)),
      "link_signature_invalid",
    );

    const third = await challenge();
    const fourth = await challenge();
    record(
      "4. an entry signed for another challenge",
      await proof(wallet, fourth.nonce, await signEntry(third.authEntry, owner)),
      "link_auth_entry_invalid",
    );

    const missing = StrKey.encodeContract(randomBytes(32));
    const fifth = await challenge(missing);
    record(
      "5. a contract payTo that doesn't exist",
      await proof(missing, fifth.nonce, await signEntry(fifth.authEntry, owner)),
      "link_payto_not_found",
    );

    const sixth = await challenge();
    record(
      "6. the entry as issued, signed by nobody",
      await proof(wallet, sixth.nonce, sixth.authEntry),
      "link_signature_invalid",
    );

    const seventh = await challenge();
    record(
      "7. the wallet's key signs the entry upgraded to AddressV2",
      await proof(wallet, seventh.nonce, await signEntry(seventh.authEntry, owner, true)),
      "linked",
    );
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
    verifier,
    verifierWasm,
    canonical,
    wallet,
    ranAt: new Date().toISOString(),
    passed: steps.every((s) => s.ok !== false),
    steps,
  };
  mkdirSync("test/live/results", { recursive: true });
  writeFileSync("test/live/results/links-c-testnet.json", `${JSON.stringify(result, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.passed) process.exitCode = 1;
}

await main();
