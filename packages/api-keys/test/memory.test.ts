import {
  MemoryAccountPlanStore,
  MemoryAccountUsage,
  MemoryKeyStore,
  MemoryPayToChallengeStore,
  MemoryPayToOwnerStore,
  accountPlanStoreContract,
  accountUsageReaderContract,
  apiKeyStoreContract,
  payToChallengeStoreContract,
  payToOwnerStoreContract,
  sealedKeyStoreContract,
} from "./testing.js";

// The in-memory store other packages test against keeps the same contracts as PostgreSQL's.
apiKeyStoreContract(() => new MemoryKeyStore());
sealedKeyStoreContract(() => {
  const store = new MemoryKeyStore();
  return { registry: store, sealed: store };
});
accountPlanStoreContract(() => new MemoryAccountPlanStore());
accountUsageReaderContract(() => {
  const usage = new MemoryAccountUsage();
  return { reader: usage, pay: async (owner, at) => usage.pay(owner, at) };
});
payToOwnerStoreContract(() => new MemoryPayToOwnerStore());
payToChallengeStoreContract(() => {
  const owners = new MemoryPayToOwnerStore();
  return { challenges: new MemoryPayToChallengeStore(owners), owners };
});
