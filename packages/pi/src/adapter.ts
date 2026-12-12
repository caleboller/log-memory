/**
 * adapter.ts — Pi harness adapter implementing HarnessAdapter over Pi's v1/v2/v3
 * session JSONL format (~/.pi/agent/sessions/<project-slug>/*.jsonl).
 */

import * as os from "node:os";
import * as path from "node:path";
import type { CoreParsedLine, FilePathMeta, HarnessAdapter } from "./core/adapter.ts";
import { parseLine as parsePiLine, truncateContent as truncatePiContent } from "./parse.ts";

/** Derive a stable fallback session ID from `<timestamp>_<id>.jsonl`. */
export function deriveSessionIdFromFilename(filePath: string): string {
  const name = path.basename(filePath, ".jsonl");
  const idx = name.indexOf("_");
  if (idx >= 0 && idx + 1 < name.length) {
    return name.slice(idx + 1);
  }
  return `file:${path.basename(filePath)}`;
}

/** "--Users-x-work--" style slug from the sessions-dir parent name. */
export function projectSlug(filePath: string): string | null {
  const parent = path.basename(path.dirname(filePath));
  return parent && parent !== "." ? parent : null;
}

export const piAdapter: HarnessAdapter = {
  name: "pi",
  sessionFallbackEnvVar: "PI_LOG_MEMORY_SESSION_FALLBACK",
  reportEmptySessionFallback: true,
  maxDiscoveryDepth: 1,

  defaultSessionsDir(): string {
    return (
      process.env.PI_LOG_MEMORY_SESSIONS_DIR ??
      path.join(os.homedir(), ".pi", "agent", "sessions")
    );
  },

  defaultDbPath(): string {
    if (process.env.PI_LOG_MEMORY_DB) return process.env.PI_LOG_MEMORY_DB;
    if (process.env.PI_LOG_MEMORY_DB_PATH) return process.env.PI_LOG_MEMORY_DB_PATH;
    return path.join(os.homedir(), ".pi-log-memory", "index.sqlite");
  },

  inspectFilePath(filePath: string): FilePathMeta {
    return {
      projectSlug: projectSlug(filePath),
      isSubagentPath: false,
      parentSessionFromPath: null,
      agentIdFromPath: null,
      baseSessionId: deriveSessionIdFromFilename(filePath),
    };
  },

  parseLine(rawLine: string, ctx: { seq: number; prevEntryId: string | null }): CoreParsedLine {
    const parsed = parsePiLine(rawLine, {
      seq: ctx.seq,
      prevEntryId: ctx.prevEntryId,
      skipTruncate: true,
    });

    const sessionMeta: CoreParsedLine["sessionMeta"] = {};
    let hasMeta = false;
    if (parsed.ok && parsed.type === "session" && parsed.header) {
      if (parsed.header.id) sessionMeta.sessionId = parsed.header.id;
      if (parsed.header.cwd) sessionMeta.cwd = parsed.header.cwd;
      if (parsed.header.parentSession) sessionMeta.parentSession = parsed.header.parentSession;
      if (parsed.header.version !== null) sessionMeta.version = parsed.header.version;
      if (parsed.header.timestamp) sessionMeta.startedAt = parsed.header.timestamp;
      hasMeta = true;
    }
    if (parsed.sessionUpdate?.name !== undefined) {
      sessionMeta.name = parsed.sessionUpdate.name;
      hasMeta = true;
    }

    return {
      ok: parsed.ok,
      type: parsed.type,
      entryId: parsed.entryId,
      parentId: parsed.parentId,
      ts: parsed.ts,
      role: parsed.role,
      toolName: parsed.toolName,
      content: parsed.content,
      isTurn: parsed.ok && parsed.type !== "session",
      searchable: parsed.searchable,
      sessionMeta: hasMeta ? sessionMeta : undefined,
    };
  },

  truncateContent(text: string): string {
    return truncatePiContent(text);
  },
};
