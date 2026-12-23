import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { SchemeNetworkClient } from "@x402/core/types";
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from "@x402/core/http";
import type { PaymentRequired } from "@x402/core/types";
import type { CheckRpc } from "@rumblefishdev/stellar-x402/buyer";
import {
  Account,
  Address,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { InsufficientBalanceError, TrustlineMissingError } from "@x402/stellar";

/**
 * A seller that answers 402 the way `@x402/express` does, and settles every signed retry itself:
 * the facilitator's verdict is whatever `settle` says.
 */

export const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
/** The buyer's and the seller's accounts: an address's shape, no key behind either. */
export const BUYER = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 1)).publicKey();
export const PAY_TO = "GASELLERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

export interface FakeSeller {
  url: string;
  price: string;
  asset: string;
  network: string;
  /** How long the seller asks our signed payment to stay valid. */
  maxTimeoutSeconds: number;
  /** Offers listed before the main one, in other assets or at other prices. */
  otherOffers: { asset: string; amount: string }[];
  /**
   * What the seller answers to a signed retry: settled; refused by its facilitator; no settlement
   * header; 402 again without a settlement; a settlement without a transaction; no answer in time.
   */
  settle:
    | "success"
    | "rejected"
    | "missing"
    | "refused"
    | "no-transaction"
    | "slow"
    | "error"
    | "garbled";
  /** How long the seller waits before each answer of a priced resource, unpaid and paid alike. */
  delayMs: number;
  /** Status of a settled answer. */
  paidStatus: number;
  /** The resource description in the 402 answer. */
  description: string;
  /** Changes the 402 terms before they are sent. */
  changeTerms?: (terms: PaymentRequired) => unknown;
  /** The `error` field of the 402 answer. */
  termsError?: string;
  /** `resource.serviceName` and `resource.tags` of the 402 answer. */
  serviceName?: string;
  tags?: string[];
  /** `extensions.bazaar.schema` of the 402 answer. */
  inputSchema?: unknown;
  contentType: string;
  body: string;
  /** Payment payloads received, in order. */
  payments: unknown[];
  /** Request bodies received, in order. */
  bodies: string[];
  close(): Promise<void>;
}

export async function startFakeSeller(): Promise<FakeSeller> {
  const server: Server = createServer(async (req, res) => {
    let received = "";
    for await (const chunk of req) received += String(chunk);
    seller.bodies.push(received);
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/free") {
      res.writeHead(200, { "content-type": seller.contentType }).end(seller.body);
      return;
    }
    if (url.pathname === "/slow") {
      setTimeout(() => res.writeHead(200).end("{}"), 1_000);
      return;
    }
    if (url.pathname === "/stall") {
      // Headers, then part of the body, then nothing.
      res.writeHead(200, { "content-type": "text/plain" }).write("part");
      return;
    }
    if (url.pathname === "/empty-terms") {
      res.writeHead(402, { "payment-required": Buffer.from("{}").toString("base64") }).end();
      return;
    }
    if (url.pathname === "/missing") {
      res.writeHead(404).end();
      return;
    }
    if (url.pathname === "/broken") {
      res.writeHead(500).end();
      return;
    }
    if (url.pathname === "/no-terms") {
      res.writeHead(402).end("{}");
      return;
    }
    if (url.pathname === "/redirect") {
      res.writeHead(302, { location: "https://elsewhere.example.com/" }).end();
      return;
    }
    const signature = req.headers["payment-signature"];
    // A payment counts as received as soon as it arrives, even if the answer comes too late.
    if (typeof signature === "string")
      seller.payments.push(decodePaymentSignatureHeader(signature));
    await new Promise((done) => setTimeout(done, seller.delayMs));
    if (typeof signature !== "string") {
      const required: PaymentRequired = {
        x402Version: 2,
        resource: {
          url: `${seller.url}${url.pathname}`,
          description: seller.description,
          mimeType: seller.contentType,
          serviceName: seller.serviceName,
          tags: seller.tags,
        },
        error: seller.termsError,
        accepts: [...seller.otherOffers, { asset: seller.asset, amount: seller.price }].map(
          ({ asset, amount }) => ({
            scheme: "exact",
            network: seller.network as PaymentRequired["accepts"][number]["network"],
            amount,
            asset,
            payTo: PAY_TO,
            maxTimeoutSeconds: seller.maxTimeoutSeconds,
            extra: { areFeesSponsored: true },
          }),
        ),
        extensions: {
          bazaar: {
            info: {
              input: { type: "http", method: "GET", queryParams: { city: "Warsaw" } },
              output: { type: "json", example: { tempC: 14 } },
            },
            schema: seller.inputSchema,
          },
        },
      };
      const sent = (seller.changeTerms?.(required) ?? required) as PaymentRequired;
      res.writeHead(402, { "payment-required": encodePaymentRequiredHeader(sent) }).end("{}");
      return;
    }
    if (seller.settle === "slow") return;
    if (seller.settle === "missing") {
      res.writeHead(200, { "content-type": seller.contentType }).end(seller.body);
      return;
    }
    if (seller.settle === "garbled") {
      res.writeHead(200, { "payment-response": "not base64 json" }).end(seller.body);
      return;
    }
    if (seller.settle === "error") {
      res.writeHead(502).end();
      return;
    }
    if (seller.settle === "refused") {
      res.writeHead(402).end("{}");
      return;
    }
    const success = seller.settle !== "rejected";
    const settled = encodePaymentResponseHeader({
      success,
      transaction: seller.settle === "success" ? "a".repeat(64) : "",
      network: seller.network as PaymentRequired["accepts"][number]["network"],
      payer: "GBUYER",
      errorReason: success ? undefined : "insufficient_funds",
      errorMessage: success ? undefined : "sign a new payment once ledger 100 has closed",
    });
    res
      .writeHead(success ? seller.paidStatus : 402, {
        "content-type": seller.contentType,
        "payment-response": settled,
      })
      .end(success && seller.paidStatus !== 204 ? seller.body : undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const seller: FakeSeller = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    price: "10000",
    asset: USDC,
    network: "stellar:testnet",
    maxTimeoutSeconds: 60,
    otherOffers: [],
    settle: "success",
    delayMs: 0,
    paidStatus: 200,
    description: "Forecast",
    contentType: "application/json",
    body: '{"tempC":14}',
    payments: [],
    bodies: [],
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        // A request left unanswered would otherwise keep the server open.
        server.closeAllConnections();
      }),
  };
  return seller;
}

/**
 * What `ExactStellarScheme` 2.35 throws when the asset contract refuses the simulation, with the RPC's
 * text as measured on testnet: `#13` for an account without a USDC trustline, the payer's or the
 * seller's, and `#10` for a payer with a trustline and too little USDC.
 */
export const noTrustline = (account: string, asset = USDC) =>
  new TrustlineMissingError(
    account,
    asset,
    'HostError: Error(Contract, #13) "trustline entry is missing for account"',
  );
export const tooLittle = () =>
  new InsufficientBalanceError(BUYER, USDC, "HostError: Error(Contract, #10)");

/** A buyer's signer whose key is never asked: the fake scheme signs. */
export const fakeSigner = (address: string) => ({
  address,
  signAuthEntry: () => Promise.reject(new Error("no key here")),
});

/** The latest ledger the fake RPC answers at first, read before each payment is signed. */
export const LATEST = 1000;

/**
 * A network as the buyer reads it: its latest ledger, the nonces used (by nonce: the ledger and
 * the transaction that used it) and the minimum life of a temporary entry, 720 as on testnet.
 * `down` makes every read fail; `hang` makes the nonce read never answer. `rpc` serves it as an
 * `rpc.Server` would.
 */
export interface FakeChain {
  latest: number;
  used: Map<string, { ledger: number; hash: string }>;
  down: boolean;
  hang: boolean;
  rpc: (network: string) => CheckRpc;
}

export function fakeChain(): FakeChain {
  const archival = {
    type: "configSetting",
    configSetting: {
      type: "configSettingStateArchival",
      stateArchivalSettings: { minTemporaryTtl: 720 },
    },
  } as unknown as xdr.LedgerEntryData;
  const read = () => {
    if (chain.down) throw new Error("rpc down");
  };
  const server = {
    async getLatestLedger() {
      read();
      return { sequence: chain.latest };
    },
    async getLedgerEntries(...keys: xdr.LedgerKey[]) {
      read();
      if (chain.hang) await new Promise(() => {});
      const entries = keys.flatMap((key) => {
        if (key.type === "configSetting") return [{ key: key as xdr.LedgerKey, val: archival }];
        const used = chain.used.get(
          xdr
            .expectUnionVariant(
              xdr.expectUnionVariant(key, "contractData").contractData.key,
              "scvLedgerKeyNonce",
            )
            .nonceKey.nonce.toString(),
        );
        return used ? [{ key, val: archival, lastModifiedLedgerSeq: used.ledger }] : [];
      });
      return { entries, latestLedger: chain.latest };
    },
    async getHealth() {
      read();
      return { status: "healthy", oldestLedger: 1, latestLedger: chain.latest };
    },
    async getTransactions({ startLedger }: { startLedger: number }) {
      read();
      const transactions = [...chain.used]
        .filter(([, used]) => used.ledger === startLedger)
        .map(([nonce, used]) => ({
          status: "SUCCESS",
          ledger: used.ledger,
          txHash: used.hash,
          envelopeXdr: TransactionBuilder.fromXDR(
            signedPayload(nonce).transaction as string,
            Networks.TESTNET,
          ).toEnvelope(),
        }));
      return { transactions, cursor: "" };
    },
  };
  const chain: FakeChain = {
    latest: LATEST,
    used: new Map(),
    down: false,
    hang: false,
    rpc: () => server as unknown as CheckRpc,
  };
  return chain;
}

/** A network where nothing happens: its latest ledger stays at `LATEST`. */
export const fakeRpc = fakeChain().rpc;

/**
 * A transaction as `ExactStellarScheme` signs one: a transfer with the buyer's auth entry, carrying
 * `nonce` and expiring in `expirationLedger`. Not signed: nothing here checks a signature.
 */
export function signedPayload(
  nonce = "7",
  expirationLedger = LATEST + 12,
): Record<string, unknown> {
  const transfer = new xdr.InvokeContractArgs({
    contractAddress: new Address(USDC).toScAddress(),
    functionName: "transfer",
    args: [],
  });
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(BUYER).toScAddress(),
        nonce: xdr.Int64.fromString(nonce),
        signatureExpirationLedger: expirationLedger,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(transfer),
      subInvocations: [],
    }),
  });
  const tx = new TransactionBuilder(new Account(BUYER, "0"), {
    fee: "100",
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: USDC,
        function: "transfer",
        args: [],
        auth: [entry],
      }),
    )
    .setTimeout(0)
    .build();
  return { transaction: tx.toXDR() };
}

/**
 * Stands in for `ExactStellarScheme`: "signs" without a key or an RPC, each payment with the next
 * nonce; the first `failures` calls throw `error`.
 */
export function fakeScheme(failures = 0, error: Error = tooLittle()): SchemeNetworkClient {
  let calls = 0;
  return {
    scheme: "exact",
    async createPaymentPayload(x402Version) {
      calls += 1;
      if (calls <= failures) throw error;
      return { x402Version, payload: signedPayload(String(calls)) };
    },
  };
}

/** Stands in for `ExactStellarScheme` whose RPC is slow: the first call takes `delayMs` to sign. */
export function slowScheme(delayMs: number): SchemeNetworkClient {
  const scheme = fakeScheme();
  let calls = 0;
  return {
    scheme: "exact",
    async createPaymentPayload(...args) {
      calls += 1;
      if (calls === 1) await new Promise((done) => setTimeout(done, delayMs));
      return scheme.createPaymentPayload(...args);
    },
  };
}
