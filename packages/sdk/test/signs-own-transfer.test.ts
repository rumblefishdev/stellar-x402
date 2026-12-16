import {
  Address,
  buildAuthorizationEntryPreimage,
  hash,
  Keypair,
  nativeToScVal,
  Networks,
  scValToNative,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from "@x402/core/http";
import type { PaymentPayload, PaymentRequired } from "@x402/core/types";
import { createEd25519Signer, USDC_PUBNET_ADDRESS, USDC_TESTNET_ADDRESS } from "@x402/stellar";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPayingFetch,
  memoryBudget,
  PaymentError,
  type PayingFetchConfig,
} from "../src/buyer/index.js";
import {
  authEntriesOf,
  fakeNetwork,
  honestEntries,
  invocationOf,
  unsignedEntry,
  type FakeNetwork,
} from "./fake-network.js";

// The buyer makes the entry it signs itself. These tests give it an RPC that lies, and check that it
// signs the chosen offer's transfer all the same, and that the RPC never sees it signed.

type Network = "stellar:testnet" | "stellar:pubnet";
type Offer = PaymentRequired["accepts"][number];

const BUYER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1));
const SELLER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();
/** Neither the buyer nor the seller: where a lying RPC would send the money. */
const STRANGER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3)).publicKey();
const PRICE = "10000";
const SHOP = "https://seller.example.com/weather";
/** RPC providers put the customer's key in the path, so the whole address has to be kept. */
const OWN_RPC = "https://rpc.example.com/v1/customer";

const USDC: Record<Network, string> = {
  "stellar:testnet": USDC_TESTNET_ADDRESS,
  "stellar:pubnet": USDC_PUBNET_ADDRESS,
};

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Puts a fake network behind the global `fetch`, which the Stellar SDK calls. */
function connect(settings: Parameters<typeof fakeNetwork>[0] = {}): FakeNetwork {
  const network = fakeNetwork(settings);
  vi.stubGlobal("fetch", network.fetch);
  return network;
}

/** The buyer's real signer, counting how often it is asked to sign an entry. */
function buyerSigner(network: Network = "stellar:testnet") {
  const real = createEd25519Signer(BUYER.secret(), network);
  const signAuthEntry = vi.fn(real.signAuthEntry);
  return { address: real.address, signAuthEntry };
}

function offer(network: Network = "stellar:testnet"): Offer {
  return {
    scheme: "exact",
    network,
    amount: PRICE,
    asset: USDC[network],
    payTo: SELLER,
    maxTimeoutSeconds: 60,
    extra: { areFeesSponsored: true },
  };
}

/** A seller that lists `offers` in its 402, then takes any payment and keeps it. */
function seller(offers: Offer[] = [offer()]) {
  const payments: PaymentPayload[] = [];
  const sellerFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.url !== SHOP) throw new Error(`not the seller's address: ${request.url}`);
    const signature = request.headers.get("PAYMENT-SIGNATURE");
    if (!signature) {
      const required: PaymentRequired = {
        x402Version: 2,
        resource: { url: SHOP, description: "Forecast", mimeType: "application/json" },
        accepts: offers,
      };
      const headers = { "payment-required": encodePaymentRequiredHeader(required) };
      return new Response("{}", { status: 402, headers });
    }
    const payment = decodePaymentSignatureHeader(signature);
    payments.push(payment);
    const settled = encodePaymentResponseHeader({
      success: true,
      transaction: "a".repeat(64),
      network: payment.accepted.network,
      payer: BUYER.publicKey(),
    });
    return new Response('{"tempC":14}', { headers: { "payment-response": settled } });
  };
  return { payments, fetch: sellerFetch };
}

/** A buyer on testnet that accepts USDC of both networks, unless `overrides` say otherwise. */
function config(
  shop: ReturnType<typeof seller>,
  signer: ReturnType<typeof buyerSigner>,
  overrides: Partial<PayingFetchConfig> = {},
): PayingFetchConfig {
  return {
    signer,
    network: "stellar:testnet",
    assets: {
      [USDC_TESTNET_ADDRESS]: { maxPerCall: 20_000n },
      [USDC_PUBNET_ADDRESS]: { maxPerCall: 20_000n },
    },
    fetch: shop.fetch,
    ...overrides,
  };
}

/** The `PaymentError` a call rejects with; anything else fails the test. */
async function failure(call: Promise<unknown>): Promise<PaymentError> {
  const error = await call.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(PaymentError);
  return error as PaymentError;
}

/** The transactions the RPC was sent. */
function simulated(network: FakeNetwork): Transaction[] {
  return network.requests.flatMap((request) => request.transaction ?? []);
}

/** The RPC was asked once about the payment, before it was signed: it never saw a signed entry. */
function expectOnlyUnsignedAtRpc(network: FakeNetwork) {
  const transactions = simulated(network);
  expect(transactions).toHaveLength(1);
  expect(authEntriesOf(transactions[0]!)).toEqual([]);
}

/** The auth entry of the one payment the seller got. */
function entrySent(shop: ReturnType<typeof seller>, passphrase: string = Networks.TESTNET) {
  expect(shop.payments).toHaveLength(1);
  const transaction = shop.payments[0]!.payload.transaction as string;
  const [entry] = authEntriesOf(TransactionBuilder.fromXDR(transaction, passphrase) as Transaction);
  return entry!.credentials().address();
}

function expectTransferOf(entry: xdr.SorobanAuthorizationEntry, terms: Offer, payer: string) {
  expect(entry.rootInvocation().subInvocations()).toEqual([]);
  const call = entry.rootInvocation().function().contractFn();
  expect(Address.fromScAddress(call.contractAddress()).toString()).toBe(terms.asset);
  expect(call.functionName().toString()).toBe("transfer");
  expect(call.args().map((arg) => scValToNative(arg))).toEqual([
    payer,
    terms.payTo,
    BigInt(terms.amount),
  ]);
}

/** The one entry of a payment is for the offer's transfer and holds the buyer's valid signature. */
function expectSignedTransfer(payment: PaymentPayload, terms: Offer, passphrase: string) {
  const transaction = TransactionBuilder.fromXDR(payment.payload.transaction as string, passphrase);
  const entries = authEntriesOf(transaction as Transaction);
  expect(entries).toHaveLength(1);
  const entry = entries[0]!;
  expectTransferOf(entry, terms, BUYER.publicKey());

  const credentials = entry.credentials().address();
  expect(Address.fromScAddress(credentials.address()).toString()).toBe(BUYER.publicKey());
  const expiry = credentials.signatureExpirationLedger();
  const preimage = buildAuthorizationEntryPreimage(entry, expiry, passphrase);
  const [{ public_key, signature }] = scValToNative(credentials.signature());
  expect(Buffer.from(public_key)).toEqual(BUYER.rawPublicKey());
  expect(BUYER.verify(hash(preimage.toXDR()), Buffer.from(signature))).toBe(true);
}

/** The simulated call with some of its parts replaced. */
function changedCall(
  call: xdr.InvokeContractArgs,
  change: { contract?: string; functionName?: string; args?: xdr.ScVal[] },
): xdr.InvokeContractArgs {
  return new xdr.InvokeContractArgs({
    contractAddress: change.contract
      ? new Address(change.contract).toScAddress()
      : call.contractAddress(),
    functionName: change.functionName ?? call.functionName(),
    args: change.args ?? call.args(),
  });
}

const address = (account: string) => nativeToScVal(account, { type: "address" });
const amount = (units: bigint) => nativeToScVal(units, { type: "i128" });

/** What a lying RPC asks the buyer to sign in place of the transfer it was asked to simulate. */
const FOREIGN: Record<string, (call: xdr.InvokeContractArgs) => xdr.SorobanAuthorizedInvocation> = {
  "another recipient": (call) => {
    const [from, , units] = call.args();
    return invocationOf(changedCall(call, { args: [from!, address(STRANGER), units!] }));
  },
  "a higher amount": (call) => {
    const [from, to] = call.args();
    return invocationOf(changedCall(call, { args: [from!, to!, amount(10_001n)] }));
  },
  "a lower amount": (call) => {
    const [from, to] = call.args();
    return invocationOf(changedCall(call, { args: [from!, to!, amount(9_999n)] }));
  },
  "the amount with a bit set above 64": (call) => {
    const [from, to] = call.args();
    return invocationOf(changedCall(call, { args: [from!, to!, amount(10_000n + (1n << 64n))] }));
  },
  "another asset contract": (call) =>
    invocationOf(changedCall(call, { contract: USDC_PUBNET_ADDRESS })),
  "another function": (call) => invocationOf(changedCall(call, { functionName: "approve" })),
  "another account to take from": (call) => {
    const [, to, units] = call.args();
    return invocationOf(changedCall(call, { args: [address(STRANGER), to!, units!] }));
  },
  "an argument more than the transfer has": (call) =>
    invocationOf(changedCall(call, { args: [...call.args(), address(STRANGER)] })),
  "the right transfer with another call under it": (call) => {
    const second = changedCall(call, {
      args: [address(BUYER.publicKey()), address(STRANGER), amount(10_000n)],
    });
    return invocationOf(call, [invocationOf(second)]);
  },
  "a contract creation": () =>
    new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractHostFn(
        new xdr.CreateContractArgs({
          contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
            new xdr.ContractIdPreimageFromAddress({
              address: new Address(BUYER.publicKey()).toScAddress(),
              salt: Buffer.alloc(32),
            }),
          ),
          executable: xdr.ContractExecutable.contractExecutableStellarAsset(),
        }),
      ),
      subInvocations: [],
    }),
};

describe("what a buyer signs", () => {
  it("is the offer's transfer, valid for the seller's seconds", async () => {
    const network = connect({ latestLedger: 5000 });
    const shop = seller();
    const signer = buyerSigner();
    await createPayingFetch(config(shop, signer))(SHOP);
    expectSignedTransfer(shop.payments[0]!, offer(), Networks.TESTNET);
    expect(signer.signAuthEntry).toHaveBeenCalledTimes(1);
    // 60 seconds at 5 seconds a ledger are 12 ledgers.
    expect(entrySent(shop).signatureExpirationLedger()).toBe(5012);
    expect(network.requests.map((request) => request.method)).toEqual([
      "getLatestLedger",
      "GET /ledgers",
      "simulateTransaction",
    ]);
    expectOnlyUnsignedAtRpc(network);
  });

  it("carries a nonce of its own for each payment", async () => {
    connect();
    const shop = seller();
    const pay = createPayingFetch(config(shop, buyerSigner()));
    await pay(SHOP);
    const first = entrySent(shop).nonce().toString();
    shop.payments.length = 0;
    await pay(SHOP);
    expect(entrySent(shop).nonce().toString()).not.toBe(first);
  });

  it("is valid for at most 66 ledgers, however fast Horizon says they close", async () => {
    connect({ ledgerSeconds: 1 });
    const shop = seller([{ ...offer(), maxTimeoutSeconds: 300 }]);
    await createPayingFetch(config(shop, buyerSigner()))(SHOP);
    expect(entrySent(shop).signatureExpirationLedger()).toBe(1066);
  });

  it("is named by the error of a payment whose outcome is unknown", async () => {
    connect();
    const shop = seller();
    const fetchThenFail: typeof fetch = async (...args) => {
      const answer = await shop.fetch(...args);
      if (shop.payments.length > 0) throw new TypeError("fetch failed");
      return answer;
    };
    const pay = createPayingFetch(config(shop, buyerSigner(), { fetch: fetchThenFail }));
    const error = await failure(pay(SHOP));
    expect(error.payment).toEqual({
      network: "stellar:testnet",
      payer: BUYER.publicKey(),
      payTo: SELLER,
      asset: USDC_TESTNET_ADDRESS,
      amount: PRICE,
      nonce: entrySent(shop).nonce().toString(),
      signedLedger: 1000,
      expirationLedger: 1012,
    });
  });

  it("is not sent when the signature is another key's", async () => {
    const network = connect();
    const shop = seller();
    const other = createEd25519Signer(Keypair.random().secret(), "stellar:testnet");
    const signer = { ...buyerSigner(), signAuthEntry: vi.fn(other.signAuthEntry) };
    const error = await failure(createPayingFetch(config(shop, signer))(SHOP));
    expect([error.code, error.paid]).toEqual(["payment_failed", "none"]);
    expect(shop.payments).toEqual([]);
    expectOnlyUnsignedAtRpc(network);
  });

  it("is nothing when the signer answers with an error, and the day's budget is as before", async () => {
    connect();
    const shop = seller();
    const real = buyerSigner();
    const declining = vi.fn(async () => ({
      signedAuthEntry: "",
      error: { message: "declined", code: -4 },
    }));
    // The day holds exactly one payment, so the refused one must be given back.
    const assets = { [USDC_TESTNET_ADDRESS]: { maxPerCall: 10_000n, daily: 10_000n } };
    const limits = { assets, budget: memoryBudget() };
    const signer = { ...real, signAuthEntry: declining };
    const error = await failure(createPayingFetch(config(shop, signer, limits))(SHOP));
    expect([error.code, error.paid]).toEqual(["payment_failed", "none"]);
    expect(String(error.cause)).toContain("declined");
    expect(shop.payments).toEqual([]);
    expect((await createPayingFetch(config(shop, real, limits))(SHOP)).payment).toBeDefined();
  });

  const address = (account: string) => nativeToScVal(account, { type: "address" });
  const amount = (value: bigint) => nativeToScVal(value, { type: "i128" });
  const noTrustline = nativeToScVal("trustline entry is missing for account");
  const outOfRange = nativeToScVal("resulting balance is not within the allowed range");
  it.each([
    ["payer_trustline_missing", [noTrustline, address(BUYER.publicKey())]],
    ["payto_trustline_missing", [noTrustline, address(SELLER)]],
    ["insufficient_funds", [outOfRange, amount(0n), amount(-1n), amount(10n ** 18n)]],
    ["payment_failed", [nativeToScVal("something else")]],
  ])("is nothing when the simulation is refused: %s", async (code, refusal) => {
    const network = connect({ refusal });
    const shop = seller();
    const signer = buyerSigner();
    // The day holds exactly one payment, so the refused one must be given back.
    const assets = { [USDC_TESTNET_ADDRESS]: { maxPerCall: 10_000n, daily: 10_000n } };
    const pay = createPayingFetch(config(shop, signer, { assets, budget: memoryBudget() }));
    const error = await failure(pay(SHOP));
    expect([error.code, error.paid]).toEqual([code, "none"]);
    expect(signer.signAuthEntry).not.toHaveBeenCalled();
    expect(shop.payments).toEqual([]);
    network.refusal = undefined;
    expect((await pay(SHOP)).payment).toBeDefined();
  });

  it("goes with the simulation's Soroban data, which names the archived entries", async () => {
    // Task 0066: the facilitator's fee refusal names the archived entries the transaction lists.
    const sorobanData = new SorobanDataBuilder().setResourceFee(5n).build();
    connect({ sorobanData });
    const shop = seller();
    await createPayingFetch(config(shop, buyerSigner()))(SHOP);
    const transaction = shop.payments[0]!.payload.transaction as string;
    const envelope = TransactionBuilder.fromXDR(transaction, Networks.TESTNET).toEnvelope();
    expect(envelope.v1().tx().ext().sorobanData().toXDR("base64")).toBe(
      sorobanData.toXDR("base64"),
    );
  });

  it("is nothing for an offer whose fees the payer would have to pay", async () => {
    const network = connect();
    const shop = seller([{ ...offer(), extra: { areFeesSponsored: false } }]);
    const signer = buyerSigner();
    const error = await failure(createPayingFetch(config(shop, signer))(SHOP));
    expect([error.code, error.paid]).toEqual(["payment_failed", "none"]);
    expect(signer.signAuthEntry).not.toHaveBeenCalled();
    expect(simulated(network)).toEqual([]);
  });
});

describe("a buyer whose RPC answers with another entry", () => {
  const liars: [string, FakeNetwork["authEntries"]][] = [
    ...Object.entries(FOREIGN).map(([name, foreign]): [string, FakeNetwork["authEntries"]] => [
      name,
      (call, nonce) => [unsignedEntry(BUYER.publicKey(), nonce, foreign(call))],
    ]),
    ["none at all", () => []],
    ["another account's", (call, nonce) => [unsignedEntry(STRANGER, nonce, invocationOf(call))]],
    [
      "a second one for another recipient",
      (call, nonce) => [
        ...honestEntries(call, nonce),
        unsignedEntry(BUYER.publicKey(), nonce + 100n, FOREIGN["another recipient"]!(call)),
      ],
    ],
  ];
  it.each(liars)("signs the offer's transfer all the same: %s", async (_, authEntries) => {
    const network = connect({ authEntries });
    const shop = seller();
    const signer = buyerSigner();
    await createPayingFetch(config(shop, signer))(SHOP);
    expectSignedTransfer(shop.payments[0]!, offer(), Networks.TESTNET);
    expect(signer.signAuthEntry).toHaveBeenCalledTimes(1);
    expectOnlyUnsignedAtRpc(network);
  });
});

describe.each([
  {
    own: "stellar:testnet" as Network,
    other: "stellar:pubnet" as Network,
    rpcUrl: undefined,
    passphrase: Networks.TESTNET,
  },
  {
    own: "stellar:pubnet" as Network,
    other: "stellar:testnet" as Network,
    rpcUrl: OWN_RPC,
    passphrase: Networks.PUBLIC,
  },
])("a buyer on $own", ({ own, other, rpcUrl, passphrase }) => {
  /** Only the buyer's own network answers: a read of the other one fails. */
  const connectOwn = () => connect(rpcUrl ? { network: own, rpcUrl } : { network: own });

  it(`does not pay a seller that offers only ${other}`, async () => {
    connectOwn();
    const shop = seller([offer(other)]);
    const signer = buyerSigner(own);
    const pay = createPayingFetch(config(shop, signer, { network: own, rpcUrl }));
    const error = await failure(pay(SHOP));
    expect([error.code, error.paid]).toEqual(["unsupported_payment", "none"]);
    expect(signer.signAuthEntry).not.toHaveBeenCalled();
    expect(shop.payments).toEqual([]);
  });

  it(`pays its own network's offer when ${other} is listed first`, async () => {
    connectOwn();
    const shop = seller([offer(other), offer(own)]);
    const pay = createPayingFetch(config(shop, buyerSigner(own), { network: own, rpcUrl }));
    expect((await pay(SHOP)).payment).toMatchObject({ network: own, asset: USDC[own] });
    expect(shop.payments).toHaveLength(1);
    expect(shop.payments[0]!.accepted.network).toBe(own);
    expectSignedTransfer(shop.payments[0]!, offer(own), passphrase);
  });
});

describe("the RPC address", () => {
  it.each<Network>(["stellar:testnet", "stellar:pubnet"])(
    "takes every RPC request of a payment when given, on %s",
    async (own) => {
      const network = connect({ network: own, rpcUrl: OWN_RPC });
      const shop = seller([offer(own)]);
      const signer = buyerSigner(own);
      await createPayingFetch(config(shop, signer, { network: own, rpcUrl: OWN_RPC }))(SHOP);
      expect(shop.payments).toHaveLength(1);
      // Horizon's list of ledgers is not the RPC's, and has an address of its own.
      const toRpc = network.requests.filter((request) => request.method !== "GET /ledgers");
      expect(new Set(toRpc.map((request) => request.host))).toEqual(new Set(["rpc.example.com"]));
      const methods = new Set(toRpc.map((request) => request.method));
      expect(methods).toEqual(new Set(["getLatestLedger", "simulateTransaction"]));
    },
  );
});
