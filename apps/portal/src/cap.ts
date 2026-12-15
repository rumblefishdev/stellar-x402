import { monthEnd, monthStart, utcInstant } from "@stellar-x402/api-keys";

/**
 * Whether a key revoked at `lastRevokedAt` (ms) still holds back a new one at `nowMs`: one new
 * key a calendar month (UTC) after a revoke, so revoking and re-issuing can't be cycled (decision 24).
 */
export function capOf(
  lastRevokedAt: number | undefined,
  nowMs: number,
): { capped: false } | { capped: true; nextEligibleAt: string } {
  if (lastRevokedAt === undefined) return { capped: false };
  if (lastRevokedAt < monthStart(nowMs)) return { capped: false };
  return { capped: true, nextEligibleAt: utcInstant(monthEnd(nowMs)) };
}
