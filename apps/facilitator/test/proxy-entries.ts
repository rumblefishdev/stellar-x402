// The UptoProxy's ledger entries as `getLedgerEntries` answers them, for the TTL reader's tests
// (task 0109).
import { Address, xdr } from "@stellar/stellar-sdk";
import { UPTO_PROXY } from "../src/settlement/verify-upto.js";

export const PROXY = UPTO_PROXY["stellar:testnet"]!;
export const PROXY_WASM_HASH = Buffer.alloc(32, 7);

/** When each entry lives until (absent when `undefined`), and the latest ledger. */
export interface ProxyEntries {
  instance?: number;
  code?: number;
  latest: number;
}

function instanceEntry(liveUntilLedgerSeq: number) {
  const val = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: new xdr.ExtensionPoint(0),
      contract: new Address(PROXY).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent(),
      val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable: xdr.ContractExecutable.contractExecutableWasm(PROXY_WASM_HASH),
          storage: null,
        }),
      ),
    }),
  );
  return { val, liveUntilLedgerSeq };
}

/** The answer to a read of the proxy's instance (a contract data key) or its code. */
export function proxyAnswer(key: xdr.LedgerKey, state: ProxyEntries) {
  const isCode = key.switch().name === "contractCode";
  const until = isCode ? state.code : state.instance;
  const entries =
    until === undefined ? [] : [isCode ? { liveUntilLedgerSeq: until } : instanceEntry(until)];
  return { entries, latestLedger: state.latest };
}
