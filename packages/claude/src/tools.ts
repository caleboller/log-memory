/**
 * tools.ts — MCP tool schemas, read-only annotations, and execution wrapper
 * backed by shared core/tools-core.ts formatting & 50 KB / 2,000-line bounding.
 */

import type { LogIndex } from "./indexer.ts";
import {
  MAX_TOOL_OUTPUT_BYTES,
  MAX_TOOL_OUTPUT_LINES,
  boundTextOutput,
  formatBoundedJson,
  formatReadText,
  formatSearchText,
  formatSessionsText,
} from "./core/tools-core.ts";

export { MAX_TOOL_OUTPUT_BYTES, MAX_TOOL_OUTPUT_LINES, boundTextOutput, formatBoundedJson };

export interface McpToolDefinition {
  name: string;
  description: string;
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    idempotentHint: true;
    openWorldHint: false;
  };
  inputSchema: Record<string, unknown>;
}

export const TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: "sessions_list",
    description:
      "List indexed Claude Code sessions (and subagents) ordered by latest update. Filter by cwd, git_branch, name, since/until ISO dates, or parent_session.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Substring filter on cwd." },
        project: { type: "string", description: "Substring filter on project slug." },
        git_branch: { type: "string", description: "Substring filter on git branch." },
        name: { type: "string", description: "Substring filter on session title/slug." },
        since: { type: "string", description: "Min ISO timestamp." },
        until: { type: "string", description: "Max ISO timestamp." },
        include_subagents: { type: "boolean", description: "Include subagents (default true)." },
        parent_session: { type: "string", description: "Filter to subagents/forks of parent ID." },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Max rows (default 30)." },
        format: { type: "string", enum: ["text", "json"], description: "Output format (default text)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "sessions_search",
    description:
      "BM25 full-text search across past Claude Code sessions and subagents, including turns of the current conversation from before a compaction summary (FTS5, automatic punctuation fallback, and cross-turn session rollup on sparse hits). Use it to recover details a summary or memory note dropped. Use sort='newest' for superseded decisions and active_branch_only=true to exclude rewound branches.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords, exact symbol/error, \"phrase\", or FTS5 query." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max hits (default 8)." },
        session_id: { type: "string", description: "Scope to one session (and its subagents)." },
        cwd: { type: "string", description: "Substring filter on cwd." },
        git_branch: { type: "string", description: "Substring filter on git branch." },
        since: { type: "string", description: "Min ISO timestamp." },
        until: { type: "string", description: "Max ISO timestamp." },
        sort: { type: "string", enum: ["relevance", "newest", "oldest"], description: "Order (default relevance)." },
        active_branch_only: { type: "boolean", description: "Exclude abandoned parentUuid branches." },
        include_subagents: { type: "boolean", description: "Include subagents (default true)." },
        session_fallback: { type: "boolean", description: "Session-level rollup on sparse hits (default true)." },
        format: { type: "string", enum: ["text", "json"], description: "Output format (default text)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "sessions_read",
    description:
      "Read verbatim turns directly from a session JSONL file via byte offsets (never summarized). Supports from_seq/to_seq or around_seq, active_branch_only, and lists child subagents.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string", description: "Session or subagent ID." },
        around_seq: { type: "integer", minimum: 0, description: "Center window around this turn seq." },
        from_seq: { type: "integer", minimum: 0, description: "Starting 0-based seq (default 0)." },
        to_seq: { type: "integer", minimum: 0, description: "Inclusive ending seq." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Max turns (default 20)." },
        active_branch_only: { type: "boolean", description: "Only turns on active parentUuid branch." },
        raw: { type: "boolean", description: "Literal raw JSONL lines (default false)." },
        format: { type: "string", enum: ["text", "json"], description: "Output format (default text)." },
      },
      required: ["session_id"],
      additionalProperties: false,
    },
  },
  {
    name: "sessions_query",
    description:
      "Run strictly read-only SQLite SELECT/WITH over sessions(id, cwd, project, git_branch, name, started_at, updated_at, is_subagent, parent_session, turns), turns(session_id, seq, ts, type, role, tool_name, is_on_active_branch, content_text), turns_fts, schema_info. Use for counts, groupings, timelines, and cross-session analytics.",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        sql: { type: "string", description: "Read-only SELECT or WITH statement." },
        max_rows: { type: "integer", minimum: 1, maximum: 500, description: "Max rows (default 100, cap 500)." },
      },
      required: ["sql"],
      additionalProperties: false,
    },
  },
];

function optString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}
function optBool(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}
function optNum(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

export function executeTool(
  index: LogIndex,
  name: string,
  args: Record<string, unknown>,
): { text: string; isError?: boolean } {
  const wantJson = optString(args.format) === "json";
  try {
    if (name === "sessions_list") {
      const sessions = index.listSessions({
        cwd: optString(args.cwd),
        project: optString(args.project),
        gitBranch: optString(args.git_branch),
        nameContains: optString(args.name),
        since: optString(args.since),
        until: optString(args.until),
        includeSubagents: optBool(args.include_subagents),
        parentSession: optString(args.parent_session),
        limit: optNum(args.limit) ?? 30,
      });
      return {
        text: wantJson
          ? formatBoundedJson({ count: sessions.length, sessions })
          : formatSessionsText(sessions),
      };
    }

    if (name === "sessions_search") {
      const query = optString(args.query);
      if (!query) {
        return { text: JSON.stringify({ error: "Missing required parameter: query" }), isError: true };
      }
      const sortRaw = optString(args.sort);
      const sort =
        sortRaw === "newest" || sortRaw === "oldest" || sortRaw === "relevance"
          ? sortRaw
          : undefined;
      const result = index.searchDetailed({
        query,
        limit: optNum(args.limit) ?? 8,
        sessionId: optString(args.session_id),
        cwd: optString(args.cwd),
        gitBranch: optString(args.git_branch),
        since: optString(args.since),
        until: optString(args.until),
        sort,
        activeBranchOnly: optBool(args.active_branch_only),
        includeSubagents: optBool(args.include_subagents),
        sessionFallback: optBool(args.session_fallback),
      });
      return {
        text: wantJson
          ? formatBoundedJson(result as unknown as Record<string, unknown>)
          : formatSearchText(result),
      };
    }

    if (name === "sessions_read") {
      const sessionId = optString(args.session_id);
      if (!sessionId) {
        return {
          text: JSON.stringify({ error: "Missing required parameter: session_id" }),
          isError: true,
        };
      }
      const limit = optNum(args.limit) ?? 20;
      const aroundSeq = optNum(args.around_seq);
      let fromSeq = optNum(args.from_seq);
      const toSeq = optNum(args.to_seq);
      if (aroundSeq !== undefined && fromSeq === undefined) {
        fromSeq = Math.max(0, Math.floor(aroundSeq - Math.floor(limit / 2)));
      }
      const result = index.readWindow({
        sessionId,
        fromSeq,
        toSeq,
        limit,
        activeBranchOnly: optBool(args.active_branch_only),
        raw: optBool(args.raw),
      });
      return {
        text: wantJson
          ? formatBoundedJson(result as unknown as Record<string, unknown>)
          : formatReadText(result),
      };
    }

    if (name === "sessions_query") {
      const sql = optString(args.sql);
      if (!sql) {
        return { text: JSON.stringify({ error: "Missing required parameter: sql" }), isError: true };
      }
      const result = index.query(sql, { maxRows: optNum(args.max_rows) });
      return { text: formatBoundedJson(result as unknown as Record<string, unknown>) };
    }

    return { text: JSON.stringify({ error: `Unknown tool: ${name}` }), isError: true };
  } catch (e) {
    return {
      text: JSON.stringify({ error: e instanceof Error ? e.message : String(e) }),
      isError: true,
    };
  }
}
