---
id: "0201"
title: "Link routes: signature encodings, missing tests, store failures and a threat-model section"
type: FEATURE
status: backlog
related_adr: ["0018"]
related_tasks: ["0015", "0198", "0199"]
tags: ["payments", "upto", "effort-small", "priority-low"]
links: ["https://github.com/rumblefishdev/stellar-x402/pull/407", "https://github.com/rumblefishdev/stellar-x402/pull/416"]
history:
  - date: 2026-12-21
    status: backlog
    who: okarcz
    note: "Spawned from Adam's review of 0015 slice 5 PR 1 (#407, C items), kept out of that PR."
  - date: 2026-12-23
    status: backlog
    who: okarcz
    note: "Added three follow-ups from Adam's approvals of #407 and #416: two OpenAPI gaps and a deeply nested signature."
---

# Link routes: signature encodings, missing tests, store failures and a threat-model section

## Summary

Adam's review of #407 (0015 slice 5 PR 1) found nothing that blocks the link routes, and listed
these as follow-ups. None is unsafe today; together they make `/links/*` easier to use, better
tested and written down in the threat model.

## Context

`/links/challenge` and `/links/proof` link a payTo to an API key's owner by the payTo's SEP-53
signature (ADR 0018, 0015 slice 5). The review ran the routes on testnet, under concurrency and
through a mutation pass; these points are what it left over.

## Implementation

- **Signature encodings.** SEP-43 says a wallet's `signMessage` returns hex, and some wallets do;
  a hex or base64url signature gets the generic `link_signature_invalid`, and an unpadded
  base64url one with no `-` or `_` links by chance. Accept hex and base64url explicitly, or give
  them their own error (`link_signature_malformed`).
- **Tests for the mutants that survived:**
  - re-issuing a challenge after the payTo's owner changed (dropping
    `seen_owner = EXCLUDED.seen_owner` from `issue`'s upsert survives);
  - the signature in no log line;
  - `Retry-After` on the 503;
  - an error that isn't the RPC's giving 500;
  - `link_payto_not_supported` on `/links/proof`;
  - the router's 413 on `/links/*`;
  - a two-client Postgres test of the seen-NULL race.
- **Store failures.** A store failure on `/links/*` answers 500, where `/settle`'s `linkOf` is
  bounded and answers a retryable 503; a lagging RPC answering `entries: null` gives
  `link_payto_not_found`, not 503. Make both retryable.
- **A needless 409.** When the prover's own link appears after its challenge (the operator linked
  it on testnet), the proof gets 409 `link_owner_changed`. `OR current.owner = EXCLUDED.owner` in
  the conditional upsert removes it.
- **`docs/threat-model.md` gets a section on the link routes:** a phished SEP-53 signature (a page
  relaying an attacker's challenge for the victim's payTo); a key holder moving a link; the
  "replaces" line telling any key holder whether a payTo is linked; requests with made-up keys
  reading the key registry on the 3-connection pool, on testnet too.
- **The signer can't recognise the owner.** The challenge shows `Owner: discord:<snowflake>`,
  which a seller can't tell is its own. Decide with whoever builds the portal's link page: the
  portal shows the owner ID next to the key, or the text carries something the seller knows.
- **OpenAPI: `/links/*` lacks 415 and 502.** `/verify` and `/settle` list both: 415 for a body's
  charset or encoding, 502 for the router's `facilitator_unavailable`. Add them to both link
  routes in `apps/router/openapi.json` (approval of #407).
- **OpenAPI: `/links/proof`'s 500 gives the wrong advice.** It says "Send the same request again",
  but if the answer was lost after the commit, the challenge is used up and the repeat gets
  `link_challenge_unknown` although the link stands. Say the link may already stand, and to ask
  for a new challenge (approval of #407).
- **A deeply nested signature answers 503, not 400.** A contract payTo's entry whose signature is
  nested 64 or 65 levels deep decodes alone but not inside the transaction, so it answers
  `rpc_unavailable` instead of `link_auth_entry_invalid`. Found by Adam on #416, not reproduced
  by us yet.

## Acceptance Criteria

- [ ] A hex or base64url signature links, or gets its own error; none links by chance
- [ ] Each listed mutant is killed by a test
- [ ] A store failure and a lagging RPC on `/links/proof` answer a retryable 503
- [ ] A proof whose own owner's link appeared after the challenge links
- [ ] The threat model has a link routes section
- [ ] The owner-recognition question is decided and written down
- [ ] `openapi.json` lists 415 and 502 on both link routes, and `/links/proof`'s 500 says the link
      may already stand
- [ ] An entry whose signature is nested too deep answers 400 `link_auth_entry_invalid`
