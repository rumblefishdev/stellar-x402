import { readFileSync } from "node:fs";
import { Keypair, xdr } from "@stellar/stellar-sdk";
import type { PaymentRequirements } from "@x402/core/types";
import { describe, expect, it } from "vitest";
import { checkUpto, type UptoCheckDeps } from "../src/settlement/verify-upto.js";
import { FIXTURE, LATEST, buildFixture, network } from "./rust-upto-fixture.js";

/**
 * The Rust crate's buyer is held equal, byte for byte, to the client entries in
 * `packages/sdk/rust/tests/fixtures/upto-client-facilitator.json` (task 0186). Here the entries are
 * built again from this facilitator's `clientInvocation`, so a change to the tree fails until the
 * fixture is made again; and each one passes `/verify`'s checks, its window included, for a
 * facilitator whose RPC reads the buyer's ledger, or one up to two ledgers either side of it.
 */
type Fixture = Awaited<ReturnType<typeof buildFixture>>;
const committed = JSON.parse(readFileSync(FIXTURE, "utf8")) as Fixture;

/** A G account with its master key alone, as a friendbot account is. */
function account(address: string): xdr.AccountEntry {
  return new xdr.AccountEntry({
    accountId: Keypair.fromPublicKey(address).xdrAccountId(),
    balance: xdr.Int64.fromString("100000000"),
    seqNum: xdr.Int64.fromString("1"),
    numSubEntries: 0,
    inflationDest: null,
    flags: 0,
    homeDomain: "",
    thresholds: Buffer.from([1, 0, 0, 0]),
    signers: [],
    ext: new xdr.AccountEntryExt(0),
  });
}

describe("the Rust buyer's upto fixture", () => {
  it("is what clientInvocation and authorizeEntry build today", async () => {
    expect(JSON.parse(JSON.stringify(await buildFixture()))).toEqual(committed);
  });

  for (const c of committed.cases) {
    for (const ledgers of [-2, 0, 2]) {
      it(`passes /verify with the facilitator ${ledgers} ledgers from the buyer: ${c.name}`, async () => {
        const closeSeconds = c.window.ledgerCloseSeconds;
        const deps: UptoCheckDeps = {
          network,
          facilitator: Keypair.random().publicKey(),
          channels: [],
          maxValidityLedgers: 66,
          upto: {
            proxy: committed.proxy,
            // Self-managed: the receiver authorizer is none of the facilitator's.
            receiverAuthorizers: [],
            latest: async () => ({
              sequence: LATEST.sequence + ledgers,
              closeTime: Number(LATEST.closeTime) + Math.trunc(ledgers * closeSeconds),
            }),
            ledgerCloseSeconds: async () => closeSeconds,
            account: async (address) => account(address),
            nonceUsed: async () => false,
            simulate: async () => ({ ok: true, minResourceFee: 1n }),
            payToOwner: async () => undefined,
          },
        };
        const requirements = c.required.accepts[0] as PaymentRequirements;

        const { response } = await checkUpto(
          deps,
          {
            x402Version: 2,
            accepted: requirements,
            payload: { authorization: c.authorization },
          },
          requirements,
        );

        expect(response).toEqual({ isValid: true, payer: committed.buyer });
      });
    }
  }
});
