// The reset recovery of a seller's payTo account (task 0042): what the script decides without the
// network. The run against testnet is test/live/restore-pay-to.ts.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, test } from "vitest";
import { USDC, planRecovery, secretFrom, trustlineRevoked } from "../scripts/pay-to.mjs";

const SCRIPT = fileURLToPath(new URL("../scripts/restore-pay-to.mjs", import.meta.url));
const key = Keypair.random();
const other = Keypair.random();
const TRUSTLINE = { asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: USDC.issuer };
const XLM = { asset_type: "native", balance: "10000.0000000" };

describe("planRecovery", () => {
  test.each<[string, Parameters<typeof planRecovery>[0], string[]]>([
    ["an account that is gone", null, ["fund", "trust"]],
    ["an account without the trustline", [XLM], ["trust"]],
    [
      "a trustline to another issuer",
      [XLM, { ...TRUSTLINE, asset_issuer: other.publicKey() }],
      ["trust"],
    ],
    ["a complete account", [TRUSTLINE, XLM], []],
  ])("%s", (_, balances, steps) => {
    expect(planRecovery(balances)).toEqual(steps);
  });
});

describe("trustlineRevoked", () => {
  // Neither step fixes it: only the issuer can authorize the trustline again.
  test.each<[string, Parameters<typeof trustlineRevoked>[0], boolean]>([
    ["a trustline the issuer deauthorized", [{ ...TRUSTLINE, is_authorized: false }, XLM], true],
    ["an authorized trustline", [{ ...TRUSTLINE, is_authorized: true }, XLM], false],
    ["a trustline without the flag", [TRUSTLINE, XLM], false],
    [
      "another issuer's deauthorized trustline",
      [XLM, { ...TRUSTLINE, asset_issuer: other.publicKey(), is_authorized: false }],
      false,
    ],
    ["no trustline", [XLM], false],
  ])("%s", (_, balances, revoked) => {
    expect(trustlineRevoked(balances)).toBe(revoked);
  });
});

describe("secretFrom", () => {
  test.each<[string, string]>([
    ["a bare key with a newline", `${key.secret()}\n`],
    [
      "a JSON object holding it",
      JSON.stringify({ address: key.publicKey(), secret: key.secret() }),
    ],
    ["a JSON string", JSON.stringify(key.secret())],
  ])("reads %s", (_, text) => {
    expect(secretFrom(text)).toBe(key.secret());
  });

  test.each<[string, string]>([
    ["nothing", ""],
    ["an address", key.publicKey()],
    [
      "a key with a broken checksum",
      `${key.secret().slice(0, -1)}${key.secret().endsWith("A") ? "B" : "A"}`,
    ],
    ["two keys", JSON.stringify({ a: key.secret(), b: other.secret() })],
  ])("refuses %s, without repeating it", (_, text) => {
    let message = "";
    try {
      secretFrom(text);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/one Stellar secret key/);
    if (text) expect(message).not.toContain(text.slice(0, 20));
  });
});

describe("the asset", () => {
  test("is the one the sellers probe reads the trustline of", () => {
    const config = JSON.parse(
      readFileSync(new URL("../../infra/envs/production.json", import.meta.url), "utf8"),
    ) as { uptime: { sellers: { asset: { code: string; issuer: string } } } };
    expect(USDC).toEqual({
      code: config.uptime.sellers.asset.code,
      issuer: config.uptime.sellers.asset.issuer,
    });
  });
});

describe("restore-pay-to.mjs, before it reaches the network", () => {
  const run = (args: string[], input: string) =>
    spawnSync(process.execPath, [SCRIPT, ...args], { input, encoding: "utf8", timeout: 20_000 });

  test("refuses a secret that is another account's, naming both and printing no secret", () => {
    const r = run([other.publicKey()], key.secret());
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(key.publicKey());
    expect(r.stderr).toContain(other.publicKey());
    expect(r.stdout + r.stderr).not.toContain(key.secret());
  });

  test.each<[string, string[]]>([
    ["no address", []],
    ["an argument that is no address", ["prices"]],
    ["two arguments", [key.publicKey(), other.publicKey()]],
  ])("prints its usage for %s", (_, args) => {
    const r = run(args, key.secret());
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/usage: .*restore-pay-to\.mjs <G\.\.\.>/);
  });

  test("refuses input that holds no key", () => {
    const r = run([key.publicKey()], "not a key\n");
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/one Stellar secret key/);
  });
});
