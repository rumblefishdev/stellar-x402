import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from "@x402/core/http";
import type { PaymentRequired } from "@x402/core/types";
import {
  Address,
  Networks,
  type Operation,
  scValToNative,
  type Transaction,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";

/**
 * A local seller for the cases the example seller cannot produce. Its 402 is a copy of the example
 * seller's own, so a real key signs it: the asset and `payTo` are real testnet ones. It forwards a
 * signed payment to a facilitator only where a route does so itself (E-28); elsewhere no money moves.
 */

/**
 * What the buyer signed, read from the signed transaction itself, not from the offer it names: the
 * asset contract, the transfer's from, to and amount, and the ledger after which the signature
 * stops being valid.
 */
export interface Signed {
  asset: string;
  from: string;
  to: string;
  amount: string;
  expirationLedger: number;
}

function signedTransfer(transactionXdr: string): Signed {
  const tx = TransactionBuilder.fromXDR(transactionXdr, Networks.TESTNET) as Transaction;
  const op = tx.operations[0] as Operation.InvokeHostFunction;
  const call = xdr.expectUnionVariant(op.func, "hostFunctionTypeInvokeContract").invokeContract;
  const { credentials } = op.auth![0]!;
  const signed =
    credentials.type === "sorobanCredentialsAddressV2"
      ? credentials.addressV2
      : xdr.expectUnionVariant(credentials, "sorobanCredentialsAddress").address;
  const [from, to, amount] = call.args.map((arg) => scValToNative(arg) as unknown);
  return {
    asset: Address.fromScAddress(call.contractAddress).toString(),
    from: String(from),
    to: String(to),
    amount: String(amount),
    expirationLedger: signed.signatureExpirationLedger,
  };
}

/**
 * What one path answers: to the unpaid request, and to the request carrying a signed payment, given
 * its `PAYMENT-SIGNATURE` header.
 */
export interface Route {
  unpaid?: (res: ServerResponse, terms: PaymentRequired) => void;
  paid?: (res: ServerResponse, header: string) => unknown;
}

export interface FakeSeller {
  url: string;
  /**
   * Requests received, in order: the path, the body, and, when the request carried a payment, what
   * the buyer signed, decoded from the signed transaction (the seller's record, not the buyer's).
   */
  requests: { path: string; paid: boolean; body: string; signed?: Signed }[];
  close(): Promise<void>;
}

/**
 * The terms with one offer per change, each the copied offer with the named fields changed: the one
 * place where a scenario says what differs from the example seller.
 */
export function withOffers(
  terms: PaymentRequired,
  ...changes: Partial<PaymentRequired["accepts"][number]>[]
): PaymentRequired {
  return { ...terms, accepts: changes.map((change) => ({ ...terms.accepts[0]!, ...change })) };
}

export function answer402(terms: PaymentRequired) {
  return (res: ServerResponse) =>
    res.writeHead(402, { "payment-required": encodePaymentRequiredHeader(terms) }).end("{}");
}

/** A settlement header as an x402 seller sends it after its facilitator settled (or not). */
export function settlement(success: boolean, transaction: string): string {
  return encodePaymentResponseHeader({
    success,
    transaction,
    network: "stellar:testnet",
    payer: "GBUYER",
  } as Parameters<typeof encodePaymentResponseHeader>[0]);
}

/** A transaction hash that looks real; the fake seller never settles, so it is on no ledger. */
export const FAKE_HASH = "ab".repeat(32);

/** Starts a seller answering `routes`; a route's unpaid answer defaults to the copied 402. */
export async function startFakeSeller(
  terms: PaymentRequired,
  routes: Record<string, Route>,
): Promise<FakeSeller> {
  const requests: FakeSeller["requests"] = [];
  const server: Server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? "/", "http://localhost").pathname;
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const header = req.headers["payment-signature"];
    const paid = typeof header === "string";
    const payload = paid ? decodePaymentSignatureHeader(header).payload : undefined;
    requests.push({
      path,
      paid,
      body,
      signed: payload && signedTransfer((payload as { transaction: string }).transaction),
    });
    const route = routes[path];
    if (!route) {
      res.writeHead(404).end();
      return;
    }
    const resourceTerms = {
      ...terms,
      resource: { ...terms.resource, url: `${seller.url}${path}` },
    };
    if (paid) {
      // An async route that throws (E-28's settlement through the facilitator) would leave the
      // request open until the client's time limit and hide why: answer 500 with the cause.
      try {
        await (route.paid ?? ((r) => r.writeHead(200).end("{}")))(res, header);
      } catch (error) {
        if (!res.headersSent) res.writeHead(500).end(String(error));
      }
    } else if (route.unpaid) route.unpaid(res, resourceTerms);
    else answer402(resourceTerms)(res);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const seller: FakeSeller = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () =>
      new Promise((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
  return seller;
}
