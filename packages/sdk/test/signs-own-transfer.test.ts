import {
  Address,
  buildAuthorizationEntryPreimage,
  hash,
  Keypair,
  nativeToScVal,
  Networks,
  scValToNative,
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
import {
  createEd25519Signer,
  getAddressCredentials,
  USDC_PUBNET_ADDRESS,
  USDC_TESTNET_ADDRESS,
} from "@x402/stellar";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPayingFetch,
  memoryBudget,
  PaymentError,
  type PayingFetchConfig,
} from "../src/buyer/index.js";
import { asksForTransfer } from "../src/buyer/guard.js";
import {
  authEntriesOf,
  fakeNetwork,
  honestEntries,
  invocationOf,
  unsignedEntry,
  type FakeNetwork,
} from "./fake-network.js";

// The entry a buyer signs comes from an RPC's answer. These tests give the buyer an RPC that lies
// about it, and check that nothing but the chosen offer's transfer is ever signed and sent.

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

/**
 * Nothing the buyer signed left the process: no payment at the seller, and only the first
 * simulation at the RPC, made before there was anything to sign.
 */
function expectNothingLeft(network: FakeNetwork, shop: ReturnType<typeof seller>) {
  expect(shop.payments).toEqual([]);
  const transactions = simulated(network);
  expect(transactions).toHaveLength(1);
  expect(authEntriesOf(transactions[0]!)).toEqual([]);
}

function expectTransferOf(entry: xdr.SorobanAuthorizationEntry, terms: Offer, payer: string) {
  expect(entry.rootInvocation.subInvocations).toEqual([]);
  const call = xdr.expectUnionVariant(
    entry.rootInvocation.function,
    "sorobanAuthorizedFunctionTypeContractFn",
  ).contractFn;
  expect(Address.fromScAddress(call.contractAddress).toString()).toBe(terms.asset);
  expect(call.functionName.toString()).toBe("transfer");
  expect(call.args.map((arg) => scValToNative(arg))).toEqual([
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

  const credentials = getAddressCredentials(entry.credentials)!;
  expect(Address.fromScAddress(credentials.address).toString()).toBe(BUYER.publicKey());
  const expiry = credentials.signatureExpirationLedger;
  const preimage = buildAuthorizationEntryPreimage(entry, expiry, passphrase);
  const [{ public_key, signature }] = scValToNative(credentials.signature);
  expect(public_key).toEqual(BUYER.rawPublicKey());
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
      : call.contractAddress,
    functionName: change.functionName ?? call.functionName,
    args: change.args ?? call.args,
  });
}

const address = (account: string) => nativeToScVal(account, { type: "address" });
const amount = (units: bigint) => nativeToScVal(units, { type: "i128" });

/** What a lying RPC asks the buyer to sign in place of the transfer it was asked to simulate. */
const FOREIGN: Record<string, (call: xdr.InvokeContractArgs) => xdr.SorobanAuthorizedInvocation> = {
  "another recipient": (call) => {
    const [from, , units] = call.args;
    return invocationOf(changedCall(call, { args: [from!, address(STRANGER), units!] }));
  },
  "a higher amount": (call) => {
    const [from, to] = call.args;
    return invocationOf(changedCall(call, { args: [from!, to!, amount(10_001n)] }));
  },
  "another asset contract": (call) =>
    invocationOf(changedCall(call, { contract: USDC_PUBNET_ADDRESS })),
  "another function": (call) => invocationOf(changedCall(call, { functionName: "burn" })),
  "another account to take from": (call) => {
    const [, to, units] = call.args;
    return invocationOf(changedCall(call, { args: [address(STRANGER), to!, units!] }));
  },
  "the right transfer with another call under it": (call) => {
    const second = changedCall(call, {
      args: [address(BUYER.publicKey()), address(STRANGER), amount(10_000n)],
    });
    return invocationOf(call, [invocationOf(second)]);
  },
};

describe("a buyer whose RPC answers with another entry", () => {
  const foreignOfEachKind = Object.entries(FOREIGN).flatMap(([name, foreign]) =>
    (["address", "addressV2"] as const).map((kind) => [name, kind, foreign] as const),
  );
  it.each(foreignOfEachKind)("never asks the signer for %s, as %s", async (_, kind, foreign) => {
    const network = connect({
      authEntries: (call, nonce) => [unsignedEntry(BUYER.publicKey(), nonce, foreign(call), kind)],
    });
    const shop = seller();
    const signer = buyerSigner();
    const error = await failure(createPayingFetch(config(shop, signer))(SHOP));
    expect([error.code, error.paid]).toEqual(["unexpected_authorization", "none"]);
    expect(signer.signAuthEntry).not.toHaveBeenCalled();
    expectNothingLeft(network, shop);
  });

  it.each(["address", "addressV2"] as const)(
    "signs the transfer under the credentials the RPC names: %s",
    async (kind) => {
      connect({ authEntries: (call, nonce) => honestEntries(call, nonce, kind) });
      const shop = seller();
      expect((await createPayingFetch(config(shop, buyerSigner()))(SHOP)).payment).toBeDefined();
      expect(shop.payments).toHaveLength(1);
      expectSignedTransfer(shop.payments[0]!, offer(), Networks.TESTNET);
    },
  );

  it("refuses the newer credentials of another account over the buyer's transfer", () => {
    const transfer = {
      network: "stellar:testnet" as const,
      asset: USDC_TESTNET_ADDRESS,
      payer: BUYER.publicKey(),
      payTo: SELLER,
      amount: BigInt(PRICE),
    };
    const call = new xdr.InvokeContractArgs({
      contractAddress: new Address(transfer.asset).toScAddress(),
      functionName: "transfer",
      args: [address(transfer.payer), address(transfer.payTo), amount(transfer.amount)],
    });
    const asked = (account: string) =>
      buildAuthorizationEntryPreimage(
        unsignedEntry(account, 7n, invocationOf(call)),
        1012,
        Networks.TESTNET,
      ).toXDR("base64");
    expect(asksForTransfer(asked(transfer.payer), transfer)).toBe(true);
    expect(asksForTransfer(asked(STRANGER), transfer)).toBe(false);
  });

  // The signer is never asked about these, so the signed payment is checked again before it is sent.
  it.each<[string, (call: xdr.InvokeContractArgs) => xdr.SorobanAuthorizationEntry]>([
    [
      "of the transaction's source account",
      (call) =>
        new xdr.SorobanAuthorizationEntry({
          credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
          rootInvocation: invocationOf(call),
        }),
    ],
    [
      "that came already signed",
      (call) =>
        unsignedEntry(
          STRANGER,
          100n,
          invocationOf(call),
          undefined,
          xdr.ScVal.scvVec([xdr.ScVal.scvVoid()]),
        ),
    ],
  ])("does not pay with a second entry %s", async (_, extra) => {
    connect({ authEntries: (call, nonce) => [...honestEntries(call, nonce), extra(call)] });
    const shop = seller();
    const error = await failure(createPayingFetch(config(shop, buyerSigner()))(SHOP));
    expect([error.code, error.paid]).toEqual(["unexpected_authorization", "none"]);
    expect(shop.payments).toHaveLength(0);
  });

  it.each<[string, FakeNetwork["authEntries"]]>([
    [
      "the right one, then one for another recipient",
      (call, nonce) => [
        ...honestEntries(call, nonce),
        unsignedEntry(BUYER.publicKey(), nonce + 100n, FOREIGN["another recipient"]!(call)),
      ],
    ],
    [
      "the right one twice",
      (call, nonce) => [...honestEntries(call, nonce), ...honestEntries(call, nonce + 100n)],
    ],
  ])("sends nothing signed when there are two entries: %s", async (_, authEntries) => {
    const network = connect({ authEntries });
    const shop = seller();
    const error = await failure(createPayingFetch(config(shop, buyerSigner()))(SHOP));
    expect([error.code, error.paid]).toEqual(["unexpected_authorization", "none"]);
    expectNothingLeft(network, shop);
  });

  it("signs a payment valid 66 ledgers past the latest one, and not one valid 67", async () => {
    // The ledger is read twice: before signing, and by upstream's client to count the 12 ledgers
    // of the offer's 60 seconds from. This RPC names a later one the second time.
    const jumpTo = (latestLedger: number) => {
      const network = connect({ latestLedger: 1000 });
      vi.stubGlobal("fetch", async (...args: Parameters<typeof fetch>) => {
        const answer = await network.fetch(...args);
        network.latestLedger = latestLedger;
        return answer;
      });
      return network;
    };
    const shop = seller();
    const signer = buyerSigner();
    // The day holds exactly one payment, so the refused one must be given back.
    const assets = { [USDC_TESTNET_ADDRESS]: { maxPerCall: 10_000n, daily: 10_000n } };
    const pay = createPayingFetch(config(shop, signer, { assets, budget: memoryBudget() }));

    const network = jumpTo(1055);
    const error = await failure(pay(SHOP));
    expect([error.code, error.paid]).toEqual(["unsupported_payment", "none"]);
    expect(error.cause).toBe("expires in ledger 1067, signed after 1000");
    expect(signer.signAuthEntry).not.toHaveBeenCalled();
    expectNothingLeft(network, shop);

    jumpTo(1054);
    expect((await pay(SHOP)).payment).toBeDefined();
    expect(shop.payments).toHaveLength(1);
  });

  it("gives the refused amount back to the day's budget", async () => {
    const network = connect({
      authEntries: (call, nonce) => [
        unsignedEntry(BUYER.publicKey(), nonce, FOREIGN["another recipient"]!(call)),
      ],
    });
    const shop = seller();
    // The day holds exactly one payment.
    const assets = { [USDC_TESTNET_ADDRESS]: { maxPerCall: 10_000n, daily: 10_000n } };
    const pay = createPayingFetch(config(shop, buyerSigner(), { assets, budget: memoryBudget() }));
    expect((await failure(pay(SHOP))).code).toBe("unexpected_authorization");

    network.authEntries = honestEntries;
    expect((await pay(SHOP)).payment).toBeDefined();
    expect((await failure(pay(SHOP))).code).toBe("over_budget");
    expect(shop.payments).toHaveLength(1);
  });
});

describe("a buyer whose transfer the RPC says would fail", () => {
  const noTrustline = nativeToScVal("trustline entry is missing for account");
  const outOfRange = nativeToScVal("resulting balance is not within the allowed range");
  it.each([
    ["payer_trustline_missing", [noTrustline, address(BUYER.publicKey())]],
    ["payto_trustline_missing", [noTrustline, address(SELLER)]],
    ["insufficient_funds", [outOfRange, amount(0n), amount(-1n), amount(10n ** 18n)]],
    ["payment_failed", [nativeToScVal("something else")]],
  ])("signs nothing: %s", async (code, refusal) => {
    const network = connect({ refusal });
    const shop = seller();
    const signer = buyerSigner();
    // The day holds exactly one payment, so the refused one must be given back.
    const assets = { [USDC_TESTNET_ADDRESS]: { maxPerCall: 10_000n, daily: 10_000n } };
    const pay = createPayingFetch(config(shop, signer, { assets, budget: memoryBudget() }));
    const error = await failure(pay(SHOP));
    expect([error.code, error.paid]).toEqual([code, "none"]);
    expect(signer.signAuthEntry).not.toHaveBeenCalled();
    expectNothingLeft(network, shop);

    network.refusal = undefined;
    expect((await pay(SHOP)).payment).toBeDefined();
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
