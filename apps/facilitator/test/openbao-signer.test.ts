import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Account,
  Address,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  hash,
  nativeToScVal,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthEntryRefusedError, openBaoSigner } from "../src/adapters/openbao-signer.js";
import { SignerError } from "../src/adapters/openbao-transit.js";
import { memoryMetrics } from "../src/metrics.js";
import { receiverEntry } from "../src/settlement/receiver-entry.js";
import { clientInvocation, type UptoTerms } from "../src/settlement/verify-upto.js";
import { fakeOpenBao, type FakeOpenBao } from "./fake-openbao.js";

const KEY = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const OTHER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2));
const HOUR_S = 3_600;

const fakes: FakeOpenBao[] = [];
afterEach(() => {
  for (const fake of fakes.splice(0)) fake.close();
});
async function started(): Promise<FakeOpenBao> {
  const fake = await fakeOpenBao(KEY);
  fakes.push(fake);
  return fake;
}

function setup(fake: FakeOpenBao, clock = { now: 0 }, checkEveryMs?: number, uptoProxy?: string) {
  const metrics = memoryMetrics();
  const logs: { event: string; fields?: Record<string, unknown> }[] = [];
  const log = (event: string, fields?: Record<string, unknown>) => logs.push({ event, fields });
  const signer = openBaoSigner({
    address: KEY.publicKey(),
    socketPath: fake.socketPath,
    key: "stellar-testnet",
    keyVersion: 1,
    roleId: "role",
    secretId: "secret",
    network: "stellar:testnet",
    logger: { info: log, error: log },
    metrics,
    now: () => clock.now,
    ...(checkEveryMs !== undefined && { checkEveryMs }),
    ...(uptoProxy !== undefined && { uptoProxy }),
  });
  return { signer, metrics, logs, clock };
}

function transaction(): Transaction {
  return new TransactionBuilder(new Account(OTHER.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.bumpSequence({ bumpTo: "2" }))
    .setTimeout(60)
    .build();
}

async function sign(signer: ReturnType<typeof setup>["signer"], tx = transaction()) {
  const { signedTxXdr } = await signer.signTransaction(tx.toXDR(), {
    networkPassphrase: Networks.TESTNET,
  });
  return TransactionBuilder.fromXDR(signedTxXdr, Networks.TESTNET) as Transaction;
}

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (e: unknown) => e,
  );

describe("openBaoSigner", () => {
  it("signs the transaction's hash with the pinned key version and adds the signature", async () => {
    const fake = await started();
    const { signer } = setup(fake);
    const tx = transaction();
    const signed = await sign(signer, tx);

    expect(fake.signs).toEqual([
      { name: "stellar-testnet", token: "s.token-1", input: Buffer.from(tx.hash()), keyVersion: 1 },
    ]);
    expect(signed.signatures).toHaveLength(1);
    expect(KEY.verify(tx.hash(), signed.signatures[0]!.signature)).toBe(true);
    expect(signer.address).toBe(KEY.publicKey());
    expect(signer.state()).toBe("ok");
  });

  it("refuses a signature by another key, on every signature (decision 12)", async () => {
    const fake = await started();
    const { signer, metrics } = setup(fake);
    await sign(signer);
    fake.key = OTHER;

    const error = await failure(sign(signer));
    expect(error).toBeInstanceOf(SignerError);
    expect(error).toMatchObject({ reason: "address_mismatch" });
    expect(signer.state()).toBe("failed");
    expect(
      metrics.value("signer_failures_total", { reason: "address_mismatch", step: "sign" }),
    ).toBe(1);
  });

  it("keeps a token until less than 5 minutes are left, then logs in first (decision 10)", async () => {
    const fake = await started();
    const { signer, clock } = setup(fake);
    await sign(signer);
    clock.now = (HOUR_S - 5 * 60) * 1000 - 1;
    await sign(signer);
    expect(fake.logins).toBe(1);

    clock.now = (HOUR_S - 5 * 60) * 1000;
    await sign(signer);
    expect(fake.logins).toBe(2);
    expect(fake.signs.map((s) => s.token)).toEqual(["s.token-1", "s.token-1", "s.token-2"]);
  });

  it("fails a signature when a new login fails, although the old token still lasts (decision 11)", async () => {
    const fake = await started();
    const { signer, clock, metrics } = setup(fake);
    await sign(signer);
    clock.now = (HOUR_S - 60) * 1000;
    fake.loginStatus = 400;

    expect(await failure(sign(signer))).toMatchObject({ reason: "refused" });
    expect(fake.signs).toHaveLength(1);
    expect(signer.state()).toBe("failed");
    expect(metrics.value("signer_failures_total", { reason: "refused", step: "sign" })).toBe(1);
  });

  it("shares one login between signatures that need it at once", async () => {
    const fake = await started();
    const { signer } = setup(fake);
    await Promise.all([sign(signer), sign(signer), sign(signer)]);
    expect(fake.logins).toBe(1);
  });

  it("fails a signature when the login is refused, and the next one logs in again (decision 11)", async () => {
    const fake = await started();
    const { signer, metrics } = setup(fake);
    fake.loginStatus = 400;
    expect(await failure(sign(signer))).toMatchObject({ reason: "refused" });
    expect(signer.state()).toBe("failed");
    expect(metrics.value("signer_failures_total", { reason: "refused", step: "sign" })).toBe(1);

    fake.loginStatus = undefined;
    await sign(signer);
    expect(fake.logins).toBe(1);
    expect(signer.state()).toBe("ok");
  });

  it("keeps its token after a 403, logs it, and doesn't sign again in the same call (decision 19)", async () => {
    const fake = await started();
    const { signer, logs } = setup(fake);
    await sign(signer);
    fake.status = 403;
    expect(await failure(sign(signer))).toMatchObject({ reason: "denied" });
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "signer_failed",
        fields: expect.objectContaining({ step: "sign", reason: "denied" }),
      }),
    );

    fake.status = undefined;
    await sign(signer);
    expect(fake.logins).toBe(1);
    expect(fake.signs.map((s) => s.token)).toEqual(["s.token-1", "s.token-1"]);
  });

  it.each([
    [503, "sealed"],
    [403, "denied"],
    [500, "error"],
  ])("names an answer %i as %s", async (status, reason) => {
    const fake = await started();
    const { signer } = setup(fake);
    fake.status = status;
    expect(await failure(sign(signer))).toMatchObject({ reason });
  });

  it("gives up on an OpenBao that doesn't answer within 1 s (decision 13)", async () => {
    const fake = await started();
    const { signer } = setup(fake);
    fake.hang = true;
    expect(await failure(sign(signer))).toMatchObject({ reason: "timeout" });
  });

  it("names a missing socket as unreachable", async () => {
    const fake = await started();
    const { signer } = setup({ ...fake, socketPath: join(tmpdir(), "no-such-openbao.sock") });
    expect(await failure(sign(signer))).toMatchObject({ reason: "unreachable" });
  });

  it("checks the key by signing a fixed value, and reports it in state() (decision 4)", async () => {
    const fake = await started();
    const { signer, logs } = setup(fake);
    expect(signer.state()).toBe("unchecked");
    await signer.check();
    expect(signer.state()).toBe("ok");
    // The theft procedure in docs/runbook.md finds these signatures in the audit log by this text.
    const text = createHash("sha256").update("stellar-x402 signer check").digest();
    expect(fake.signs.map(({ input }) => input)).toEqual([text]);

    fake.key = OTHER;
    await signer.check();
    expect(signer.state()).toBe("failed");
    expect(logs).toContainEqual(
      expect.objectContaining({
        event: "signer_failed",
        fields: expect.objectContaining({ step: "check", reason: "address_mismatch" }),
      }),
    );
  });

  it("checks every minute by default", async () => {
    const fake = await started();
    const { signer } = setup(fake);
    const timers = vi.spyOn(globalThis, "setTimeout");
    await signer.check();
    expect(timers.mock.calls.map(([, ms]) => ms)).toContain(60_000);
    timers.mockRestore();
    signer.close();
  });

  it("keeps checking after a pass, so a break shows without a payment", async () => {
    const fake = await started();
    const { signer } = setup(fake, undefined, 5);
    await signer.check();
    expect(signer.state()).toBe("ok");

    fake.status = 503;
    await vi.waitFor(() => expect(signer.state()).toBe("failed"));
    signer.close();
  });

  it("clears a failed signature at the next check, without another payment", async () => {
    const fake = await started();
    const { signer } = setup(fake, undefined, 50);
    await signer.check();
    fake.status = 503;
    await failure(sign(signer));
    expect(signer.state()).toBe("failed");

    fake.status = undefined;
    await vi.waitFor(() => expect(signer.state()).toBe("ok"));
    signer.close();
  });

  it("logs when signing works again after a failed check", async () => {
    const fake = await started();
    const { signer, logs } = setup(fake, undefined, 5);
    await signer.check();
    fake.status = 503;
    await vi.waitFor(() => expect(signer.state()).toBe("failed"));
    fake.status = undefined;
    await vi.waitFor(() => expect(signer.state()).toBe("ok"));
    signer.close();
    expect(logs.filter(({ event }) => event === "signer_checked")).toHaveLength(2);
  });

  it("checks again while OpenBao's socket is missing", async () => {
    const fake = await started();
    const socketPath = join(tmpdir(), "no-such-openbao.sock");
    const { signer, metrics } = setup({ ...fake, socketPath }, undefined, 5);
    await signer.check();
    await vi.waitFor(() =>
      expect(
        metrics.value("signer_failures_total", { reason: "unreachable", step: "check" }),
      ).toBeGreaterThanOrEqual(3),
    );
    signer.close();
  });

  it.each([
    ["a sealed OpenBao", (fake: FakeOpenBao) => (fake.status = 503), "sealed"],
    ["a refused login", (fake: FakeOpenBao) => (fake.loginStatus = 400), "refused"],
    ["a denied signature", (fake: FakeOpenBao) => (fake.status = 403), "denied"],
    ["another key's signature", (fake: FakeOpenBao) => (fake.key = OTHER), "address_mismatch"],
  ])("counts every failed check after %s", async (_name, broken, reason) => {
    const fake = await started();
    const { signer, metrics } = setup(fake, undefined, 5);
    broken(fake);
    await signer.check();
    await vi.waitFor(() =>
      expect(
        metrics.value("signer_failures_total", { reason, step: "check" }),
      ).toBeGreaterThanOrEqual(3),
    );
    expect(signer.state()).toBe("failed");
    signer.close();
  });

  it("logs a passed check only when the state changes", async () => {
    const fake = await started();
    const { signer, logs } = setup(fake, undefined, 5);
    await signer.check();
    await vi.waitFor(() => expect(fake.signs.length).toBeGreaterThanOrEqual(3));
    signer.close();
    expect(logs.filter(({ event }) => event === "signer_checked")).toHaveLength(1);
  });

  it("starts no new check when it is closed during one", async () => {
    const fake = await started();
    const { signer } = setup(fake, undefined, 5);
    const checking = signer.check();
    signer.close();
    await checking;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(fake.signs).toHaveLength(1);
  });

  it("stops checking again on close", async () => {
    const fake = await started();
    const { signer, metrics } = setup(fake, undefined, 5);
    fake.status = 503;
    await signer.check();
    signer.close();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(metrics.value("signer_failures_total", { reason: "sealed", step: "check" })).toBe(1);
  });
});

describe("openBaoSigner.signAuthEntry (ADR 0017, 0015 slice 4)", () => {
  const proxy = StrKey.encodeContract(Buffer.alloc(32, 3));
  const client = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4));
  const terms: UptoTerms = {
    token: StrKey.encodeContract(Buffer.alloc(32, 5)),
    from: client.publicKey(),
    to: OTHER.publicKey(),
    receiverAuthorizer: KEY.publicKey(),
    maxAmount: 1000n,
    paymentId: Buffer.alloc(32, 1),
    validAfter: 1n,
    deadline: 2n,
    allowanceExpirationLedger: 1_060,
  };
  const clientEntry = (v2 = false) => {
    const credentials = new xdr.SorobanAddressCredentials({
      address: new Address(client.publicKey()).toScAddress(),
      nonce: xdr.Int64.fromString("42"),
      signatureExpirationLedger: 1_060,
      signature: xdr.ScVal.scvVoid(),
    });
    return new xdr.SorobanAuthorizationEntry({
      credentials: v2
        ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(credentials)
        : xdr.SorobanCredentials.sorobanCredentialsAddress(credentials),
      rootInvocation: clientInvocation(proxy, terms),
    });
  };
  const opts = (expirationLedger = 1_050, v2 = false) => ({
    clientEntry: clientEntry(v2),
    expirationLedger,
    networkPassphrase: Networks.TESTNET,
  });

  it("signs the fee account's settle_upto entry with the key, valid until the bound", async () => {
    const fake = await started();
    const { signer } = setup(fake, undefined, undefined, proxy);
    const signed = await signer.signAuthEntry(receiverEntry(proxy, terms, 300n, 9n), opts());
    const credentials = xdr.expectUnionVariant(
      signed.credentials,
      "sorobanCredentialsAddress",
    ).address;
    expect(credentials.signatureExpirationLedger).toBe(1_050);
    expect(credentials.nonce.toString()).toBe("9");
    // The signature is the key's over the entry's preimage, the one the host checks.
    const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
      new xdr.HashIdPreimageSorobanAuthorization({
        networkId: hash(Buffer.from(Networks.TESTNET)),
        nonce: credentials.nonce,
        signatureExpirationLedger: 1_050,
        invocation: signed.rootInvocation,
      }),
    );
    expect(fake.signs.map((s) => s.input)).toEqual([Buffer.from(hash(preimage.toXDR()))]);
    expect(signer.state()).toBe("ok");
  });

  // `/verify` accepts a client entry with `AddressV2` credentials (CAP-71), so the signer must too:
  // otherwise a payment that passed `/verify` could never settle (review of #393, decision 4).
  it("signs for a client entry with AddressV2 credentials", async () => {
    const fake = await started();
    const { signer } = setup(fake, undefined, undefined, proxy);
    const signed = await signer.signAuthEntry(
      receiverEntry(proxy, terms, 300n, 9n),
      opts(1_050, true),
    );
    expect(
      xdr.expectUnionVariant(signed.credentials, "sorobanCredentialsAddress").address
        .signatureExpirationLedger,
    ).toBe(1_050);
    expect(fake.signs).toHaveLength(1);
  });

  it("refuses an expiry after a V2 client entry's", async () => {
    const fake = await started();
    const { signer } = setup(fake, undefined, undefined, proxy);
    const error = await failure(
      signer.signAuthEntry(receiverEntry(proxy, terms, 300n), opts(1_061, true)),
    );
    expect(error).toBeInstanceOf(AuthEntryRefusedError);
    expect((error as Error).message).toContain("is after the client's 1060");
    expect(fake.signs).toEqual([]);
  });

  const transfer = () => {
    const entry = receiverEntry(proxy, terms, 300n);
    Object.assign(entry, {
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: new Address(terms.token).toScAddress(),
            functionName: "transfer",
            args: [],
          }),
        ),
        subInvocations: [],
      }),
    });
    return entry;
  };
  const withSubInvocation = () => {
    const entry = receiverEntry(proxy, terms, 300n);
    Object.assign(entry.rootInvocation, { subInvocations: [transfer().rootInvocation] });
    return entry;
  };
  const otherProxy = () => receiverEntry(StrKey.encodeContract(Buffer.alloc(32, 6)), terms, 300n);
  const otherAddress = () =>
    receiverEntry(proxy, { ...terms, receiverAuthorizer: OTHER.publicKey() }, 300n);
  const sourceAccount = () =>
    new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: receiverEntry(proxy, terms, 300n).rootInvocation,
    });

  it.each([
    ["a SAC transfer", transfer, 1_050, "root isn't settle_upto"],
    ["an entry with a sub-invocation", withSubInvocation, 1_050, "sub-invocations"],
    ["another contract's settle_upto", otherProxy, 1_050, "isn't the UptoProxy"],
    [
      "another payment's settle_upto",
      () => receiverEntry(proxy, { ...terms, paymentId: Buffer.alloc(32, 9) }, 300n),
      1_050,
      "argument 6 isn't the client's",
    ],
    [
      "a settle_upto to another payTo",
      () => receiverEntry(proxy, { ...terms, to: client.publicKey() }, 300n),
      1_050,
      "argument 2 isn't the client's",
    ],
    [
      "an actual amount over the client's maximum",
      () => receiverEntry(proxy, terms, 1001n),
      1_050,
      "isn't from 0 to the client's maximum",
    ],
    ["another address's entry", otherAddress, 1_050, "address isn't"],
    ["a source-account entry", sourceAccount, 1_050, "isn't an address entry"],
    [
      "an expiry after the client's",
      () => receiverEntry(proxy, terms, 300n),
      1_061,
      "after the client's",
    ],
  ])("refuses %s, without asking OpenBao", async (_name, entry, expiry, message) => {
    const fake = await started();
    const { signer } = setup(fake, undefined, undefined, proxy);
    const error = await failure(signer.signAuthEntry(entry(), opts(expiry)));
    expect(error).toBeInstanceOf(AuthEntryRefusedError);
    expect((error as Error).message).toContain(message);
    expect(fake.signs).toEqual([]);
  });

  // The check beside the fee account's key, rule by rule: a mutation of any one of them fails one
  // of these (review of #393, decision 11).
  /** The fee account's entry at 300 with argument `index` of `settle_upto` replaced by `value`. */
  const withArg = (index: number, value: xdr.ScVal) => () => {
    const entry = receiverEntry(proxy, terms, 300n);
    const fn = xdr.expectUnionVariant(
      entry.rootInvocation.function,
      "sorobanAuthorizedFunctionTypeContractFn",
    ).contractFn;
    const args = [...fn.args];
    args[index] = value;
    Object.assign(fn, { args: args });
    return entry;
  };
  const addressVal = (a: string) => new Address(a).toScVal();
  it.each([
    ["argument 0, the token", 0, addressVal(StrKey.encodeContract(Buffer.alloc(32, 8)))],
    ["argument 1, the payer", 1, addressVal(OTHER.publicKey())],
    ["argument 3, the receiver authorizer", 3, addressVal(OTHER.publicKey())],
    ["argument 4, the maximum", 4, nativeToScVal(999n, { type: "i128" })],
    ["argument 7, valid-after", 7, nativeToScVal(0n, { type: "u64" })],
    ["argument 8, the deadline", 8, nativeToScVal(3n, { type: "u64" })],
    ["argument 9, the allowance's expiry", 9, nativeToScVal(1_061, { type: "u32" })],
  ])("refuses an entry whose %s isn't the client's", async (_name, index, value) => {
    const fake = await started();
    const { signer } = setup(fake, undefined, undefined, proxy);
    const error = await failure(signer.signAuthEntry(withArg(index, value)(), opts()));
    expect(error).toBeInstanceOf(AuthEntryRefusedError);
    expect((error as Error).message).toContain(`argument ${index} isn't the client's`);
    expect(fake.signs).toEqual([]);
  });

  const nineArgs = () => {
    const entry = receiverEntry(proxy, terms, 300n);
    const fn = xdr.expectUnionVariant(
      entry.rootInvocation.function,
      "sorobanAuthorizedFunctionTypeContractFn",
    ).contractFn;
    Object.assign(fn, { args: fn.args.slice(0, 9) });
    return entry;
  };
  it.each([
    ["a settle_upto with 9 arguments", nineArgs, 1_050, "doesn't take 10 arguments"],
    [
      "an actual amount that isn't i128",
      withArg(5, nativeToScVal(300n, { type: "u64" })),
      1_050,
      "amounts aren't i128",
    ],
    [
      "a negative actual amount",
      () => receiverEntry(proxy, terms, -1n),
      1_050,
      "isn't from 0 to the client's maximum",
    ],
    ["an expiry of 0", () => receiverEntry(proxy, terms, 300n), 0, "isn't a ledger"],
    [
      "an expiry that isn't a whole ledger",
      () => receiverEntry(proxy, terms, 300n),
      1_050.5,
      "isn't a ledger",
    ],
  ])("refuses %s", async (_name, entry, expiry, message) => {
    const fake = await started();
    const { signer } = setup(fake, undefined, undefined, proxy);
    const error = await failure(signer.signAuthEntry(entry(), opts(expiry)));
    expect(error).toBeInstanceOf(AuthEntryRefusedError);
    expect((error as Error).message).toContain(message);
    expect(fake.signs).toEqual([]);
  });

  it("signs the actual amount at the client's maximum, and at 0", async () => {
    const fake = await started();
    const { signer } = setup(fake, undefined, undefined, proxy);
    await signer.signAuthEntry(receiverEntry(proxy, terms, terms.maxAmount), opts());
    await signer.signAuthEntry(receiverEntry(proxy, terms, 0n), opts());
    expect(fake.signs).toHaveLength(2);
  });

  /** The client's entry with its root's invocation changed by `change`. */
  const clientWith =
    (change: (root: xdr.SorobanAuthorizedInvocation) => void) =>
    (): xdr.SorobanAuthorizationEntry => {
      const entry = opts().clientEntry;
      change(entry.rootInvocation);
      return entry;
    };
  it.each([
    [
      "isn't settle_upto",
      clientWith((root) =>
        Object.assign(
          xdr.expectUnionVariant(root.function, "sorobanAuthorizedFunctionTypeContractFn")
            .contractFn,
          { functionName: "settle_exact" },
        ),
      ),
    ],
    [
      "is on another contract",
      clientWith((root) =>
        Object.assign(
          xdr.expectUnionVariant(root.function, "sorobanAuthorizedFunctionTypeContractFn")
            .contractFn,
          {
            contractAddress: new Address(StrKey.encodeContract(Buffer.alloc(32, 6))).toScAddress(),
          },
        ),
      ),
    ],
    [
      "has 6 arguments",
      clientWith((root) => {
        const fn = xdr.expectUnionVariant(
          root.function,
          "sorobanAuthorizedFunctionTypeContractFn",
        ).contractFn;
        Object.assign(fn, { args: fn.args.slice(0, 6) });
      }),
    ],
    [
      "approves with 3 arguments",
      clientWith((root) => {
        const fn = xdr.expectUnionVariant(
          root.subInvocations[0]!.function,
          "sorobanAuthorizedFunctionTypeContractFn",
        ).contractFn;
        Object.assign(fn, { args: fn.args.slice(0, 3) });
      }),
    ],
    ["has no approve", clientWith((root) => Object.assign(root, { subInvocations: [] }))],
    [
      "is a source-account entry",
      () =>
        new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
          rootInvocation: clientInvocation(proxy, terms),
        }),
    ],
  ])("refuses to sign when the client's entry %s", async (_name, clientEntry) => {
    const fake = await started();
    const { signer } = setup(fake, undefined, undefined, proxy);
    const error = await failure(
      signer.signAuthEntry(receiverEntry(proxy, terms, 300n), {
        ...opts(),
        clientEntry: clientEntry(),
      }),
    );
    expect(error).toBeInstanceOf(AuthEntryRefusedError);
    expect((error as Error).message).toContain(
      "client's entry isn't an address entry of settle_upto on the UptoProxy",
    );
    expect(fake.signs).toEqual([]);
  });

  it("gives each entry a random nonce, so no two consents share one", () => {
    const nonces = new Set(
      Array.from({ length: 8 }, () =>
        xdr
          .expectUnionVariant(
            receiverEntry(proxy, terms, 300n).credentials,
            "sorobanCredentialsAddress",
          )
          .address.nonce.toString(),
      ),
    );
    expect(nonces.size).toBe(8);
  });

  // The network is the signer's own, pinned at startup, not the caller's (review of #393,
  // decision 9): a caller passing another network's passphrase gets nothing signed.
  it("refuses an entry for another network than its own, before OpenBao", async () => {
    const fake = await started();
    const { signer } = setup(fake, undefined, undefined, proxy);
    const error = await failure(
      signer.signAuthEntry(receiverEntry(proxy, terms, 300n), {
        ...opts(),
        networkPassphrase: Networks.PUBLIC,
      }),
    );
    expect(error).toBeInstanceOf(AuthEntryRefusedError);
    expect((error as Error).message).toContain("another network than stellar:testnet");
    expect(fake.signs).toEqual([]);
  });

  it("refuses every entry when it wasn't given the UptoProxy", async () => {
    const fake = await started();
    const { signer } = setup(fake);
    const error = await failure(signer.signAuthEntry(receiverEntry(proxy, terms, 300n), opts()));
    expect(error).toBeInstanceOf(AuthEntryRefusedError);
    expect((error as Error).message).toContain("settles no facilitator-delegated upto");
    expect(fake.signs).toEqual([]);
  });

  it("refuses a client's entry for another receiver authorizer", async () => {
    const fake = await started();
    const { signer } = setup(fake, undefined, undefined, proxy);
    const theirs = { ...terms, receiverAuthorizer: OTHER.publicKey() };
    const entry = receiverEntry(proxy, theirs, 300n);
    Object.assign(xdr.expectUnionVariant(entry.credentials, "sorobanCredentialsAddress").address, {
      address: new Address(KEY.publicKey()).toScAddress(),
    });
    const other = opts();
    Object.assign(other.clientEntry, { rootInvocation: clientInvocation(proxy, theirs) });
    const error = await failure(signer.signAuthEntry(entry, other));
    expect((error as Error).message).toContain("client's receiver authorizer isn't");
    expect(fake.signs).toEqual([]);
  });

  it("fails with the signer's error when OpenBao signs with another key", async () => {
    const fake = await started();
    const { signer } = setup(fake, undefined, undefined, proxy);
    fake.key = OTHER;
    const error = await failure(signer.signAuthEntry(receiverEntry(proxy, terms, 300n), opts()));
    expect(error).toBeInstanceOf(SignerError);
    expect(signer.state()).toBe("failed");
  });
});
