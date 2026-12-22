import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { Keypair, Networks, rpc } from "@stellar/stellar-sdk";
import { buildCreateChannelsTx } from "@stellar-x402/signer-pool";
import { fakeOpenBao, signerEnv } from "../../../facilitator/test/fake-openbao.js";
import { startSearchModel } from "../../../facilitator/test/search-model.js";
import { friendbot } from "./horizon.js";

const SERVER = fileURLToPath(new URL("../../../facilitator/dist/server.js", import.meta.url));
const KEYS = fileURLToPath(new URL("../../../facilitator/dist/keys.js", import.meta.url));
const RPC_URL = "https://soroban-testnet.stellar.org";

/**
 * Starts our facilitator, built, so the example seller's payments don't depend on a public service:
 * a fresh friendbot account pays the fees, and one fresh channel carries the settlements. Its key
 * signs through the fake OpenBao, which holds nothing but this run's testnet account. It catalogs
 * the example seller, so search can find it (E-25), and starts the search model beside it. Its
 * log goes to stderr, so a refused or failed settlement shows its cause.
 */
export async function startFacilitator(databaseUrl: string) {
  const key = Keypair.random();
  await friendbot(key.publicKey());

  const server = new rpc.Server(RPC_URL);
  const channel = Keypair.random();
  const setup = buildCreateChannelsTx({
    funder: await server.getAccount(key.publicKey()),
    signer: key.publicKey(),
    channels: [channel],
    networkPassphrase: Networks.TESTNET,
  });
  setup.sign(key, channel);
  const sent = await server.sendTransaction(setup);
  if (sent.status !== "PENDING") throw new Error(`channel setup ${sent.status}`);
  const created = await server.pollTransaction(sent.hash);
  if (created.status !== "SUCCESS") throw new Error(`channel setup ${created.status}`);

  const openbao = await fakeOpenBao(key);
  const searchModel = await startSearchModel();
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...signerEnv(key.publicKey(), openbao.socketPath),
      DATABASE_URL: databaseUrl,
      CLIENT_IP: "socket",
      CHANNELS: channel.publicKey(),
      RPC_URLS: RPC_URL,
      SEARCH_MODEL_URL: searchModel.url,
      PORT: "0",
      LISTEN_HOST: "127.0.0.1",
      // The example seller runs on this machine; without it the catalog drops its listing (0054).
      CATALOG_LIST_LOCAL: "true",
    },
  });
  const url = await new Promise<string>((resolve, reject) => {
    let output = "";
    const read = (chunk: Buffer) => {
      process.stderr.write(chunk);
      output += chunk.toString();
      const listening = /"event":"listening","port":(\d+)/.exec(output);
      if (listening) resolve(`http://127.0.0.1:${listening[1]}`);
    };
    child.stdout.on("data", read);
    child.stderr.on("data", read);
    child.on("exit", (code) => reject(new Error(`facilitator exited ${code}: ${output}`)));
  });
  // The example seller's API key, issued by the operator's script: `/verify` and `/settle` need one.
  const issued = execFileSync(process.execPath, [KEYS, "issue", "e2e"], {
    env: { DATABASE_URL: databaseUrl },
    encoding: "utf8",
  });
  const apiKey = /^key: (.+)$/m.exec(issued)?.[1];
  if (!apiKey) throw new Error("the key script printed no key");
  return {
    url,
    apiKey,
    async stop() {
      if (child.exitCode === null) {
        child.kill();
        await once(child, "exit");
      }
      openbao.close();
      await searchModel.stop();
    },
  };
}
