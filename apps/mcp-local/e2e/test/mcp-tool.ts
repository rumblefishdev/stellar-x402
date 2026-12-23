import { describe, it } from "vitest";
import { code, startServer } from "../src/cli.js";
import { succeeded, usdcBalance, usdcTransfer } from "../src/horizon.js";
import { startPaidMcpSeller, TOOL } from "../src/mcp-seller.js";
import { row } from "../src/results.js";
import { balanceAfter, counted, facilitator, freshDir, keys, paying, PRICE } from "./context.js";

interface ToolAnswer {
  isError: boolean;
  listingCheck: string;
  content: { text?: string }[];
  payment?: { transaction: string | null; amount: string; network: string };
}
interface Item {
  resource: string;
  type: string;
  input?: { toolName?: string };
}

describe("a seller's MCP tool, paid on testnet (0.002 USDC)", () => {
  it("E-29 pays the tool, finds it in the catalog and pays it again as listed", async () => {
    const seller = await startPaidMcpSeller(keys.sellerPublic, facilitator.url, facilitator.apiKey);
    const dir = freshDir();
    const server = await startServer(
      paying({
        STELLAR_X402_TIMEOUT_MS: "55000",
        STELLAR_X402_STATE_DIR: dir,
        STELLAR_X402_DISCOVERY_URL: facilitator.url,
        STELLAR_X402_DAILY_BUDGET: "20000",
      }),
    );
    const args = { url: seller.url, tool: TOOL, arguments: { city: "Warsaw" } };
    try {
      const pay = async (listing?: Item) => {
        const before = await usdcBalance(keys.sellerPublic);
        const answer = await server.call(
          "call_paid_mcp_tool",
          listing ? { ...args, listing } : args,
        );
        const value = answer.value as Partial<ToolAnswer>;
        const hash = value?.payment?.transaction ?? undefined;
        row(
          "E-29",
          `paid ${listing ? "with the listing" : "without a listing"}: the tool's answer and a hash`,
          [
            "ok",
            false,
            listing ? "passed" : "none",
            "Warsaw: 14 C",
            "stellar:testnet",
            PRICE,
            true,
          ],
          [
            code(answer),
            value?.isError,
            value?.listingCheck,
            value?.content?.[0]?.text,
            value?.payment?.network,
            value?.payment?.amount,
            /^[0-9a-f]{64}$/.test(hash ?? ""),
          ],
          hash,
        );
        row(
          "E-29",
          "the transaction succeeded and moved 0.001 USDC from the buyer to the seller",
          [true, { from: keys.buyerPublic, to: keys.sellerPublic, amount: "0.0010000" }, "10000"],
          [
            hash ? await succeeded(hash) : false,
            hash ? await usdcTransfer(hash) : {},
            String((await balanceAfter(keys.sellerPublic, before)) - before),
          ],
          hash,
        );
      };
      await pay();

      // The facilitator asks the seller after the settlement, so the listing comes a moment later.
      let item: Item | undefined;
      for (let i = 0; i < 20 && !item; i++) {
        const listed = await server.call("list_resources", { type: "mcp" });
        item = (listed.value as { items?: Item[] } | undefined)?.items?.find(
          (entry) => entry.resource === seller.url,
        );
        if (!item) await new Promise((done) => setTimeout(done, 1_000));
      }
      row(
        "E-29",
        "the catalog lists the tool after its first payment",
        [seller.url, "mcp", TOOL],
        [item?.resource, item?.type, item?.input?.toolName],
      );
      if (item) await pay(item);

      const over = await server.call("call_paid_mcp_tool", args);
      row(
        "E-29",
        "a third call passes the day's 0.002 USDC: refused, nothing more counted",
        ["over_budget", "20000"],
        [code(over), counted(dir)],
      );
    } finally {
      await server.close();
      seller.stop();
    }
  });
});
