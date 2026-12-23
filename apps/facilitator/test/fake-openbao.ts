import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Keypair } from "@stellar/stellar-sdk";

/**
 * OpenBao as the signer sees it, on a unix socket: an AppRole login and a Transit signature with
 * `key`, as OpenBao's ed25519 keys sign. Tests and local runs sign through it, so they take the
 * same path as production; `openbao-signer.openbao.test.ts` holds the signer to a real server.
 */
export interface FakeOpenBao {
  socketPath: string;
  logins: number;
  signs: { name: string; token: string | undefined; input: Buffer; keyVersion: unknown }[];
  /** What signs as `stellar-testnet`: the configured key, or another one. */
  key: Keypair;
  /** More Transit keys by name, such as the key move's new key (0099). */
  more: Map<string, Keypair>;
  /** A status for every request, e.g. 503 when sealed. */
  status?: number;
  /** A status for logins only. */
  loginStatus?: number;
  /** Never answers. */
  hang?: boolean;
  close(): void;
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let text = "";
  for await (const chunk of req) text += chunk;
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

export async function fakeOpenBao(key: Keypair): Promise<FakeOpenBao> {
  const dir = mkdtempSync(join(tmpdir(), "bao-"));
  const fake: FakeOpenBao = {
    socketPath: join(dir, "bao.sock"),
    logins: 0,
    signs: [],
    key,
    more: new Map(),
    close() {
      server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
  const server = createServer(async (req, res) => {
    if (fake.hang) return;
    const json = await body(req);
    const answer = (status: number, payload: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };
    if (fake.status) return answer(fake.status, { errors: ["Vault is sealed"] });
    if (req.url === "/v1/auth/approle/login") {
      if (fake.loginStatus)
        return answer(fake.loginStatus, { errors: ["invalid role or secret ID"] });
      fake.logins++;
      return answer(200, {
        auth: { client_token: `s.token-${fake.logins}`, lease_duration: 3_600 },
      });
    }
    const keyOf = (name: string) => (name === "stellar-testnet" ? fake.key : fake.more.get(name));
    const read = /^\/v1\/transit\/keys\/([^/]+)$/.exec(req.url ?? "");
    if (req.method === "GET" && read && keyOf(read[1]!)) {
      const publicKey = Buffer.from(keyOf(read[1]!)!.rawPublicKey()).toString("base64");
      return answer(200, { data: { type: "ed25519", keys: { "1": { public_key: publicKey } } } });
    }
    const sign = /^\/v1\/transit\/sign\/([^/]+)$/.exec(req.url ?? "");
    const signing = sign && keyOf(sign[1]!);
    if (req.method === "POST" && signing) {
      const input = Buffer.from(json.input as string, "base64");
      fake.signs.push({
        name: sign[1]!,
        token: req.headers["x-vault-token"] as string | undefined,
        input,
        keyVersion: json.key_version,
      });
      const signature = Buffer.from(signing.sign(input)).toString("base64");
      return answer(200, { data: { key_version: 1, signature: `vault:v1:${signature}` } });
    }
    answer(404, { errors: ["no handler"] });
  });
  await new Promise<void>((resolve) => server.listen(fake.socketPath, resolve));
  return fake;
}

/** The facilitator's signer settings for `address`; without a server, no signature can succeed. */
export function signerEnv(address: string, socketPath = "/nonexistent/openbao.sock") {
  return {
    FACILITATOR_ADDRESS: address,
    OPENBAO_SOCKET: socketPath,
    OPENBAO_KEY: "stellar-testnet",
    OPENBAO_KEY_VERSION: "1",
    OPENBAO_ROLE_ID_FILE: fileURLToPath(new URL("fixtures/approle-role-id", import.meta.url)),
    OPENBAO_SECRET_ID_FILE: fileURLToPath(new URL("fixtures/approle-secret-id", import.meta.url)),
  };
}
