/**
 * Testnet run of task 0109: a facilitator built by `main()` with `UPTO_VERIFY=true` serves
 * `upto_proxy_ttl_ledgers` on `/metrics` for the canonical UptoProxy, and the value matches the TTL
 * read straight from the RPC.
 *
 * 1. `/metrics` has one `upto_proxy_ttl_ledgers` sample, for `stellar:testnet`, within 30 s of the
 *    start (the first read is at start).
 * 2. It is the lower of the instance's and the code's `liveUntilLedgerSeq` minus the latest ledger,
 *    read here on its own, within 60 ledgers (the two reads are seconds apart).
 * 3. Whether `x402-upto-proxy-ttl` (below 483,840 ledgers) would fire on it, with the days left.
 *
 * Reads only: the run sends nothing to the proxy. It creates a fresh friendbot-funded facilitator
 * account and its 2 channels, as every live run does, since `main()` checks them on chain.
 *
 * Env: DATABASE_URL, a migrated PostgreSQL (`pnpm migrate`); the compose one when unset.
 *
 *   cd apps/facilitator && npx tsx test/live/upto-proxy-ttl.ts
 *
 * The result goes to `test/live/results/upto-proxy-ttl-testnet.json` and stdout. Testnet only.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { Account, Address, Keypair, Networks, rpc, xdr } from "@stellar/stellar-sdk";
import { buildCreateChannelsTx, readAccountEntry } from "@stellar-x402/signer-pool";
import { Agent, fetch } from "undici";
import { main } from "../../src/main.js";
import { UPTO_PROXY } from "../../src/settlement/verify-upto.js";
import { databaseUrlOrCompose } from "../compose-database.js";
import { fakeOpenBao, signerEnv } from "../fake-openbao.js";

const RPC_URL = "https://soroban-testnet.stellar.org";
const network = "stellar:testnet";
const proxy = UPTO_PROXY[network]!;
/** `UPTO_PROXY_TTL_ALARM_LEDGERS` in infra/src/lib/alarms/settlement.ts. */
const THRESHOLD = 483_840;
const server = new rpc.Server(RPC_URL);
const http = new Agent({ headersTimeout: 120_000 });
const log = (message: string) => process.stderr.write(`[0109] ${message}\n`);

async function funded(): Promise<Keypair> {
  const keypair = Keypair.random();
  const response = await fetch(`https://friendbot.stellar.org/?addr=${keypair.publicKey()}`, {
    dispatcher: http,
  });
  if (!response.ok) throw new Error(`friendbot: ${response.status}`);
  return keypair;
}

/** The proxy's TTL read here, apart from the facilitator's reader. */
async function ttlFromRpc() {
  const instanceKey = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(proxy).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  );
  const instance = (await server.getLedgerEntries(instanceKey)).entries[0];
  if (!instance) throw new Error(`no instance entry for ${proxy}`);
  const hash = xdr.expectUnionVariant(
    xdr.expectUnionVariant(
      xdr.expectUnionVariant(instance.val, "contractData").contractData.val,
      "scvContractInstance",
    ).instance.executable,
    "contractExecutableWasm",
  ).wasmHash;
  const code = await server.getLedgerEntries(
    xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash })),
  );
  const codeEntry = code.entries[0];
  if (!codeEntry)
    throw new Error(`no code entry for ${Buffer.from(hash.toBytes()).toString("hex")}`);
  return {
    wasmHash: Buffer.from(hash.toBytes()).toString("hex"),
    latestLedger: code.latestLedger,
    instanceLiveUntil: instance.liveUntilLedgerSeq!,
    codeLiveUntil: codeEntry.liveUntilLedgerSeq!,
    left: Math.min(instance.liveUntilLedgerSeq!, codeEntry.liveUntilLedgerSeq!) - code.latestLedger,
  };
}

const facilitator = await funded();
const channelKeys = [Keypair.random(), Keypair.random()];
const facilitatorEntry = await readAccountEntry(server, facilitator.publicKey());
if (!facilitatorEntry) throw new Error("the facilitator account does not exist");
const setup = buildCreateChannelsTx({
  funder: new Account(facilitator.publicKey(), facilitatorEntry.seqNum.toString()),
  signer: facilitator.publicKey(),
  channels: channelKeys,
  networkPassphrase: Networks.TESTNET,
  fee: 1000,
});
setup.sign(facilitator, ...channelKeys);
const created = await server.pollTransaction((await server.sendTransaction(setup)).hash, {
  attempts: 30,
});
if (created.status !== "SUCCESS") throw new Error(`channel setup ${created.status}`);
log(`facilitator ${facilitator.publicKey()}, channels created`);

const openbao = await fakeOpenBao(facilitator);
const facilitatorServer = await main(
  {
    ...signerEnv(facilitator.publicKey(), openbao.socketPath),
    // No search model: its health check fails, which nothing here reads.
    SEARCH_MODEL_URL: "http://127.0.0.1:9",
    CLIENT_IP: "socket",
    CHANNELS: channelKeys.map((keypair) => keypair.publicKey()).join(","),
    RPC_URLS: RPC_URL,
    PORT: "0",
    METRICS_PORT: "0",
    LOG_LEVEL: "warn",
    DATABASE_URL: databaseUrlOrCompose(),
    UPTO_VERIFY: "true",
  },
  { write: (line) => process.stderr.write(line) },
);

const results: Record<string, unknown> = { network, proxy, threshold: THRESHOLD };
let failed: boolean;
try {
  const metricsUrl = `http://127.0.0.1:${facilitatorServer.metricsPort}/metrics`;
  let samples: string[] = [];
  for (let i = 0; i < 30 && samples.length === 0; i++) {
    const text = await (await fetch(metricsUrl, { dispatcher: http })).text();
    samples = text.split("\n").filter((line) => line.startsWith("upto_proxy_ttl_ledgers{"));
    if (samples.length === 0) await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  results.samples = samples;
  const fromRpc = await ttlFromRpc();
  results.fromRpc = fromRpc;

  const one = samples.length === 1 && samples[0]!.includes(`network="${network}"`);
  const gauge = one ? Number(samples[0]!.split(" ").at(-1)) : NaN;
  const close = Math.abs(gauge - fromRpc.left) <= 60;
  const fires = gauge < THRESHOLD;
  results.checks = {
    "1. one sample, for stellar:testnet": one,
    "2. within 60 ledgers of the RPC's own read": close,
  };
  results.gauge = gauge;
  results.daysLeft = Math.round((gauge * 5) / 86_400);
  results.wouldFire = fires;
  failed = !one || !close;
} finally {
  await facilitatorServer.close();
  openbao.close();
  await http.close();
}

mkdirSync("test/live/results", { recursive: true });
writeFileSync(
  "test/live/results/upto-proxy-ttl-testnet.json",
  `${JSON.stringify(results, null, 2)}\n`,
);
process.stdout.write(`${JSON.stringify(results, null, 2)}\n`);
if (failed) process.exitCode = 1;
