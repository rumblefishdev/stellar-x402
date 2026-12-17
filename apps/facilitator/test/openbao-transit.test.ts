import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";
import {
  openBaoClient,
  SignerError,
  transitSignature,
  type OpenBaoClient,
  type TransitKey,
} from "../src/adapters/openbao-transit.js";
import { fakeOpenBao, type FakeOpenBao } from "./fake-openbao.js";

const KEY = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const OTHER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2));
const HASH = createHash("sha256").update("a transaction").digest();

const opened: { fake?: FakeOpenBao; client: OpenBaoClient }[] = [];
afterEach(async () => {
  for (const { fake, client } of opened.splice(0)) {
    await client.close();
    fake?.close();
  }
});

async function started(): Promise<{ fake: FakeOpenBao; client: OpenBaoClient }> {
  const fake = await fakeOpenBao(KEY);
  const client = openBaoClient(fake.socketPath);
  opened.push({ fake, client });
  return { fake, client };
}

const signer = (overrides: Partial<TransitKey> = {}): TransitKey => ({
  key: "stellar-testnet",
  keyVersion: 1,
  address: KEY.publicKey(),
  token: "s.root",
  ...overrides,
});

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (e: unknown) => e,
  );

describe("transitSignature", () => {
  it("signs the hash with the given token and pinned key version, and returns a signature the address verifies", async () => {
    const { fake, client } = await started();
    const signature = await transitSignature(client, signer(), HASH);

    expect(KEY.verify(HASH, signature)).toBe(true);
    expect(fake.signs).toEqual([{ token: "s.root", input: HASH, keyVersion: 1 }]);
  });

  it("signs with each token it's given, on one client (the move signs with two keys)", async () => {
    const { fake, client } = await started();
    await transitSignature(client, signer({ token: "s.first" }), HASH);
    await transitSignature(client, signer({ token: "s.second" }), HASH);

    expect(fake.signs.map((s) => s.token)).toEqual(["s.first", "s.second"]);
    expect(fake.logins).toBe(0);
  });

  it("refuses a signature by a key other than the address's", async () => {
    const { client } = await started();
    const error = await failure(
      transitSignature(client, signer({ address: OTHER.publicKey() }), HASH),
    );

    expect(error).toBeInstanceOf(SignerError);
    expect(error).toMatchObject({ reason: "address_mismatch" });
  });

  it("refuses an answer signed by another key version than the pinned one", async () => {
    // The fake signs as version 1, as a Transit key that wasn't rotated does.
    const { client } = await started();
    const error = await failure(transitSignature(client, signer({ keyVersion: 2 }), HASH));

    expect(error).toMatchObject({ reason: "error", message: expect.stringContaining("vault:v2:") });
  });

  it.each([
    [403, "denied"],
    [503, "sealed"],
    [400, "refused"],
    [500, "error"],
  ])("names an answer %i as %s", async (status, reason) => {
    const { fake, client } = await started();
    fake.status = status;

    expect(await failure(transitSignature(client, signer(), HASH))).toMatchObject({ reason });
  });

  it("gives up on an OpenBao that doesn't answer within 1 s", async () => {
    const { fake, client } = await started();
    fake.hang = true;

    expect(await failure(transitSignature(client, signer(), HASH))).toMatchObject({
      reason: "timeout",
    });
  });

  it("names a missing socket as unreachable", async () => {
    const client = openBaoClient(join(tmpdir(), "no-such-openbao.sock"));
    opened.push({ client });

    expect(await failure(transitSignature(client, signer(), HASH))).toMatchObject({
      reason: "unreachable",
    });
  });
});
