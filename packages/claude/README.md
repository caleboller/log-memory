# claude-log-memory

**Give Claude Code persistent cross-session memory by searching its own raw session logs (`~/.claude/projects/`) instead of compressing them.**

A **zero-dependency** Claude Code plugin (`log-memory`) and MCP stdio server built on Node 22+'s built-in `node:sqlite` FTS5 engine. No background HTTP daemons, no Python/`uv`, no ChromaDB, no local embedding model downloads, and no write-time LLM summarization.

Built on [*The bitter lesson for agent memory*](https://hatchery.build/blog/the-bitter-lesson-for-agent-memory) and ported from [`pi-log-memory`](https://github.com/caleboller/pi-log-memory) with first-class support for Claude Code's `parentUuid` conversation DAG, nested `subagents/*.jsonl` transcripts, compaction boundaries, and secret-scrubbed SQLite FTS5 indexing.

## Benchmarked against the top Claude Code memory plugins

We ran **4 complementary benchmarks** (`LoCoMo`, `LongMemEval`, `CodeMemBench`, and `HardBench`) inside real headless Claude Code (`2.1.346`) across both **Claude Sonnet** and **Claude Haiku**, graded in randomized blinded batches by an independent cross-family frontier judge (`gemini-4-neon`):

### Frontier Model — Claude Sonnet (`n=100`, 99 valid\*)

| Memory System | LoCoMo (v24\*) | LongMemEval (n=30) | CodeMemBench (n=25) | HardBench (n=20) | **Combined (v99\*)** | Total API Cost |
|---|---:|---:|---:|---:|---:|---:|
| **`log-memory` (this repo)** | **100.0%** (96% raw) | **100.0%** | **100.0%** | **100.0%** | **100.0% (99/99)** | $3.13 |
| `episodic-memory` (`v1.6.0`, vectors) | 97.9% (94% raw) | 96.7% | 100.0% | 92.5% | 97.0% (96/99) | $5.77 (1.85×) |
| `deja-vu` (`v0.25.6`, Go) | 97.9% (94% raw) | 96.7% | 100.0% | 75.0% | 93.4% (92.5/99) | **$2.95** |
| Native `MEMORY.md` (capped static) | 75.0% (76% raw) | 20.0% | 14.0% | — | — | $0.98 |

### Fast / Subagent Model — Claude Haiku (`claude-haiku-5-5`, `n=75`, 74 valid\*)

| Memory System | LoCoMo (v24\*) | LongMemEval (n=30) | HardBench (n=20) | **Combined (v74\*)** | Total API Cost |
|---|---:|---:|---:|---:|---:|
| **`log-memory` (this repo)** | **89.6%** (86% raw) | **91.7%** | **100.0%** | **93.2% (69/74)** | $0.115 |
| `episodic-memory` (`v1.6.0`, vectors) | 81.3% (78% raw) | 83.3% | 85.0% | 83.1% (61.5/74) | $0.255 (2.2×) |
| `deja-vu` (`v0.25.6`, Go) | 68.8% (66% raw) | 78.3% | 52.5% | 68.2% (50.5/74) | **$0.110** |

### Operational & Security Comparison (including `claude-mem`)

| Metric | **`log-memory`** | `deja-vu` (`v0.25.6`) | `episodic-memory` (`v1.6.0`) | `claude-mem` (`v17.3.7`) |
|---|---|---|---|---|
| Runtime dependencies | **0** (Node 22+ `node:sqlite`) | **0** (Go binary) | 211 npm pkgs + ONNX/Transformers | Bun + 30 pkgs (26 tree-sitter C/C++ grammars) + ChromaDB |
| Background daemon / ports | **None** | None | None | Persistent HTTP daemon (`:37777`) + `chroma-mcp` |
| Searches existing past logs | **Instant** | **Instant** (50+ agents) | Yes (archive copy + embed) | **No** (hooks-only capture going forward) |
| Cold build (LoCoMo 272s / LME 253s) | **243 ms / 299 ms** | 340 ms / 1,114 ms | 22.6s / 52.8s (**93–176× slower**) | N/A |
| Canary API key leaked in DB on disk | **No** (`false`) | **No** (`false`) | **Yes** (`true`, plaintext!) | N/A |
| `parentUuid` active-branch DAG | **Yes** (100% on silent rewinds) | No (20–40% on silent rewinds) | Partial (70–80%) | No |
| Read-only SQL analytics (`sessions_query`) | **Yes** (5-layer hardened) | No | No | No |
| MCP tools exposed | **4** (`~1,206` schema tokens) | 1 (11 modes, `~1,119` tokens) | 2 (`~623` tokens) | **28** |

*\*`v24` / `v99` / `v74` exclude `locomo-q045`, a known LoCoMo annotation defect where the gold label comes from an event summary rather than the transcript (all three raw-log tools found the true transcript date and scored 0 on `q045`). Full methodology, category breakdowns, iteration log, and honest limitations: **[docs/BENCHMARKS.md](docs/BENCHMARKS.md)**.*

## What makes `log-memory` different

1. **Four crisp read-only tools:**
   - `sessions_search` — BM25 full-text search across all main sessions and subagents (`~/.claude/projects/<project>/<session>/subagents/*.jsonl`), with automatic literal punctuation fallback for symbols/paths/error codes, temporal sorting (`newest`/`oldest`), `cwd`/`git_branch`/date filters, `active_branch_only`, and starved multi-term session-level BM25 rollup.
   - `sessions_read` — Verbatim turn reads directly from source JSONL via stored byte offsets (`around_seq`, `from_seq`/`to_seq`, `active_branch_only`, `raw`), stripped of JSON transport/signature bloat by default, and listing linked child subagents.
   - `sessions_list` — Chronological session & subagent browser by `cwd`, `git_branch`, `name`, date range, or `parent_session`.
   - `sessions_query` — Strictly read-only SQLite `SELECT`/`WITH` over `sessions`, `turns`, `turns_fts`, and `schema_info`, hardened across five layers (read-only connection, `query_only=ON`, `trusted_schema=OFF`, engine `setAuthorizer`, strict SQL lexer blocking writes/PRAGMAs/ATTACH/`printf`/`format`/`zeroblob`/recursive CTEs, and hard row/byte caps).
2. **Claude Code native semantics:** Reconstructs the `parentUuid` DAG (`is_on_active_branch`, `branch_count`) so silent `Esc Esc` rewinds never masquerade as active decisions; discovers and links nested `subagents/agent-*.jsonl` transcripts with `agentName` and `parentSession`; preserves `isCompactSummary` and `compact_boundary` turns while skipping `progress` / `file-history-snapshot` noise.
3. **Security-first local indexing:** Scrubs 25+ secret patterns (including JSON-escaped `tool_use` inputs, PEM keys, JWTs, AWS/GitHub/Slack/API keys, URL credentials) before writing to SQLite while keeping verbatim byte-offset reads intact; rejects symlinks on DB and session paths (`O_NOFOLLOW` + realpath containment); enforces `0700`/`0600` permissions and WAL-safe concurrency.

## Install & Usage

Requires **Node.js >= 22.13.0** (`node:sqlite` built-in). Zero `npm install` needed.

### Install as a Claude Code plugin (recommended)

Install directly from GitHub via Claude Code's plugin marketplace:

```text
/plugin marketplace add caleboller/log-memory
/plugin install log-memory@log-memory
```

Or load a local clone directly:

```bash
claude --plugin-dir /path/to/log-memory/packages/claude
```

### Use as a standalone MCP server (via npm)

```bash
claude mcp add log-memory -- npx -y claude-log-memory
```

Or add directly to `.mcp.json` / `~/.claude.json`:

```json
{
  "mcpServers": {
    "log-memory": {
      "command": "npx",
      "args": ["-y", "claude-log-memory"]
    }
  }
}
```

### Operator CLI

```bash
node --no-warnings src/cli.ts sync        # Incremental byte-offset + inode sync
node --no-warnings src/cli.ts status      # Index counts & DB size
node --no-warnings src/cli.ts rebuild     # WAL-safe in-place rebuild from JSONL
node --no-warnings src/cli.ts search "PGPOOL_ERR_4419"
```

### Environment Overrides

- `CLAUDE_CONFIG_DIR` — Override `~/.claude` root
- `CLAUDE_LOG_MEMORY_PROJECTS_DIR` — Override `~/.claude/projects` directory
- `CLAUDE_LOG_MEMORY_DB` — Override SQLite index path (default: `~/.claude/log-memory-index.sqlite`)
- `CLAUDE_LOG_MEMORY_SESSION_FALLBACK=0` — Disable cross-turn session-level BM25 rollup

## Development

```bash
npm test
claude plugin validate .
```

## License

MIT — see [LICENSE](LICENSE).
