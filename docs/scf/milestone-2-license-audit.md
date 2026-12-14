# Milestone 2 — Dependency License Audit

The re-audit of the full dependency tree's licenses that our Panel Review response commits to at each tranche
boundary (§5), for the Tranche #2 boundary. It covers the facilitator, the search model's server, the MCP server,
the SDK in TypeScript and Rust, the portal and the `upto` contracts, from the lockfiles of
`develop` at `2f1bba31` (2026-12-03).

**Result: no AGPL, GPL, LGPL-only, SSPL or unlicensed dependency.** The repository and every
workspace package, crate and contract are Apache-2.0.

## JavaScript and TypeScript (pnpm workspace)

```bash
pnpm install --frozen-lockfile
pnpm licenses list --json -r          # every dependency, development ones included
pnpm licenses list --json -r --prod   # what the services ship

# The counts per license in the table: pipe either command into
jq -r 'to_entries[] | "\(.value | length)\t\(.key)"' | sort -rn
```

| License        | Every dependency | Production only |
| -------------- | ---------------- | --------------- |
| MIT            | 291              | 142             |
| Apache-2.0     | 33               | 16              |
| ISC            | 14               | 10              |
| BSD-2-Clause   | 10               | 2               |
| BSD-3-Clause   | 8                | 5               |
| OFL-1.1        | 3                | 3               |
| MPL-2.0        | 2                | 0               |
| BlueOak-1.0.0  | 2                | 0               |
| Unlicense      | 1                | 1               |
| MIT OR CC0-1.0 | 1                | 1               |
| **Total**      | **365**          | **180**         |

Tranche #1 had 291 and 159. The growth is the search model's server, the SDK, the MCP server and
the portal.

- **OFL-1.1:** three `@fontsource-variable` fonts of the portal's page. The SIL Open Font License
  is permissive for fonts and has no effect on the code around them.
- **MPL-2.0:** `lightningcss` and its Linux binary, a development-only build tool. MPL-2.0 is
  file-level copyleft and nothing of it ships.
- **BlueOak-1.0.0:** `lru-cache` and `minimatch`, development only; a permissive license.
- **Unlicense:** `tweetnacl`, a public-domain dedication.
- **MIT OR CC0-1.0:** `type-fest`, used under MIT.

The four parts the Tranche #1 audit listed as added after it are counted here:
`onnxruntime-node` 1.31.1 (MIT) and `@huggingface/tokenizers` 0.2.0 (Apache-2.0) in the tree
above, and the two below.

## Rust (Cargo)

```bash
(cd contracts && cargo metadata --format-version 1)          # the upto contracts
(cd packages/sdk/rust && cargo metadata --format-version 1)  # the seller crate

# The counts per license in the table: pipe either command into the jq below. It leaves out the
# workspace's own crates (no source) and merges spellings: "MIT/Apache-2.0" and "Apache-2.0 OR
# MIT" count as one expression.
jq -r '[.packages[] | select(.source != null) | .license | gsub(" */ *"; " OR ")
        | if test("[()]| AND | WITH ") then . else (split(" OR ") | sort | join(" OR ")) end]
       | group_by(.) | map("\(length)\t\(.[0])") | .[]' | sort -rn
```

Every crate outside the two workspaces is under a permissive license or a choice that includes
one.

| License expression                                  | `contracts/` | `packages/sdk/rust` |
| --------------------------------------------------- | ------------ | ------------------- |
| MIT OR Apache-2.0 (and its spellings)               | 174          | 93                  |
| MIT                                                 | 19           | 24                  |
| Apache-2.0                                          | 18           | 3                   |
| Unicode-3.0                                         | 0            | 19                  |
| Unlicense OR MIT                                    | 7            | 2                   |
| Apache-2.0 WITH LLVM-exception OR Apache-2.0 OR MIT | 5            | 3                   |
| BSD-3-Clause                                        | 4            | 1                   |
| Zlib OR MIT OR Apache-2.0 (and its spellings)       | 3            | 2                   |
| BSD-2-Clause OR Apache-2.0 OR MIT                   | 2            | 2                   |
| MIT OR Apache-2.0 OR LGPL-2.1-or-later              | 2            | 1                   |
| MIT OR Apache-2.0 OR BSD-1-Clause                   | 2            | 0                   |
| Apache-2.0 WITH LLVM-exception                      | 2            | 0                   |
| ISC                                                 | 0            | 2                   |
| Apache-2.0 OR ISC OR MIT                            | 0            | 2                   |
| (MIT OR Apache-2.0) AND Unicode-3.0                 | 1            | 1                   |
| MIT AND BSD-3-Clause                                | 0            | 1                   |
| Apache-2.0 AND ISC                                  | 0            | 1                   |
| Apache-2.0 OR BSL-1.0                               | 0            | 1                   |
| CDLA-Permissive-2.0                                 | 0            | 1                   |
| **Total**                                           | **239**      | **159**             |

- **LGPL-2.1-or-later** appears only as one option of three in `r-efi`; it is used under MIT or
  Apache-2.0.
- **CDLA-Permissive-2.0:** `webpki-roots` 1.0.12, Mozilla's list of root certificates, which
  comes with `reqwest`'s rustls. It is a permissive license for data, with no copyleft term.
- **Unicode-3.0:** the ICU crates behind URL parsing; a permissive license.
- The workspaces' own crates (`upto-proxy`, `test-token`, `test-wallet`, `hostile-token`,
  `stellar-x402`) are Apache-2.0.

## The search model and the database extension

Neither comes from a lockfile. The model's repository and revision are pinned in
`packages/config/src/index.ts` (`SEARCH_MODEL_REPO`, `SEARCH_MODEL_REVISION`), and the image in
`compose.yaml` and `deploy/production/compose.yaml`:

```bash
curl -s https://huggingface.co/api/models/ibm-granite/granite-embedding-30m-english/revision/9b5b096411652ec1189c68fcfb90d0a82c5b45af \
  | jq -r '.cardData.license'                                   # the model's license
docker run --rm pgvector/pgvector:0.8.7-pg18-trixie \
  cat /usr/share/doc/pgvector/LICENSE                        # pgvector's license (PostgreSQL)
```

| Name                                        | Version             | License            | Where                                         |
| ------------------------------------------- | ------------------- | ------------------ | --------------------------------------------- |
| `ibm-granite/granite-embedding-30m-english` | revision `9b5b0964` | Apache-2.0         | the model's files, in the facilitator's image |
| pgvector                                    | 0.8.7               | PostgreSQL License | `pgvector/pgvector:0.8.7-pg18-trixie`         |

## The channel-account pool

As at Tranche #1: OpenZeppelin's `relayer-plugin-channels` (AGPL-3.0) is not a dependency. The
pool is our own Apache-2.0 reimplementation (`packages/signer-pool`), and no tree above contains
it.

## Services the deployment runs beside the code

Separate processes, not linked into our code and not needed to build or run the facilitator:
OpenBao (MPL-2.0), PostgreSQL (PostgreSQL License), `cloudflared` (Apache-2.0), pgBackRest (MIT),
Prometheus, node_exporter and Alertmanager (Apache-2.0), and the Amazon CloudWatch agent (MIT).

The team's dashboards are in Grafana, which is AGPL-3.0. It runs unmodified on the team's
monitoring machine, reads the metrics and is not part of anything this repository builds or
ships; a self-hosted facilitator works without it.
