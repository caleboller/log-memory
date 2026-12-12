/**
 * cli.ts — CLI entrypoint for claude-log-memory:
 *  - serve (default): run MCP stdio server
 *  - sync: incremental sync and print JSON stats
 *  - rebuild: drop and rebuild SQLite index in-place
 *  - status: print index stats
 *  - search <query>: quick CLI search
 */

import { LogIndex } from "./indexer.ts";
import { McpStdioServer } from "./mcp.ts";

function main(): void {
  const args = process.argv.slice(2);
  const cmd = args[0] ?? "serve";

  if (cmd === "serve" || cmd === "mcp") {
    const server = new McpStdioServer();
    server.start();
    return;
  }

  const index = new LogIndex();
  try {
    if (cmd === "sync") {
      const res = index.syncAll();
      const stats = index.getStats();
      process.stdout.write(`${JSON.stringify({ sync: res, stats }, null, 2)}\n`);
      return;
    }

    if (cmd === "rebuild") {
      const res = index.rebuild();
      const stats = index.getStats();
      process.stdout.write(`${JSON.stringify({ rebuild: res, stats }, null, 2)}\n`);
      return;
    }

    if (cmd === "status" || cmd === "stats") {
      const stats = index.getStats();
      process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
      return;
    }

    if (cmd === "search") {
      const q = args.slice(1).join(" ").trim();
      if (!q) {
        process.stderr.write("Usage: claude-log-memory search <query>\n");
        process.exit(1);
      }
      index.deltaSync();
      const res = index.searchDetailed({ query: q });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return;
    }

    if (cmd === "--help" || cmd === "-h" || cmd === "help") {
      process.stdout.write(
        [
          "claude-log-memory — zero-dependency SQLite FTS5 memory for Claude Code",
          "",
          "Usage:",
          "  claude-log-memory [serve]    Run MCP server over stdio (default)",
          "  claude-log-memory sync       Incremental sync of ~/.claude/projects",
          "  claude-log-memory rebuild    Drop & rebuild index from source JSONL",
          "  claude-log-memory status     Show index stats",
          "  claude-log-memory search <q> Full-text search from CLI",
          "",
          "Environment:",
          "  CLAUDE_CONFIG_DIR                 Override ~/.claude directory",
          "  CLAUDE_LOG_MEMORY_PROJECTS_DIR    Override projects JSONL root",
          "  CLAUDE_LOG_MEMORY_DB              Override SQLite index path",
          "",
        ].join("\n"),
      );
      return;
    }

    process.stderr.write(`Unknown command: ${cmd}\nRun --help for usage.\n`);
    process.exit(1);
  } finally {
    index.close();
  }
}

main();
