import { getEstimatedLedgerCloseTimeSeconds } from "@x402/stellar";
import { afterEach, expect, it, vi } from "vitest";
import { NO_HORIZON } from "../src/settlement/upstream.js";

afterEach(() => vi.unstubAllGlobals());

it("makes upstream count 5 s a ledger without asking Horizon (0049)", async () => {
  const fetch = vi.fn(() => Promise.reject(new Error("no network in this test")));
  vi.stubGlobal("fetch", fetch);

  await getEstimatedLedgerCloseTimeSeconds("stellar:pubnet");
  expect(fetch, "upstream's own default does ask Horizon").toHaveBeenCalled();

  fetch.mockClear();
  const seconds = await getEstimatedLedgerCloseTimeSeconds("stellar:pubnet", {
    horizonUrl: NO_HORIZON,
  });
  expect(seconds).toBe(5);
  expect(fetch).not.toHaveBeenCalled();
});
