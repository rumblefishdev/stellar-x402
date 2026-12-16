/**
 * The validity minimum `/settle` rechecks with (AD-22): the pool's own floor. `signer-pool` keeps
 * one spare ledger and refuses a call that has fewer than 2 ledgers left, so `/settle` refuses
 * only what the pool would. `/verify`'s larger `MIN_VALIDITY_LEDGERS` leaves room for the time
 * between `/verify` and `/settle`; rechecking with it would refuse payments the pool still signs.
 * Its own module so `verify-upto.ts` can use it without importing `settle.ts`, which imports it.
 */
export const SETTLE_MIN_VALIDITY_LEDGERS = 2;
