/**
 * Testnet run of 0015's first slice: `/verify` judges `upto` payments with `UPTO_VERIFY=true`.
 * `/settle`, in both modes, has its own run, `upto-settle.ts`. A facilitator built by `main()`,
 * real `upto` entries signed by fresh friendbot accounts for the canonical UptoProxy and testnet's XLM SAC, and a multisig account set
 * up on chain. Each valid verdict, and each refusal of a signature or a balance, is checked against
 * the chain too: an enforcing simulation of the `settle_upto` call the entry authorizes, with the
 * receiver authorizer's own signed entry (the facilitator's, ADR 0017, or the seller's), must agree
 * with `/verify`, refuse for the same kind of reason, and cost at most `upto`'s fee ceiling.
 *
 * `/verify` itself now simulates at the maximum too (slice 2): enforcing with a source-account entry
 * for a `G…` receiver authorizer (the fee account or the seller), recording for a `C…` one, then the
 * balance check. The cases below go through it on the XLM SAC.
 *
 * 1. A facilitator-delegated payment, with either kind of address credentials: valid, and the
 *    simulation passes.
 * 2. A self-managed payment, the seller as receiver authorizer: valid.
 * 3. `/settle` is `upto-settle.ts`'s.
 * 4. A multisig payer (master key weight 0, signers of weight 2 and 1, medium threshold 3): both
 *    signers → valid, and the simulation passes; one signer → refused, and the simulation fails.
 * 5. An entry signed by an unrelated key: refused, and the simulation fails.
 * 6. A tree for another maximum, a signature expiry that differs from the allowance, an allowance
 *    past the window: refused.
 * 7. A `C…` seller, a `test-wallet` that is both payTo and receiver authorizer, whose `/verify`
 *    simulation only records and checks no fee: a first payment to the wallet, then one with
 *    `AddressV2` credentials once it holds XLM, both valid; a client that can't pay the maximum,
 *    refused by the recording simulation. Two refusals come before it: a stranger's signature for
 *    the client, by `checkUpto`'s own check, and a `C…` client, for its address alone, since
 *    recording never runs its `__check_auth` (task 0146), so the chain isn't asked.
 *
 * The test wallet's wasm must be built first (no stellar-cli needed):
 *
 *   cd contracts && SOROBAN_SDK_BUILD_SYSTEM_SUPPORTS_SPEC_SHAKING_V2=1 cargo build --release \
 *     --target wasm32v1-none -p test-wallet
 *
 * Env: DATABASE_URL, a migrated PostgreSQL (`pnpm migrate`), required. The search model is built
 * first (`pnpm --filter @stellar-x402/search-model build`). Every account is a fresh
 * friendbot-funded one, printed by address only.
 *
 *   cd apps/facilitator && npx tsx test/live/upto-verify.ts
 *
 * The results go to `test/live/results/upto-verify-testnet.json`. Testnet only.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  authorizeEntry,
  hash,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { buildCreateChannelsTx, readAccountEntry } from "@stellar-x402/signer-pool";
import type { PaymentRequirements, VerifyResponse } from "@x402/core/types";
import { Agent, fetch } from "undici";
import { keysMain, main } from "../../src/main.js";
import {
  UPTO_PROXY,
  clientInvocation,
  createCloseTimeReader,
  type UptoTerms,
} from "../../src/settlement/verify-upto.js";
import { settlementInclusionFee } from "../../src/settlement/fees.js";
import { UPTO_SIMULATION_REASONS } from "../../src/settlement/simulate-upto.js";
import { registeredKey } from "../api-key.js";
import { fakeOpenBao, signerEnv } from "../fake-openbao.js";
import { startSearchModel } from "../search-model.js";

const XLM_SAC_TESTNET = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const RPC_URL = "https://soroban-testnet.stellar.org";
const network = "stellar:testnet";
const proxy = UPTO_PROXY[network]!;
const TIMEOUT = 300;
const MAX = 1000n;
// The run sets neither, so these are the config's defaults (`UPTO_MAX_FEE_STROOPS`,
// `INCLUSION_FEE_STROOPS`): what `/settle` would refuse a payment over.
const MAX_FEE = 500_000n;
const INCLUSION_FEE = BigInt(settlementInclusionFee(1000));
const server = new rpc.Server(RPC_URL);
const http = new Agent({ headersTimeout: 120_000 });
const log = (message: string) => process.stderr.write(`[0015] ${message}\n`);
const write = (line: string) => process.stderr.write(line);
// Read before any account is made, so a missing build stops the run at once.
const walletWasm = readFileSync(
  new URL("../../../../contracts/target/wasm32v1-none/release/test_wallet.wasm", import.meta.url),
);

async function funded(): Promise<Keypair> {
  const keypair = Keypair.random();
  const response = await fetch(`https://friendbot.stellar.org/?addr=${keypair.publicKey()}`, {
    dispatcher: http,
  });
  if (!response.ok) throw new Error(`friendbot: ${response.status}`);
  return keypair;
}

/** `operations` from `source`'s own account, signed by `signers`, sent and waited for. */
async function submit(source: Keypair, operations: xdr.Operation[], signers = [source]) {
  const builder = new TransactionBuilder(await server.getAccount(source.publicKey()), {
    fee: "1000",
    networkPassphrase: Networks.TESTNET,
  });
  for (const operation of operations) builder.addOperation(operation);
  const built = builder.setTimeout(120).build();
  built.sign(...signers);
  const sent = await server.sendTransaction(built);
  if (sent.status !== "PENDING") throw new Error(`send ${sent.status} ${sent.hash}`);
  const landed = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (landed.status !== "SUCCESS") throw new Error(`${sent.hash} ${landed.status}`);
  return sent.hash;
}

/** One Soroban operation from `source`, prepared, signed, sent and waited for. */
async function invoke(source: Keypair, operation: xdr.Operation, what: string) {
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
  if (sent.status !== "PENDING") throw new Error(`${what}: send ${sent.status} ${sent.hash}`);
  const landed = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (landed.status !== "SUCCESS") throw new Error(`${what}: ${sent.hash} ${landed.status}`);
  return landed;
}

const facilitator = await funded();
const client = await funded();
const seller = await funded();
const stranger = Keypair.random();
// The multisig payer: its own key at weight 0, two signers that reach medium only together.
const multisig = await funded();
const [signerA, signerB] = [Keypair.random(), Keypair.random()];
const multisigSetup = await submit(multisig, [
  Operation.setOptions({ signer: { ed25519PublicKey: signerA.publicKey(), weight: 2 } }),
  Operation.setOptions({ signer: { ed25519PublicKey: signerB.publicKey(), weight: 1 } }),
  Operation.setOptions({ masterWeight: 0, lowThreshold: 0, medThreshold: 3, highThreshold: 3 }),
]);
log(`multisig payer ${multisig.publicKey()} set up in ${multisigSetup}`);

// The contract seller and the contract client: two test wallets, each with one ed25519 owner.
const [sellerOwner, clientOwner] = [Keypair.random(), Keypair.random()];
const uploaded = await invoke(
  seller,
  Operation.uploadContractWasm({ wasm: walletWasm }),
  "upload test_wallet",
);
const walletHash = Buffer.from(scValToNative(uploaded.returnValue!) as Uint8Array);
async function walletOf(owner: Keypair): Promise<string> {
  const created = await invoke(
    seller,
    Operation.createCustomContract({
      address: Address.fromString(seller.publicKey()),
      wasmHash: walletHash,
      salt: randomBytes(32),
      constructorArgs: [xdr.ScVal.scvBytes(owner.rawPublicKey())],
    }),
    "create test_wallet",
  );
  return scValToNative(created.returnValue!) as string;
}
const sellerWallet = await walletOf(sellerOwner);
const clientWallet = await walletOf(clientOwner);
// Only the reserve: the signature is good and the balance to spend is 0.
const poor = Keypair.random();
await submit(client, [
  Operation.createAccount({ destination: poor.publicKey(), startingBalance: "1" }),
]);
log(`contract seller ${sellerWallet}, contract client ${clientWallet}`);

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

const openbao = await fakeOpenBao(facilitator);
const searchModel = await startSearchModel();
const facilitatorServer = await main(
  {
    ...signerEnv(facilitator.publicKey(), openbao.socketPath),
    RPC_URLS: RPC_URL,
    SEARCH_MODEL_URL: searchModel.url,
    CLIENT_IP: "socket",
    CHANNELS: channelKeys.map((keypair) => keypair.publicKey()).join(","),
    PORT: "0",
    LOG_LEVEL: "warn",
    DATABASE_URL: process.env.DATABASE_URL,
    UPTO_VERIFY: "true",
  },
  { write },
);
const keyName = `live-${Date.now()}`;
const apiKey = await registeredKey(facilitatorServer.stores, `operator:${keyName}`);
/** Runs the operator's `keys` commands on the same database. */
const keys = (...argv: string[]) =>
  keysMain(argv, { DATABASE_URL: process.env.DATABASE_URL, NETWORK: network }, () => {});

const requirementsFor = (
  receiverAuthorizer: string,
  payTo = seller.publicKey(),
): PaymentRequirements => ({
  scheme: "upto",
  network,
  asset: XLM_SAC_TESTNET,
  amount: MAX.toString(),
  payTo,
  maxTimeoutSeconds: TIMEOUT,
  extra: { areFeesSponsored: true, receiverAuthorizer },
});
const delegated = requirementsFor(facilitator.publicKey());

const closeSeconds = await createCloseTimeReader(server)();

/** Terms for a payment signed now, the window as the spec builds it. */
async function termsNow(from: string, overrides: Partial<UptoTerms> = {}): Promise<UptoTerms> {
  const latest = await server.getLatestLedger();
  const now = BigInt(Number(latest.closeTime));
  return {
    token: XLM_SAC_TESTNET,
    from,
    to: seller.publicKey(),
    receiverAuthorizer: facilitator.publicKey(),
    maxAmount: MAX,
    paymentId: Buffer.from(Keypair.random().rawPublicKey()),
    validAfter: now - 10n,
    deadline: now + BigInt(TIMEOUT),
    allowanceExpirationLedger: latest.sequence + Math.ceil(TIMEOUT / closeSeconds),
    ...overrides,
  };
}

const unsigned = (
  address: string,
  invocation: xdr.SorobanAuthorizedInvocation,
  kind: "sorobanCredentialsAddress" | "sorobanCredentialsAddressV2" = "sorobanCredentialsAddress",
) =>
  new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials[kind](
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

/** The client's entry, signed by one key as wallets do. */
const signedBy = (t: UptoTerms, key: Keypair, expiration = t.allowanceExpirationLedger) =>
  authorizeEntry(unsigned(t.from, clientInvocation(proxy, t)), key, expiration, Networks.TESTNET);

/** A test wallet's signer: the bare ed25519 signature its `__check_auth` takes. */
const walletSigner = (owner: Keypair) => async (_preimage: unknown, payload: Uint8Array) => ({
  signatureScVal: xdr.ScVal.scvBytes(owner.sign(payload)),
});

/** The client's entry signed by several keys, in the ascending order the host wants. */
function signedByAll(t: UptoTerms, keys: Keypair[]): xdr.SorobanAuthorizationEntry {
  const entry = unsigned(t.from, clientInvocation(proxy, t));
  const credentials = xdr.expectUnionVariant(
    entry.credentials,
    "sorobanCredentialsAddress",
  ).address;
  Object.assign(credentials, { signatureExpirationLedger: t.allowanceExpirationLedger });
  const payload = hash(
    xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
      new xdr.HashIdPreimageSorobanAuthorization({
        networkId: hash(Buffer.from(Networks.TESTNET)),
        nonce: credentials.nonce,
        signatureExpirationLedger: t.allowanceExpirationLedger,
        invocation: entry.rootInvocation,
      }),
    ).toXDR(),
  );
  const sorted = [...keys].sort((a, b) => Buffer.compare(a.rawPublicKey(), b.rawPublicKey()));
  Object.assign(credentials, {
    signature: xdr.ScVal.scvVec(
      sorted.map((key) =>
        nativeToScVal(
          { public_key: key.rawPublicKey(), signature: key.sign(payload) },
          { type: { public_key: ["symbol", null], signature: ["symbol", null] } },
        ),
      ),
    ),
  });
  return entry;
}

/** `settle_upto`'s arguments with `actual` as the amount. */
const settleArgs = (t: UptoTerms, actual: bigint) => [
  new Address(t.token).toScVal(),
  new Address(t.from).toScVal(),
  new Address(t.to).toScVal(),
  new Address(t.receiverAuthorizer).toScVal(),
  nativeToScVal(t.maxAmount, { type: "i128" }),
  nativeToScVal(actual, { type: "i128" }),
  xdr.ScVal.scvBytes(t.paymentId),
  nativeToScVal(t.validAfter, { type: "u64" }),
  nativeToScVal(t.deadline, { type: "u64" }),
  nativeToScVal(t.allowanceExpirationLedger, { type: "u32" }),
];

/**
 * What the chain says of a client's entry: an enforcing simulation of `settle_upto` at the maximum
 * with it and the receiver authorizer's own entry, signed by `receiver` (the facilitator, unless
 * the seller's wallet authorizes), sourced from a channel. Never sent.
 */
async function chainVerdict(
  t: UptoTerms,
  clientEntry: xdr.SorobanAuthorizationEntry,
  receiver: Parameters<typeof authorizeEntry>[1] = facilitator,
) {
  const args = settleArgs(t, t.maxAmount);
  const own = await authorizeEntry(
    unsigned(
      t.receiverAuthorizer,
      new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: new Address(proxy).toScAddress(),
            functionName: "settle_upto",
            args,
          }),
        ),
        subInvocations: [],
      }),
    ),
    receiver,
    t.allowanceExpirationLedger,
    Networks.TESTNET,
  );
  const call = new Contract(proxy).call("settle_upto", ...args);
  const operation = Operation.invokeHostFunction({
    func: xdr.expectUnionVariant(call.body, "invokeHostFunction").invokeHostFunctionOp.hostFunction,
    auth: [clientEntry, own],
  });
  const tx = new TransactionBuilder(await server.getAccount(channelKeys[0]!.publicKey()), {
    fee: "1000",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(operation)
    .setTimeout(60)
    .build();
  const simulated = await server.simulateTransaction(tx);
  return rpc.Api.isSimulationSuccess(simulated)
    ? { simulation: "success" as const, minResourceFee: simulated.minResourceFee }
    : { simulation: "failed" as const, error: "error" in simulated ? simulated.error : "unknown" };
}

const post = async <T>(
  route: string,
  entry: xdr.SorobanAuthorizationEntry,
  requirements: PaymentRequirements,
) => {
  const response = await fetch(`http://127.0.0.1:${facilitatorServer.port}/${route}`, {
    dispatcher: http,
    method: "POST",
    headers: { "content-type": "application/json", ...apiKey },
    body: JSON.stringify({
      x402Version: 2,
      paymentPayload: {
        x402Version: 2,
        accepted: requirements,
        payload: { authorization: entry.toXDR("base64") },
      },
      paymentRequirements: requirements,
    }),
  });
  if (response.status !== 200) throw new Error(`/${route} answered ${response.status}`);
  return (await response.json()) as T;
};

const verdict = (answer: VerifyResponse) =>
  answer.isValid ? "valid" : `${answer.invalidReason}: ${answer.invalidMessage}`;
const cases: Record<string, unknown>[] = [];
/** The host's error behind each refusal the chain is asked about. */
const CHAIN_ERRORS: Record<string, RegExp> = {
  [UPTO_SIMULATION_REASONS.missingSignature]: /Error\(Auth, InvalidAction\)/,
  // The token's: the client can't pay the maximum.
  [UPTO_SIMULATION_REASONS.simulationFailed]: /Error\(Contract, /,
};
async function run(
  name: string,
  t: UptoTerms,
  entry: xdr.SorobanAuthorizationEntry,
  expected: string,
  requirements = delegated,
  onChain: boolean | { receiver: Parameters<typeof authorizeEntry>[1] } = false,
  message = "",
) {
  const answer = await post<VerifyResponse>("verify", entry, requirements);
  const chain = onChain
    ? await chainVerdict(t, entry, onChain === true ? undefined : onChain.receiver)
    : undefined;
  const got = answer.isValid ? "valid" : answer.invalidReason;
  // The chain agrees when it accepts a valid payment `/settle` could afford, or refuses for the
  // same kind of reason: another failure would say nothing about the check.
  const agrees =
    chain === undefined ||
    (chain.simulation === "success"
      ? answer.isValid && BigInt(chain.minResourceFee) + INCLUSION_FEE <= MAX_FEE
      : !answer.isValid && (CHAIN_ERRORS[expected]?.test(chain.error) ?? false));
  // `message` tells apart refusals that share a reason.
  const pass = got === expected && agrees && (answer.invalidMessage ?? "").includes(message);
  log(
    `${pass ? "PASS" : "FAIL"} ${name}: ${verdict(answer)}${chain ? `; chain ${chain.simulation}` : ""}`,
  );
  cases.push({ name, expected, verify: answer, ...(chain && { chain }), pass });
  return answer;
}

try {
  log(`close time ${closeSeconds} s; proxy ${proxy}`);
  // `/verify` takes a facilitator-delegated payment only for a payTo its owner is linked to.
  await keys("link", keyName, seller.publicKey());

  log("1: a facilitator-delegated payment");
  const t1 = await termsNow(client.publicKey());
  const e1 = await signedBy(t1, client);
  await run("delegated, valid", t1, e1, "valid", delegated, true);
  const t1b = await termsNow(client.publicKey());
  await run(
    "delegated, AddressV2 credentials",
    t1b,
    await authorizeEntry(
      unsigned(t1b.from, clientInvocation(proxy, t1b), "sorobanCredentialsAddressV2"),
      client,
      t1b.allowanceExpirationLedger,
      Networks.TESTNET,
    ),
    "valid",
    delegated,
    true,
  );

  log("2: a self-managed payment");
  const t2 = await termsNow(client.publicKey(), { receiverAuthorizer: seller.publicKey() });
  await run(
    "self-managed, valid",
    t2,
    await signedBy(t2, client),
    "valid",
    requirementsFor(seller.publicKey()),
    { receiver: seller },
  );

  // 3: `/settle` on the delegated payment is `upto-settle.ts`'s (0015 slice 4): without a key it
  // is a 401 now, not the `unsupported_scheme` this run once checked.

  log("4: a multisig payer");
  const t4 = await termsNow(multisig.publicKey());
  await run(
    "multisig, both signers",
    t4,
    signedByAll(t4, [signerA, signerB]),
    "valid",
    delegated,
    true,
  );
  const t4b = await termsNow(multisig.publicKey());
  await run(
    "multisig, one signer below medium",
    t4b,
    signedByAll(t4b, [signerA]),
    "invalid_upto_stellar_payload_missing_payer_signature",
    delegated,
    true,
  );
  const t4c = await termsNow(multisig.publicKey());
  await run(
    "multisig, master key at weight 0",
    t4c,
    await signedBy(t4c, multisig),
    "invalid_upto_stellar_payload_missing_payer_signature",
    delegated,
    true,
  );

  log("5: an entry signed by an unrelated key");
  const t5 = await termsNow(client.publicKey());
  await run(
    "signed by a stranger",
    t5,
    await signedBy(t5, stranger),
    "invalid_upto_stellar_payload_missing_payer_signature",
    delegated,
    true,
  );

  log("6: trees and windows");
  const t6 = await termsNow(client.publicKey(), { maxAmount: MAX + 1n });
  await run(
    "tree for another maximum",
    t6,
    await signedBy(t6, client),
    "invalid_upto_stellar_payload_auth_mismatch",
  );
  const t7 = await termsNow(client.publicKey());
  await run(
    "signature expiry differs",
    t7,
    await signedBy(t7, client, t7.allowanceExpirationLedger + 1),
    "invalid_upto_stellar_signature_expiration_too_far",
  );
  const base = await termsNow(client.publicKey());
  const t8 = { ...base, allowanceExpirationLedger: base.allowanceExpirationLedger + 100 };
  await run(
    "allowance past the window",
    t8,
    await signedBy(t8, client),
    "invalid_upto_stellar_signature_expiration_too_far",
  );

  log("7: a contract seller, payTo and receiver authorizer");
  const contractSeller = requirementsFor(sellerWallet, sellerWallet);
  const toWallet = { to: sellerWallet, receiverAuthorizer: sellerWallet };
  const bySellerWallet = { receiver: walletSigner(sellerOwner) };
  const t9 = await termsNow(client.publicKey(), toWallet);
  await run(
    "contract seller, its first payment",
    t9,
    await signedBy(t9, client),
    "valid",
    contractSeller,
    bySellerWallet,
  );
  const t10 = await termsNow(client.publicKey(), toWallet);
  await run(
    "contract seller, client signed by a stranger",
    t10,
    await signedBy(t10, stranger),
    "invalid_upto_stellar_payload_missing_payer_signature",
    contractSeller,
    bySellerWallet,
    "the payer's signers don't reach its medium threshold",
  );
  const t12 = await termsNow(poor.publicKey(), toWallet);
  await run(
    "contract seller, client can't pay the maximum",
    t12,
    await signedBy(t12, poor),
    UPTO_SIMULATION_REASONS.simulationFailed,
    contractSeller,
    bySellerWallet,
  );
  await invoke(
    client,
    new Contract(XLM_SAC_TESTNET).call(
      "transfer",
      new Address(client.publicKey()).toScVal(),
      new Address(sellerWallet).toScVal(),
      nativeToScVal(MAX, { type: "i128" }),
    ),
    "fund the seller wallet",
  );
  const t13 = await termsNow(client.publicKey(), toWallet);
  await run(
    "contract seller that holds XLM, AddressV2 credentials",
    t13,
    await authorizeEntry(
      unsigned(t13.from, clientInvocation(proxy, t13), "sorobanCredentialsAddressV2"),
      client,
      t13.allowanceExpirationLedger,
      Networks.TESTNET,
    ),
    "valid",
    contractSeller,
    bySellerWallet,
  );
  const t11 = await termsNow(clientWallet, toWallet);
  await run(
    "contract seller, contract client",
    t11,
    await authorizeEntry(
      unsigned(t11.from, clientInvocation(proxy, t11)),
      walletSigner(clientOwner),
      t11.allowanceExpirationLedger,
      Networks.TESTNET,
    ),
    UPTO_SIMULATION_REASONS.simulationFailed,
    contractSeller,
    false,
    "a C… client's signature can't be checked at /verify",
  );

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
      multisig: multisig.publicKey(),
      multisigSetup,
      sellerWallet,
      clientWallet,
      walletWasmHash: walletHash.toString("hex"),
      poor: poor.publicKey(),
    },
    passed,
    total: cases.length,
    cases,
  };
  mkdirSync(new URL("./results/", import.meta.url), { recursive: true });
  writeFileSync(
    new URL("./results/upto-verify-testnet.json", import.meta.url),
    `${JSON.stringify(results, (_, value) => (typeof value === "bigint" ? value.toString() : value), 2)}\n`,
  );
  log(`${passed} of ${cases.length} passed`);
  if (passed !== cases.length) process.exitCode = 1;
} finally {
  await facilitatorServer.close();
  await searchModel.stop();
  openbao.close();
  await http.close();
  // Last, and a failure is logged, not thrown: the run's own result stands.
  try {
    await keys("unlink", seller.publicKey());
  } catch (error) {
    log(`keys unlink ${seller.publicKey()} failed: ${String(error)}`);
    process.exitCode = 1;
  }
}
