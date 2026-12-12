/**
 * parse.ts — parse one line of a Claude Code session JSONL file into an
 * indexable turn plus session metadata updates.
 *
 * Handles Claude Code's native JSONL schema:
 *  - type: "user" | "assistant" | "system" | "summary" | "custom-title"
 *  - skips noisy operational records from FTS ("progress", "file-history-snapshot",
 *    "queue-operation", "last-prompt")
 *  - DAG fields: uuid, parentUuid, isSidechain, forkedFrom
 *  - subagent fields: agentId, attributionAgent, sessionId
 *  - compaction markers: isCompactSummary, subtype === "compact_boundary"
 *  - content blocks: text, thinking (skipping encrypted redacted_thinking),
 *    tool_use, tool_result, image
 */

import { sliceUtf16HeadSafe } from "./fts.ts";

export const MAX_INDEXED_CONTENT_CHARS = 256 * 1024;
export const MAX_TOOL_RESULT_CHARS = 32 * 1024;
export const MAX_TOOL_INPUT_CHARS = 4 * 1024;

export interface SessionMetaExtract {
  sessionId?: string;
  cwd?: string;
  gitBranch?: string;
  version?: string;
  name?: string;
  isSidechain?: boolean;
  agentId?: string;
  agentName?: string;
  parentSession?: string;
  timestamp?: string;
}

export interface ParsedLine {
  ok: boolean;
  type: string;
  entryId: string | null;
  parentId: string | null;
  ts: string | null;
  role: string | null;
  toolName: string | null;
  /** Searchable text to index into FTS5 (not yet secret-scrubbed). */
  content: string;
  /** Whether this line should be stored as a turn row. */
  isTurn: boolean;
  /** Whether content_text should be inserted into turns_fts. */
  searchable: boolean;
  /** Metadata harvested from this line to enrich the sessions row. */
  sessionMeta?: SessionMetaExtract;
}

export interface ParseLineOptions {
  seq?: number;
  prevEntryId?: string | null;
  skipTruncate?: boolean;
}

export function truncateContent(text: string): string {
  if (text.length <= MAX_INDEXED_CONTENT_CHARS) return text;
  const omitted = text.length - MAX_INDEXED_CONTENT_CHARS;
  return `${sliceUtf16HeadSafe(text, MAX_INDEXED_CONTENT_CHARS)}\n[...truncated ${omitted} chars]`;
}

function asString(v: unknown): string | null {
  return typeof v === "string" && v.length > 0 ? v : null;
}

function compactToolInput(input: unknown): string {
  if (input === undefined || input === null) return "";
  try {
    const raw = typeof input === "string" ? input : JSON.stringify(input);
    if (raw.length <= MAX_TOOL_INPUT_CHARS) return raw;
    return `${sliceUtf16HeadSafe(raw, MAX_TOOL_INPUT_CHARS)}…`;
  } catch {
    return "";
  }
}

function flattenToolResultContent(content: unknown): string {
  if (typeof content === "string") {
    return content.length > MAX_TOOL_RESULT_CHARS
      ? `${sliceUtf16HeadSafe(content, MAX_TOOL_RESULT_CHARS)}\n[...truncated]`
      : content;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") {
        parts.push(b.text);
      } else if (b.type === "image") {
        parts.push("[image]");
      }
    }
    const joined = parts.join("\n");
    return joined.length > MAX_TOOL_RESULT_CHARS
      ? `${sliceUtf16HeadSafe(joined, MAX_TOOL_RESULT_CHARS)}\n[...truncated]`
      : joined;
  }
  return "";
}

/**
 * Flatten Claude Code message.content (string or Anthropic content blocks)
 * into clean searchable text. Also detects whether a user entry consists purely
 * of tool_result blocks so role/toolName can be classified accurately.
 */
export function flattenMessageContent(content: unknown): {
  text: string;
  hasTextOrThinking: boolean;
  hasToolUse: boolean;
  hasToolResult: boolean;
  firstToolName: string | null;
} {
  if (typeof content === "string") {
    const trimmed = content.trim();
    return {
      text: content,
      hasTextOrThinking: trimmed.length > 0,
      hasToolUse: false,
      hasToolResult: false,
      firstToolName: null,
    };
  }
  if (!Array.isArray(content)) {
    return {
      text: "",
      hasTextOrThinking: false,
      hasToolUse: false,
      hasToolResult: false,
      firstToolName: null,
    };
  }

  const parts: string[] = [];
  let hasTextOrThinking = false;
  let hasToolUse = false;
  let hasToolResult = false;
  let firstToolName: string | null = null;

  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const b = item as Record<string, unknown>;
    const btype = b.type;

    if (btype === "text" && typeof b.text === "string") {
      if (b.text.trim().length > 0) {
        parts.push(b.text);
        hasTextOrThinking = true;
      }
    } else if (btype === "thinking" && typeof b.thinking === "string") {
      if (b.thinking.trim().length > 0) {
        parts.push(`[thinking] ${b.thinking}`);
        hasTextOrThinking = true;
      }
    } else if (btype === "redacted_thinking") {
      // Encrypted payload — skip from search text
    } else if (btype === "tool_use") {
      const name = asString(b.name) ?? "tool";
      if (!firstToolName) firstToolName = name;
      const digest = compactToolInput(b.input);
      parts.push(digest ? `[tool-call ${name} ${digest}]` : `[tool-call ${name}]`);
      hasToolUse = true;
    } else if (btype === "tool_result") {
      const toolName = asString(b.tool_name) ?? asString(b.name);
      if (toolName && !firstToolName) firstToolName = toolName;
      const body = flattenToolResultContent(b.content);
      const isErr = b.is_error === true ? " error" : "";
      const tag = toolName ? `[tool-result ${toolName}${isErr}]` : `[tool-result${isErr}]`;
      if (body.trim().length > 0) {
        parts.push(`${tag} ${body}`);
      } else {
        parts.push(tag);
      }
      hasToolResult = true;
    } else if (btype === "image") {
      parts.push("[image]");
    }
  }

  return {
    text: parts.join("\n"),
    hasTextOrThinking,
    hasToolUse,
    hasToolResult,
    firstToolName,
  };
}

/**
 * Render a raw JSONL line cleanly for `sessions_read` (verbatim text/tool content
 * from disk, stripped only of noisy transport metadata & base64 thinking signatures).
 */
export function renderCleanVerbatimLine(rawLine: string): {
  type: string;
  role: string | null;
  ts: string | null;
  text: string;
} {
  try {
    const obj = JSON.parse(rawLine) as Record<string, unknown>;
    const type = asString(obj.type) ?? "unknown";
    const ts = asString(obj.timestamp) ?? asString(obj.ts);
    if (type === "user" || type === "assistant") {
      const msg = (obj.message && typeof obj.message === "object"
        ? (obj.message as Record<string, unknown>)
        : obj) as Record<string, unknown>;
      const role = asString(msg.role) ?? type;
      const flat = flattenMessageContent(msg.content);
      const prefix = obj.isCompactSummary === true ? "[compaction-summary]\n" : "";
      return {
        type: obj.isCompactSummary === true ? "compaction" : type,
        role: flat.hasToolResult && !flat.hasTextOrThinking ? "toolResult" : role,
        ts,
        text: `${prefix}${flat.text}`,
      };
    }
    if (type === "summary") {
      return {
        type: "summary",
        role: "summary",
        ts,
        text: asString(obj.summary) ?? rawLine.trim(),
      };
    }
    if (type === "system") {
      const sub = asString(obj.subtype);
      const body = asString(obj.content) ?? asString(obj.summary) ?? (sub ? `[system:${sub}]` : "");
      return { type: sub ? `system:${sub}` : "system", role: "system", ts, text: body };
    }
    return { type, role: null, ts, text: rawLine.trim() };
  } catch {
    return { type: "malformed", role: null, ts: null, text: rawLine.trim() };
  }
}

const SKIP_INDEX_TYPES = new Set([
  "progress",
  "file-history-snapshot",
  "queue-operation",
  "last-prompt",
  "pr-link",
  "agent-name",
]);

export function parseLine(rawLine: string, opts?: ParseLineOptions): ParsedLine {
  const trimmed = rawLine.trim();
  if (!trimmed) {
    return {
      ok: false,
      type: "empty",
      entryId: null,
      parentId: null,
      ts: null,
      role: null,
      toolName: null,
      content: "",
      isTurn: false,
      searchable: false,
    };
  }

  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        type: "invalid",
        entryId: null,
        parentId: null,
        ts: null,
        role: null,
        toolName: null,
        content: "",
        isTurn: false,
        searchable: false,
      };
    }
    obj = parsed as Record<string, unknown>;
  } catch {
    return {
      ok: false,
      type: "malformed",
      entryId: null,
      parentId: null,
      ts: null,
      role: null,
      toolName: null,
      content: "",
      isTurn: false,
      searchable: false,
    };
  }

  const type = asString(obj.type) ?? "unknown";
  const ts = asString(obj.timestamp) ?? asString(obj.ts);
  const seq = opts?.seq;

  // Harvest session-level metadata present on Claude Code lines.
  const meta: SessionMetaExtract = {};
  const sessionId = asString(obj.sessionId);
  if (sessionId) meta.sessionId = sessionId;
  const cwd = asString(obj.cwd);
  if (cwd) meta.cwd = cwd;
  const gitBranch = asString(obj.gitBranch);
  if (gitBranch) meta.gitBranch = gitBranch;
  const version = asString(obj.version);
  if (version) meta.version = version;
  const slug = asString(obj.slug);
  if (slug) meta.name = slug;
  const customTitle = asString(obj.customTitle) ?? asString(obj.title);
  if (customTitle && (type === "custom-title" || type === "summary")) {
    meta.name = customTitle;
  }
  if (obj.isSidechain === true) meta.isSidechain = true;
  const agentId = asString(obj.agentId);
  if (agentId) meta.agentId = agentId;
  const agentName = asString(obj.attributionAgent) ?? asString(obj.agentName);
  if (agentName) meta.agentName = agentName;
  if (obj.forkedFrom && typeof obj.forkedFrom === "object") {
    const ff = obj.forkedFrom as Record<string, unknown>;
    const forkedSid = asString(ff.sessionId);
    if (forkedSid) meta.parentSession = forkedSid;
  }
  const parentSessionField = asString(obj.parentSessionId) ?? asString(obj.parentSession);
  if (parentSessionField && !meta.parentSession) {
    meta.parentSession = parentSessionField;
  }
  if (ts) meta.timestamp = ts;

  const hasMeta = Object.keys(meta).length > 0;

  // Title-only / operational records that update metadata without creating turns
  if (type === "custom-title") {
    return {
      ok: true,
      type,
      entryId: null,
      parentId: null,
      ts,
      role: null,
      toolName: null,
      content: "",
      isTurn: false,
      searchable: false,
      sessionMeta: hasMeta ? meta : undefined,
    };
  }

  if (SKIP_INDEX_TYPES.has(type)) {
    return {
      ok: true,
      type,
      entryId: null,
      parentId: null,
      ts,
      role: null,
      toolName: null,
      content: "",
      isTurn: false,
      searchable: false,
      sessionMeta: hasMeta ? meta : undefined,
    };
  }

  const rawUuid = asString(obj.uuid) ?? asString(obj.id);
  const entryId = rawUuid ?? (seq !== undefined ? `line-${seq}` : null);
  const hasExplicitParent = Object.prototype.hasOwnProperty.call(obj, "parentUuid") ||
    Object.prototype.hasOwnProperty.call(obj, "parentId");
  const parentId = hasExplicitParent
    ? (asString(obj.parentUuid) ?? asString(obj.parentId))
    : (opts?.prevEntryId ?? null);

  // Summary record (Claude Code writes top-level { type: "summary", summary: "..." })
  if (type === "summary") {
    const summaryText = asString(obj.summary) ?? "";
    const content = summaryText ? `[session-summary] ${summaryText}` : "";
    const finalContent = opts?.skipTruncate ? content : truncateContent(content);
    return {
      ok: true,
      type: "summary",
      entryId,
      parentId,
      ts,
      role: "summary",
      toolName: null,
      content: finalContent,
      isTurn: content.length > 0,
      searchable: content.length > 0,
      sessionMeta: hasMeta ? meta : undefined,
    };
  }

  // System entries (compact_boundary, local_command, etc.)
  if (type === "system") {
    const subtype = asString(obj.subtype);
    const body = asString(obj.content) ?? asString(obj.summary) ?? "";
    const isCompact = subtype === "compact_boundary";
    const text = isCompact && body
      ? `[compaction-boundary] ${body}`
      : isCompact
        ? "[compaction-boundary]"
        : "";
    return {
      ok: true,
      type: subtype ? `system:${subtype}` : "system",
      entryId,
      parentId,
      ts,
      role: "system",
      toolName: null,
      content: opts?.skipTruncate ? text : truncateContent(text),
      isTurn: true,
      searchable: isCompact && body.length > 0,
      sessionMeta: hasMeta ? meta : undefined,
    };
  }

  // User & Assistant conversation messages
  if (type === "user" || type === "assistant") {
    const msg = (obj.message && typeof obj.message === "object"
      ? (obj.message as Record<string, unknown>)
      : obj) as Record<string, unknown>;
    const rawRole = asString(msg.role) ?? type;
    const flat = flattenMessageContent(msg.content);

    const isCompactSummary = obj.isCompactSummary === true;
    const isPureToolResult = rawRole === "user" && flat.hasToolResult && !flat.hasTextOrThinking;
    const role = isPureToolResult ? "toolResult" : rawRole;
    const effectiveType = isCompactSummary ? "compaction" : type;

    let text = flat.text;
    if (isCompactSummary && text.trim().length > 0) {
      text = `[compaction-summary] ${text}`;
    }

    // Attach toolUseResult stdout/stderr fallback if message.content was empty
    if (!text.trim() && obj.toolUseResult && typeof obj.toolUseResult === "object") {
      const tr = obj.toolUseResult as Record<string, unknown>;
      const out = [asString(tr.stdout), asString(tr.stderr), asString(tr.content)]
        .filter(Boolean)
        .join("\n");
      if (out) {
        text = `[tool-result] ${out}`;
      }
    }

    const finalContent = opts?.skipTruncate ? text : truncateContent(text);
    const searchable = finalContent.trim().length > 0 && finalContent.trim() !== "[image]";

    return {
      ok: true,
      type: effectiveType,
      entryId,
      parentId,
      ts,
      role,
      toolName: flat.firstToolName,
      content: finalContent,
      isTurn: true,
      searchable,
      sessionMeta: hasMeta ? meta : undefined,
    };
  }

  // Unknown non-empty entry: store as thin non-searchable row to preserve DAG parentUuid links if present
  return {
    ok: true,
    type,
    entryId,
    parentId,
    ts,
    role: null,
    toolName: null,
    content: "",
    isTurn: Boolean(rawUuid),
    searchable: false,
    sessionMeta: hasMeta ? meta : undefined,
  };
}
