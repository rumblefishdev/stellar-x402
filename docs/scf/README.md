# SCF Submission — Documents & Build Pipeline

This directory holds the Stellar Community Fund **tranche verification** package for the x402
Facilitator with Bazaar for Stellar, and the toolchain that builds it. It follows the same
structure as `docs/scf/` in the Soroban Block Explorer and Stellar Prices API repositories.

## File inventory

`N` is the milestone: 1 (submitted 2026-11-10, tag `tranche-1-evidence`) or 2.

| File                                                    | Role                                                                                                              |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `milestone-N-evidence.md`                               | Full evidence companion to the submission video — **source of truth**.                                            |
| `milestone-N-evidence.pdf`                              | PDF render of the above, uploaded to Google Drive next to the video. **Build output, not committed.**             |
| `milestone-N-video-scenario.md`                         | Scene-by-scene recording script for the demo video (M1: 4–5 minutes; M2: 5 minutes).                              |
| `milestone-N-license-audit.md`                          | The dependency tree's license audit at the tranche boundary, with its commands.                                   |
| `milestone-N-form-answers.md`                           | Text for each field of SCF's Build Tranche Completion form.                                                       |
| `architecture.mmd`                                      | Mermaid source of the architecture diagram, as of Milestone 2.                                                    |
| `architecture.png`                                      | Rendered diagram, embedded in the PDF; committed, so render it again after changing the `.mmd`.                   |
| `build-pdf.sh`                                          | PDF render script (pandoc + typst).                                                                               |
| `screenshots/`                                          | Images Milestone 1's evidence embeds, named after the deliverable (`d2-…`, `ops-…`); Milestone 2's embeds none.   |
| `header.typ`, `full-width-tables.lua`, `repo-links.lua` | Typst and pandoc styling; `repo-links.lua` turns relative links into GitHub URLs at the `tranche-2-evidence` tag. |

To rebuild Milestone 1's PDF, check out the `tranche-1-evidence` tag and run `./build-pdf.sh 1`.
That gives the exact submitted version: this directory's filters, diagram and defaults have
changed since.

## Build the PDF

One-time tooling install:

```bash
# macOS
brew install pandoc typst poppler

# Linux (Debian/Ubuntu)
sudo apt install pandoc poppler-utils
cargo install --locked typst-cli
```

`pandoc` must be ≥ 3.1 for `--pdf-engine=typst`; the script checks it.

```bash
./build-pdf.sh
```

Output: `milestone-2-evidence.pdf`. The script lists every unresolved `<TODO:>` marker.

## Render the architecture diagram

```bash
npx -y @mermaid-js/mermaid-cli -i architecture.mmd -o architecture.png -s 3 -p puppeteer-config.json
```

## Submission workflow

For Milestone 2:

1. **Outputs.** Run every command in `milestone-2-evidence.md` again on the day and check its
   output still matches.
2. **Tell SCF** before submitting about D6 (the audit engagement has not started) and about the
   differences listed under each deliverable in section 3 of the evidence document.
3. **Render** the diagram, then `./build-pdf.sh`. This is the PDF the video shows; its `Video:`
   line still holds a `<TODO:>` marker, so the script keeps it out of frame.
4. **Record** the video from `milestone-2-video-scenario.md`, then follow its "After recording":
   Scene 4's transaction hash goes into section 3.2, the video goes to the `stellar-x402` Google
   Drive folder that holds Milestone 1's two files, as `Stellar-x402-milestone-2.mp4`, and its
   link into the evidence document's header and Field 2. No `<TODO:>` marker is left after this.
5. **Tag** the commit on `develop` that holds the finished package:
   `git tag tranche-2-evidence <commit> && git push origin tranche-2-evidence`. Every repository
   link in the PDF and in Field 3 points at it, so a later change can't alter what a reviewer
   sees.
6. **Build** the PDF again from the tagged commit and upload `milestone-2-evidence.pdf` to the same
   folder; link-sharing "anyone with the link can view".
7. **Form.** Open every link in Field 3 in a private window, then paste the four fields of
   `milestone-2-form-answers.md` into the form and submit.

## Ground rules for this package

- **Claim only what is demonstrated.** Tranche 2 is testnet. Mainnet, published packages, `upto`
  in `/settle` and an audit report are not in it; section 5 of the evidence document and Field 1
  say so.
- **The scope is the tranche as approved:** the line items of the Panel Review response's budget
  (§1) and what it commits to at every tranche boundary (§4, §5).
- **Scope changes get disclosed, not buried.** Every difference from the approved plan is named in
  the PDF. The video names the main ones and points to the PDF for the rest. SCF is told before
  the submission.
- **One run, one set of numbers.** The PDF, the video and Field 1 quote the same runs.
- **No secrets in any artifact:** no OpenBao tokens or IDs, server address, `.env` or RPC URLs, in
  the markdown, the PDF, the screenshots or any video frame.
- **No personal names, no Polish, no internal slang.** English only.
