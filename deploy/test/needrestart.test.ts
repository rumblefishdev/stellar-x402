// The setting that keeps Ubuntu's upgrades from restarting our units (task 0213), evaluated by Perl
// as needrestart does: its config reads conf.d/*.conf after its own defaults, and the value of the
// pattern that matches a unit's name decides, 0 for left alone.
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { copied } from "./rendered-playbook.js";

const DEPLOY = fileURLToPath(new URL("..", import.meta.url));

const NEEDRESTART = `
  use strict;
  our %nrconf = (override_rc => { qr(^docker) => 0 });
  my $conf = shift;
  eval do { local (@ARGV, $/) = $conf; <> };
  die $@ if $@;
  for my $unit (@ARGV) {
    my ($match) = grep { $unit =~ /$_/ } keys %{ $nrconf{override_rc} };
    print "$unit\\n" if defined $match && $nrconf{override_rc}{$match} == 0;
  }
`;
const leftAlone = (units: string[]) =>
  execFileSync("perl", ["-e", NEEDRESTART, `${DEPLOY}/needrestart/x402.conf`, ...units], {
    encoding: "utf8",
  })
    .trim()
    .split("\n");

test("an upgrade restarts none of our units, and still restarts the server's own", () => {
  const ours = readdirSync(`${DEPLOY}/systemd`)
    .filter((name) => name.endsWith(".service"))
    .map((name) => name.replace("@.", "@testnet."));
  expect(ours).toContain("x402@testnet.service");
  expect(leftAlone([...ours, "docker.service", "containerd.service", "ssh.service"])).toEqual([
    ...ours,
    "docker.service",
  ]);
});

test("the playbook puts it where needrestart reads it", () => {
  expect(copied("needrestart/x402.conf", "/etc/needrestart/conf.d/x402.conf")).toBe(true);
});
