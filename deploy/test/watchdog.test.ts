// The watchdog (ADR 0011, ADR 0016): one script for a network's facilitator and for the router,
// run here with a fake `systemctl`, `docker` and host probe that record what it asks of them.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";

const DEPLOY = fileURLToPath(new URL("..", import.meta.url));
const read = (path: string) => readFileSync(join(DEPLOY, path), "utf8");
const settings = (text: string, key: string) =>
  [...text.matchAll(new RegExp(`^${key}=(.*)$`, "gm"))].map((m) => m[1]!.trim());

/** One pass of the watchdog: the unit's state and the unhealthy container's id are the fakes' answers. */
function pass(args: string[], state: { active: boolean; unhealthy: string }) {
  const bin = mkdtempSync(join(tmpdir(), "x402-watchdog-"));
  const calls = join(bin, "calls");
  writeFileSync(calls, "");
  const fake = (name: string, body: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${calls}"\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  fake("systemctl", `[ "$1" = is-active ] && exit ${state.active ? 0 : 3}\nexit 0`);
  fake("docker", `[ "$1" = ps ] && echo "${state.unhealthy}"\nexit 0`);
  fake("x402-host-probe", "exit 1");
  // The script calls the probe by its path on the server.
  const script = read("libexec/x402-watchdog").replace("/usr/local/libexec/x402/", `${bin}/`);
  writeFileSync(join(bin, "x402-watchdog"), script);
  const r = spawnSync("sh", [join(bin, "x402-watchdog"), ...args], {
    encoding: "utf8",
    env: { PATH: `${bin}:/usr/bin:/bin` },
  });
  return {
    status: r.status,
    stdout: r.stdout,
    calls: readFileSync(calls, "utf8").trim().split("\n"),
  };
}

describe.each([
  ["testnet's facilitator", ["x402@testnet", "testnet", "facilitator"], "testnet"],
  ["mainnet's facilitator", ["x402@pubnet", "pubnet", "facilitator"], "pubnet"],
  ["the router", ["x402-router@production", "production", "router"], "router"],
])("the watchdog, for %s", (_, args, counted) => {
  const [unit, dir, service] = args;

  test("does nothing while the unit isn't active: a deploy or an operator has it", () => {
    const r = pass(args, { active: false, unhealthy: "abc123" });
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([`systemctl is-active --quiet ${unit}`]);
  });

  test("does nothing while Docker reports no unhealthy container of that service in that directory", () => {
    const r = pass(args, { active: true, unhealthy: "" });
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([
      `systemctl is-active --quiet ${unit}`,
      `docker ps --quiet --filter health=unhealthy --filter label=com.docker.compose.project.working_dir=/srv/x402/${dir} --filter label=com.docker.compose.service=${service} --filter label=com.docker.compose.oneoff=False`,
    ]);
  });

  test("stops an unhealthy container in 10 s, counts it and restarts its unit even when the count fails", () => {
    const r = pass(args, { active: true, unhealthy: "abc123" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(`the ${service} is unhealthy, restarting ${unit}`);
    expect(r.calls.slice(2)).toEqual([
      "docker stop --time 10 abc123",
      `x402-host-probe count watchdog_restarts_total ${counted}`,
      `systemctl reset-failed ${unit}`,
      `systemctl restart ${unit}`,
    ]);
  });
});

describe("the watchdog's units", () => {
  test("each passes its unit, its directory and its service, and has a timer every 30 s", () => {
    for (const [name, exec] of [
      ["x402-watchdog@", "/usr/local/libexec/x402/x402-watchdog x402@%i %i facilitator"],
      ["x402-router-watchdog@", "/usr/local/libexec/x402/x402-watchdog x402-router@%i %i router"],
    ] as const) {
      expect(settings(read(`systemd/${name}.service`), "ExecStart"), name).toEqual([exec]);
      expect(settings(read(`systemd/${name}.service`), "Type"), name).toEqual(["oneshot"]);
      expect(settings(read(`systemd/${name}.timer`), "OnUnitActiveSec"), name).toEqual(["30s"]);
    }
  });

  test("the router's directory and service are the ones its unit runs Compose with", () => {
    const router = read("systemd/x402-router@.service");
    expect(settings(router, "WorkingDirectory")).toEqual(["/srv/x402/%i"]);
    expect(read("production/router.compose.yaml")).toMatch(/^services:\n {2}router:\n/m);
  });
});
