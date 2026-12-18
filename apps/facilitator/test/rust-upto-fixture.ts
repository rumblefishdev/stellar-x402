/**
 * Writes `packages/sdk/rust/tests/fixtures/upto-client-facilitator.json`: the client entry of an
 * `upto` payment as this facilitator checks it, for the Rust crate's buyer to be held equal to,
 * byte for byte (task 0186). Nothing is asked of a network: the RPC's answers are made here.
 *
 * Each case is a 402 with `upto` terms, the RPC's answers to the buyer's two reads (the latest
 * ledger, and the network's ledger close time as CAP-0070's `ConfigSettingSCPTiming`), the two
 * values the buyer draws at random (the Soroban nonce and the payment ID), and the entry built
 * from them as `test/live/upto-settle.ts` builds the client's: `clientInvocation` signed with
 * `@stellar/stellar-sdk`'s `authorizeEntry`. The close time is read by `createCloseTimeReader`
 * from the made answer, and the key it asked for is kept, so the fixture also holds what the
 * buyer must ask.
 *
 * The window is the buyer's choice, within the spec's rules: "now" is the latest ledger's close
 * time less `LEDGER_LAG` seconds, `valid_after` is now, `deadline` is now plus
 * `maxTimeoutSeconds`, and the allowance expires `ceil(maxTimeoutSeconds / ledgerCloseSeconds)`
 * ledgers after the latest.
 *
 *   cd apps/facilitator && pnpm exec tsx test/rust-upto-fixture.ts
 *   pnpm exec prettier --write packages/sdk/rust/tests/fixtures/upto-client-facilitator.json
 *
 * `rust-upto-fixture.test.ts` builds it again in `pnpm test` and compares it with the committed
 * file, and runs this facilitator's checks on each entry.
 */
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { Address, Keypair, Networks, StrKey, authorizeEntry, xdr } from "@stellar/stellar-sdk";
import {
  UPTO_PROXY,
  clientInvocation,
  createCloseTimeReader,
  type UptoTerms,
} from "../src/settlement/verify-upto.js";

export const network = "stellar:testnet";
const proxy = UPTO_PROXY[network]!;
/** Seconds the buyer sets "now" back from the latest ledger's close time: two 5 s ledgers. */
const LEDGER_LAG = 10n;
// Keys for this fixture only: seeds of 32 equal bytes, as the crate's other fixtures have.
const SEED = Buffer.alloc(32, 1);
const buyer = Keypair.fromRawEd25519Seed(SEED);
const authorizer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3)).publicKey();
const USDC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PAY_TO = "GDPBXAO27ZR2M2TM6DVG5IVJ5D3C6DLHPE5FXYXKAUTM6XKPIACDAIH3";
export const LATEST = { sequence: 1_000_000, closeTime: "1800000000" };

interface Case {
  name: string;
  asset: string;
  payTo: string;
  receiverAuthorizer: string;
  max: string;
  maxTimeoutSeconds: number;
  closeMs: number;
  nonce: string;
  paymentId: Buffer;
}

const cases: Case[] = [
  {
    // Self-managed: a G receiver authorizer of the seller's, not payTo itself. Testnet's close
    // time today.
    name: "USDC, a G receiver authorizer, 5 s ledgers",
    asset: USDC,
    payTo: PAY_TO,
    receiverAuthorizer: authorizer,
    max: "10000",
    maxTimeoutSeconds: 300,
    closeMs: 5000,
    nonce: "-1234567890123456789",
    paymentId: Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 37 + 11) % 256)),
  },
  {
    // Contracts as payTo and receiver authorizer, and a close time the window is rounded up for:
    // 600 s over 4.5 s is 133.3 ledgers, so 134.
    name: "XLM, C payTo and receiver authorizer, 4.5 s ledgers",
    asset: XLM,
    payTo: StrKey.encodeContract(Buffer.alloc(32, 9)),
    receiverAuthorizer: StrKey.encodeContract(Buffer.alloc(32, 5)),
    max: "170141183460469231731687303715884105727",
    maxTimeoutSeconds: 600,
    closeMs: 4500,
    nonce: "9223372036854775807",
    paymentId: Buffer.alloc(32, 0xfe),
  },
  {
    // The shortest window the buyer signs at 5 s ledgers: 10 s of lag, two ledgers for a
    // facilitator ahead of it and two left to settle in, and a second more.
    name: "XLM, the shortest window the buyer signs, 5 s ledgers",
    asset: XLM,
    payTo: PAY_TO,
    receiverAuthorizer: authorizer,
    max: "1000",
    maxTimeoutSeconds: 31,
    closeMs: 5000,
    nonce: "42",
    paymentId: Buffer.alloc(32, 0x31),
  },
];

/** The SCP timing setting with `ms` as the target close time, as the RPC returns its entry. */
const timing = (ms: number) =>
  xdr.LedgerEntryData.configSetting(
    xdr.ConfigSettingEntry.configSettingScpTiming(
      new xdr.ConfigSettingScpTiming({
        ledgerTargetCloseTimeMilliseconds: ms,
        nominationTimeoutInitialMilliseconds: 1000,
        nominationTimeoutIncrementMilliseconds: 1000,
        ballotTimeoutInitialMilliseconds: 1000,
        ballotTimeoutIncrementMilliseconds: 1000,
      }),
    ),
  );

/** The fixture, as the committed file holds it. */
export async function buildFixture() {
  const written = [];
  for (const c of cases) {
    // The facilitator's own reader, on an RPC that answers the made entry and keeps the key asked.
    const asked: xdr.LedgerKey[] = [];
    const read = createCloseTimeReader({
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => {
        asked.push(...keys);
        return { entries: [{ val: timing(c.closeMs) }] } as never;
      },
    });
    const closeSeconds = await read();
    const key = asked[0]!.toXDR("base64");

    const now = BigInt(LATEST.closeTime) - LEDGER_LAG;
    const terms: UptoTerms = {
      token: c.asset,
      from: buyer.publicKey(),
      to: c.payTo,
      receiverAuthorizer: c.receiverAuthorizer,
      maxAmount: BigInt(c.max),
      paymentId: c.paymentId,
      validAfter: now,
      deadline: now + BigInt(c.maxTimeoutSeconds),
      allowanceExpirationLedger: LATEST.sequence + Math.ceil(c.maxTimeoutSeconds / closeSeconds),
    };
    const unsigned = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: new Address(terms.from).toScAddress(),
          nonce: xdr.Int64.fromString(c.nonce),
          signatureExpirationLedger: 0,
          signature: xdr.ScVal.scvVoid(),
        }),
      ),
      rootInvocation: clientInvocation(proxy, terms),
    });
    const entry = await authorizeEntry(
      unsigned,
      buyer,
      terms.allowanceExpirationLedger,
      Networks.TESTNET,
    );

    const accepts = {
      scheme: "upto",
      network,
      amount: c.max,
      asset: c.asset,
      payTo: c.payTo,
      maxTimeoutSeconds: c.maxTimeoutSeconds,
      extra: { areFeesSponsored: true, receiverAuthorizer: c.receiverAuthorizer },
    };
    written.push({
      name: c.name,
      required: {
        x402Version: 2,
        error: "Payment required",
        resource: {
          url: "http://localhost:4021/metered",
          description: "Pays for what a request used",
          mimeType: "application/json",
        },
        accepts: [accepts],
      },
      rpc: {
        getLatestLedger: { id: "00".repeat(32), protocolVersion: "25", ...LATEST },
        getLedgerEntries: {
          entries: [
            {
              key,
              xdr: timing(c.closeMs).toXDR("base64"),
              lastModifiedLedgerSeq: 1,
            },
          ],
          latestLedger: LATEST.sequence,
        },
      },
      asked: { getLedgerEntries: { keys: [key] } },
      draws: { nonce: c.nonce, paymentId: c.paymentId.toString("hex") },
      window: {
        ledgerCloseSeconds: closeSeconds,
        validAfter: terms.validAfter.toString(),
        deadline: terms.deadline.toString(),
        allowanceExpirationLedger: terms.allowanceExpirationLedger,
      },
      authorization: entry.toXDR("base64"),
    });
  }
  return { network, proxy, seed: SEED.toString("hex"), buyer: buyer.publicKey(), cases: written };
}

export const FIXTURE = new URL(
  "../../../packages/sdk/rust/tests/fixtures/upto-client-facilitator.json",
  import.meta.url,
);

// Written only when run as a script, not when the test imports the builder.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  writeFileSync(FIXTURE, `${JSON.stringify(await buildFixture(), null, 2)}\n`);
  process.stderr.write(`wrote ${FIXTURE.pathname}\n`);
}
