---
id: "0100"
title: "Bind the server's credentials to a TPM when the stakes grow or the server is reinstalled"
type: FEATURE
status: canceled
related_adr: ["0013", "0015"]
related_tasks: ["0026", "0038", "0133", "0171"]
tags: [deploy, security, priority-low, effort-large, platform]
links:
  - https://github.com/linuxhw/Dmesg
history:
  - date: "2026-11-03"
    status: backlog
    who: stkrolikiewicz
    note: "Spawned from 0026: karczuRF's review of #117."
  - date: "2026-12-14"
    status: backlog
    who: karolkow
    note: >
      Checked: the server can most likely have a TPM, but turning it on probably means rebuilding
      it. It no longer gates mainnet (0171); it waits for one of the triggers below.
  - date: "2026-12-15"
    status: canceled
    who: karolkow
    reason: obsolete
    note: >
      Not worth it at today's stakes: a stolen disk costs about 130 XLM and an hour of rebuild, and
      turning a TPM on probably means rebuilding a shared server. ADR 0013 keeps the TPM in its
      upgrade path, and the weekly review checks ADR 0015's 500 XLM line. The `upto` trigger listed
      here on 2026-12-14 was out of date and is removed: ADR 0015 had accepted that risk on 2026-12-07.
---

# Bind the server's credentials to a TPM when the stakes grow or the server is reinstalled

## Summary

The systemd credentials on the facilitator's server are encrypted in `host` mode, with a key on
the server's own disk (ADR 0013). A TPM would bind them to the board, so a copied disk couldn't
open them: ADR 0013's first upgrade. The server can most likely have one, but not cheaply, so
mainnet starts in `host` mode and this task waits for a trigger.

## When to do it

Whichever comes first:

- the fee account's float plus the channels' reserves pass 500 XLM on mainnet (ADR 0015; the weekly
  review checks it);
- the server is reinstalled or replaced for another reason: choose UEFI boot then, and the TPM
  costs little.

## Context

- **What it stops:** one theft, a drive that leaves the server and is read (the threat model, "A copied disk
  or snapshot"). It doesn't stop root on the running server, or a reader of the backup set in AWS
  (ADR 0013).
- **What that theft costs:** about 130 XLM without `upto` (ADR 0015). Payers' and sellers' tokens are
  out of its reach.
- **The server:** the runbook's "Not here yet" has what it shows. Read again on 2026-12-14, its
  firmware knows a TPM and Linux sees none. The owner has the full read-out.
- **The board's manual** (`B450D4U-V1L.pdf`, 3.3.1) has the BIOS option "AMD fTPM Switch", and a
  17-pin header for a module.
- **Public boot logs** (linuxhw/Dmesg): four machines with this board at Hetzner, all in legacy boot,
  show no TPM. Of its siblings, one X470D4U shows a firmware TPM (a Zen 1 CPU) and two X470D4U2-2T a
  working TPM 2.0, most likely a module; all three boot by UEFI. No legacy boot shows one.
- **Not known:** whether the BIOS switch alone would be enough. Only a try with a reboot shows it.
- **New risks:** a credential bound to a TPM dies with the board or a cleared TPM, and Hetzner swaps
  boards. systemd 255 also binds to PCR 7, the Secure Boot state, by default. Both networks would
  stop until the credentials are written again.
- The server is shared with the explorer, so any reboot or reinstall is agreed with its team.

## Implementation

- Before anything else, a copy of every credential that can't be written again from its source:
  `portal-key-encryption-key` is kept nowhere else (runbook, the portal's step 4).
- Try the BIOS switch over Hetzner's KVM Console (free for 3 hours, ordered in Robot). If Linux still
  shows no TPM, plan the rebuild: UEFI boot, by a new disk layout or a reinstall.
- Encrypt every credential again in `host+tpm2` mode, with the PCRs chosen on purpose.
- Rotate OpenBao's seal key: the drives may still hold the old credential. The runbook has no
  procedure for it yet.
- Update the runbook's `systemd-creds encrypt` commands, anything in the playbook that assumes `host`
  mode, and ADR 0013. Add the steps after a board swap.

## Acceptance Criteria

- [x] It is recorded whether the server can have a TPM: most likely yes (Context)
- [ ] Given a TPM, when it is on, then every credential is encrypted in `host+tpm2` mode, every unit
      starts after a reboot, and the runbook and ADR 0013 say so
- [ ] Given a swapped board or a cleared TPM, when the runbook is followed, then every credential is
      back
