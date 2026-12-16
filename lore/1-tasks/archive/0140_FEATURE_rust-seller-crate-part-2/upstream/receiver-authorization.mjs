/* global Buffer, console */
// The receiver authorization of an `upto` settlement in self-managed mode, as
// @stellar/stellar-sdk's `authorizeEntry` signs it: the entry the scheme's "Receiver
// Authorization Entry" describes, for a buyer's entry built as its "Authorization Entry".
// Prints the fixture: the buyer's signed entry with each kind of address credentials the scheme
// allows, and for each the seller's entry for three amounts.
//
// The seller's entry needs a nonce. The crate makes it from the buyer's entry and the amount,
// sha256("stellar-x402 receiver authorization" ‖ entry ‖ amount as 16 bytes)[0..8], and this
// script makes the same one; everything else is the SDK's.
//   node receiver-authorization.mjs
import { createHash } from "node:crypto";
import { Address, Keypair, Networks, authorizeEntry, nativeToScVal, xdr } from "@stellar/stellar-sdk";

// Keys for this fixture only: seeds of 32 equal bytes.
const SEEDS = { buyer: Buffer.alloc(32, 1), authorizer: Buffer.alloc(32, 3) };
const buyer = Keypair.fromRawEd25519Seed(SEEDS.buyer);
const authorizer = Keypair.fromRawEd25519Seed(SEEDS.authorizer);
const PROXY = "CDPHI4JYNSWNAQFXUAZAWTBUBYLZZRWFU6F6EJIHLSTAL6MJWXOVEA2X";
const TOKEN = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const PAY_TO = "GDPBXAO27ZR2M2TM6DVG5IVJ5D3C6DLHPE5FXYXKAUTM6XKPIACDAIH3";
const MAX = "10000";
const ALLOWANCE_LEDGER = 1_000_060;
const VALID_AFTER = "1799999940";
const DEADLINE = "1800000300";
const PAYMENT_ID = Buffer.alloc(32, 7);

const address = (a) => new Address(a).toScVal();
const i128 = (v) => nativeToScVal(v, { type: "i128" });
const u64 = (v) => nativeToScVal(v, { type: "u64" });
const call = (contract, name, args, subInvocations = []) =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(contract).toScAddress(),
        functionName: name,
        args,
      }),
    ),
    subInvocations,
  });
const unsigned = (who, nonce, invocation, credentials = "sorobanCredentialsAddress") =>
  new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials[credentials](
      new xdr.SorobanAddressCredentials({
        address: new Address(who).toScAddress(),
        nonce: xdr.Int64.fromString(nonce),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: invocation,
  });

const payments = [];
for (const credentials of ["sorobanCredentialsAddress", "sorobanCredentialsAddressV2"]) {
  // The buyer's entry: settle_upto(token, to, receiver_authorizer, max, nonce, valid_after,
  // deadline) with approve(from, proxy, max, allowance_expiration_ledger) under it.
  const authorization = await authorizeEntry(
    unsigned(
      buyer.publicKey(),
      "-1234567890123456789",
      call(
        PROXY,
        "settle_upto",
        [address(TOKEN), address(PAY_TO), address(authorizer.publicKey()), i128(MAX), xdr.ScVal.scvBytes(PAYMENT_ID), u64(VALID_AFTER), u64(DEADLINE)],
        [call(TOKEN, "approve", [address(buyer.publicKey()), address(PROXY), i128(MAX), nativeToScVal(ALLOWANCE_LEDGER, { type: "u32" })])],
      ),
      credentials,
    ),
    buyer,
    ALLOWANCE_LEDGER,
    Networks.TESTNET,
  );
  if (authorization.credentials.type !== credentials) throw new Error("another kind was signed");
  const raw = authorization.toXDR();

  const settlements = [];
  for (const actual of ["10000", "1250", "0"]) {
    const amount = Buffer.alloc(16);
    amount.writeBigUInt64BE(BigInt(actual), 8);
    const nonce = createHash("sha256")
      .update("stellar-x402 receiver authorization")
      .update(raw)
      .update(amount)
      .digest()
      .readBigInt64BE(0)
      .toString();
    const receiverAuthorization = await authorizeEntry(
      unsigned(
        authorizer.publicKey(),
        nonce,
        call(PROXY, "settle_upto", [
          address(TOKEN),
          address(buyer.publicKey()),
          address(PAY_TO),
          address(authorizer.publicKey()),
          i128(MAX),
          i128(actual),
          xdr.ScVal.scvBytes(PAYMENT_ID),
          u64(VALID_AFTER),
          u64(DEADLINE),
          nativeToScVal(ALLOWANCE_LEDGER, { type: "u32" }),
        ]),
      ),
      authorizer,
      ALLOWANCE_LEDGER,
      Networks.TESTNET,
    );
    settlements.push({ amount: actual, nonce, receiverAuthorization: receiverAuthorization.toXDR("base64") });
  }
  payments.push({ credentials, authorization: authorization.toXDR("base64"), settlements });
}
console.log(
  JSON.stringify(
    {
      network: "stellar:testnet",
      authorizerSeed: SEEDS.authorizer.toString("hex"),
      authorizer: authorizer.publicKey(),
      payTo: PAY_TO,
      max: MAX,
      payments,
    },
    null,
    2,
  ),
);
