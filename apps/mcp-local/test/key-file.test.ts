import { Keypair } from "@stellar/stellar-sdk";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";

const RPC_URL = "https://rpc.example.com/api-key-123";
const LIMITS = {
  STELLAR_X402_DISCOVERY_URL: "https://catalog.example.com",
  STELLAR_X402_MAX_PER_CALL: "10000",
  STELLAR_X402_DAILY_BUDGET: "200000",
};
const TESTNET = { ...LIMITS, STELLAR_X402_NETWORK: "stellar:testnet" };
const PUBNET = { ...LIMITS, STELLAR_X402_NETWORK: "stellar:pubnet", STELLAR_X402_RPC_URL: RPC_URL };

/** The message loadConfig throws, or a failure when it starts. */
function refusal(env: Record<string, string | undefined>): string {
  try {
    loadConfig(env);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("loadConfig started, but it should have refused");
}

const onWindows = process.platform === "win32";

describe("the key file", () => {
  let dir: string;
  const buyer = Keypair.random();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "key-file-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function keyFile(content: string, mode = 0o600): string {
    const path = join(dir, "buyer.key");
    writeFileSync(path, content);
    chmodSync(path, mode);
    return path;
  }

  // The key read from a file pays the same as from the variable.
  it.each([
    ["testnet", TESTNET],
    ["mainnet", PUBNET],
  ])("pays on %s with the key from the file", (_, network) => {
    const path = keyFile(`${buyer.secret()}\n`);
    const config = loadConfig({ ...network, STELLAR_X402_SECRET_KEY_FILE: path });
    expect(config.payment?.signer.address).toBe(buyer.publicKey());
  });

  // The file holds the secret key alone; a trailing newline is fine.
  it("reads a key with no trailing newline", () => {
    const path = keyFile(buyer.secret());
    const config = loadConfig({ ...TESTNET, STELLAR_X402_SECRET_KEY_FILE: path });
    expect(config.payment?.signer.address).toBe(buyer.publicKey());
  });

  // A file readable by its owner only is accepted.
  it.skipIf(onWindows).each([
    ["0600", 0o600],
    ["0400", 0o400],
  ])("accepts a file with mode %s", (_, mode) => {
    const path = keyFile(buyer.secret(), mode);
    const config = loadConfig({ ...TESTNET, STELLAR_X402_SECRET_KEY_FILE: path });
    expect(config.payment?.signer.address).toBe(buyer.publicKey());
  });

  // The server refuses a file whose mode lets group or others read or write it.
  it.skipIf(onWindows).each([
    ["0644", 0o644],
    ["0640", 0o640],
    ["0604", 0o604],
    ["0620", 0o620],
    ["0602", 0o602],
    ["0660", 0o660],
    ["0666", 0o666],
  ])("refuses a file with mode %s, without repeating the key", (_, mode) => {
    const path = keyFile(buyer.secret(), mode);
    for (const network of [TESTNET, PUBNET]) {
      const message = refusal({ ...network, STELLAR_X402_SECRET_KEY_FILE: path });
      expect(message).toContain(
        "STELLAR_X402_SECRET_KEY_FILE can be read or changed by other users",
      );
      expect(message).not.toContain(buyer.secret());
    }
  });

  // A file whose content is not a Stellar secret key is refused, without repeating the content.
  it.each([
    ["a malformed key", `S${"A".repeat(55)}`],
    ["a public key", Keypair.random().publicKey()],
    ["a key with a network tag", `stellar:testnet ${Keypair.random().secret()}`],
    ["two keys", `${Keypair.random().secret()}\n${Keypair.random().secret()}\n`],
    ["nothing", ""],
  ])("refuses %s in the file without repeating it", (_, content) => {
    const path = keyFile(content);
    const message = refusal({ ...TESTNET, STELLAR_X402_SECRET_KEY_FILE: path });
    expect(message).toContain("STELLAR_X402_SECRET_KEY_FILE is not a Stellar secret key");
    for (const part of content.split(/\s+/).filter((p) => p.length === 56)) {
      expect(message).not.toContain(part);
    }
  });

  // A missing file is refused with a message naming the setting.
  it("refuses a file that does not exist", () => {
    const path = join(dir, "missing.key");
    const message = refusal({ ...TESTNET, STELLAR_X402_SECRET_KEY_FILE: path });
    expect(message).toContain("STELLAR_X402_SECRET_KEY_FILE cannot be read (ENOENT)");
  });

  it("follows a link to the file's own mode", () => {
    const target = join(dir, "open.key");
    writeFileSync(target, `${buyer.secret()}\n`, { mode: 0o644 });
    chmodSync(target, 0o644);
    const link = join(dir, "link.key");
    symlinkSync(target, link);
    expect(refusal({ ...TESTNET, STELLAR_X402_SECRET_KEY_FILE: link })).toContain(
      "can be read or changed by other users",
    );
  });

  it("refuses a directory and a named pipe without waiting", () => {
    expect(refusal({ ...TESTNET, STELLAR_X402_SECRET_KEY_FILE: dir })).toContain(
      "STELLAR_X402_SECRET_KEY_FILE is not a file",
    );
    const pipe = join(dir, "pipe.key");
    execFileSync("mkfifo", ["-m", "600", pipe]);
    expect(refusal({ ...TESTNET, STELLAR_X402_SECRET_KEY_FILE: pipe })).toContain(
      "STELLAR_X402_SECRET_KEY_FILE is not a file",
    );
  });

  it("reads a key written with Windows line ends", () => {
    const path = join(dir, "crlf.key");
    writeFileSync(path, `${buyer.secret()}\r\n`, { mode: 0o600 });
    const config = loadConfig({ ...TESTNET, STELLAR_X402_SECRET_KEY_FILE: path });
    expect(config.payment?.signer.address).toBe(buyer.publicKey());
  });

  it("treats an empty key variable on mainnet as not given", () => {
    const config = loadConfig({ ...PUBNET, STELLAR_X402_SECRET_KEY: "" });
    expect(config.payment).toBeUndefined();
  });

  it("refuses a relative path, which would follow each server's working directory", () => {
    const message = refusal({ ...TESTNET, STELLAR_X402_SECRET_KEY_FILE: "buyer.key" });
    expect(message).toContain("STELLAR_X402_SECRET_KEY_FILE must be an absolute path");
  });

  // On mainnet the key is taken only from the file.
  it("refuses the key variable on mainnet and points to the file", () => {
    const message = refusal({ ...PUBNET, STELLAR_X402_SECRET_KEY: buyer.secret() });
    expect(message).toContain("STELLAR_X402_SECRET_KEY is not taken on stellar:pubnet");
    expect(message).toContain("STELLAR_X402_SECRET_KEY_FILE");
    expect(message).not.toContain(buyer.secret());
  });

  // On testnet the variable works as before.
  it("pays on testnet with the key from the variable", () => {
    const config = loadConfig({ ...TESTNET, STELLAR_X402_SECRET_KEY: buyer.secret() });
    expect(config.payment?.signer.address).toBe(buyer.publicKey());
  });

  // One key source only: setting both at once is refused on either network.
  it.each([
    ["testnet", TESTNET],
    ["mainnet", PUBNET],
  ])("refuses both the variable and the file on %s", (_, network) => {
    const path = keyFile(buyer.secret());
    const message = refusal({
      ...network,
      STELLAR_X402_SECRET_KEY: buyer.secret(),
      STELLAR_X402_SECRET_KEY_FILE: path,
    });
    expect(message).toContain(
      "Set STELLAR_X402_SECRET_KEY_FILE or STELLAR_X402_SECRET_KEY, not both",
    );
    expect(message).not.toContain(buyer.secret());
  });
});
