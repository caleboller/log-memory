// AUTO-GENERATED from packages/core/src/ — edit packages/core/src/ and run `npm run sync:core`.
/**
 * schema.ts — unified SQLite DDL for the derived session log index.
 *
 * Source JSONL files are the source of truth; this database is a rebuildable
 * derived projection. Deleting the DB loses nothing.
 */

export const SCHEMA_VERSION = "5";

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS files (
  path          TEXT PRIMARY KEY,
  size          INTEGER NOT NULL,
  parsed_bytes  INTEGER NOT NULL,
  parsed_lines  INTEGER NOT NULL,
  mtime_ms      INTEGER NOT NULL,
  ino           INTEGER,
  last_sync_ms  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id              TEXT PRIMARY KEY,
  file_path       TEXT NOT NULL,
  cwd             TEXT,
  project         TEXT,
  git_branch      TEXT,
  name            TEXT,
  version,
  is_subagent     INTEGER NOT NULL DEFAULT 0,
  agent_id        TEXT,
  agent_name      TEXT,
  parent_session  TEXT,
  started_at      TEXT,
  updated_at      TEXT,
  turns           INTEGER NOT NULL DEFAULT 0,
  user_msgs       INTEGER NOT NULL DEFAULT 0,
  assistant_msgs  INTEGER NOT NULL DEFAULT 0,
  tool_results    INTEGER NOT NULL DEFAULT 0,
  branch_count    INTEGER NOT NULL DEFAULT 1,
  active_leaf_id  TEXT
);
CREATE INDEX IF NOT EXISTS idx_sessions_file ON sessions(file_path);
CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at);
CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session);
CREATE INDEX IF NOT EXISTS idx_sessions_cwd ON sessions(cwd);

CREATE TABLE IF NOT EXISTS turns (
  rowid                INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id           TEXT NOT NULL REFERENCES sessions(id),
  entry_id             TEXT,
  parent_id            TEXT,
  seq                  INTEGER NOT NULL,
  byte_offset          INTEGER NOT NULL,
  byte_len             INTEGER NOT NULL,
  ts                   TEXT,
  type                 TEXT NOT NULL,
  role                 TEXT,
  tool_name            TEXT,
  is_on_active_branch  INTEGER NOT NULL DEFAULT 1,
  chars                INTEGER NOT NULL,
  content_text         TEXT NOT NULL,
  UNIQUE(session_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_turns_session ON turns(session_id, seq);
CREATE INDEX IF NOT EXISTS idx_turns_session_entry ON turns(session_id, entry_id);
CREATE INDEX IF NOT EXISTS idx_turns_type ON turns(type);
CREATE INDEX IF NOT EXISTS idx_turns_ts ON turns(ts);

CREATE VIRTUAL TABLE IF NOT EXISTS turns_fts USING fts5(
  content_text,
  content='turns',
  content_rowid='rowid',
  tokenize='porter unicode61'
);

CREATE TABLE IF NOT EXISTS index_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS schema_info (
  table_name TEXT NOT NULL,
  column_name TEXT NOT NULL,
  column_type TEXT NOT NULL
);
`;

export function resetSchema(db: { exec(sql: string): unknown }): void {
  db.exec(`
    DROP TABLE IF EXISTS turns_fts;
    DROP TABLE IF EXISTS turns;
    DROP TABLE IF EXISTS sessions;
    DROP TABLE IF EXISTS files;
    DROP TABLE IF EXISTS index_meta;
    DROP TABLE IF EXISTS schema_info;
  `);
}

export function populateSchemaInfo(db: {
  exec(sql: string): unknown;
  prepare(sql: string): { run(...args: unknown[]): unknown; all(...args: unknown[]): unknown[] };
}): void {
  db.exec("DELETE FROM schema_info");
  const insert = db.prepare(
    "INSERT INTO schema_info (table_name, column_name, column_type) VALUES (?, ?, ?)",
  );
  const rows: Array<[string, string, string]> = [
    ["sessions", "id", "TEXT (session ID, or <parent>::agent-<id> for subagents, primary key)"],
    ["sessions", "file_path", "TEXT (source JSONL path)"],
    ["sessions", "cwd", "TEXT (working directory of the session)"],
    ["sessions", "project", "TEXT (encoded project directory slug)"],
    ["sessions", "git_branch", "TEXT (git branch recorded in the session, when available)"],
    ["sessions", "name", "TEXT (session title/slug)"],
    ["sessions", "version", "TEXT (session format or harness version)"],
    ["sessions", "is_subagent", "INTEGER (1 if subagent/sidechain transcript, 0 if main session)"],
    ["sessions", "agent_id", "TEXT (subagent ID when is_subagent = 1)"],
    ["sessions", "agent_name", "TEXT (subagent role/attribution name when available)"],
    ["sessions", "parent_session", "TEXT (parent session ID/path for subagents, forks, or compactions)"],
    ["sessions", "started_at", "TEXT (ISO timestamp of first entry/header)"],
    ["sessions", "updated_at", "TEXT (ISO timestamp of latest indexed entry)"],
    ["sessions", "turns", "INTEGER (indexed entry count)"],
    ["sessions", "user_msgs", "INTEGER"],
    ["sessions", "assistant_msgs", "INTEGER"],
    ["sessions", "tool_results", "INTEGER"],
    ["sessions", "branch_count", "INTEGER (distinct leaf branches in the conversation tree)"],
    ["sessions", "active_leaf_id", "TEXT (entry_id of the latest active leaf)"],
    ["turns", "rowid", "INTEGER (global turn order)"],
    ["turns", "session_id", "TEXT (FK to sessions.id)"],
    ["turns", "entry_id", "TEXT (session entry id / uuid)"],
    ["turns", "parent_id", "TEXT (tree parent entry id / parentUuid)"],
    ["turns", "seq", "INTEGER (0-based line number within the JSONL file)"],
    ["turns", "byte_offset", "INTEGER (byte offset of the verbatim line)"],
    ["turns", "byte_len", "INTEGER (byte length incl. trailing newline)"],
    ["turns", "ts", "TEXT (entry ISO timestamp)"],
    ["turns", "type", "TEXT (entry type: user/assistant/message/compaction/summary/...)"],
    ["turns", "role", "TEXT (message role: user/assistant/toolResult/system/summary/custom)"],
    ["turns", "tool_name", "TEXT (tool name for tool calls/results when known)"],
    ["turns", "is_on_active_branch", "INTEGER (1 on active root-to-leaf path, 0 on abandoned branch)"],
    ["turns", "chars", "INTEGER (length of indexed content_text)"],
    ["turns", "content_text", "TEXT (secret-scrubbed searchable text)"],
    ["files", "path", "TEXT (session JSONL path, primary key)"],
    ["files", "size", "INTEGER (last observed file size)"],
    ["files", "parsed_bytes", "INTEGER (bytes fully consumed through last complete line)"],
    ["files", "parsed_lines", "INTEGER (lines consumed)"],
    ["files", "mtime_ms", "INTEGER"],
    ["files", "ino", "INTEGER (source file inode for replacement detection)"],
    ["files", "last_sync_ms", "INTEGER"],
    ["index_meta", "key", "TEXT"],
    ["index_meta", "value", "TEXT"],
    ["schema_info", "table_name", "TEXT"],
    ["schema_info", "column_name", "TEXT"],
    ["schema_info", "column_type", "TEXT"],
  ];
  for (const r of rows) insert.run(...r);
}
