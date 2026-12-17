/**
 * Testnet run of 0015's third and fourth slices: `/settle` settles a self-managed `upto` payment
 * through the pool, and a facilitator-delegated one for the payTo's owner. A facilitator built by
 * `main()` with `UPTO_VERIFY=true`, real entries signed by fresh friendbot accounts for the
 * canonical UptoProxy and testnet's XLM SAC: the client signs its `settle_upto` entry for a maximum,
 * the seller signs its own entry for the actual amount, and the balances on chain show what moved.
 *
 * 1. `/verify` at the maximum, then `/settle` at 300 of 1000: success with `amount` and a hash; the
 *    client's balance falls by 300 and the seller's rises by 300.
 * 2. The same payment again: `…_already_settled`. The same client entry at 500, with the seller's
 *    entry for 500: `invalid_upto_stellar_payload_nonce_used` (decisions 10, 11).
 * 3. A zero amount: success, `transaction: ""`, `amount: "0"`, no balance moves (decision 4).
 * 4. 1001 of 1000: `…_settlement_exceeds_amount` and no record, so the seller's corrected 1000
 *    then settles the same entry (decision 7).
 * 5. The seller's entry signed by another key: the host refuses it, answered as the seller's
 *    `…_receiver_authorization` (decision 11); the properly signed entry then settles.
 * 6. A seller entry expiring next ledger: `…_receiver_authorization` before the claim (AD-22).
 * 7. Facilitator-delegated (slice 4): the seller's key is issued and linked to its payTo by the
 *    operator's `keys link`. With no key, `/settle` answers 401; the client's own key at 0 and a
 *    stranger's key at the ceiling are refused `settle_upto_stellar_caller_not_payto_owner`, and
 *    the seller's key then settles the same entry at 300: the facilitator signs the fee account's
 *    entry, the client's balance falls by 300 and the seller's rises by 300. A repeat is
 *    `…_already_settled`. The run unlinks the payTo and revokes its three keys at the end, also
 *    after a failure, so the database it outlives keeps none of them.
 *
 * Env: DATABASE_URL, a migrated PostgreSQL (`pnpm migrate`), required. The search model is built
 * first (`pnpm --filter @stellar-x402/search-model build`). Every account is a fresh
 * friendbot-funded one, printed by address only.
 *
 *   cd apps/facilitator && npx tsx test/live/upto-settle.ts
 *
 * The results go to `test/live/results/upto-settle-testnet.json`. Testnet only.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  Account,
  Address,
  Keypair,
  Networks,
  authorizeEntry,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { buildCreateChannelsTx, readAccountEntry } from "@stellar-x402/signer-pool";
import type { PaymentRequirements, SettleResponse, VerifyResponse } from "@x402/core/types";
import { Agent, fetch } from "undici";
import { keysMain, main } from "../../src/main.js";
import { settleArgs } from "../../src/settlement/simulate-upto.js";
import {
  UPTO_PROXY,
  clientInvocation,
  createCloseTimeReader,
  type UptoTerms,
} from "../../src/settlement/verify-upto.js";
import { fakeOpenBao, signerEnv } from "../fake-openbao.js";
import { startSearchModel } from "../search-model.js";

const XLM_SAC_TESTNET = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const RPC_URL = "https://soroban-testnet.stellar.org";
const network = "stellar:testnet";
const proxy = UPTO_PROXY[network]!;
const TIMEOUT = 300;
const MAX = 1000n;
const server = new rpc.Server(RPC_URL);
const http = new Agent({ headersTimeout: 120_000 });
const log = (message: string) => process.stderr.write(`[0015] ${message}\n`);
const write = (line: string) => process.stderr.write(line);

async function funded(): Promise<Keypair> {
  const keypair = Keypair.random();
  const response = await fetch(`https://friendbot.stellar.org/?addr=${keypair.publicKey()}`, {
    dispatcher: http,
  });
  if (!response.ok) throw new Error(`friendbot: ${response.status}`);
  return keypair;
}

/** An account's XLM in stroops, as the SAC moves it. */
async function balanceOf(address: string): Promise<bigint> {
  const entry = await readAccountEntry(server, address);
  if (!entry) throw new Error(`${address} does not exist`);
  return BigInt(entry.balance().toString());
}

const facilitator = await funded();
const client = await funded();
const seller = await funded();
const stranger = Keypair.random();

const channelKeys = [Keypair.random(), Keypair.random()];
const facilitatorEntry = await readAccountEntry(server, facilitator.publicKey());
if (!facilitatorEntry) throw new Error("the facilitator account does not exist");
const setup = buildCreateChannelsTx({
  funder: new Account(facilitator.publicKey(), facilitatorEntry.seqNum().toString()),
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

const openbao = await fakeOpenBao(facilitator);
const searchModel = await startSearchModel();
const facilitatorServer = await main(
  {
    ...signerEnv(facilitator.publicKey(), openbao.socketPath),
    SEARCH_MODEL_URL: searchModel.url,
    CLIENT_IP: "socket",
    CHANNELS: channelKeys.map((keypair) => keypair.publicKey()).join(","),
    RPC_URLS: RPC_URL,
    PORT: "0",
    LOG_LEVEL: "warn",
    DATABASE_URL: process.env.DATABASE_URL,
    UPTO_VERIFY: "true",
  },
  { write },
);

const closeSeconds = await createCloseTimeReader(server)();

/** The requirements with `amount`: the maximum at `/verify`, the actual charge at `/settle`. */
const requirementsFor = (
  amount: bigint,
  receiverAuthorizer = seller.publicKey(),
): PaymentRequirements => ({
  scheme: "upto",
  network,
  asset: XLM_SAC_TESTNET,
  amount: amount.toString(),
  payTo: seller.publicKey(),
  maxTimeoutSeconds: TIMEOUT,
  extra: { areFeesSponsored: true, receiverAuthorizer },
});

/** Terms for a payment signed now, the window as the spec builds it. */
async function termsNow(overrides: Partial<UptoTerms> = {}): Promise<UptoTerms> {
  const latest = await server.getLatestLedger();
  const now = BigInt(Number(latest.closeTime));
  return {
    token: XLM_SAC_TESTNET,
    from: client.publicKey(),
    to: seller.publicKey(),
    receiverAuthorizer: seller.publicKey(),
    maxAmount: MAX,
    paymentId: Buffer.from(Keypair.random().rawPublicKey()),
    validAfter: now - 10n,
    deadline: now + BigInt(TIMEOUT),
    allowanceExpirationLedger: latest.sequence + Math.ceil(TIMEOUT / closeSeconds),
    ...overrides,
  };
}

const unsigned = (address: string, invocation: xdr.SorobanAuthorizedInvocation) =>
  new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(address).toScAddress(),
        nonce: xdr.Int64.fromString(
          BigInt.asIntN(64, BigInt(`0x${randomBytes(8).toString("hex")}`)).toString(),
        ),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: invocation,
  });

/** The client's entry for the maximum, signed by the client. */
const clientEntry = (t: UptoTerms) =>
  authorizeEntry(
    unsigned(t.from, clientInvocation(proxy, t)),
    client,
    t.allowanceExpirationLedger,
    Networks.TESTNET,
  );

/** The seller's entry for exactly `settle_upto` at `actual`, signed by `key`. */
const sellerEntry = (
  t: UptoTerms,
  actual: bigint,
  key = seller,
  expiration = t.allowanceExpirationLedger,
) =>
  authorizeEntry(
    unsigned(
      t.receiverAuthorizer,
      new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: new Address(proxy).toScAddress(),
            functionName: "settle_upto",
            args: settleArgs(t, actual),
          }),
        ),
        subInvocations: [],
      }),
    ),
    key,
    expiration,
    Networks.TESTNET,
  );

/** The answer to a POST, whatever its status: the delegated cases read a 401. */
const postRaw = (
  route: "verify" | "settle",
  payload: Record<string, string>,
  requirements: PaymentRequirements,
  { max = MAX, key }: { max?: bigint; key?: string } = {},
) =>
  fetch(`http://127.0.0.1:${facilitatorServer.port}/${route}`, {
    dispatcher: http,
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(key !== undefined && { authorization: `Bearer ${key}` }),
    },
    body: JSON.stringify({
      x402Version: 2,
      paymentPayload: {
        x402Version: 2,
        accepted: { ...requirements, amount: max.toString() },
        payload,
      },
      paymentRequirements: requirements,
    }),
  });

/** Runs the operator's key script on this database and network; resolves what it printed. */
async function keys(...argv: string[]): Promise<string[]> {
  const lines: string[] = [];
  await keysMain(
    argv,
    { DATABASE_URL: process.env.DATABASE_URL, NETWORK: network },
    (line) => void lines.push(line),
  );
  return lines;
}
/** A new key for `operator:<name>`, as `keys issue` prints it. */
const issue = async (name: string) => {
  const key = (await keys("issue", name)).find((line) => line.startsWith("key: "));
  if (!key) throw new Error(`no key issued for ${name}`);
  return key.slice("key: ".length);
};

const post = async <T>(
  route: "verify" | "settle",
  payload: Record<string, string>,
  requirements: PaymentRequirements,
  max = MAX,
) => {
  const response = await fetch(`http://127.0.0.1:${facilitatorServer.port}/${route}`, {
    dispatcher: http,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      x402Version: 2,
      paymentPayload: {
        x402Version: 2,
        // What the client accepted: the offer at its maximum.
        accepted: { ...requirements, amount: max.toString() },
        payload,
      },
      paymentRequirements: requirements,
    }),
  });
  if (response.status !== 200) throw new Error(`/${route} answered ${response.status}`);
  return (await response.json()) as T;
};

/** `/settle` for the client's entry with the seller's entry for `actual`. */
const settle = (
  entry: xdr.SorobanAuthorizationEntry,
  receiver: xdr.SorobanAuthorizationEntry,
  actual: bigint,
  receiverAuthorizer?: string,
) =>
  post<SettleResponse>(
    "settle",
    { authorization: entry.toXDR("base64"), receiverAuthorization: receiver.toXDR("base64") },
    requirementsFor(actual, receiverAuthorizer),
  );

/** `JSON.stringify`'s replacer for the balances, which are `bigint`s. */
const bigints = (_: string, value: unknown) =>
  typeof value === "bigint" ? value.toString() : value;
const cases: Record<string, unknown>[] = [];
function record(name: string, pass: boolean, detail: Record<string, unknown>) {
  log(`${pass ? "PASS" : "FAIL"} ${name}: ${JSON.stringify(detail, bigints)}`);
  cases.push({ name, pass, ...detail });
}
/** What the run leaves in the database, undone in reverse at the end, whatever happened. */
const undo: string[][] = [];

const refusedWith = (answer: SettleResponse, reason: string) =>
  !answer.success && answer.errorReason === reason;

try {
  log(`close time ${closeSeconds} s; proxy ${proxy}`);

  log("1: verify at the maximum, then settle 300");
  const t1 = await termsNow();
  const e1 = await clientEntry(t1);
  const verified = await post<VerifyResponse>(
    "verify",
    { authorization: e1.toXDR("base64") },
    requirementsFor(MAX),
  );
  record("verify at the maximum", verified.isValid, { verify: verified });
  const before = {
    client: await balanceOf(client.publicKey()),
    seller: await balanceOf(seller.publicKey()),
  };
  const s1 = await settle(e1, await sellerEntry(t1, 300n), 300n);
  const after = {
    client: await balanceOf(client.publicKey()),
    seller: await balanceOf(seller.publicKey()),
  };
  const moved = { client: after.client - before.client, seller: after.seller - before.seller };
  record(
    "settle 300 of 1000",
    s1.success &&
      s1.amount === "300" &&
      !!s1.transaction &&
      moved.client === -300n &&
      moved.seller === 300n,
    { settle: s1, moved },
  );

  log("2: the same payment again, and the same entry at another amount");
  const again = await settle(e1, await sellerEntry(t1, 300n), 300n);
  record("repeat", refusedWith(again, "settle_exact_stellar_already_settled"), { settle: again });
  const other = await settle(e1, await sellerEntry(t1, 500n), 500n);
  record("same entry at 500", refusedWith(other, "invalid_upto_stellar_payload_nonce_used"), {
    settle: other,
  });

  log("3: a zero amount");
  const t3 = await termsNow();
  const zeroBefore = await balanceOf(client.publicKey());
  const s3 = await settle(await clientEntry(t3), await sellerEntry(t3, 0n), 0n);
  const zeroMoved = (await balanceOf(client.publicKey())) - zeroBefore;
  record("settle 0", s3.success && s3.transaction === "" && s3.amount === "0" && zeroMoved === 0n, {
    settle: s3,
    moved: zeroMoved,
  });

  log("4: over the maximum, then corrected");
  const t4 = await termsNow();
  const e4 = await clientEntry(t4);
  const over = await settle(e4, await sellerEntry(t4, MAX + 1n), MAX + 1n);
  record(
    "settle 1001 of 1000",
    refusedWith(over, "invalid_upto_stellar_payload_settlement_exceeds_amount"),
    { settle: over },
  );
  const fixed = await settle(e4, await sellerEntry(t4, MAX), MAX);
  record("corrected to 1000", fixed.success && fixed.amount === "1000", { settle: fixed });

  log("5: the seller's entry signed by another key, then properly");
  const t5 = await termsNow();
  const e5 = await clientEntry(t5);
  const forged = await settle(e5, await sellerEntry(t5, 300n, stranger), 300n);
  record(
    "seller entry signed by a stranger",
    refusedWith(forged, "invalid_upto_stellar_payload_receiver_authorization"),
    { settle: forged },
  );
  const proper = await settle(e5, await sellerEntry(t5, 300n), 300n);
  record("properly signed after", proper.success && proper.amount === "300", { settle: proper });

  log("6: a seller entry expiring next ledger");
  const t6 = await termsNow();
  const latest = (await server.getLatestLedger()).sequence;
  const short = await settle(
    await clientEntry(t6),
    await sellerEntry(t6, 300n, seller, latest + 1),
    300n,
  );
  record(
    "seller entry with one ledger left",
    refusedWith(short, "invalid_upto_stellar_payload_receiver_authorization"),
    { settle: short },
  );

  log("7: facilitator-delegated, only the payTo's owner sets the amount");
  // Names new each run: the database outlives it, and an owner has one active key.
  const run = randomBytes(4).toString("hex");
  const issued = async (name: string) => {
    const key = await issue(name);
    undo.push(["revoke", name]);
    return key;
  };
  const sellerKey = await issued(`seller-${run}`);
  const clientKey = await issued(`client-${run}`);
  const strangerKey = await issued(`stranger-${run}`);
  await keys("link", `seller-${run}`, seller.publicKey());
  undo.push(["unlink", seller.publicKey()]);
  const t7 = await termsNow({ receiverAuthorizer: facilitator.publicKey() });
  const e7 = await clientEntry(t7);
  const only = { authorization: e7.toXDR("base64") };
  const delegatedFor = (amount: bigint) => requirementsFor(amount, facilitator.publicKey());
  const verified7 = await post<VerifyResponse>("verify", only, delegatedFor(MAX));
  record("delegated verify at the maximum, keyless", verified7.isValid, { verify: verified7 });
  const keyless = await postRaw("settle", only, delegatedFor(300n));
  record("delegated settle without a key", keyless.status === 401, {
    status: keyless.status,
    body: await keyless.json(),
  });
  const answer = async (amount: bigint, key: string) =>
    (await (await postRaw("settle", only, delegatedFor(amount), { key })).json()) as SettleResponse;
  const clientZero = await answer(0n, clientKey);
  record(
    "client's own zero",
    refusedWith(clientZero, "settle_upto_stellar_caller_not_payto_owner"),
    { settle: clientZero },
  );
  const strangerMax = await answer(MAX, strangerKey);
  record(
    "stranger at the ceiling",
    refusedWith(strangerMax, "settle_upto_stellar_caller_not_payto_owner"),
    { settle: strangerMax },
  );
  const before7 = {
    client: await balanceOf(client.publicKey()),
    seller: await balanceOf(seller.publicKey()),
  };
  const owned = await answer(300n, sellerKey);
  const moved7 = {
    client: (await balanceOf(client.publicKey())) - before7.client,
    seller: (await balanceOf(seller.publicKey())) - before7.seller,
  };
  record(
    "the payTo's owner settles 300, the facilitator signing its entry",
    owned.success &&
      owned.amount === "300" &&
      !!owned.transaction &&
      moved7.client === -300n &&
      moved7.seller === 300n,
    { settle: owned, moved: moved7 },
  );
  const repeat7 = await answer(300n, sellerKey);
  record("delegated repeat", refusedWith(repeat7, "settle_exact_stellar_already_settled"), {
    settle: repeat7,
  });

  const passed = cases.filter((c) => c.pass).length;
  const results = {
    run: new Date().toISOString(),
    network,
    proxy,
    asset: XLM_SAC_TESTNET,
    ledgerCloseSeconds: closeSeconds,
    accounts: {
      facilitator: facilitator.publicKey(),
      client: client.publicKey(),
      seller: seller.publicKey(),
    },
    passed,
    total: cases.length,
    cases,
  };
  mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
  writeFileSync(
    new URL("./results/upto-settle-testnet.json", import.meta.url),
    `${JSON.stringify(results, bigints, 2)}\n`,
  );
  log(`${passed} of ${cases.length} passed`);
  if (passed !== cases.length) process.exitCode = 1;
} finally {
  // A failed undo is logged, not thrown: the rest still runs, and the run's own result stands.
  for (const argv of undo.reverse()) {
    try {
      await keys(...argv);
    } catch (error) {
      log(`keys ${argv.join(" ")} failed: ${String(error)}`);
      process.exitCode = 1;
    }
  }
  await facilitatorServer.close();
  await searchModel.stop();
  openbao.close();
  await http.close();
}
