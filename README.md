# Agentmine

Agentmine is long-term memory for your AI coding agents. It turns local session
transcript archives into a searchable SQLite corpus, so you — or your agent —
can resume prior work, recall how you solved something before, and reconstruct
what a past session did.

It ingests session transcripts from tools such as Claude Code, Cursor, Codex, Gemini CLI, Qwen
Code, Kilo Code, Goose, Cline, GitHub Copilot CLI, Pi, Factory Droid, Mistral Vibe, and OpenCode,
normalizes them into a shared schema, extracts useful facts, and exposes the result through an
agent-friendly JSON CLI.

Use it to answer questions like:

- What was I working on — can I pick up where I left off?
- Have I solved a task like this before?
- What did that past session actually do — its decisions and outcome?
- When did I change this, and in which session?
- What files and commands do my agents touch most, and which errors or corrections repeat?
- Which skills, MCP tools, or agent workflows are actually used?
- Which sessions were user-facing roots, delegated workers, nested workers, or automatic reviews?

Agentmine is local-first. It reads local transcript stores and writes local
SQLite data under the user data directory by default. It does not call an LLM
in the default `sync -> normalize -> extract` path.

Full documentation: **[agentmine.io](https://agentmine.io)**.

## Status

Agentmine is under active development. The core local corpus workflow is working
and covered by tests. The README is intentionally concise; the full guide lives in
[`guide/`](guide/) and at [agentmine.io](https://agentmine.io).

## Requirements

- macOS or Linux; Windows users can run Agentmine in WSL
- `rsync` for transcript sync and `tar` for backup/history imports
- Node.js 24+ for the npm package, or no external runtime for a standalone executable
- pnpm and Bun 1.3.14 only when building both distributions from source
- SQLite through the selected runtime's built-in driver; no third-party native SQLite package

Optional:

- Ollama with `nomic-embed-text` for local semantic search

## Install

Global CLI (requires Node.js 24+):

```bash
npm i -g agentmine
```

Or download a standalone executable from
[GitHub Releases](https://github.com/baranovxyz/agentmine/releases). Choose one platform:
`linux-x64`, `darwin-x64`, or `darwin-arm64`. Each archive contains one executable named
`agentmine`; it does not require Node.js or a separate Bun installation.

With GitHub CLI installed, the following downloads the latest macOS arm64 asset and verifies its
immutable release attestation. Change `PLATFORM` for another target:

```bash
REPOSITORY=baranovxyz/agentmine
PLATFORM=darwin-arm64
TAG=$(gh release view --repo "$REPOSITORY" --json tagName --jq .tagName)
VERSION=${TAG#v}
ARCHIVE="agentmine-v${VERSION}-${PLATFORM}.tar.gz"
gh release download "$TAG" --repo "$REPOSITORY" --pattern "$ARCHIVE"
gh release verify "$TAG" --repo "$REPOSITORY"
gh release verify-asset "$TAG" "$ARCHIVE" --repo "$REPOSITORY"
tar -xzf "$ARCHIVE"
mkdir -p "$HOME/.local/bin"
install -m 0755 agentmine "$HOME/.local/bin/agentmine"
"$HOME/.local/bin/agentmine" version
```

The final command reports `bun-standalone`, the platform target, Bun version, and public source
commit in Agentmine's JSON envelope. The macOS executables are not claimed to be Apple-notarized or
platform-signed.

Upgrading an existing installation or corpus — including the one-time 0.8.x -> 0.9 storage-split
migration, and what a version upgrade means for already-derived fact tables — is covered in
[Upgrading](guide/guides/upgrading.md). See [CHANGELOG.md](CHANGELOG.md) for the full release
history, including which releases changed fact-derivation logic.

Or from source:

```bash
pnpm install
pnpm build
alias agentmine="node $PWD/dist/cli.js"

# Standalone executable for this Mac (choose the matching explicit target)
pnpm build:standalone -- \
  --target bun-darwin-arm64 \
  --outfile ./agentmine \
  --source-commit "$(git rev-parse HEAD)"
```

## Quick Start

Choose the source you have installed:

```bash
# Claude Code, Cursor, Codex, Gemini CLI, Qwen Code, Cline, Pi, Factory Droid,
# or Mistral Vibe (pick one)
agentmine ingest --source claude-code
agentmine ingest --source cursor
agentmine ingest --source codex
agentmine ingest --source gemini
agentmine ingest --source qwen
agentmine ingest --source cline
agentmine ingest --source pi
agentmine ingest --source droid
agentmine ingest --source vibe

# Current OpenCode SQLite store
agentmine normalize --source opencode-db
agentmine extract

# Current Kilo Code SQLite store
agentmine normalize --source kilo
agentmine extract

# Current Goose SQLite store
agentmine normalize --source goose
agentmine extract

agentmine stats
```

Run only one of the nine source-specific `ingest` examples. An unfiltered `agentmine ingest` imports
every mirrored source and directly reads available OpenCode, Kilo Code, and Goose databases during
`normalize`, but expects the default Claude Code transcript directory to exist. For one live-DB
source, use its `normalize --source ...` command plus `extract` as shown above.

For Cline, the source directory follows Cline's own override precedence:
`CLINE_SESSION_DATA_DIR`, then `CLINE_DATA_DIR/sessions`, then `CLINE_DIR/data/sessions`, then
`~/.cline/data/sessions`. Pi reads `~/.pi/agent/sessions`, Factory Droid reads
`~/.factory/sessions`, and Mistral Vibe reads `~/.vibe/logs/session`.

After the first import creates the corpus, run `agentmine backup` before forced rebuilds or other
destructive maintenance. The backup includes `sessions.db` and every existing payload archive.

Preview lossless compression of older Claude Code and Codex mirrors with `agentmine compress --dry-run`.
See [mirror compression](guide/guides/pipeline.md#compressing-older-mirrors) before applying.

See [Getting started](guide/getting-started.md) for incremental imports, the
project-path allowlist, and database-path overrides.

## Documentation

The docs are single-sourced from this repository's [`guide/`](guide/) directory
and published at [agentmine.io](https://agentmine.io):

- [Overview](guide/overview.md) — what Agentmine is and how it fits together.
- [Getting started](guide/getting-started.md) — install, first run, incremental
  imports, and the project-path allowlist.
- [The pipeline](guide/guides/pipeline.md) — how `sync → normalize → extract`
  works and why every step is safe to rerun.
- [Upgrading](guide/guides/upgrading.md) — how to upgrade each install method and when a corpus
  needs its fact tables rebuilt.
- [Similarity search](guide/guides/similarity-search.md) — `agentmine similar`
  and optional local embeddings.
- [Redaction & privacy](guide/guides/redaction.md) — searchable-text redaction and sensitive
  lossless records.
- [Extensions](guide/guides/extensions.md) — custom sources and redaction rules.
- [CLI command overview](guide/reference/cli.md) ·
  [Data paths](guide/reference/data-paths.md) ·
  [Agent CLI contract](guide/reference/agent-contract.md)
- [Architecture](https://github.com/baranovxyz/agentmine/blob/main/ARCHITECTURE.md) — internals
  and module contracts.
- [Changelog](CHANGELOG.md) — release notes, including releases that change fact-derivation logic.

## Development

```bash
pnpm typecheck
pnpm test
```

## License

MIT. See [LICENSE](LICENSE).
