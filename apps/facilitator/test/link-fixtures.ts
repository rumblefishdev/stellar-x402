import { Keypair, xdr } from "@stellar/stellar-sdk";

/** An account entry whose master key has `master` weight and whose medium threshold is `medium`. */
export function accountEntry(address: string, master: number, medium: number): xdr.AccountEntry {
  return new xdr.AccountEntry({
    accountId: Keypair.fromPublicKey(address).xdrAccountId(),
    balance: xdr.Int64.fromString("100000000"),
    seqNum: xdr.Int64.fromString("1"),
    numSubEntries: 0,
    inflationDest: null,
    flags: 0,
    homeDomain: "",
    thresholds: Buffer.from([master, 0, medium, 0]),
    signers: [],
    ext: new xdr.AccountEntryExt(0),
  });
}
