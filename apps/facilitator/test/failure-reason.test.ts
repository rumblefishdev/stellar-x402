import { RpcTimeoutError } from "@stellar-x402/signer-pool";
import { expect, it } from "vitest";
import { failureReason } from "../src/settlement/upstream.js";
import { UnexpectedVerifyError } from "../src/settlement/verify.js";

const refused = (status: number) =>
  Object.assign(new Error("https://rpc.example/SECRET"), { response: { status } });

it.each([
  ["a rate limit", refused(429), "http:429"],
  ["a server error", refused(503), "http:503"],
  [
    "a JSON-RPC error answer",
    { code: -32603, message: "https://rpc.example/SECRET" },
    "rpc:-32603",
  ],
  ["no answer in time", new RpcTimeoutError("no answer within 5000 ms"), "timeout"],
  ["a network error", new TypeError("fetch failed"), "error:TypeError"],
  [
    "upstream's own exception",
    new UnexpectedVerifyError({ isValid: false, invalidReason: "unexpected_verify_error" }),
    "unexpected_verify_error",
  ],
  ["a thrown undefined", undefined, "error"],
])("%s has a reason of its own, without the message", (_, error, reason) => {
  expect(failureReason({ error })).toBe(reason);
});
