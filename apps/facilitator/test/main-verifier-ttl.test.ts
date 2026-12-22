import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { LINK_VERIFIER } from "../src/links/c-proof.js";
import { main } from "../src/main.js";
import { testDatabase } from "./database.js";
import { signerEnv } from "./fake-openbao.js";
import { hardened, rpcStub } from "./rpc-stub.js";

/**
 * `main()` runs the link verifier's TTL watch (task 0015 slice 5 PR 2, decision 6): it starts the
 * watch `compose()` made and closes it on shutdown. Without the start, the gauge never gets a
 * reading and no alarm can fire; without the close, the daily timer outlives the process's other
 * parts. The watch itself is `link-verifier-ttl.test.ts`'s (review of #416).
 */
type TtlModule = typeof import("../src/links/verifier-ttl.js");
const watches: { verifier: string; started: number; closed: number }[] = [];
vi.mock("../src/links/verifier-ttl.js", async (importActual) => {
  const actual = await importActual<TtlModule>();
  const createVerifierTtlWatch: TtlModule["createVerifierTtlWatch"] = (deps) => {
    const watch = actual.createVerifierTtlWatch(deps);
    const seen = { verifier: deps.verifier, started: 0, closed: 0 };
    watches.push(seen);
    return {
      ...watch,
      start() {
        seen.started += 1;
        watch.start();
      },
      close() {
        seen.closed += 1;
        watch.close();
      },
    };
  };
  return { ...actual, createVerifierTtlWatch };
});

const db = testDatabase();
const facilitator = Keypair.random().publicKey();
const env = {
  DATABASE_URL: db.urlFor(db.schema),
  ...signerEnv(facilitator),
  CLIENT_IP: "socket",
  CHANNELS: Keypair.random().publicKey(),
  PORT: "0",
  LISTEN_HOST: "127.0.0.1",
  LOG_LEVEL: "error",
  SEARCH_MODEL_URL: "http://127.0.0.1:9",
};

// `main()` checks every channel at startup; the stub has no contract, so the watch reads none.
let rpc: Awaited<ReturnType<typeof rpcStub>>;
beforeAll(async () => {
  rpc = await rpcStub({
    [env.CHANNELS]: hardened(facilitator),
    // The fee account, holding the float (ADR 0013): above the balance floor.
    [facilitator]: { signers: [], masterWeight: 1, balance: 1_000_000_000n },
  });
});
afterAll(() => rpc.close());

describe("main() and the link verifier's TTL watch (slice 5 PR 2, decision 6)", () => {
  it("starts testnet's watch once it serves, and closes it on shutdown", async () => {
    const app = await main({ ...env, RPC_URLS: rpc.url }, { write: () => {} });
    try {
      expect(watches).toEqual([
        { verifier: LINK_VERIFIER["stellar:testnet"], started: 1, closed: 0 },
      ]);
    } finally {
      await app.close();
    }
    expect(watches).toEqual([
      { verifier: LINK_VERIFIER["stellar:testnet"], started: 1, closed: 1 },
    ]);
  });
});
