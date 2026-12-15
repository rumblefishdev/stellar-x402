import { describe, expect, it } from "vitest";
import { isStellarNetwork, requiresApiKey } from "../src/index.js";

describe("isStellarNetwork", () => {
  it("accepts the supported networks", () => {
    expect(isStellarNetwork("stellar:testnet")).toBe(true);
    expect(isStellarNetwork("stellar:pubnet")).toBe(true);
  });

  it("rejects other networks", () => {
    expect(isStellarNetwork("eip155:8453")).toBe(false);
  });
});

describe("requiresApiKey", () => {
  it("requires a key on stellar:pubnet only, whatever else a body names", () => {
    expect(requiresApiKey("stellar:pubnet")).toBe(true);
    for (const network of [
      "stellar:testnet",
      "stellar:PUBNET",
      " stellar:pubnet",
      "eip155:8453",
      "",
      undefined,
      null,
      ["stellar:pubnet"],
      { network: "stellar:pubnet" },
    ])
      expect(requiresApiKey(network)).toBe(false);
  });
});
