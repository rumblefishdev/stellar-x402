# Milestone 2 — Deliverable Verification Video Script

The script for the SCF verification video of Milestone 2 (Tranche #2).

**Target length: 5 minutes.** The scenes add up to about 5:00. If you run long, drop Scene 2.

Every number said on camera must be the number in the PDF
([`milestone-2-evidence.md`](./milestone-2-evidence.md)). Read the quoted lines as written; they
are short on purpose.

## Before recording

### Windows to have open (in scene order)

1. **PDF viewer** — `milestone-2-evidence.pdf`, at the table of section 1. Keep the header block
   of page 1 out of frame: its `Video:` line is filled in only after the recording.
2. **Image viewer** — `architecture.png`, full screen.
3. **Terminal A** — `export FAC=https://x402-facilitator.sorobanscan.com`, `jq` installed, a large
   font, a prompt without a user or host name. Run every command once beforehand.
4. **Claude Desktop** — the `stellar-x402` MCP server connected, a new chat, a funded testnet
   buyer. Do one full run beforehand: a first run asks for tool permissions.
5. **Browser tab 1** — stellar.expert (testnet), ready for the transaction Scene 4 makes.
6. **Browser tab 2** — GitHub: `packages/sdk/README.md`, at its quickstart.
7. **Browser tab 3** — the pull request x402-foundation/x402#3781, scrolled to the approving
   review of 2026-12-01.
8. **Browser tab 4** — GitHub: `docs/threat-model.md`.

Open the GitHub tabs in a private window, so no account is signed in.

### Secrets

Nothing below may appear in any frame:

- **The buyer's secret key.** It is in Claude Desktop's config file: never open that file or the
  app's developer settings on camera.
- OpenBao tokens, the server's address, SSH sessions, any `.env` file, RPC URLs.
- API keys of the portal, and the AWS account ID.
- Team members' names, Slack, Polish text. Check the browser's profile icon and bookmarks bar,
  Claude Desktop's account name and its list of other chats, and the terminal's prompt and title.
  GitHub logins on the pull request's page are public and may show.

### Values to have ready

| Value                       | Where from                                                               |
| --------------------------- | ------------------------------------------------------------------------ |
| The deployed commit         | `curl -s $FAC/health \| jq -r .commit` starts with the PDF's `56c3b77a`  |
| nDCG@10, 0.819 against 0.75 | Section 3.1 of the evidence document                                     |
| Scene 4's transaction hash  | Claude Desktop's answer, made on camera; it goes into the PDF afterwards |

### What not to show

Mainnet, `upto` in `/settle`, packages on npm or crates.io, an audit engagement or report: none is
in this milestone.

## Scene 1 — Intro (~0:25)

**Screen:** the PDF, section 1, the table of six line items.

> "This is Milestone 2 of the x402 Facilitator with Bazaar for Stellar, by Rumble Fish. The
> tranche has six line items. Five are done. The sixth, the security audit, is not complete, and
> I will say why. Everything runs on Stellar testnet."

## Scene 2 — Architecture (~0:20)

**Screen:** `architecture.png`.

> "The facilitator from Milestone 1 now also answers search, from its own Postgres. An agent
> reaches the catalog through our MCP server. Two of our own services sell routes through the
> facilitator."

## Scene 3 — Deliverable 1: search (~1:05)

**Screen:** Terminal A.

```bash
curl -s -G "$FAC/discovery/search" --data-urlencode "query=what does a lumen cost right now" \
  | jq -r '.resources[] | .resource, .description'
```

> "Deliverable one: search. I ask: what does a lumen cost right now. The listing says price, XLM
> and asset. None of these words is in my question. The price route is still the answer."

```bash
curl -s -G "$FAC/discovery/search" --data-urlencode "query=candle chart data" \
  | jq -r '.resources[] | .resource, .description'
```

> "Candle chart data finds the candles route."

**Screen:** the PDF, the table in section 3.1. Point at the first row.

> "We measured search as the plan says: fifty queries, twenty-five resources, graded before the
> ranking was scored on them. The score is zero point eight one nine. The threshold is zero point
> seven five."

> "Two things differ from the plan here. Search runs in Postgres, not ClickHouse. And a listing
> becomes curated by a proof in the seller's stellar dot toml, not by hand. No listing is curated
> yet."

## Scene 4 — Deliverable 2: an agent finds and pays a seller (~1:25)

**Screen:** Claude Desktop.

> "Deliverable two: the MCP server. This is Claude Desktop with our MCP server connected. The
> server runs on this machine, not on ours as the plan drew it, so the key stays with the user."

Type:
`Search the catalog for the price of a Stellar asset, then pay up to 0.001 USDC for the current XLM price.`

If the agent still asks before it pays, click "Yes, pay it".

While the agent works, say:

> "The server gives the agent four tools: list, search, inspect and pay. The pay tool is there
> only when the user has set a buyer key."

When the answer is there, open the paid call's result and check that it says `listingCheck: passed`.
If it says `none`, the agent paid without passing the listing: start a new chat and run the
prompt again. Then point at the search call, the paid call, the price and the transaction hash.

> "The agent searched the Bazaar, chose the Prices API listing and paid for the call. Before it
> signs, our MCP server checks the seller's price against the listing. It also has a spending
> limit per call and per day."

**Screen:** browser tab 1, paste the hash.

> "Here is that payment on testnet. Zero point zero zero one USDC, from the buyer to the seller.
> The facilitator paid the fee."

## Scene 5 — Deliverables 4 and 5: the SDK (~0:45)

**Screen:** Terminal A.

```bash
curl -s -D - -o /dev/null https://prices-api.sorobanscan.com/x402/v1/assets/native/price \
  | grep -i '^payment-required' | cut -d' ' -f2 | tr -d '\r' | base64 -d \
  | jq '.accepts[0] | {scheme, network, amount, asset, payTo}'
```

> "Deliverable five: the Rust seller crate. Without a payment, this route answers 402 with these
> payment requirements. The answer comes from our crate. It is a crate of its own, not a plugin
> for an existing one as planned. Two of our own services use it, on six routes."

**Screen:** browser tab 2, the SDK's quickstart.

> "Deliverable four: the TypeScript SDK. It pays a 402 within limits. It reports a missing
> trustline before signing. And it searches the Bazaar. The MCP server you just saw is built on
> it."

## Scene 6 — Deliverable 3: the `upto` specification (~0:20)

**Screen:** browser tab 3, the approving review.

> "Deliverable three: the `upto` specification. We submitted it to the x402 Foundation as this
> pull request. A reviewer from Stellar approved it on December the first. A code owner has not
> reviewed it yet. The merge is in our next tranche."

## Scene 7 — Deliverable 6: the audit, and wrap-up (~0:40)

**Screen:** browser tab 4, the threat model. Then the PDF at section 3.6.

> "Deliverable six: the security audit. It is not complete. An auditor can start from the threat
> model and the facilitator key decision. Some of the preparation is still to write. The audit
> itself has not started. We have not received the Audit Bank's application form yet. We ask SCF
> for it with this tranche."

**Screen:** the PDF at section 5.

> "Not in this milestone: mainnet, published packages, and `upto` in settle. The evidence
> document lists every difference from the plan, under each deliverable. Thank you."

## After recording

1. Watch the whole video once for any frame from the secrets list.
2. Add Scene 4's transaction hash to section 3.2 of the evidence document, in the bullet "Against
   the live service", next to the payment of 2026-11-30.
3. Upload the video as `Stellar-x402-milestone-2.mp4` to the `stellar-x402` Google Drive folder,
   the one Milestone 1 used. Set its link-sharing to "anyone with the link can view".
4. Paste the video's link into Field 2 of
   [`milestone-2-form-answers.md`](./milestone-2-form-answers.md) and into the evidence document's
   header.
5. Commit, merge and tag as [`README.md`](./README.md) says, then build the PDF again
   (`./build-pdf.sh`) and upload it to the same folder as `milestone-2-evidence.pdf`.
