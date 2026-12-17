/**
 * Whether a report for `key` may go out at `at`, and if so records it: at most one per key in
 * `cooldownMs`, with the last report of at most `max` keys remembered, the oldest forgotten first.
 */
export function cooldown(cooldownMs: number, max: number): (key: string, at: number) => boolean {
  /** When each key last reported, oldest first (a `Map` keeps insertion order). */
  const reportedAt = new Map<string, number>();
  return (key, at) => {
    const last = reportedAt.get(key);
    if (last !== undefined && at - last < cooldownMs) return false;
    // Delete first, so the key moves to the end: the first key is the oldest report.
    reportedAt.delete(key);
    reportedAt.set(key, at);
    if (reportedAt.size > max) {
      const oldest = reportedAt.keys().next().value;
      if (oldest !== undefined) reportedAt.delete(oldest);
    }
    return true;
  };
}
