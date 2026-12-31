import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { loadBuyerConfig, loadConfig } from "../src/config.js";

const SELLER_ADDRESS = "GAS7JQRKLXPO5L7OFYDEILAM6AZGPHFJKQ2UJV7TAT5BNXPCXX54L5IF";

const MAINNET = {
  STELLAR_NETWORK: "stellar:pubnet",
  SELLER_ADDRESS,
  X402_API_KEY: "x402_key",
  STELLAR_RPC_URL: "https://rpc.example",
};

describe("loadConfig", () => {
  it("fills the defaults", () => {
    // No facilitator URL: the SDK's default, this project's facilitator.
    expect(loadConfig({ SELLER_ADDRESS })).toEqual({
      network: "stellar:testnet",
      payTo: SELLER_ADDRESS,
      port: 4021,
    });
  });

  it("reads every setting", () => {
    const env = {
      STELLAR_NETWORK: "stellar:testnet",
      SELLER_ADDRESS,
      FACILITATOR_URL: "http://localhost:4022",
      X402_API_KEY: "sx4_key",
      STELLAR_RPC_URL: "http://localhost:8000",
      PORT: "8080",
      LISTEN_HOST: "127.0.0.1",
    };
    expect(loadConfig(env)).toEqual({
      network: "stellar:testnet",
      payTo: SELLER_ADDRESS,
      facilitatorUrl: "http://localhost:4022",
      apiKey: "sx4_key",
      rpcUrl: "http://localhost:8000",
      port: 8080,
      host: "127.0.0.1",
    });
  });

  it("treats an empty value as unset", () => {
    const env = {
      STELLAR_NETWORK: "",
      SELLER_ADDRESS,
      FACILITATOR_URL: "",
      X402_API_KEY: "",
      STELLAR_RPC_URL: "",
      PORT: "",
      LISTEN_HOST: "",
    };
    expect(loadConfig(env)).toEqual({
      network: "stellar:testnet",
      payTo: SELLER_ADDRESS,
      port: 4021,
    });
  });

  it("sells on mainnet with an RPC and an API key", () => {
    expect(loadConfig(MAINNET)).toEqual({
      network: "stellar:pubnet",
      payTo: SELLER_ADDRESS,
      apiKey: "x402_key",
      rpcUrl: "https://rpc.example",
      port: 4021,
    });
  });

  // Each would otherwise show only at the first payment, or never.
  it.each([
    [{ X402_API_KEY: undefined }, "X402_API_KEY is required on stellar:pubnet"],
    [{ X402_API_KEY: "" }, "X402_API_KEY is required on stellar:pubnet"],
    [{ STELLAR_RPC_URL: undefined }, "STELLAR_RPC_URL is required on stellar:pubnet"],
    [{ STELLAR_RPC_URL: "http://rpc.example" }, "STELLAR_RPC_URL must start with https://"],
  ])("refuses mainnet with %j", (env, message) => {
    expect(() => loadConfig({ ...MAINNET, ...env })).toThrow(message);
  });

  it("accepts PORT 0, which lets the system pick a free port", () => {
    expect(loadConfig({ SELLER_ADDRESS, PORT: "0" }).port).toBe(0);
  });

  it("accepts an IPv6 LISTEN_HOST", () => {
    expect(loadConfig({ SELLER_ADDRESS, LISTEN_HOST: "::1" }).host).toBe("::1");
  });

  it.each([
    [{}, "SELLER_ADDRESS is required"],
    // "mainnet" is not guessed: a wrong name must not start a seller on another network.
    [{ SELLER_ADDRESS, STELLAR_NETWORK: "mainnet" }, "STELLAR_NETWORK must be stellar:testnet or"],
    [{ SELLER_ADDRESS: "GAS7JQRK" }, "SELLER_ADDRESS must be a Stellar account address"],
    [{ SELLER_ADDRESS, FACILITATOR_URL: "x402.org" }, "FACILITATOR_URL must be a URL"],
    [{ SELLER_ADDRESS, STELLAR_RPC_URL: "rpc" }, "STELLAR_RPC_URL must be a URL"],
    [{ SELLER_ADDRESS, PORT: "abc" }, "PORT must be a port number"],
    [{ SELLER_ADDRESS, PORT: "70000" }, "PORT must be between 0 and 65535"],
    // A name can resolve to ::1 while the client dials 127.0.0.1.
    [{ SELLER_ADDRESS, LISTEN_HOST: "localhost" }, "LISTEN_HOST must be an IP address"],
  ])("refuses %j", (env, message) => {
    expect(() => loadConfig(env)).toThrow(message);
  });
});

describe("loadBuyerConfig", () => {
  // A throwaway key: never funded on either network.
  const BUYER_SECRET = Keypair.random().secret();

  it("fills the defaults: testnet, and the seller on this machine", () => {
    expect(loadBuyerConfig({ BUYER_SECRET })).toEqual({
      network: "stellar:testnet",
      secret: BUYER_SECRET,
      url: "http://localhost:4021/weather?city=Warsaw",
    });
  });

  it("reads every setting", () => {
    const env = {
      STELLAR_NETWORK: "stellar:pubnet",
      BUYER_SECRET,
      STELLAR_RPC_URL: "https://rpc.example",
      SELLER_URL: "http://localhost:8080/weather?city=Paris",
    };
    expect(loadBuyerConfig(env)).toEqual({
      network: "stellar:pubnet",
      secret: BUYER_SECRET,
      rpcUrl: "https://rpc.example",
      url: "http://localhost:8080/weather?city=Paris",
    });
  });

  it.each([
    [{}, "BUYER_SECRET is required"],
    [{ BUYER_SECRET, SELLER_URL: "weather" }, "SELLER_URL must be a URL"],
    [
      { BUYER_SECRET, STELLAR_NETWORK: "stellar:pubnet" },
      "STELLAR_RPC_URL is required on stellar:pubnet",
    ],
  ])("refuses settings %#", (env, message) => {
    expect(() => loadBuyerConfig(env)).toThrow(message);
  });

  it("refuses a wrong secret without quoting it", () => {
    const wrong = `${BUYER_SECRET.slice(0, -1)}!`;
    const load = () => loadBuyerConfig({ BUYER_SECRET: wrong });
    expect(load).toThrow("BUYER_SECRET must be a Stellar secret key");
    expect(load).not.toThrow(wrong);
  });
});
