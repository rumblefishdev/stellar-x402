---
id: "0112"
title: "Decide what the facilitator keeps of a client's URL, and for how long"
type: FEATURE
status: active
owner: akot
milestone: 1
related_adr: ["0008", "0011", "0012"]
related_tasks: ["0063", "0038", "0015", "0178", "0191", "0196"]
tags: [facilitator, bazaar, privacy, before-pubnet, priority-medium, effort-medium]
links:
  - ../../../docs/adr/0008-bazaar-catalog-integrity.md
history:
  - date: "2026-11-04"
    status: backlog
    who: karolkow
    note: >
      Spawned from 0063: a client's URL can hold personal data, and it is kept in several places
      with no way to remove it.
  - date: "2026-12-17"
    status: active
    who: akot
    note: >
      Started: one PR with the decision per place, the clearing in the facilitator and the
      catalog's e-mail rule.
  - date: "2026-12-31"
    status: active
    who: akot
    note: >
      Rebased over 455 commits: the migration is 0027 and rewrites the catalog once, the SDK knows
      `email_in_url`, and `upto`, added since, was checked against the day.
---

# Decide what the facilitator keeps of a client's URL, and for how long

## Summary

As a client, I want my e-mail or ID number in a paid URL not to stay at the facilitator longer than
needed or become public, so that the facilitator meets GDPR before pubnet.

## Context

A client's URL can hold personal data: real sellers have routes such as `/screen/email/:email` and
`/screen/id/:government_id`, and `?email=` works on any route. Where it is today, once 0063 lands:

| Place | What | Who sees it | How long | Removable |
|---|---|---|---|---|
| Public listing | a path value the seller's 402 echoes | anyone | until the next check | no |
| `settlements.payment_payload` | URL with query, payer | operator | no limit | no |
| `catalog_attempts` | URL with query, copy, answer, payer | operator | 30 days | pruned |
| Logs in CloudWatch | URL on a refusal, payer | admins of the shared AWS account | 30 days | expire |
| Database backups | what the database holds | operator | 14 days | expire |
| Stellar | payer, amount | anyone | always | no |

- Measured 2026-11-04: 173 of 198 hosts echo the client's path value in their 402, 3 of 1,158 listings
  with values name an e-mail or ID number, and 33 of 104,924 URLs without a template hold an
  identifier-like value. 0063 accepted the public value and named it in ADR 0008.
- Outside settlement, only the cataloger reads the URL in `payment_payload`; reconciliation reads
  the transaction (`settlement/reconcile.ts`, read 2026-11-04).
- The payer's account stays out of scope: it is public on chain anyway.
- GDPR art. 5(1)(c) and (e): data limited to what is necessary, and kept no longer than necessary.
  EDPB Guidelines 02/2025 are known here from summaries only.
- Each new differing copy is a row (0063); whether that cost stays belongs here too.

## Implementation

Decided in this task, not before:

- What each place keeps of the URL, and when the stored payload loses it.
- Whether a public listing keeps path values, given the count above.
- What happens on a request to remove someone's data.
- A privacy policy for the facilitator.
- Questions for a lawyer: who is the controller of a self-hosted facilitator, whether the seller
  shares that role, and the legal basis.

## Decision

What each place keeps of a client's URL. A day is past every reader of a final record's payload:
the sweep that catalogs a success whose final write threw reads it back within minutes
(`reconcile.ts`, `runLostHooks`), an `exact` reopen ends with the payment's expiry, at most about 10
minutes (`MAX_VALIDITY_LEDGERS`), and replay compares the fingerprint, not the payload. An `upto`
authorization lasts up to 17,280 ledgers, about a day (`MAX_ALLOWANCE_LEDGERS`), so its record may
reopen after the clearing. That is harmless: the reopened call settles from its own request, a
repeat's answer and `reopenable` read `scheme` and `amount`, which stay, and `upto` isn't cataloged.

| Place | Keeps | For how long |
|---|---|---|
| Public listing | the URL with its template, no path values; an untemplated URL with an e-mail in its path is not listed (`email_in_url`); offers cut to upstream's schema | until removed |
| `settlements.payment_payload` | the whole payload, then `{}` | a day after the record is final |
| `settlements.payment_requirements` | the whole requirements, then `scheme`, `network`, `asset`, `amount`, `payTo` | a day after the record is final |
| `settlements.listing_url`, `listing_method` | the listing's URL (an untemplated one is the client's), then nothing | 31 days from the claim: the search counts payers over 30 (ADR 0014) |
| Settlement fingerprint, hashes, payer | as they are | as the record: they hold no URL, and with the payload gone a guessed e-mail can't be checked against the fingerprint |
| `catalog_attempts` | the URL only while the attempt has no key, without query or fragment; the seller's answer with the listing's URL and no path values; a URL in `detail` as its host | 7 days, was 30 |
| Logs in CloudWatch | a URL in any field as its host | 30 days (ADR 0011) |
| Database backups | what the database held | 14 days (pgBackRest), unchanged |
| Stellar | payer, amount | always, outside our reach |

- **Removal on request:** the runbook's SQL ("A client's data on request"), on each network. No
  list of removed URLs at the start: after the e-mail rule only an ID number in an untemplated URL
  comes back with its next payment. The list comes when one does (ADR 0008, Alternatives).
- **A failed prune** fires `prune-failed`: the counter had no alarm, and a pruner that keeps
  failing keeps a client's data past these times.
- **Privacy policy:** a section in the API hub's policy, which already covers the 30 days of logs
  (ADR 0011). The hub publishes it; the text below is ours.

### Questions for the lawyer

1. Who is the controller of the data in a paid URL: Rumble Fish as the facilitator's operator, the
   seller, or both (art. 26)? A self-hosted facilitator: its operator alone?
2. Our legal basis for the day of payload and the 31 days of listing URL: legitimate interest
   (art. 6(1)(f)), or performance of the payment for the seller?
3. Does any law (AML, MiCA, tax) require keeping more of a payment than the chain and the record
   without its payload: payer, amount, asset, `payTo`, hashes, times?
4. Art. 14: the client never talks to us. Is the hub's policy, linked from the seller's docs,
   enough, or must the seller tell its clients?
5. A public catalog: is listing a seller's route, without any client's value, outside all this?

The clearing is irreversible, so an answer to 3 that asks for longer changes `PAYLOAD_HORIZON_MS`
before the first outside seller's key works on mainnet.

### The privacy policy's section (draft for the hub)

> **x402 facilitator.** When you pay for an API through our facilitator, the paid address reaches
> us, and it can hold your e-mail or another identifier. We keep the full payment request for one
> day after the payment ends, to finish it and its catalog entry, then only the asset, amount and
> recipient. The address the catalog would list is kept 31 days, for the search's 30-day count.
> The public catalog lists a seller's route, never a buyer's value from the address. Our logs keep
> the address's host only, for 30 days; database backups are kept 14 days. Your Stellar account and
> the amount are on the public Stellar ledger, which nobody can erase. To remove your data sooner,
> write to [contact].

### After each network's deploy

The release before serves between the migration and the restart, seconds as a rule and 120 s at most.
A payment it catalogs then puts the client's path value, or a URL with an e-mail, back into the
public listing, and nothing removes it until the route's next checked payment (seen on testnet, below).
So once the new release serves, run on that network's database, and again after a rollback is undone,
the migration's two catalog statements. Both may run any number of times, and 0 rows is the usual answer:

```sql
DELETE FROM catalog
  WHERE replace(replace(resource_url, '%40', '@'), '%2540', '@')
        ~ '[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}';
UPDATE catalog SET resource =
    CASE jsonb_typeof(resource #> '{extensions,bazaar,schema,properties,input,required}')
      WHEN 'array' THEN jsonb_set(resource #- '{extensions,bazaar,info,input,pathParams}',
        '{extensions,bazaar,schema,properties,input,required}',
        (resource #> '{extensions,bazaar,schema,properties,input,required}') - 'pathParams')
      ELSE resource #- '{extensions,bazaar,info,input,pathParams}' END
  WHERE resource #> '{extensions,bazaar,info,input,pathParams}' IS NOT NULL
     OR resource #> '{extensions,bazaar,schema,properties,input,required}' ? 'pathParams';
```

## Acceptance Criteria

- [x] A written decision, per place in the table: what it keeps and for how long
- [x] Given a URL with a query, when its settlement and cataloging are finished, then the kept data
      matches that decision (`apps/facilitator/test/client-data.test.ts`)
- [ ] The facilitator has a privacy policy that states what it keeps (the draft above, for the hub)
- [ ] The lawyer's answers are recorded (questions above, not sent yet)

## Implementation Notes

- One pull request: the decision, the code, the tests, the runbook and the alarm.
- `pruner.ts`: two more tables, `settlements_payload` (a day) and `settlements_listing` (31 days),
  in the pruner's batches of 1,000 under its 1 s budget, skipping locked rows; `catalog_attempts`
  at 7 days. Neither clear moves `version` or `updated_at`.
- Migration `0027_client_data`: a `client_data_cleared` column and two partial indexes; stored
  listings lose path values and the schema's demand for them; listings with an e-mail in the URL
  go; attempts with a key lose their URL. Attempts older than 7 days go at the first prune.
- `packages/sdk`: `validateListing` (0163) answers `email_in_url` too; the seller's guide has its row.
- `logger.ts`: every string field passes `redactUrls`, not only errors.
- `cataloger.ts`: the attempt row without client values; the URL without its query.
- `packages/bazaar`: `email_in_url`, no `pathParams`, offers cut by `PaymentRequirementsV2Schema`.
- `infra`: the `prune-failed` check of `x402-event`; `deploy/metrics/rules` regenerated.
- Measured locally on PostgreSQL 18, 600,000 records, 4.5 GB: the indexes build in 0.3-0.65 s,
  the first batch of 1,000 clears in 330-380 ms and the next in 30-40 ms, and an idle tick takes
  0.02 ms against a 4.2 s sequential scan without the index.
- The migration over 0024's trigger, every listing ~6 KB with path values (the worst case), on
  PostgreSQL 18: about 0.25 s at 1,553 listings (mainnet, 2026-12-17), 0.45 s at 3,000, 0.75 s at
  5,000. At 7,000 its UPDATE passes the 1 s statement timeout: the run rolls back whole and the
  deploy stops with nothing changed. Inserts into `settlements` beside it waited 19 ms at most.

## Design Decisions

### From Plan

1. **Clear at +24 h, not at the final write.** The sweep after a failed final write reads the
   payload back to catalog the success; cleared, that listing would be lost.
2. **The payload goes whole, the transaction too.** Kept beside the fingerprint, the signed
   transaction lets anyone with the record confirm a guessed e-mail: the fingerprint is an unsalted
   hash of the payload and requirements.
3. **No path values in a listing** (overturns 0063 row 44). The template and the schema name the
   parameters; the value was the last payer's, public until the next check.
4. **An untemplated URL with an e-mail is not listed** (narrows 0063 row 41). An ID number has no
   rule that wouldn't refuse product numbers, so it stays, removable on request.
5. **`catalog_attempts` keeps no client value, for 7 days** (overturns 0063 row 43's "as it is").

### Emerged

6. **A column marks a cleared record, not `payment_payload <> '{}'`.** A partial index on the
   payload reads every payload while it is built: 3.8 s against the 1 s migration limit at 600,000
   rows; the boolean's builds in 0.3-0.65 s.
7. **Offers are cut to upstream's schema.** The attempt's copy held the client's URL in an x402 v1
   `resource` field inside the requirements, which pass on as the client sent them.
8. **`discoveryInfo` keeps the path values in memory.** The check asks the seller with the URL the
   client paid for; nothing stores it.
9. **The migration also drops `pathParams` from a stored schema's `required`,** so a stored listing
   passes its own schema, as a new one does.
10. **The clearing merges before the lawyer's answer.** Testnet needs nothing kept, and mainnet has
    only our own payment (0171). This task has to be deployed before the first outside seller's key
    works on mainnet. 0196, which brings the sellers, holds that gate; 0191, planned for it, closed
    on 2026-12-29.
11. **A `prune-failed` alarm** (not in the plan): without it a failing clear was silent.
12. **The migration rewrites the catalog in one UPDATE, before it touches `settlements`.** As two
    UPDATEs after the `ALTER`, it took about 0.45 s at 1,553 listings and hit the 1.5 s transaction
    limit at 5,000, holding the lock that payments wait on all along. A stored `required` that is
    no list is left as it is, since `jsonb - text` fails on it and would stop the deploy.

## Issues Encountered

- **Modified tests:** `pruner.test.ts` now expects a success's listing URL cleared past 31 days
  and attempts pruned at 7 days; `cataloger.test.ts` (0063 row 23) expects no URL on a templated
  attempt; `postgres.test.ts` lists `0027_client_data`. All intentional.
- Two timing tests, `migrate.test.ts` (an index build past the pool's statement timeout) and
  `settle.test.ts` (a reopened claim not yet signed), failed once each right after a full run under
  load, and passed 3 of 3 and 6 of 6 alone. Not seen without load.
- The rebase merged two breaks without a conflict: `ListingRefusal` in the SDK (0163) had no
  `email_in_url`, so the build failed, and `infra`'s alarm count, 114 on both sides, is 116.
- **Production's counts,** read-only on 2026-12-31, both at 0024: testnet 472 settlements and 5 of 10
  listings to rewrite; mainnet 4 settlements and 4 of 1,556 listings. Far under the limits above. Mainnet's
  1,556 listing attempts, most likely its seeding of 2026-12-17, go at the first prune once a week old.
- **A live upgrade on testnet, 2026-12-31,** with the built release of production (`d8486f38`) and this
  branch on one database, and a seller with `/screen/email/:email` and an untemplated `/flat/ewa@x.pl`.
  Production's release listed the e-mail publicly. After the migration it kept settling, and so it did
  after a rollback onto cleared records. This branch listed no e-mail of its own payments, refused the
  flat URL as `email_in_url` with the payment settled, and logged no e-mail; its pruner cleared the
  payloads aged past a day and the listing URL aged past 31. The one leak is the window above.
