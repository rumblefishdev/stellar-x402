---
title: "The run in Claude Desktop, step by step"
type: generation
status: mature
spawned_from: notes/G-plan.md
spawns: []
tags: [mcp, claude-desktop, e2e]
links:
  - https://code.claude.com/docs/en/desktop-linux
history:
  - date: 2026-11-30
    status: developing
    who: akot
    note: "Prepared, not run: Claude Desktop is not installed on this machine yet"
  - date: 2026-11-30
    status: mature
    who: akot
    note: "Run: paid in 4375e25e…db71d; recorded in the task's README"
---

# The run in Claude Desktop, step by step

For akot, by hand, on this machine (Ubuntu 26.04, amd64, GNOME on Wayland). Nothing below was run
in Claude Desktop yet. What was checked on 2026-11-30 without it: the built CLI, driven over stdio
with the README's catalog and no key, lists three tools, `search_resources` for "current price of
a Stellar asset in USD" returns `…/x402/v1/assets/:/price` first, and `get_resource` on
`…/assets/native/price` returns the 402 (10000 to `GCH5WHIR…`).

**Run it before the testnet reset of 2026-12-16.** The reset removes the buyer below, both sellers'
`payTo` accounts and USDC's contract; after it, the run waits for the recovery
([runbook, After a testnet reset](../../../../../docs/runbook.md#after-a-testnet-reset)) and a
buyer funded again.

## 1. Install Claude Desktop

Anthropic ships an **official Linux build, in beta**, through its own apt repository (Ubuntu 22.04
or later, Debian 12 or later): <https://code.claude.com/docs/en/desktop-linux>. No community build
is needed. Read that page first, it may have changed; on 2026-11-30 it said:

```sh
sudo curl -fsSLo /usr/share/keyrings/claude-desktop-archive-keyring.asc \
  https://downloads.claude.ai/claude-desktop/key.asc
gpg --show-keys /usr/share/keyrings/claude-desktop-archive-keyring.asc
# The only fingerprint must be 31DDDE24DDFAB679F42D7BD2BAA929FF1A7ECACE
echo "deb [arch=amd64,arm64 signed-by=/usr/share/keyrings/claude-desktop-archive-keyring.asc] https://downloads.claude.ai/claude-desktop/apt/stable stable main" \
  | sudo tee /etc/apt/sources.list.d/claude-desktop.list
sudo apt update && sudo apt install claude-desktop
```

Start it and sign in. The page lists what the beta lacks (computer use, dictation); local MCP
servers are not on that list, and whether Settings → Developer works as on macOS is the first
thing this run finds out.

## 2. Build the CLI from the worktree

```sh
cd /home/fish/Projects/stellar-x402/.claude/worktrees/0042
export PATH=~/.nvm/versions/node/v22.22.0/bin:$PATH
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @stellar-x402/mcp-local... build
ls apps/mcp-local/dist/index.js
```

## 3. The config

Settings → Developer → Edit Config opens `claude_desktop_config.json`, on Linux at
`~/.config/Claude/claude_desktop_config.json` (seen 2026-11-30 with Claude Desktop 6.28899.6; the
app writes its own `preferences` into the same file, so add `mcpServers` beside them). It is the README's config with two changes for
this machine: `node` by its full path, since a desktop app does not see nvm's PATH, and the
worktree's binary.

```json
{
  "mcpServers": {
    "stellar-x402": {
      "command": "/home/fish/.nvm/versions/node/v22.22.0/bin/node",
      "args": [
        "/home/fish/Projects/stellar-x402/.claude/worktrees/0042/apps/mcp-local/dist/index.js"
      ],
      "env": {
        "STELLAR_X402_DISCOVERY_URL": "https://x402-facilitator.sorobanscan.com",
        "STELLAR_X402_SECRET_KEY": "<THE BUYER'S TESTNET SECRET KEY, S...>",
        "STELLAR_X402_MAX_PER_CALL": "10000",
        "STELLAR_X402_DAILY_BUDGET": "100000"
      }
    }
  }
}
```

- Put the real key only into that file, never into this note, a commit or a chat. It is a
  testnet-only key; `chmod 600` the file and take the key out after the run.
- The buyer: `GDARC6Q2SB2O6BQ4M3OXD75363YRU5QXDRRC53IHDMMDREL6TNO457VZ`, akot's e2e buyer. Its key
  is `E2E_BUYER_SECRET` in the main checkout's git-ignored `.env.e2e-testnet`
  (`E2E_BUYER_PUBLIC` is the address). It has the USDC trustline and held 19.931 testnet USDC on
  2026-11-30, so no faucet is needed. Check the balance first:
  `curl -s https://horizon-testnet.stellar.org/accounts/GDARC6Q2SB2O6BQ4M3OXD75363YRU5QXDRRC53IHDMMDREL6TNO457VZ`.
  PR #254's buyer `GAR7V5…` (19.985 USDC) would do too, but its key is with bstruzyk. Another
  buyer needs a USDC trustline and at least 0.001 testnet USDC
  (<https://faucet.circle.com>, Stellar Testnet).
- Quit Claude Desktop fully and start it again: the config is read at start. The server should
  show under Settings → Developer as running, with four tools (`call_paid_http` is there only
  with a key). Its stderr goes to Claude Desktop's MCP log (expected under
  `~/.config/Claude/logs/`); the first line names the catalog.

## 4. What to ask the agent

In a new chat, with the `stellar-x402` tools allowed:

> Use the stellar-x402 tools. Search the catalog for a service that gives the current price of a
> Stellar asset. Show me the listing you chose and its price, then buy the price of XLM (asset
> `native`) from it, passing the listing to the paid call. Tell me the response, the amount paid
> and the transaction hash.

Expected: `search_resources` → the listing `https://prices-api.sorobanscan.com/x402/v1/assets/:/price`
(10000 = 0.001 USDC, `payTo` `GCH5WHIR…5WEN`) → `call_paid_http` on
`https://prices-api.sorobanscan.com/x402/v1/assets/native/price`, method GET, with that item as
`listing` → a JSON price, `listingCheck: "passed"` and a transaction hash. Approve each tool call
when Claude Desktop asks.

If the agent calls without `listing`, the payment still goes through with `listingCheck: "none"`:
note it, and ask again for a run with the listing, since that is the path the README describes.

## 5. What to record

In the task's README, under the Claude Desktop criterion:

- the date, Claude Desktop's version (Help → About) and the model;
- the prompt, if it differed from the one above;
- the listing chosen (`resource`, amount, `payTo`) and the URL called;
- `listingCheck` and the **transaction hash**;
- the buyer's public address (never the secret);
- anything the Linux beta did differently from the README's "Claude Desktop" section, so the
  README can say it.

## 6. How it is verified afterwards

With the hash and the buyer's address, from any machine, no key needed:

```sh
H=https://horizon-testnet.stellar.org; TX=<hash>
curl -s $H/transactions/$TX | jq '{successful, ledger, created_at, source_account, fee_account}'
curl -s "$H/transactions/$TX/operations" \
  | jq '._embedded.records[] | {type, asset_balance_changes}'
curl -s "https://x402-facilitator.sorobanscan.com/discovery/resources?payTo=GCH5WHIRNCHA2J23YDM2O2SYDBCAHUJ6YKTLM74FEI7DV4IOJR4N5WEN" \
  | jq '.items[] | {resource, lastUpdated}'
```

It counts when: `successful` is true; the one operation is `invoke_host_function` whose
`asset_balance_changes` hold a `transfer` of `0.0010000` USDC
(`GBBD47IF…FLA5`) from the buyer to `GCH5WHIR…5WEN`; `fee_account` is our facilitator's fee
account, `GDV2PC2U…SBWP` (it fee-bumps a channel's transaction), which is what shows the payment
went through our facilitator; and the catalog still lists the route with the same `payTo` and
amount. Its `lastUpdated` moves only when the listing changed: the catalog doesn't rewrite an
unchanged copy. The hash, the ledger and the time go into the task's README.

The recipe was read against 0041's payment `d2b9af4f…bc4a` (ledger 6003792, 2026-11-30): it shows
exactly these fields.
