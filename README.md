# log-memory

**Zero-dependency, local-only agent memory by searching raw session logs** — powered by a shared SQLite FTS5 + DAG + secret-scrubbing + 5-layer hardened read-only SQL engine.

Instead of asking a second LLM to summarize or extract memories into a lossy side-store, `log-memory` treats the coding agent's immutable JSONL session logs as the source of truth and exposes four read-only tools:

- `sessions_list` — browse sessions/subagents filtered by project, cwd, git branch, name, or date range
- `sessions_search` — BM25 full-text search (FTS5) with automatic punctuation fallback and cross-turn session-level BM25 rollup on thin/zero hits
- `sessions_read` — verbatim byte-offset window reads directly from the raw JSONL files (never summarized)
- `sessions_query` — strictly read-only SQLite `SELECT`/`WITH` over `sessions`, `turns`, `turns_fts`, and `schema_info`

## Monorepo Layout

```
log-memory/
├── packages/
│   ├── core/          # Single source of truth: HarnessAdapter + CoreLogIndex + FTS5 + scrub + 5-layer SQL + output bounding
│   ├── pi/            # pi-log-memory — Pi coding agent extension (npm package, 0 runtime deps)
│   └── claude/        # claude-log-memory — Claude Code plugin & MCP server (0 runtime deps)
├── scripts/
│   └── sync-core.mjs  # Deterministic 0-dep sync copying packages/core/src -> packages/{pi,claude}/src/core
└── .claude-plugin/
    └── marketplace.json
```

### Why `sync-core.mjs` instead of a runtime npm dependency?

Both Pi extensions and Claude Code plugins (`/plugin install log-memory`) are installed directly from source directories or git repositories **without running `npm install`**, and zero runtime dependencies (`"dependencies": {}`) is a core security property.

`packages/core/src/` is the single source of truth. `npm run sync:core` deterministically mirrors it into `packages/pi/src/core/` and `packages/claude/src/core/`, and `npm run check:sync` (run as part of `npm test`) guarantees zero drift between `core` and the harness packages.

## Packages

| Package | Harness | Install | Tests | Benchmarks |
| :--- | :--- | :--- | :---: | :--- |
| [`packages/pi`](./packages/pi) (`pi-log-memory`) | [Pi](https://github.com/badlogic/pi-mono) | `pi install npm:pi-log-memory` | 81 | [Pi Benchmarks](./packages/pi/README.md#benchmarks) |
| [`packages/claude`](./packages/claude) (`claude-log-memory`) | [Claude Code](https://docs.anthropic.com/en/docs/claude-code) | `/plugin marketplace add caleboller/log-memory` → `/plugin install log-memory@log-memory` | 54 | [Claude Benchmarks](./packages/claude/docs/BENCHMARKS.md) |
| [`packages/core`](./packages/core) (`@log-memory/core`) | Any JSONL harness via `HarnessAdapter` | Internal workspace package | 1 (+135 via Pi & Claude) | — |

## Development

Requires **Node.js >= 22.13.0** (uses built-in `node:sqlite` and native TypeScript type-stripping — no build step required).

```bash
# Sync shared core into packages/pi and packages/claude after editing packages/core/src/
npm run sync:core

# Verify zero drift + run all 136 tests across core, pi, and claude
npm test

# Validate Claude Code marketplace & plugin manifests
npm run validate:claude

# Preview publish tarballs (verifies core sync first)
npm run pack:pi
npm run pack:claude

# Publish packages to npm (guards sync + tests first)
npm run publish:pi
npm run publish:claude
```

## Adding a New Harness (e.g., Codex, OpenCode)

Implement the `HarnessAdapter` interface in [`packages/core/src/adapter.ts`](./packages/core/src/adapter.ts) (~80 lines: default paths, directory depth/filter, JSONL line parser, optional clean verbatim renderer) and instantiate `new CoreLogIndex(yourAdapter, opts)`. You automatically inherit:

- Incremental byte-offset & inode-aware sync (never modifies source logs)
- Full DAG `parentId` active/abandoned branch tracking (recomputed only on branch events)
- 25-pattern secret scrubbing before truncation (zero leaks in index/FTS while verbatim reads stay verbatim)
- FTS5 BM25 search + punctuation fallback + cross-turn additive-BM25 session rollup with per-term starvation defense
- 5-layer hardened read-only SQL (`query_only=ON`, `trusted_schema=OFF`, `allowExtension=false`, SQL lexer + AST/keyword validation)
- Symlink containment, WAL concurrency retry, corrupt DB auto-recovery, and 50 KB / 2,000-line output bounding

## License

MIT
