/**
 * One testnet `exact` payment through the facilitator at FACILITATOR_URL (task 0126): `/verify`,
 * then `/settle`, then the transaction on chain, its fee paid by FEE_SOURCE. For
 * deploy/scripts/check-pubnet-unit.sh, which runs mainnet's unit on testnet's values beside
 * testnet's. A fresh friendbot-funded client pays 0.0001 XLM to a fresh friendbot-funded account.
 * Prints the transaction's hash; exits 1 on any other outcome.
 *
 *   FACILITATOR_URL  e.g. http://127.0.0.1:14022
 *   FEE_SOURCE       the facilitator key's account (G…), which must pay the transaction's fee
 *   API_KEY          an active key of that facilitator
 *
 *   cd apps/facilitator && FACILITATOR_URL=… FEE_SOURCE=G… API_KEY=… npx tsx test/live/pay-through.ts
 */
import {
  FeeBumpTransaction,
  Keypair,
  Networks,
  TransactionBuilder,
  rpc,
} from "@stellar/stellar-sdk";
import type { PaymentRequirements, SettleResponse, VerifyResponse } from "@x402/core/types";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";

const XLM_SAC_TESTNET = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const network = "stellar:testnet";
const server = new rpc.Server("https://soroban-testnet.stellar.org");

const url = process.env.FACILITATOR_URL;
const feeSource = process.env.FEE_SOURCE;
const apiKey = process.env.API_KEY;
if (!url || !feeSource || !apiKey) throw new Error("set FACILITATOR_URL, FEE_SOURCE and API_KEY");

async function funded(): Promise<Keypair> {
  const keypair = Keypair.random();
  const response = await fetch(`https://friendbot.stellar.org/?addr=${keypair.publicKey()}`);
  if (!response.ok) throw new Error(`friendbot answered ${response.status}`);
  return keypair;
}

const client = await funded();
const payTo = (await funded()).publicKey();
const requirements: PaymentRequirements = {
  scheme: "exact",
  network,
  asset: XLM_SAC_TESTNET,
  amount: "1000",
  payTo,
  maxTimeoutSeconds: 60,
  extra: { areFeesSponsored: true },
};
const payer = new ExactStellarScheme(createEd25519Signer(client.secret(), network));
const paymentPayload = {
  ...(await payer.createPaymentPayload(2, requirements)),
  accepted: requirements,
};

async function post<T>(route: string): Promise<T> {
  const response = await fetch(`${url}/${route}`, {
    method: "POST",
    // The units take the client's address from Cloudflare's header (CLIENT_IP: cloudflare), and
    // this request doesn't come through Cloudflare: a documentation address stands in.
    headers: {
      "content-type": "application/json",
      "cf-connecting-ip": "192.0.2.1",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: requirements }),
  });
  if (response.status !== 200)
    throw new Error(`/${route} answered ${response.status}: ${await response.text()}`);
  return (await response.json()) as T;
}

const verified = await post<VerifyResponse>("verify");
if (!verified.isValid) throw new Error(`/verify: ${JSON.stringify(verified)}`);
const settled = await post<SettleResponse>("settle");
if (!settled.success) throw new Error(`/settle: ${JSON.stringify(settled)}`);

const onChain = await server.pollTransaction(settled.transaction, { attempts: 30 });
if (onChain.status !== "SUCCESS")
  throw new Error(`${settled.transaction} is ${onChain.status} on chain`);
const envelope = TransactionBuilder.fromXDR(onChain.envelopeXdr, Networks.TESTNET);
const paidBy = envelope instanceof FeeBumpTransaction ? envelope.feeSource : envelope.source;
if (paidBy !== feeSource)
  throw new Error(`${settled.transaction}'s fee was paid by ${paidBy}, not ${feeSource}`);
console.log(settled.transaction);
