/* global console, fetch, process */
// A facilitator on this machine with `UPTO_VERIFY=true`, on testnet, for
// `upto-verify-local.mjs`: `/verify` judges `upto` payments (task 0015, PR #344 and #351), which
// the public testnet facilitator does not do yet. It is set up as the facilitator's own
// `test/live/upto-verify.ts` sets one up: a new friendbot account as its key, two channels made
// on chain, the fake OpenBao holding the key, the search model, then `main()`.
//
// Run it in a checkout of `develop` from 2026-12-15 or later (#344 and #351 merged), from
// `apps/facilitator`, so that the facilitator's modules and packages are found there:
//
//   docker compose up -d                 # at the repo root: PostgreSQL on 127.0.0.1:15432
//   pnpm install && pnpm build           # at the repo root
//   cd apps/facilitator
//   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:15432/postgres pnpm exec tsx src/migrate.ts
//   DATABASE_URL=postgres://postgres:postgres@127.0.0.1:15432/postgres \
//     pnpm exec tsx <this file>
//
// It prints FACILITATOR_URL and FACILITATOR_ADDRESS and serves until Ctrl-C. PORT is 4022 unless
// set. The first run downloads the search model's files (121 MB).
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const here = (path) => import(pathToFileURL(resolve(process.cwd(), path)).href);
const require = createRequire(resolve(process.cwd(), "package.json"));
const installed = (name) => import(pathToFileURL(require.resolve(name)).href);

if (!process.env.DATABASE_URL) throw new Error("set DATABASE_URL (a migrated PostgreSQL)");
const { Account, Keypair, Networks, rpc } = await installed("@stellar/stellar-sdk");
const { buildCreateChannelsTx, readAccountEntry } = await installed("@stellar-x402/signer-pool");
const { main } = await here("src/main.ts");
const { fakeOpenBao, signerEnv } = await here("test/fake-openbao.ts");
const { startSearchModel } = await here("test/search-model.ts");

const RPC_URL = "https://soroban-testnet.stellar.org";
const server = new rpc.Server(RPC_URL);
const log = (line) => console.error(line);

const facilitator = Keypair.random();
const funded = await fetch(`https://friendbot.stellar.org/?addr=${facilitator.publicKey()}`);
if (!funded.ok) throw new Error(`friendbot: ${funded.status}`);
log(`facilitator account ${facilitator.publicKey()}`);

const channels = [Keypair.random(), Keypair.random()];
const entry = await readAccountEntry(server, facilitator.publicKey());
if (!entry) throw new Error("the facilitator account does not exist");
const setup = buildCreateChannelsTx({
  funder: new Account(facilitator.publicKey(), entry.seqNum().toString()),
  signer: facilitator.publicKey(),
  channels,
  networkPassphrase: Networks.TESTNET,
  fee: 1000,
});
setup.sign(facilitator, ...channels);
const sent = await server.sendTransaction(setup);
const created = await server.pollTransaction(sent.hash, { attempts: 30 });
if (created.status !== "SUCCESS") throw new Error(`channel setup ${created.status}`);
log(`channels made in ${sent.hash}`);

const openbao = await fakeOpenBao(facilitator);
const searchModel = await startSearchModel();
const running = await main(
  {
    ...signerEnv(facilitator.publicKey(), openbao.socketPath),
    SEARCH_MODEL_URL: searchModel.url,
    CLIENT_IP: "socket",
    CHANNELS: channels.map((keypair) => keypair.publicKey()).join(","),
    PORT: process.env.PORT ?? "4022",
    LOG_LEVEL: process.env.LOG_LEVEL ?? "warn",
    DATABASE_URL: process.env.DATABASE_URL,
    RPC_URLS: RPC_URL,
    UPTO_VERIFY: "true",
  },
  { write: (line) => process.stderr.write(line) },
);
console.log(`FACILITATOR_URL=http://127.0.0.1:${running.port}`);
console.log(`FACILITATOR_ADDRESS=${facilitator.publicKey()}`);
log("serving; Ctrl-C stops it");
