import { readFileSync } from "node:fs";
import { expect } from "vitest";

const PLAYBOOK = readFileSync(new URL("../ansible/playbook.yaml", import.meta.url), "utf8");

// A facilitator's address on one of the playbook's networks: the last of its /28, as Docker hands
// the others out from the lowest, and the one its listener takes (0191).
export function fixedAddress(joinedNetwork: string, name: string): string | undefined {
  const address = joinedNetwork.match(/^ {8}ipv4_address: (\S+)$/m)?.[1];
  const subnet = PLAYBOOK.match(new RegExp(`--subnet (\\S+)/28 ${name}\\n`))?.[1];
  expect(subnet, name).toBeDefined();
  const [a, b, c, d] = subnet!.split(".").map(Number);
  expect(address, name).toBe(`${a}.${b}.${c}.${d! + 14}`);
  return address;
}
