/**
 * adapter.ts — Claude Code HarnessAdapter implementation over shared CoreLogIndex.
 */

import * as os from "node:os";
import * as path from "node:path";
import type { FilePathMeta, HarnessAdapter } from "./core/adapter.ts";
import { parseLine, renderCleanVerbatimLine, truncateContent } from "./parse.ts";

export interface ClaudeFilePathInfo extends FilePathMeta {}

export function defaultProjectsDir(): string {
  if (process.env.CLAUDE_LOG_MEMORY_PROJECTS_DIR) {
    return path.resolve(process.env.CLAUDE_LOG_MEMORY_PROJECTS_DIR);
  }
  const claudeDir = process.env.CLAUDE_CONFIG_DIR
    ? path.resolve(process.env.CLAUDE_CONFIG_DIR)
    : path.join(os.homedir(), ".claude");
  return path.join(claudeDir, "projects");
}

export function defaultDbPath(): string {
  if (process.env.CLAUDE_LOG_MEMORY_DB) {
    return path.resolve(process.env.CLAUDE_LOG_MEMORY_DB);
  }
  const claudeDir = process.env.CLAUDE_CONFIG_DIR
    ? path.resolve(process.env.CLAUDE_CONFIG_DIR)
    : path.join(os.homedir(), ".claude");
  return path.join(claudeDir, "log-memory-index.sqlite");
}

/**
 * Extract Claude Code layout metadata from a JSONL file path:
 *  - Main session:    <projectsDir>/<project-slug>/<session-id>.jsonl
 *  - Subagent log:    <projectsDir>/<project-slug>/<parent-session-id>/subagents/agent-<id>.jsonl
 *  - Legacy flat:     <projectsDir>/<session-id>.jsonl
 */
export function inspectClaudeFilePath(filePath: string, projectsRoot?: string): ClaudeFilePathInfo {
  const norm = filePath.replace(/\\/g, "/");
  const base = path.basename(filePath, ".jsonl");
  const parts = norm.split("/").filter(Boolean);

  const subIdx = parts.lastIndexOf("subagents");
  if (subIdx >= 2 && subIdx === parts.length - 2) {
    const parentSessionFromPath = parts[subIdx - 1] || null;
    const projectSlug = parts[subIdx - 2] || null;
    const agentMatch = /^agent-(.+)$/.exec(base);
    const agentIdFromPath = agentMatch ? agentMatch[1] : base;
    return {
      projectSlug,
      isSubagentPath: true,
      parentSessionFromPath,
      agentIdFromPath,
      baseSessionId: parentSessionFromPath ? `${parentSessionFromPath}::${base}` : base,
    };
  }

  let projectSlug: string | null = null;
  if (projectsRoot) {
    const rel = path.relative(projectsRoot, filePath).replace(/\\/g, "/");
    const relParts = rel.split("/").filter(Boolean);
    if (relParts.length >= 2) {
      projectSlug = relParts[0];
    }
  } else {
    const parent = path.basename(path.dirname(filePath));
    if (parent && parent !== "." && parent !== "projects") {
      projectSlug = parent;
    }
  }

  return {
    projectSlug,
    isSubagentPath: false,
    parentSessionFromPath: null,
    agentIdFromPath: null,
    baseSessionId: base,
  };
}

export const claudeAdapter: HarnessAdapter = {
  name: "claude",
  defaultSessionsDir: defaultProjectsDir,
  defaultDbPath,
  sessionFallbackEnvVar: "CLAUDE_LOG_MEMORY_SESSION_FALLBACK",
  reportEmptySessionFallback: false,
  maxDiscoveryDepth: 3,
  shouldDescendDir(dirName: string, depth: number): boolean {
    if (depth === 0 || depth === 1) return true;
    if (depth === 2 && dirName === "subagents") return true;
    return false;
  },
  inspectFilePath(filePath: string, sessionsRoot: string): FilePathMeta {
    return inspectClaudeFilePath(filePath, sessionsRoot);
  },
  parseLine(rawLine: string, ctx: { seq: number; prevEntryId: string | null }) {
    const parsed = parseLine(rawLine, {
      seq: ctx.seq,
      prevEntryId: ctx.prevEntryId,
      skipTruncate: true,
    });
    return {
      ok: parsed.ok,
      type: parsed.type,
      entryId: parsed.entryId,
      parentId: parsed.parentId,
      ts: parsed.ts,
      role: parsed.role,
      toolName: parsed.toolName,
      content: parsed.content,
      isTurn: parsed.isTurn,
      searchable: parsed.searchable,
      sessionMeta: parsed.sessionMeta
        ? {
            sessionId: parsed.sessionMeta.sessionId,
            cwd: parsed.sessionMeta.cwd,
            gitBranch: parsed.sessionMeta.gitBranch,
            version: parsed.sessionMeta.version,
            name: parsed.sessionMeta.name,
            isSidechain: parsed.sessionMeta.isSidechain,
            agentId: parsed.sessionMeta.agentId,
            agentName: parsed.sessionMeta.agentName,
            parentSession: parsed.sessionMeta.parentSession,
          }
        : undefined,
    };
  },
  truncateContent,
  renderVerbatimLine: renderCleanVerbatimLine,
};
