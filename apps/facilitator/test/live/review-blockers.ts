/**
 * The blockers of the reviews of #391 and #393, on testnet. A facilitator built by `main()` with
 * `UPTO_VERIFY=true`, fresh friendbot accounts, the canonical UptoProxy and testnet's XLM SAC.
 * Some cases need a race; as `nonce-consumed-elsewhere.ts` does, the script wraps the SDK's RPC
 * methods in this process to place it, and the ledger, the host and the transactions are real.
 * A case passes when the facilitator behaves as it should, so each one fails on the head reviewed.
 *
 *   #391: deadline, junk, exactbound. #393 (delegated `upto`): v2, badseq, late.
 *   CASES=deadline,junk,exactbound LABEL=… DATABASE_URL=… npx tsx test/live/review-blockers.ts
 *   CASES=v2,badseq,late MAX_VALIDITY_LEDGERS=12 LABEL=… DATABASE_URL=… npx tsx …
 *
 * `late` needs the envelope's ledger bound well before the deadline, so a reopen can still land:
 * MAX_VALIDITY_LEDGERS=12 keeps the run short; with the default 66, set TIMEOUT=900. It passes
 * only when the pool's `resolved` for the first envelope arrives after the reopen (`racePlaced`).
 *
 * Writes `results/review-blockers-<LABEL>.json`. Use a migrated scratch database: the cases leave
 * records.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  Account,
  Address,
  FeeBumpTransaction,
  Keypair,
  Networks,
  Operation,
  Transaction,
  TransactionBuilder,
  authorizeEntry,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { buildCreateChannelsTx, readAccountEntry } from "@stellar-x402/signer-pool";
import type { PaymentRequirements, SettleResponse, VerifyResponse } from "@x402/core/types";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { Agent, fetch } from "undici";
import * as mainModule from "../../src/main.js";
import { createPool, postgresStores } from "../../src/adapters/postgres.js";
import { settlementKey } from "../../src/settlement/settle.js";
import { settleArgs } from "../../src/settlement/simulate-upto.js";
import {
  UPTO_PROXY,
  clientInvocation,
  createCloseTimeReader,
  type UptoTerms,
} from "../../src/settlement/verify-upto.js";
import { fakeOpenBao, signerEnv } from "../fake-openbao.js";
import { startSearchModel } from "../search-model.js";

const CASES = new Set((process.env.CASES ?? "deadline,junk,exactbound").split(","));
const LABEL = process.env.LABEL ?? "run";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const RPC_URL = "https://soroban-testnet.stellar.org";
const network = "stellar:testnet";
const proxy = UPTO_PROXY[network]!;
// The seller's maxTimeoutSeconds. `late` needs a deadline past the envelope's ledger bound
// (MAX_VALIDITY_LEDGERS, 66 by default, about 330 s), e.g. TIMEOUT=900.
const TIMEOUT = Number(process.env.TIMEOUT ?? 300);
const MAX = 1000n;
const server = new rpc.Server(RPC_URL);
const http = new Agent({ headersTimeout: 180_000, bodyTimeout: 180_000 });
const log = (m: string) => process.stderr.write(`[review] ${m}\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const lines: Record<string, unknown>[] = [];
const write = (line: string) => {
  try {
    lines.push(JSON.parse(line) as Record<string, unknown>);
  } catch {
    // Not a JSON line: only shown.
  }
  process.stderr.write(line);
};

// ---- RPC wrappers: armed per case, idle otherwise.
const realSim = rpc.Server.prototype.simulateTransaction;
const realSend = rpc.Server.prototype.sendTransaction;
const realGet = rpc.Server.prototype.getTransaction;
const channelKeys = [Keypair.random(), Keypair.random()];
const channels = new Set(channelKeys.map((k) => k.publicKey()));
let simHook: ((tx: Transaction) => Promise<void>) | undefined;
let sendHook:
  ((tx: FeeBumpTransaction) => Promise<rpc.Api.SendTransactionResponse | undefined>) | undefined;
let afterSendHook:
  ((tx: FeeBumpTransaction, res: rpc.Api.SendTransactionResponse) => Promise<void>) | undefined;
let getHook: ((hash: string) => Promise<void>) | undefined;
rpc.Server.prototype.simulateTransaction = async function (this: rpc.Server, tx, ...rest) {
  const t = tx as Transaction;
  // The pool's draft: a channel as source, with the ledger bound the pool sets.
  if (simHook && t instanceof Transaction && channels.has(t.source) && t.ledgerBounds) {
    const hook = simHook;
    simHook = undefined;
    await hook(t);
  }
  return realSim.call(this, tx, ...rest);
} as typeof realSim;
rpc.Server.prototype.sendTransaction = async function (this: rpc.Server, tx) {
  if (
    tx instanceof FeeBumpTransaction &&
    channels.has((tx.innerTransaction as Transaction).source)
  ) {
    if (sendHook) {
      const answer = await sendHook(tx);
      if (answer) return answer;
    }
    const res = await realSend.call(this, tx);
    if (afterSendHook) await afterSendHook(tx, res);
    return res;
  }
  return realSend.call(this, tx);
} as typeof realSend;
rpc.Server.prototype.getTransaction = async function (this: rpc.Server, hash: string) {
  if (getHook) await getHook(hash);
  return realGet.call(this, hash);
} as typeof realGet;

async function funded(): Promise<Keypair> {
  for (let i = 0; ; i++) {
    const k = Keypair.random();
    const r = await fetch(`https://friendbot.stellar.org/?addr=${k.publicKey()}`, {
      dispatcher: http,
    });
    if (r.ok) return k;
    if (i > 3) throw new Error(`friendbot: ${r.status}`);
    await sleep(3000);
  }
}
async function balanceOf(address: string): Promise<bigint> {
  const entry = await readAccountEntry(server, address);
  if (!entry) throw new Error(`${address} does not exist`);
  return BigInt(entry.balance().toString());
}

const facilitator = await funded();
const client = await funded();
const seller = await funded();
const frontRunner = await funded();

const facEntry = await readAccountEntry(server, facilitator.publicKey());
const setupTx = buildCreateChannelsTx({
  funder: new Account(facilitator.publicKey(), facEntry!.seqNum().toString()),
  signer: facilitator.publicKey(),
  channels: channelKeys,
  networkPassphrase: Networks.TESTNET,
  fee: 1000,
});
setupTx.sign(facilitator, ...channelKeys);
const created = await server.pollTransaction((await realSend.call(server, setupTx)).hash, {
  attempts: 30,
});
if (created.status !== "SUCCESS") throw new Error(`channel setup ${created.status}`);

const openbao = await fakeOpenBao(facilitator);
const searchModel = await startSearchModel();
const facilitatorServer = await mainModule.main(
  {
    ...signerEnv(facilitator.publicKey(), openbao.socketPath),
    SEARCH_MODEL_URL: searchModel.url,
    CLIENT_IP: "socket",
    CHANNELS: channelKeys.map((k) => k.publicKey()).join(","),
    RPC_URLS: RPC_URL,
    PORT: "0",
    LOG_LEVEL: "info",
    DATABASE_URL: process.env.DATABASE_URL,
    UPTO_VERIFY: "true",
    SETTLE_BUDGET_MS: "80000",
    SETTLE_TIMEOUT_MS: "80000",
    MAX_VALIDITY_LEDGERS: process.env.MAX_VALIDITY_LEDGERS ?? "66",
  },
  { write },
);
const db = createPool(process.env.DATABASE_URL!, () => {}, 2);
const records = postgresStores(db).settlements;
const closeSeconds = await createCloseTimeReader(server)();

const requirementsFor = (
  amount: bigint,
  receiverAuthorizer = seller.publicKey(),
): PaymentRequirements => ({
  scheme: "upto",
  network,
  asset: XLM,
  amount: amount.toString(),
  payTo: seller.publicKey(),
  maxTimeoutSeconds: TIMEOUT,
  extra: { areFeesSponsored: true, receiverAuthorizer },
});
async function termsNow(overrides: Partial<UptoTerms> = {}): Promise<UptoTerms> {
  const latest = await server.getLatestLedger();
  const now = BigInt(Number(latest.closeTime));
  return {
    token: XLM,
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
const randomNonce = () =>
  xdr.Int64.fromString(BigInt.asIntN(64, BigInt(`0x${randomBytes(8).toString("hex")}`)).toString());
const credentials = (address: string, v2 = false, nonce = randomNonce(), expiration = 0) => {
  const c = new xdr.SorobanAddressCredentials({
    address: new Address(address).toScAddress(),
    nonce,
    signatureExpirationLedger: expiration,
    signature: xdr.ScVal.scvVoid(),
  });
  return v2
    ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(c)
    : xdr.SorobanCredentials.sorobanCredentialsAddress(c);
};
const clientEntry = (t: UptoTerms, v2 = false) =>
  authorizeEntry(
    new xdr.SorobanAuthorizationEntry({
      credentials: credentials(t.from, v2),
      rootInvocation: clientInvocation(proxy, t),
    }),
    client,
    t.allowanceExpirationLedger,
    Networks.TESTNET,
  );
const sellerEntry = (t: UptoTerms, actual: bigint, expiration = t.allowanceExpirationLedger) =>
  authorizeEntry(
    new xdr.SorobanAuthorizationEntry({
      credentials: credentials(t.receiverAuthorizer),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: new Address(proxy).toScAddress(),
            functionName: "settle_upto",
            args: settleArgs(t, actual),
          }),
        ),
        subInvocations: [],
      }),
    }),
    seller,
    expiration,
    Networks.TESTNET,
  );
const nonceOf = (e: xdr.SorobanAuthorizationEntry) => {
  const c = e.credentials();
  return (c.switch().name === "sorobanCredentialsAddressV2" ? c.addressV2() : c.address())
    .nonce()
    .toString();
};
const keyOf = (e: xdr.SorobanAuthorizationEntry, scheme = "upto") =>
  settlementKey(network, scheme, client.publicKey(), nonceOf(e));

async function postRaw(
  route: "verify" | "settle",
  paymentPayload: unknown,
  requirements: PaymentRequirements,
  key?: string,
) {
  const r = await fetch(`http://127.0.0.1:${facilitatorServer.port}/${route}`, {
    dispatcher: http,
    method: "POST",
    headers: { "content-type": "application/json", ...(key && { authorization: `Bearer ${key}` }) },
    body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: requirements }),
  });
  const body = (await r.json()) as Record<string, unknown>;
  if (r.status !== 200) return { status: r.status, ...body } as never;
  return body as never;
}
const uptoPayload = (
  requirements: PaymentRequirements,
  payload: Record<string, string>,
  max = MAX,
) => ({
  x402Version: 2,
  accepted: { ...requirements, amount: max.toString() },
  payload,
});
const verifyUpto = (
  e: xdr.SorobanAuthorizationEntry,
  req = requirementsFor(MAX),
): Promise<VerifyResponse> =>
  postRaw("verify", uptoPayload(req, { authorization: e.toXDR("base64") }), req);
const settleSelf = (
  e: xdr.SorobanAuthorizationEntry,
  r: xdr.SorobanAuthorizationEntry,
  actual: bigint,
): Promise<SettleResponse> => {
  const req = requirementsFor(actual);
  return postRaw(
    "settle",
    uptoPayload(req, {
      authorization: e.toXDR("base64"),
      receiverAuthorization: r.toXDR("base64"),
    }),
    req,
  );
};
const settleDelegated = (
  e: xdr.SorobanAuthorizationEntry,
  actual: bigint,
  key: string,
): Promise<SettleResponse> => {
  const req = requirementsFor(actual, facilitator.publicKey());
  return postRaw("settle", uptoPayload(req, { authorization: e.toXDR("base64") }), req, key);
};
const balances = async () => ({
  client: await balanceOf(client.publicKey()),
  seller: await balanceOf(seller.publicKey()),
});
const diff = (a: { client: bigint; seller: bigint }, b: { client: bigint; seller: bigint }) => ({
  client: b.client - a.client,
  seller: b.seller - a.seller,
});
async function keys(...argv: string[]) {
  const out: string[] = [];
  await mainModule.keysMain(
    argv,
    { DATABASE_URL: process.env.DATABASE_URL, NETWORK: network },
    (l) => void out.push(l),
  );
  return out;
}

const bigints = (_: string, v: unknown) => (typeof v === "bigint" ? v.toString() : v);
const cases: Record<string, unknown>[] = [];
function record(name: string, pass: boolean, detail: Record<string, unknown>) {
  log(`${pass ? "PASS" : "FAIL"} ${name}: ${JSON.stringify(detail, bigints)}`);
  cases.push({ name, pass, ...detail });
}
const recordOf = async (key: string) => {
  const r = await records.get(key as never);
  return (
    r && {
      state: r.state,
      scheme: r.paymentRequirements.scheme,
      errorReason: r.errorReason,
      reopened: r.reopened,
      hashes: r.hashes,
    }
  );
};

// ---- exact helpers
const exactReq = (maxTimeoutSeconds: number, amount = "1000"): PaymentRequirements => ({
  scheme: "exact",
  network,
  asset: XLM,
  amount,
  payTo: seller.publicKey(),
  maxTimeoutSeconds,
  extra: { areFeesSponsored: true },
});
const exactPayer = new ExactStellarScheme(createEd25519Signer(client.secret(), network));
const pay = async (req: PaymentRequirements) => ({
  ...(await exactPayer.createPaymentPayload(2, req)),
  accepted: req,
});
async function frontRunOf(payload: Awaited<ReturnType<typeof pay>>) {
  const inner = TransactionBuilder.fromXDR(
    (payload.payload as { transaction: string }).transaction,
    Networks.TESTNET,
  ) as Transaction;
  const op = inner.operations[0] as Operation.InvokeHostFunction;
  const built = new TransactionBuilder(await server.getAccount(frontRunner.publicKey()), {
    fee: "100000",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.invokeHostFunction({ func: op.func, auth: op.auth ?? [] }))
    .setTimeout(120)
    .build();
  const tx = await server.prepareTransaction(built);
  tx.sign(frontRunner);
  return tx;
}

try {
  log(`close time ${closeSeconds} s; proxy ${proxy}; cases ${[...CASES].join(",")}`);

  if (CASES.has("deadline")) {
    log("#391 blocker 3: /verify accepts a deadline /settle refuses");
    const latest = await server.getLatestLedger();
    const now = BigInt(Number(latest.closeTime));
    const t = await termsNow({ deadline: now + 5n });
    const e = await clientEntry(t);
    const v = await verifyUpto(e);
    const before = await balances();
    const s = await settleSelf(e, await sellerEntry(t, 300n), 300n);
    const moved = diff(before, await balances());
    record(
      "deadline now+5 s: /verify refuses it as /settle does, nothing moved",
      v.isValid === false &&
        v.invalidReason === "invalid_upto_stellar_payload_expired" &&
        !s.success &&
        moved.seller === 0n,
      { verify: v, settle: s, moved },
    );
  }

  if (CASES.has("junk")) {
    log("#391 blocker 2: an unsigned exact payload burns the upto payment");
    const t = await termsNow();
    const e = await clientEntry(t);
    const v = await verifyUpto(e);
    const latest = (await server.getLatestLedger()).sequence;
    const transfer = new xdr.InvokeContractArgs({
      contractAddress: new Address(XLM).toScAddress(),
      functionName: "transfer",
      args: [
        nativeToScVal(client.publicKey(), { type: "address" }),
        nativeToScVal(seller.publicKey(), { type: "address" }),
        nativeToScVal(1n, { type: "i128" }),
      ],
    });
    const junkEntry = new xdr.SorobanAuthorizationEntry({
      credentials: credentials(
        client.publicKey(),
        false,
        xdr.Int64.fromString(nonceOf(e)),
        latest + 20,
      ),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(transfer),
        subInvocations: [],
      }),
    });
    const junkTx = new TransactionBuilder(new Account(frontRunner.publicKey(), "1"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.invokeContractFunction({
          contract: XLM,
          function: "transfer",
          args: transfer.args(),
          auth: [junkEntry],
        }),
      )
      .setTimeout(300)
      .build();
    const junkReq = exactReq(60, "0");
    const junk = await postRaw(
      "verify",
      { x402Version: 2, accepted: junkReq, payload: { transaction: junkTx.toXDR() } },
      junkReq,
    );
    const stored = await recordOf(keyOf(e, "exact"));
    const before = await balances();
    const s = await settleSelf(e, await sellerEntry(t, 300n), 300n);
    const s2 = await settleSelf(e, await sellerEntry(t, 300n), 300n);
    const v2 = await verifyUpto(e);
    const moved = diff(before, await balances());
    record(
      "junk exact /verify (no key, no signature) under the upto nonce, then the seller's upto /settle settles",
      v.isValid === true &&
        s.success === true &&
        moved.seller === 300n &&
        !s2.success &&
        v2.isValid === false,
      {
        uptoVerifyBefore: v,
        junkVerify: junk,
        exactRecordAfterJunk: stored,
        settle: s,
        repeat: s2,
        uptoVerifyAfter: v2,
        uptoRecord: await recordOf(keyOf(e)),
        moved,
      },
    );
  }

  if (CASES.has("exactbound")) {
    log("#391 blocker 1: exact, nonce used elsewhere, the pool simulating near the bound");
    const expirationOf = (p: Awaited<ReturnType<typeof pay>>) => {
      const tx = TransactionBuilder.fromXDR(
        (p.payload as { transaction: string }).transaction,
        Networks.TESTNET,
      ) as Transaction;
      const op = tx.operations[0] as Operation.InvokeHostFunction;
      return op.auth![0]!.credentials().address().signatureExpirationLedger();
    };
    const run = async (atEdge: boolean) => {
      const req = exactReq(40);
      const p = await pay(req);
      const front = await frontRunOf(p);
      const expiration = expirationOf(p);
      // At the edge: /settle's checks run with exactly SETTLE_MIN_VALIDITY_LEDGERS (2) left.
      if (atEdge)
        while ((await server.getLatestLedger()).sequence < expiration - 2) await sleep(300);
      let detail: Record<string, unknown> = {
        expiration,
        latestAtPost: (await server.getLatestLedger()).sequence,
      };
      simHook = async (tx) => {
        const started = Date.now();
        const sent = await realSend.call(server, front);
        const landed = await server.pollTransaction(sent.hash, {
          attempts: 40,
          sleepStrategy: () => 500,
        });
        const maxLedger = Number(tx.ledgerBounds!.maxLedger) - 1;
        detail = {
          ...detail,
          frontRun: sent.hash,
          frontRunStatus: landed.status,
          frontRunLedger: (landed as { ledger?: number }).ledger,
          poolMaxLedger: maxLedger,
        };
        // Stay under the RPC call's 10 s timeout.
        if (atEdge)
          while (
            (await server.getLatestLedger()).sequence + 1 < maxLedger &&
            Date.now() - started < 8500
          )
            await sleep(300);
        detail.latestAtPoolSimulation = (await server.getLatestLedger()).sequence;
      };
      const answer: SettleResponse = await postRaw("settle", p, req);
      simHook = undefined;
      return { answer, ...detail };
    };
    const early = await run(false);
    record(
      "control: front-run lands, pool simulates far from the bound -> nonce_consumed_elsewhere",
      (early.answer as SettleResponse).errorReason ===
        "settle_exact_stellar_nonce_consumed_elsewhere",
      early,
    );
    const late = await run(true);
    record(
      "front-run lands, pool simulates 1 ledger before its bound -> nonce_consumed_elsewhere",
      (late.answer as SettleResponse).errorReason ===
        "settle_exact_stellar_nonce_consumed_elsewhere",
      late,
    );
  }

  let sellerKey: string | undefined;
  if (CASES.has("v2") || CASES.has("late")) {
    const run = randomBytes(4).toString("hex");
    const issued = (await keys("issue", `seller-${run}`)).find((l) => l.startsWith("key: "))!;
    sellerKey = issued.slice("key: ".length);
    await keys("link", `seller-${run}`, seller.publicKey());
  }

  if (CASES.has("v2")) {
    log("#393 blocker 1: a client entry with AddressV2 credentials, delegated");
    const delegated = (amount: bigint) => requirementsFor(amount, facilitator.publicKey());
    const tc = await termsNow({ receiverAuthorizer: facilitator.publicKey() });
    const ec = await clientEntry(tc, false);
    const b0 = await balances();
    const control = await settleDelegated(ec, 300n, sellerKey!);
    const controlMoved = diff(b0, await balances());
    const t = await termsNow({ receiverAuthorizer: facilitator.publicKey() });
    const e = await clientEntry(t, true);
    const v = await verifyUpto(e, delegated(MAX));
    const before = await balances();
    const s1 = await settleDelegated(e, 300n, sellerKey!);
    const s2 = await settleDelegated(e, 300n, sellerKey!);
    const moved = diff(before, await balances());
    record(
      "AddressV2 client: /verify refuses it, or /settle settles it (V1 control settles)",
      control.success === true &&
        (v.isValid === false || (s1.success === true && moved.seller === 300n)),
      {
        controlV1: control,
        controlMoved,
        verifyV2: v,
        settle1: s1,
        settle2: s2,
        moved,
        unsignedLogs: lines.filter((l) => l.event === "upto_receiver_entry_unsigned").length,
      },
    );
  }

  if (CASES.has("badseq")) {
    log("#393 blocker 2: txBadSeq, then the rebuild fails to sign");
    const t = await termsNow();
    const e = await clientEntry(t);
    const detail: Record<string, unknown> = {};
    sendHook = async (tx) => {
      sendHook = undefined;
      // Another process used the channel: its sequence moves on before our envelope arrives.
      const channel = (tx.innerTransaction as Transaction).source;
      const acc = await server.getAccount(channel);
      const bump = new TransactionBuilder(acc, { fee: "1000", networkPassphrase: Networks.TESTNET })
        .addOperation(
          Operation.bumpSequence({ bumpTo: (BigInt(acc.sequenceNumber()) + 10n).toString() }),
        )
        .setTimeout(60)
        .build();
      bump.sign(facilitator);
      const fb = TransactionBuilder.buildFeeBumpTransaction(
        facilitator,
        "2000",
        bump,
        Networks.TESTNET,
      );
      fb.sign(facilitator);
      const bs = await realSend.call(server, fb);
      const bl = await server.pollTransaction(bs.hash, { attempts: 30 });
      detail.channelBump = { hash: bs.hash, status: bl.status };
      // The signer goes down for the rebuild.
      openbao.status = 503;
      return undefined;
    };
    afterSendHook = async (_tx, res) => {
      afterSendHook = undefined;
      detail.firstSend = {
        status: res.status,
        hash: res.hash,
        error: res.errorResult?.result().switch().name,
      };
    };
    const before = await balances();
    const s1 = await settleSelf(e, await sellerEntry(t, 300n), 300n);
    openbao.status = undefined;
    await sleep(8000);
    const s2 = await settleSelf(e, await sellerEntry(t, 300n), 300n);
    const s3 = await settleSelf(e, await sellerEntry(t, 300n), 300n);
    const moved = diff(before, await balances());
    const tc = await termsNow();
    const ec = await clientEntry(tc);
    detail.controlNewPaymentAfterRecovery = await settleSelf(ec, await sellerEntry(tc, 300n), 300n);
    const attempts = await db
      .query("SELECT hash, state, error_code FROM settlement_hashes WHERE key = $1", [keyOf(e)])
      .catch((err: Error) => ({ rows: [String(err.message)] }));
    record(
      "txBadSeq then failed rebuild: a repeat after recovery settles, or the answer stops advising one",
      (moved.seller === 300n && (s2.success === true || s3.success === true)) ||
        (moved.seller === 0n &&
          (s3 as { extra?: { retryable?: boolean } }).extra?.retryable === false),
      {
        ...detail,
        first: s1,
        repeatAfterRecovery: s2,
        repeatAgain: s3,
        record: await recordOf(keyOf(e)),
        attempts: attempts.rows,
        moved,
      },
    );
  }

  if (CASES.has("late")) {
    log("#393 blocker 3: a late resolved for the old envelope ends the reopened claim");
    const latest = await server.getLatestLedger();
    void latest;
    const t = await termsNow({ receiverAuthorizer: facilitator.publicKey() });
    const e = await clientEntry(t);
    const key = keyOf(e);
    let hashA: string | undefined;
    let innerA: string | undefined;
    let holdPool = true;
    const detail: Record<string, unknown> = { poolReadsFailed: 0 };
    // Envelope A reaches nobody: answered as accepted, never forwarded, so it can't land.
    sendHook = async (tx) => {
      sendHook = undefined;
      hashA = tx.hash().toString("hex");
      innerA = tx.innerTransaction.hash().toString("hex");
      return {
        status: "PENDING",
        hash: hashA,
        latestLedger: (await server.getLatestLedger()).sequence,
        latestLedgerCloseTime: 0,
      } as never;
    };
    // The pool's confirmation reads of A fail (an RPC outage seen by the pool only); the sweep reads.
    getHook = async (hash) => {
      if (!holdPool || (hash !== hashA && hash !== innerA)) return;
      const stack = new Error().stack ?? "";
      if (/submitter/.test(stack) && !/reconcile/.test(stack)) {
        (detail.poolReadsFailed as number)++;
        throw new Error("induced RPC error");
      }
    };
    const before = await balances();
    const first = await settleDelegated(e, 300n, sellerKey!);
    detail.first = first;
    // Wait for the sweep to end the record past A's bound.
    for (let i = 0; i < 120; i++) {
      const r = await recordOf(key);
      if (!r) throw new Error(`no record after the first /settle: ${JSON.stringify(first)}`);
      if (r && r.state !== "signed" && r.state !== "pending" && r.state !== "claimed") break;
      await sleep(5000);
    }
    detail.afterSweep = await recordOf(key);
    // Past the pool's dueAt (its time bound + 30 s): its submit has answered `pending`, so its
    // confirmation now ends only through a `resolved` event.
    await sleep(45_000);
    // B: the repeat reopens; before B is forwarded, the pool's reads of A recover.
    afterSendHook = undefined;
    sendHook = async (tx) => {
      sendHook = undefined;
      detail.hashB = tx.hash().toString("hex");
      holdPool = false;
      await sleep(7000);
      return undefined;
    };
    const repeat = await settleDelegated(e, 300n, sellerKey!);
    await sleep(15000);
    const moved = diff(before, await balances());
    const final = await recordOf(key);
    const bOnChain = detail.hashB ? await realGet.call(server, detail.hashB as string) : undefined;
    // The race is placed only when the pool's `resolved` for A arrives after the reopen: without
    // it the case says nothing either way.
    const reopenedAt = lines.findIndex(
      (l) => l.event === "settlement_reopened" && l.settlementKey === key,
    );
    const racePlaced =
      reopenedAt >= 0 &&
      lines.some(
        (l, i) =>
          i > reopenedAt &&
          l.event === "settlement_resolved" &&
          (l.transaction === hashA || l.transaction === innerA),
      );
    record(
      "late resolved(A) after the reopen: B lands and the record ends as success",
      racePlaced &&
        bOnChain?.status === "SUCCESS" &&
        moved.seller === 300n &&
        final?.state === "success",
      {
        racePlaced,
        ...detail,
        repeat,
        final,
        bOnChain: bOnChain?.status,
        moved,
        logs: lines
          .filter((l) =>
            /landed_after|settlement_resolved|reopened|swept|expired/.test(String(l.event)),
          )
          .map((l) => ({
            event: l.event,
            state: l.state,
            reason: l.errorReason,
            tx: l.transaction,
          })),
      },
    );
    getHook = undefined;
  }

  const results = {
    run: new Date().toISOString(),
    label: LABEL,
    network,
    proxy,
    accounts: {
      facilitator: facilitator.publicKey(),
      client: client.publicKey(),
      seller: seller.publicKey(),
    },
    cases,
  };
  const dir = new URL("./results/", import.meta.url);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    new URL(`review-blockers-${LABEL}.json`, dir),
    `${JSON.stringify(results, bigints, 2)}\n`,
  );
  log(`done: ${cases.filter((c) => c.pass).length} of ${cases.length} passed`);
} finally {
  await facilitatorServer.close();
  await searchModel.stop();
  openbao.close();
  await db.end();
  await http.close();
}
