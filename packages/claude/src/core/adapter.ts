// AUTO-GENERATED from packages/core/src/ — edit packages/core/src/ and run `npm run sync:core`.
/**
 * adapter.ts — HarnessAdapter contract separating harness-specific JSONL log
 * parsing & directory layouts (Pi, Claude Code, Codex, OpenCode, ...) from the
 * shared zero-dependency SQLite FTS5 + DAG + scrub + SQL indexing engine.
 */

export interface ParsedSessionMeta {
  sessionId?: string;
  cwd?: string;
  gitBranch?: string;
  version?: string | number | null;
  name?: string;
  isSidechain?: boolean;
  agentId?: string;
  agentName?: string;
  parentSession?: string;
  startedAt?: string;
}

export interface CoreParsedLine {
  ok: boolean;
  type: string;
  entryId: string | null;
  parentId: string | null;
  ts: string | null;
  role: string | null;
  toolName: string | null;
  /** Extracted searchable text (NOT yet scrubbed). */
  content: string;
  /** Whether to store a row in `turns` (false for session headers, custom-title, operational noise). */
  isTurn: boolean;
  /** Whether to index content_text into `turns_fts`. */
  searchable: boolean;
  /** Optional session-level metadata harvested from this line. */
  sessionMeta?: ParsedSessionMeta;
}

export interface FilePathMeta {
  projectSlug: string | null;
  isSubagentPath: boolean;
  parentSessionFromPath: string | null;
  agentIdFromPath: string | null;
  baseSessionId: string;
}

export interface VerbatimRenderedLine {
  type?: string;
  role?: string | null;
  ts?: string | null;
  text: string;
}

export interface HarnessAdapter {
  /** Short harness identifier (e.g. "pi", "claude"). */
  readonly name: string;
  /** Default source sessions root directory on disk. */
  defaultSessionsDir(): string;
  /** Default derived SQLite DB path. */
  defaultDbPath(): string;
  /** Optional env var name controlling sessionFallback default. */
  readonly sessionFallbackEnvVar?: string;
  /**
   * When true, searchDetailed reports `usedSessionFallback: true` and `fallback: "session-level"`
   * whenever session-level fallback runs even if 0 candidates match (Pi convention).
   * When false/omitted, `usedSessionFallback` is only true if >= 1 candidate matches (Claude convention).
   */
  readonly reportEmptySessionFallback?: boolean;
  /** Max recursion depth below sessionsDir (Pi: 1, Claude: 3). */
  readonly maxDiscoveryDepth: number;
  /** Optional filter controlling which subdirectories are descended at a given depth. */
  shouldDescendDir?(dirName: string, depth: number): boolean;
  /** Extract project slug, subagent flags, and fallback session ID from a file path. */
  inspectFilePath(filePath: string, sessionsRoot: string): FilePathMeta;
  /**
   * Parse one raw JSONL line into a CoreParsedLine.
   * Must NOT pre-truncate content so the core engine scrubs secrets BEFORE truncating.
   */
  parseLine(rawLine: string, ctx: { seq: number; prevEntryId: string | null }): CoreParsedLine;
  /** Truncate already-scrubbed content to per-turn char cap. */
  truncateContent(text: string): string;
  /** Optional clean verbatim renderer for sessions_read when raw=false. */
  renderVerbatimLine?(rawLine: string): VerbatimRenderedLine;
}
