import { Address, Asset, Keypair, StrKey, nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import type { UptoTerms } from "../src/settlement/verify-upto.js";

/** Ledger entries and their changes, as the RPC returns them in `stateChanges` (task 0015). */

export function ledgerEntry(data: xdr.LedgerEntryData): xdr.LedgerEntry {
  return new xdr.LedgerEntry({ lastModifiedLedgerSeq: 1, data, ext: new xdr.LedgerEntryExt(0) });
}

export function accountEntry(holder: string, balance: bigint, seq = "1"): xdr.LedgerEntry {
  return ledgerEntry(
    xdr.LedgerEntryData.account(
      new xdr.AccountEntry({
        accountId: Keypair.fromPublicKey(holder).xdrAccountId(),
        balance: xdr.Int64.fromString(balance.toString()),
        seqNum: xdr.Int64.fromString(seq),
        numSubEntries: 0,
        inflationDest: null,
        flags: 0,
        homeDomain: "",
        thresholds: Buffer.from([1, 0, 0, 0]),
        signers: [],
        ext: new xdr.AccountEntryExt(0),
      }),
    ),
  );
}

export function trustlineEntry(holder: string, balance: bigint, asset: Asset) {
  return ledgerEntry(
    xdr.LedgerEntryData.trustline(
      new xdr.TrustLineEntry({
        accountId: Keypair.fromPublicKey(holder).xdrAccountId(),
        asset: asset.toTrustLineXDRObject(),
        balance: xdr.Int64.fromString(balance.toString()),
        limit: xdr.Int64.fromString("1000000000000"),
        flags: 1,
        ext: new xdr.TrustLineEntryExt(0),
      }),
    ),
  );
}

export function dataEntry(
  contract: string,
  key: xdr.ScVal,
  val: xdr.ScVal,
  durability = xdr.ContractDataDurability.persistent(),
) {
  return ledgerEntry(
    xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: new xdr.ExtensionPoint(0),
        contract: new Address(contract).toScAddress(),
        key,
        durability,
        val,
      }),
    ),
  );
}

export const nonceKey = () =>
  xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: xdr.Int64.fromString("42") }));
export const allowanceKey = (from: string, spender: string) =>
  xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("Allowance"),
    nativeToScVal(
      { from: new Address(from), spender: new Address(spender) },
      { type: { from: ["symbol", null], spender: ["symbol", null] } },
    ),
  ]);
export const allowanceVal = (amount: bigint) =>
  nativeToScVal(
    { amount, live_until_ledger: 1_060 },
    { type: { amount: ["symbol", "i128"], live_until_ledger: ["symbol", "u32"] } },
  );
export const balanceKey = (holder: string) =>
  xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Balance"), new Address(holder).toScVal()]);
export const balanceVal = (amount: bigint, authorized = true) =>
  nativeToScVal(
    { amount, authorized, clawback: false },
    {
      type: {
        amount: ["symbol", "i128"],
        authorized: ["symbol", null],
        clawback: ["symbol", null],
      },
    },
  );

export function keyOf(entry: xdr.LedgerEntry): xdr.LedgerKey {
  const data = entry.data();
  switch (data.switch()) {
    case xdr.LedgerEntryType.account():
      return xdr.LedgerKey.account(
        new xdr.LedgerKeyAccount({ accountId: data.account().accountId() }),
      );
    case xdr.LedgerEntryType.trustline():
      return xdr.LedgerKey.trustline(
        new xdr.LedgerKeyTrustLine({
          accountId: data.trustLine().accountId(),
          asset: data.trustLine().asset(),
        }),
      );
    default: {
      const d = data.contractData();
      return xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: d.contract(),
          key: d.key(),
          durability: d.durability(),
        }),
      );
    }
  }
}

export const updated = (before: xdr.LedgerEntry, after: xdr.LedgerEntry) =>
  ({ type: 2, key: keyOf(after), before, after }) as rpc.Api.LedgerEntryChange;
export const created = (after: xdr.LedgerEntry) =>
  ({ type: 1, key: keyOf(after), before: null, after }) as rpc.Api.LedgerEntryChange;

/** The writes a testnet simulation of a valid XLM payment showed (spike, 2026-12-14). */
export function xlmChanges(t: UptoTerms, proxy: string) {
  return [
    updated(accountEntry(t.to, 10_000n), accountEntry(t.to, 10_000n + t.maxAmount)),
    updated(accountEntry(t.from, 10_000n), accountEntry(t.from, 10_000n - t.maxAmount)),
    created(
      dataEntry(t.from, nonceKey(), xdr.ScVal.scvVoid(), xdr.ContractDataDurability.temporary()),
    ),
    created(
      dataEntry(
        t.token,
        allowanceKey(t.from, proxy),
        allowanceVal(0n),
        xdr.ContractDataDurability.temporary(),
      ),
    ),
  ];
}

/** A holder's XLM: an account entry for a `G…` one, the SAC's `Balance` entry for a `C…` one. */
function holding(t: UptoTerms, holder: string, balance: bigint): xdr.LedgerEntry {
  return StrKey.isValidContract(holder)
    ? dataEntry(t.token, balanceKey(holder), balanceVal(balance))
    : accountEntry(holder, balance);
}

/**
 * The writes of an XLM settlement at `actual` with both entries (task 0015, slice 3): the two
 * balances move by `actual`, both nonces are written, and the allowance keeps the maximum less it.
 */
export function settlementChanges(t: UptoTerms, proxy: string, actual: bigint) {
  return [
    ...(actual === 0n
      ? []
      : [
          updated(holding(t, t.to, 10_000n), holding(t, t.to, 10_000n + actual)),
          updated(holding(t, t.from, 10_000n), holding(t, t.from, 10_000n - actual)),
        ]),
    created(
      dataEntry(t.from, nonceKey(), xdr.ScVal.scvVoid(), xdr.ContractDataDurability.temporary()),
    ),
    created(
      dataEntry(
        t.receiverAuthorizer,
        nonceKey(),
        xdr.ScVal.scvVoid(),
        xdr.ContractDataDurability.temporary(),
      ),
    ),
    created(
      dataEntry(
        t.token,
        allowanceKey(t.from, proxy),
        allowanceVal(t.maxAmount - actual),
        xdr.ContractDataDurability.temporary(),
      ),
    ),
  ];
}
