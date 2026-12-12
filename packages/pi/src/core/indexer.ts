// AUTO-GENERATED from packages/core/src/ — edit packages/core/src/ and run `npm run sync:core`.
/**
 * indexer.ts — Unified, harness-agnostic SQLite FTS5 + DAG + scrub + SQL
 * indexing engine powered by HarnessAdapter.
 *
 * Strictly read-only with respect to source JSONL files. Deleting the DB
 * loses nothing — it is a rebuildable derived projection.
 */

import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { HarnessAdapter } from "./adapter.ts";
import { SCHEMA_SQL, SCHEMA_VERSION, populateSchemaInfo, resetSchema } from "./schema.ts";
import { scrubSecrets } from "./scrub.ts";
import { runReadonlyQuery, type QueryResult } from "./query.ts";
import {
  O_NOFOLLOW,
  assertSafeDbPaths,
  isBusyError,
  isCorruptDbError,
  isSystemRootSymlink,
  openHardenedReadOnlyDb,
  sleepSyncMs,
  withImmediateTx,
} from "./db.ts";
import {
  HIGHLIGHT_CLOSE,
  HIGHLIGHT_OPEN,
  buildFallbackFtsQuery,
  buildFtsQuery,
  buildSessionFallbackQuery,
  clampFiniteInt,
  escapeLikePattern,
  extractRelaxedTerms,
  makeSnippet,
  sliceUtf16HeadSafe,
} from "./fts.ts";
import { readWholeFile, splitLines, trimIncompleteUtf8Tail } from "./fs-utils.ts";

export { buildFtsQuery, buildFallbackFtsQuery, extractRelaxedTerms, buildSessionFallbackQuery };

export const DEFAULT_READ_MAX_LINES = 50;

export interface CoreLogIndexOptions {
  /** Source sessions directory (default: adapter.defaultSessionsDir()). */
  sessionsDir?: string;
  /** Alias for sessionsDir (Claude Code naming). */
  projectsDir?: string;
  /** SQLite index DB path (default: adapter.defaultDbPath()). */
  dbPath?: string;
  /** Enable cross-turn session-level BM25 fallback when turn hits are thin/zero (default: true). */
  sessionFallback?: boolean;
  /** Trigger session fallback when turn hits < this threshold (default: 3). */
  sessionFallbackMinHits?: number;
  /** Max session candidates returned by session fallback (default: 5). */
  sessionFallbackLimit?: number;
}

export interface SyncResult {
  scanned: number;
  synced: number;
  rebuilt: number;
  removed: number;
  unchanged: number;
  turnsAdded: number;
  treesRecomputed: number;
  errors: string[];
  durationMs: number;
  syncedFiles: string[];
  rebuiltFiles: string[];
  removedFiles: string[];
  fileErrors: Array<{ file: string; error: string }>;
}

export interface SessionRow {
  id: string;
  filePath: string;
  cwd: string | null;
  project: string | null;
  gitBranch: string | null;
  name: string | null;
  version: string | number | null;
  isSubagent: boolean;
  agentId: string | null;
  agentName: string | null;
  parentSession: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  turns: number;
  userMsgs: number;
  assistantMsgs: number;
  toolResults: number;
  branchCount: number;
  activeLeafId: string | null;
}

export interface SearchHit {
  rowid: number;
  sessionId: string;
  sessionName: string | null;
  cwd: string | null;
  gitBranch: string | null;
  isSubagent: boolean;
  parentSession: string | null;
  agentId: string | null;
  agentName: string | null;
  entryId: string | null;
  seq: number;
  ts: string | null;
  type: string;
  role: string | null;
  toolName: string | null;
  isOnActiveBranch: boolean;
  branch: "active" | "abandoned";
  rank: number;
  snippet: string;
}

export interface SessionCandidate {
  sessionId: string;
  name: string | null;
  cwd: string | null;
  project: string | null;
  gitBranch: string | null;
  isSubagent: boolean;
  parentSession: string | null;
  agentId: string | null;
  agentName: string | null;
  startedAt: string | null;
  updatedAt: string | null;
  totalTurns: number;
  score: number;
  matchedTurns: number;
  matchedTerms: string[];
  seqRange: [number, number];
  bestSeq: number;
  matchSummary: string;
}

export interface SearchResult {
  hits: SearchHit[];
  effectiveQuery: string;
  usedFallback: boolean;
  fallback: string | null;
  usedSessionFallback: boolean;
  sessionFallbackQuery?: string;
  sessionCandidates?: SessionCandidate[];
}

export interface VerbatimLine {
  seq: number;
  entryId: string | null;
  ts: string | null;
  type: string;
  role: string | null;
  isOnActiveBranch: boolean;
  branch: "active" | "abandoned";
  /** Clean rendered verbatim text (when adapter provides renderVerbatimLine and raw != true). */
  content?: string;
  /** Raw JSONL line string from disk (when raw = true). */
  raw?: string;
  /** Verbatim line text (always populated for Pi / legacy compatibility). */
  verbatim: string;
  truncated: boolean;
}

export interface ReadWindowResult {
  sessionId: string;
  filePath: string;
  cwd: string | null;
  gitBranch: string | null;
  name: string | null;
  isSubagent: boolean;
  parentSession: string | null;
  agentId: string | null;
  agentName: string | null;
  subagents: Array<{
    id: string;
    agentId: string | null;
    agentName: string | null;
    turns: number;
    updatedAt: string | null;
  }>;
  totalTurns: number;
  branchCount: number;
  fromSeq: number;
  toSeq: number | null;
  returnedCount: number;
  hasMore: boolean;
  nextFromSeq: number | null;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  lines: VerbatimLine[];
}

export interface IndexStats {
  dbPath: string;
  sessionsDir: string;
  projectsDir: string;
  schemaVersion: string | null;
  fileCount: number;
  sessionCount: number;
  subagentCount: number;
  turnCount: number;
  ftsTurnCount: number;
  dbSizeBytes: number;
  lastSyncMs: number | null;
}

interface DiscoveredFile {
  filePath: string;
  size: number;
  mtimeMs: number;
  ino: number | null;
}

interface FileStateRow {
  size: number;
  parsed_bytes: number;
  parsed_lines: number;
  mtime_ms: number;
  ino: number | null;
}

interface PreparedTurn {
  entryId: string | null;
  parentId: string | null;
  seq: number;
  byteOffset: number;
  byteLen: number;
  ts: string | null;
  type: string;
  role: string | null;
  toolName: string | null;
  searchable: boolean;
  scrubbedText: string;
}

interface PreparedChunk {
  sessionIdFromJson: string | null;
  cwd: string | null;
  gitBranch: string | null;
  version: string | number | null;
  name: string | null;
  isSidechain: boolean;
  agentId: string | null;
  agentName: string | null;
  parentSession: string | null;
  startedAt: string | null;
  firstTs: string | null;
  updatedTs: string | null;
  turns: PreparedTurn[];
  counts: { user: number; assistant: number; toolResults: number };
  branchingDetected: boolean;
  prevEntryId: string | null;
  consumedBytes: number;
  finalSeq: number;
}

interface SyncFileDetail {
  status: "synced" | "rebuilt" | "unchanged" | "removed";
  turnsAdded: number;
  treeRecomputed: boolean;
}

function parseBoolEnv(val: string | undefined, fallback: boolean): boolean {
  if (val === undefined || val.trim() === "") return fallback;
  const v = val.trim().toLowerCase();
  if (v === "0" || v === "false" || v === "off" || v === "no") return false;
  if (v === "1" || v === "true" || v === "on" || v === "yes") return true;
  return fallback;
}

export class CoreLogIndex {
  readonly adapter: HarnessAdapter;
  readonly sessionsDir: string;
  readonly projectsDir: string;
  readonly dbPath: string;
  readonly sessionFallbackDefault: boolean;
  readonly sessionFallbackMinHitsDefault: number;
  readonly sessionFallbackLimitDefault: number;
  private db: DatabaseSync | null = null;
  private closed = false;

  constructor(adapter: HarnessAdapter, opts: CoreLogIndexOptions = {}) {
    this.adapter = adapter;
    const rawDir = opts.sessionsDir ?? opts.projectsDir ?? adapter.defaultSessionsDir();
    this.sessionsDir = path.resolve(rawDir);
    this.projectsDir = this.sessionsDir;
    this.dbPath = path.resolve(opts.dbPath ?? adapter.defaultDbPath());
    const envFallback = adapter.sessionFallbackEnvVar
      ? parseBoolEnv(process.env[adapter.sessionFallbackEnvVar], true)
      : true;
    this.sessionFallbackDefault = opts.sessionFallback ?? envFallback;
    this.sessionFallbackMinHitsDefault = clampFiniteInt(opts.sessionFallbackMinHits, 3, 1, 50);
    this.sessionFallbackLimitDefault = clampFiniteInt(opts.sessionFallbackLimit, 5, 1, 25);
  }

  getDbPath(): string {
    return this.dbPath;
  }

  getSessionsDir(): string {
    return this.sessionsDir;
  }

  isSessionFallbackEnabled(): boolean {
    return this.sessionFallbackDefault;
  }

  getSessionFallbackMinHits(): number {
    return this.sessionFallbackMinHitsDefault;
  }

  getSessionFallbackLimit(): number {
    return this.sessionFallbackLimitDefault;
  }

  // ---------- lifecycle ----------

  private hardenFilePermissions(): void {
    const dir = path.dirname(this.dbPath);
    try {
      const st = fs.lstatSync(dir);
      if (st.isDirectory() && !st.isSymbolicLink() && !isSystemRootSymlink(dir, st)) {
        fs.chmodSync(dir, 0o700);
      }
    } catch {
      /* best-effort */
    }
    for (const p of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
      try {
        const st = fs.lstatSync(p);
        if (st.isFile() && !st.isSymbolicLink()) {
          fs.chmodSync(p, 0o600);
        }
      } catch {
        /* sidecar may not exist yet */
      }
    }
  }

  private unlinkDbFiles(): void {
    for (const p of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
      try {
        const st = fs.lstatSync(p);
        if (st.isSymbolicLink()) continue;
        fs.unlinkSync(p);
      } catch {
        /* ignore ENOENT */
      }
    }
  }

  private openAndInitDb(): DatabaseSync {
    assertSafeDbPaths(this.dbPath);
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true, mode: 0o700 });
    // Pre-create DB file with O_NOFOLLOW and 0600 to close any umask race window.
    try {
      const fd = fs.openSync(
        this.dbPath,
        fs.constants.O_CREAT | fs.constants.O_RDWR | O_NOFOLLOW,
        0o600,
      );
      fs.closeSync(fd);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ELOOP") {
        throw new Error(`refusing symbolic link for dbPath: ${this.dbPath}`);
      }
      throw e;
    }

    const db = new DatabaseSync(this.dbPath, {
      timeout: 5000,
      allowExtension: false,
      defensive: true,
    });
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      for (let attempt = 0; attempt < 15; attempt++) {
        try {
          db.exec("PRAGMA journal_mode = WAL;");
          break;
        } catch (e) {
          if (isBusyError(e) && attempt + 1 < 15) {
            sleepSyncMs(15 + Math.floor(Math.random() * 35) + attempt * 10);
            continue;
          }
          throw e;
        }
      }
      db.exec("PRAGMA synchronous = NORMAL;");
      db.exec("PRAGMA foreign_keys = ON;");
      db.exec("PRAGMA temp_store = MEMORY;");
      db.exec("PRAGMA trusted_schema = OFF;");

      withImmediateTx(db, () => {
        const hasMeta = db
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='index_meta'")
          .get() as { name: string } | undefined;

        let currentVer: string | null = null;
        if (hasMeta) {
          const row = db
            .prepare("SELECT value FROM index_meta WHERE key = 'schema_version'")
            .get() as { value: string } | undefined;
          currentVer = row?.value ?? null;
        }

        const hasTables = Boolean(
          db
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'")
            .get(),
        );

        if (currentVer !== SCHEMA_VERSION) {
          if (hasTables || hasMeta) {
            resetSchema(db);
          }
          db.exec(SCHEMA_SQL);
          populateSchemaInfo(db);
          db.prepare(
            "INSERT OR REPLACE INTO index_meta (key, value) VALUES ('schema_version', ?)",
          ).run(SCHEMA_VERSION);
        } else {
          db.exec(SCHEMA_SQL);
          const infoCount = (
            db.prepare("SELECT COUNT(*) AS n FROM schema_info").get() as { n: number }
          ).n;
          if (infoCount === 0) populateSchemaInfo(db);
        }
      });

      this.hardenFilePermissions();
      return db;
    } catch (e) {
      try {
        db.close();
      } catch {
        /* ignore */
      }
      throw e;
    }
  }

  private ensureOpen(): DatabaseSync {
    if (this.closed) {
      throw new Error("LogIndex is closed");
    }
    if (this.db) return this.db;

    try {
      this.db = this.openAndInitDb();
      return this.db;
    } catch (e) {
      if (isCorruptDbError(e)) {
        process.stderr.write(
          `[${this.adapter.name}-log-memory] corrupt index DB detected (${(e as Error).message}); recreating cleanly\n`,
        );
        this.unlinkDbFiles();
        this.db = this.openAndInitDb();
        return this.db;
      }
      throw e;
    }
  }

  close(): void {
    this.closed = true;
    if (this.db) {
      try {
        this.db.close();
      } catch {
        /* ignore */
      }
      this.db = null;
    }
  }

  reopen(): void {
    this.closed = false;
  }

  /** Open (or reopen) the SQLite database eagerly. */
  open(): void {
    this.closed = false;
    this.ensureOpen();
  }

  /** Open a hardened read-only SQLite connection to the current index DB. */
  readOnlyDb(): DatabaseSync {
    this.ensureOpen();
    return openHardenedReadOnlyDb(this.dbPath);
  }

  rebuild(): SyncResult {
    if (this.closed) this.closed = false;
    try {
      const db = this.ensureOpen();
      withImmediateTx(db, () => {
        resetSchema(db);
        db.exec(SCHEMA_SQL);
        populateSchemaInfo(db);
        db.prepare(
          "INSERT OR REPLACE INTO index_meta (key, value) VALUES ('schema_version', ?)",
        ).run(SCHEMA_VERSION);
      });
      this.hardenFilePermissions();
    } catch (e) {
      if (!isCorruptDbError(e)) throw e;
      if (this.db) {
        try {
          this.db.close();
        } catch {
          /* ignore */
        }
        this.db = null;
      }
      this.unlinkDbFiles();
      this.ensureOpen();
    }
    return this.syncAll();
  }

  // ---------- file discovery & containment ----------

  private realSessionsRoot(): string | null {
    try {
      const st = fs.lstatSync(this.sessionsDir);
      if (st.isSymbolicLink() || !st.isDirectory()) return null;
      return fs.realpathSync(this.sessionsDir);
    } catch {
      return null;
    }
  }

  private isContainedSessionFile(filePath: string, realRoot: string | null): boolean {
    if (!realRoot) return false;
    try {
      const st = fs.lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile()) return false;
      const realFile = fs.realpathSync(filePath);
      const rel = path.relative(realRoot, realFile);
      return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
    } catch {
      return false;
    }
  }

  private discoverDetailed(): DiscoveredFile[] {
    const out: DiscoveredFile[] = [];
    const realRoot = this.realSessionsRoot();
    if (!realRoot) return out;

    const visitFile = (fullPath: string): void => {
      if (!fullPath.endsWith(".jsonl")) return;
      try {
        const st = fs.lstatSync(fullPath);
        if (st.isSymbolicLink() || !st.isFile()) return;
        const realFile = fs.realpathSync(fullPath);
        const rel = path.relative(realRoot, realFile);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return;
        out.push({
          filePath: fullPath,
          size: st.size,
          mtimeMs: Math.floor(st.mtimeMs),
          ino: Number.isFinite(st.ino) ? Math.floor(st.ino) : null,
        });
      } catch {
        /* ignore vanished/unreadable file */
      }
    };

    const maxDepth = this.adapter.maxDiscoveryDepth;
    const shouldDescend = this.adapter.shouldDescendDir;

    const visitDir = (dir: string, depth: number): void => {
      if (depth > maxDepth) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        if (ent.isSymbolicLink()) continue;
        const full = path.join(dir, ent.name);
        if (ent.isFile() && ent.name.endsWith(".jsonl")) {
          visitFile(full);
        } else if (ent.isDirectory() && depth < maxDepth) {
          if (shouldDescend && !shouldDescend(ent.name, depth)) continue;
          try {
            const st = fs.lstatSync(full);
            if (st.isSymbolicLink() || !st.isDirectory()) continue;
            const realDir = fs.realpathSync(full);
            const rel = path.relative(realRoot, realDir);
            if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
          } catch {
            continue;
          }
          visitDir(full, depth + 1);
        }
      }
    };

    visitDir(this.sessionsDir, 0);
    out.sort((a, b) => a.filePath.localeCompare(b.filePath));
    return out;
  }

  private isUnchangedStat(entry: DiscoveredFile, row: FileStateRow | undefined): boolean {
    if (!row) return false;
    if (row.ino != null && entry.ino != null && entry.ino !== row.ino) return false;
    return entry.size === row.size && entry.mtimeMs === row.mtime_ms;
  }

  // ---------- sync ----------

  syncAll(): SyncResult {
    const t0 = Date.now();
    const db = this.ensureOpen();
    const discovered = this.discoverDetailed();
    const seen = new Set(discovered.map((d) => d.filePath));

    const existingRows = db
      .prepare("SELECT path, size, parsed_bytes, parsed_lines, mtime_ms, ino FROM files")
      .all() as Array<FileStateRow & { path: string }>;
    const existingByPath = new Map(existingRows.map((r) => [r.path, r]));

    const res: SyncResult = {
      scanned: discovered.length,
      synced: 0,
      rebuilt: 0,
      removed: 0,
      unchanged: 0,
      turnsAdded: 0,
      treesRecomputed: 0,
      errors: [],
      durationMs: 0,
      syncedFiles: [],
      rebuiltFiles: [],
      removedFiles: [],
      fileErrors: [],
    };

    for (const entry of discovered) {
      if (this.closed) break;
      const preloaded = existingByPath.get(entry.filePath);
      if (this.isUnchangedStat(entry, preloaded)) {
        res.unchanged++;
        continue;
      }
      try {
        const d = this.syncFileDetailed(entry.filePath, entry, preloaded);
        if (d.status === "synced") {
          res.synced++;
          res.syncedFiles.push(entry.filePath);
        } else if (d.status === "rebuilt") {
          res.rebuilt++;
          res.rebuiltFiles.push(entry.filePath);
        } else if (d.status === "removed") {
          res.removed++;
          res.removedFiles.push(entry.filePath);
        } else {
          res.unchanged++;
        }
        res.turnsAdded += d.turnsAdded;
        if (d.treeRecomputed) res.treesRecomputed++;
      } catch (e) {
        const msg = (e as Error).message;
        res.errors.push(`${entry.filePath}: ${msg}`);
        res.fileErrors.push({ file: entry.filePath, error: msg });
      }
    }

    if (!this.closed) {
      const removedPaths = existingRows.map((r) => r.path).filter((p) => !seen.has(p));
      if (removedPaths.length > 0) {
        withImmediateTx(db, () => {
          for (const p of removedPaths) {
            const sids = this.sessionIdsForFile(p);
            this.resetFileStateInTx(p, sids);
            res.removed++;
            res.removedFiles.push(p);
          }
        });
      }
    }

    res.durationMs = Date.now() - t0;
    return res;
  }

  /** Cooperative async scan yielding to the event loop between files. */
  async syncAllAsync(): Promise<SyncResult> {
    const t0 = Date.now();
    const db = this.ensureOpen();
    const discovered = this.discoverDetailed();
    const seen = new Set(discovered.map((d) => d.filePath));

    const existingRows = db
      .prepare("SELECT path, size, parsed_bytes, parsed_lines, mtime_ms, ino FROM files")
      .all() as Array<FileStateRow & { path: string }>;
    const existingByPath = new Map(existingRows.map((r) => [r.path, r]));

    const res: SyncResult = {
      scanned: discovered.length,
      synced: 0,
      rebuilt: 0,
      removed: 0,
      unchanged: 0,
      turnsAdded: 0,
      treesRecomputed: 0,
      errors: [],
      durationMs: 0,
      syncedFiles: [],
      rebuiltFiles: [],
      removedFiles: [],
      fileErrors: [],
    };

    for (const entry of discovered) {
      if (this.closed) break;
      const preloaded = existingByPath.get(entry.filePath);
      if (this.isUnchangedStat(entry, preloaded)) {
        res.unchanged++;
        continue;
      }
      try {
        const d = this.syncFileDetailed(entry.filePath, entry, preloaded);
        if (d.status === "synced") {
          res.synced++;
          res.syncedFiles.push(entry.filePath);
        } else if (d.status === "rebuilt") {
          res.rebuilt++;
          res.rebuiltFiles.push(entry.filePath);
        } else if (d.status === "removed") {
          res.removed++;
          res.removedFiles.push(entry.filePath);
        } else {
          res.unchanged++;
        }
        res.turnsAdded += d.turnsAdded;
        if (d.treeRecomputed) res.treesRecomputed++;
      } catch (e) {
        const msg = (e as Error).message;
        res.errors.push(`${entry.filePath}: ${msg}`);
        res.fileErrors.push({ file: entry.filePath, error: msg });
      }
      await new Promise<void>((r) => setImmediate(r));
    }

    if (!this.closed) {
      const removedPaths = existingRows.map((r) => r.path).filter((p) => !seen.has(p));
      if (removedPaths.length > 0) {
        withImmediateTx(db, () => {
          for (const p of removedPaths) {
            const sids = this.sessionIdsForFile(p);
            this.resetFileStateInTx(p, sids);
            res.removed++;
            res.removedFiles.push(p);
          }
        });
      }
    }

    res.durationMs = Date.now() - t0;
    return res;
  }

  deltaSync(): SyncResult {
    return this.syncAll();
  }

  syncFile(filePath: string): "synced" | "rebuilt" | "unchanged" | "removed" {
    return this.syncFileDetailed(filePath).status;
  }

  private prepareChunkFromDisk(
    filePath: string,
    fileSize: number,
    baseOffset: number,
    startSeq: number,
    initialPrevEntryId: string | null,
  ): PreparedChunk {
    let buf: Buffer;
    if (baseOffset === 0) {
      buf = readWholeFile(filePath, fileSize);
    } else {
      const fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
      try {
        const length = Math.max(0, fileSize - baseOffset);
        const rawBuf = Buffer.allocUnsafe(length);
        let read = 0;
        while (read < length) {
          const n = fs.readSync(fd, rawBuf, read, length - read, baseOffset + read);
          if (n <= 0) break;
          read += n;
        }
        buf = rawBuf.subarray(0, read);
      } finally {
        fs.closeSync(fd);
      }
    }

    const lines = splitLines(buf);
    if (lines.length === 0 && buf.length === 0) {
      return {
        sessionIdFromJson: null,
        cwd: null,
        gitBranch: null,
        version: null,
        name: null,
        isSidechain: false,
        agentId: null,
        agentName: null,
        parentSession: null,
        startedAt: null,
        firstTs: null,
        updatedTs: null,
        turns: [],
        counts: { user: 0, assistant: 0, toolResults: 0 },
        branchingDetected: false,
        prevEntryId: initialPrevEntryId,
        consumedBytes: baseOffset,
        finalSeq: startSeq,
      };
    }

    // Trailing partial line (no final \n): consume only if it parses as a complete JSON object.
    if (buf.length > 0 && buf[buf.length - 1] !== 0x0a) {
      const tailStart = lines.length ? lines[lines.length - 1].end : 0;
      try {
        const obj = JSON.parse(buf.subarray(tailStart, buf.length).toString("utf8"));
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
          lines.push({ start: tailStart, end: buf.length });
        }
      } catch {
        // leave unconsumed; parsed_bytes stops before the tail
      }
    }

    let sessionIdFromJson: string | null = null;
    let cwd: string | null = null;
    let gitBranch: string | null = null;
    let version: string | number | null = null;
    let name: string | null = null;
    let isSidechain = false;
    let agentId: string | null = null;
    let agentName: string | null = null;
    let parentSession: string | null = null;
    let startedAt: string | null = null;
    let firstTs: string | null = null;
    let updatedTs: string | null = null;
    let prevEntryId: string | null = initialPrevEntryId;
    let seq = startSeq;
    let consumedBytes = baseOffset;
    let branchingDetected = false;
    const counts = { user: 0, assistant: 0, toolResults: 0 };
    const turns: PreparedTurn[] = [];

    for (const line of lines) {
      let raw = buf.subarray(line.start, line.end).toString("utf8");
      const byteOffset = consumedBytes;
      const byteLen = line.end - line.start;

      // FIND-10: leading bare newline appended after an already-consumed non-newline-terminated line.
      if (baseOffset > 0 && seq === startSeq && raw.trim().length === 0) {
        consumedBytes += byteLen;
        continue;
      }

      // FIND-08: strip UTF-8 BOM on line 0.
      if (seq === 0 && raw.charCodeAt(0) === 0xfeff) {
        raw = raw.slice(1);
      }

      const parsed = this.adapter.parseLine(raw, { seq, prevEntryId });

      if (parsed.sessionMeta) {
        const m = parsed.sessionMeta;
        if (m.sessionId && !sessionIdFromJson) sessionIdFromJson = m.sessionId;
        if (m.cwd && !cwd) cwd = scrubSecrets(m.cwd).text;
        if (m.gitBranch) gitBranch = scrubSecrets(m.gitBranch).text;
        if (m.version !== undefined && m.version !== null && version === null) {
          version = m.version;
        }
        if (m.name !== undefined) name = scrubSecrets(m.name).text;
        if (m.isSidechain) isSidechain = true;
        if (m.agentId && !agentId) agentId = m.agentId;
        if (m.agentName && !agentName) agentName = scrubSecrets(m.agentName).text;
        if (m.parentSession && !parentSession) parentSession = scrubSecrets(m.parentSession).text;
        if (m.startedAt && !startedAt) startedAt = m.startedAt;
      }

      if (parsed.ts) {
        if (!firstTs || parsed.ts < firstTs) firstTs = parsed.ts;
        if (!updatedTs || parsed.ts > updatedTs) updatedTs = parsed.ts;
      }

      if (parsed.ok && parsed.isTurn) {
        if (prevEntryId !== null && parsed.parentId !== prevEntryId) {
          branchingDetected = true;
        }
        if (parsed.role === "user") counts.user++;
        else if (parsed.role === "assistant") counts.assistant++;
        else if (parsed.role === "toolResult") counts.toolResults++;

        // FIND-01: scrub BEFORE truncating so secrets straddling 256 KB are always caught.
        const scrubbedText = this.adapter.truncateContent(scrubSecrets(parsed.content).text);
        turns.push({
          entryId: parsed.entryId,
          parentId: parsed.parentId,
          seq,
          byteOffset,
          byteLen,
          ts: parsed.ts,
          type: parsed.type,
          role: parsed.role,
          toolName: parsed.toolName,
          searchable: parsed.searchable,
          scrubbedText,
        });
        if (parsed.entryId !== null) {
          prevEntryId = parsed.entryId;
        }
      }

      seq++;
      consumedBytes += byteLen;
    }

    return {
      sessionIdFromJson,
      cwd,
      gitBranch,
      version,
      name,
      isSidechain,
      agentId,
      agentName,
      parentSession,
      startedAt: startedAt ?? firstTs,
      firstTs,
      updatedTs,
      turns,
      counts,
      branchingDetected,
      prevEntryId,
      consumedBytes,
      finalSeq: seq,
    };
  }

  private syncFileDetailed(
    filePath: string,
    prevalidated?: DiscoveredFile,
    preloadedRow?: FileStateRow,
  ): SyncFileDetail {
    const db = this.ensureOpen();
    let entry: DiscoveredFile;
    if (prevalidated) {
      entry = prevalidated;
    } else {
      let st: fs.Stats;
      try {
        st = fs.lstatSync(filePath);
      } catch {
        this.removeSessionForFile(filePath);
        return { status: "removed", turnsAdded: 0, treeRecomputed: false };
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        return { status: "unchanged", turnsAdded: 0, treeRecomputed: false };
      }
      if (!this.isContainedSessionFile(filePath, this.realSessionsRoot())) {
        return { status: "unchanged", turnsAdded: 0, treeRecomputed: false };
      }
      entry = {
        filePath,
        size: st.size,
        mtimeMs: Math.floor(st.mtimeMs),
        ino: Number.isFinite(st.ino) ? Math.floor(st.ino) : null,
      };
    }

    const fastRow =
      preloadedRow ??
      (db
        .prepare("SELECT size, parsed_bytes, parsed_lines, mtime_ms, ino FROM files WHERE path = ?")
        .get(filePath) as FileStateRow | undefined);

    if (this.isUnchangedStat(entry, fastRow)) {
      return { status: "unchanged", turnsAdded: 0, treeRecomputed: false };
    }

    const specInodeChanged = Boolean(
      fastRow && fastRow.ino != null && entry.ino != null && entry.ino !== fastRow.ino,
    );
    const specNeedsRebuild =
      !fastRow ||
      specInodeChanged ||
      entry.size < fastRow.parsed_bytes ||
      (entry.size === fastRow.parsed_bytes && entry.mtimeMs !== fastRow.mtime_ms);

    const specBaseOffset = specNeedsRebuild ? 0 : fastRow!.parsed_bytes;
    const specStartSeq = specNeedsRebuild ? 0 : fastRow!.parsed_lines;
    const specPrevLeaf = specNeedsRebuild
      ? null
      : ((
          db
            .prepare("SELECT active_leaf_id FROM sessions WHERE file_path = ? LIMIT 1")
            .get(filePath) as { active_leaf_id: string | null } | undefined
        )?.active_leaf_id ?? null);

    let prepared: PreparedChunk;
    try {
      prepared = this.prepareChunkFromDisk(
        filePath,
        entry.size,
        specBaseOffset,
        specStartSeq,
        specPrevLeaf,
      );
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
        this.removeSessionForFile(filePath);
        return { status: "removed", turnsAdded: 0, treeRecomputed: false };
      }
      throw e;
    }

    const detail = withImmediateTx(db, (): SyncFileDetail => {
      const row = db
        .prepare("SELECT size, parsed_bytes, parsed_lines, mtime_ms, ino FROM files WHERE path = ?")
        .get(filePath) as FileStateRow | undefined;

      const inodeChanged = Boolean(
        row && row.ino != null && entry.ino != null && entry.ino !== row.ino,
      );
      const needsRebuild =
        !row ||
        inodeChanged ||
        entry.size < row.parsed_bytes ||
        (entry.size === row.parsed_bytes && entry.mtimeMs !== row.mtime_ms);

      if (row && !needsRebuild && entry.size === row.size && entry.mtimeMs === row.mtime_ms) {
        return { status: "unchanged", turnsAdded: 0, treeRecomputed: false };
      }

      const actualBaseOffset = needsRebuild ? 0 : row!.parsed_bytes;
      const actualStartSeq = needsRebuild ? 0 : row!.parsed_lines;
      let chunk = prepared;
      if (
        needsRebuild !== specNeedsRebuild ||
        actualBaseOffset !== specBaseOffset ||
        actualStartSeq !== specStartSeq
      ) {
        const actualPrevLeaf = needsRebuild
          ? null
          : ((
              db
                .prepare("SELECT active_leaf_id FROM sessions WHERE file_path = ? LIMIT 1")
                .get(filePath) as { active_leaf_id: string | null } | undefined
            )?.active_leaf_id ?? null);
        chunk = this.prepareChunkFromDisk(
          filePath,
          entry.size,
          actualBaseOffset,
          actualStartSeq,
          actualPrevLeaf,
        );
      }

      if (needsRebuild) {
        this.resetFileStateInTx(filePath, row ? this.sessionIdsForFile(filePath) : []);
        const res = this.commitPreparedChunkInTx(
          filePath,
          chunk,
          entry.size,
          entry.mtimeMs,
          entry.ino,
        );
        return { status: "rebuilt", turnsAdded: res.turnsAdded, treeRecomputed: res.treeRecomputed };
      }

      const res = this.commitPreparedChunkInTx(
        filePath,
        chunk,
        entry.size,
        entry.mtimeMs,
        entry.ino,
      );
      return { status: "synced", turnsAdded: res.turnsAdded, treeRecomputed: res.treeRecomputed };
    });

    if (detail.status !== "unchanged") {
      this.hardenFilePermissions();
    }
    return detail;
  }

  private sessionIdsForFile(filePath: string): string[] {
    const rows = this.db!
      .prepare("SELECT id FROM sessions WHERE file_path = ?")
      .all(filePath) as { id: string }[];
    return rows.map((r) => r.id);
  }

  private deleteSessionRowsInTx(sessionIds: string[]): void {
    const db = this.db!;
    if (sessionIds.length === 0) return;
    const placeholders = sessionIds.map(() => "?").join(",");
    db.prepare(
      `INSERT INTO turns_fts(turns_fts, rowid, content_text)
       SELECT 'delete', t.rowid, t.content_text
       FROM turns t
       JOIN turns_fts_docsize d ON d.id = t.rowid
       WHERE t.session_id IN (${placeholders})`,
    ).run(...sessionIds);
    db.prepare(`DELETE FROM turns WHERE session_id IN (${placeholders})`).run(...sessionIds);
    db.prepare(`DELETE FROM sessions WHERE id IN (${placeholders})`).run(...sessionIds);
  }

  private resetFileStateInTx(filePath: string, sessionIds: string[]): void {
    this.deleteSessionRowsInTx(sessionIds);
    this.db!.prepare("DELETE FROM files WHERE path = ?").run(filePath);
  }

  private removeSessionForFile(filePath: string): void {
    const db = this.ensureOpen();
    withImmediateTx(db, () => {
      const sessionIds = this.sessionIdsForFile(filePath);
      this.resetFileStateInTx(filePath, sessionIds);
    });
  }

  private resolveUniqueSessionIdInTx(candidateId: string, filePath: string): string {
    const owner = this.db!
      .prepare("SELECT file_path FROM sessions WHERE id = ?")
      .get(candidateId) as { file_path: string } | undefined;
    if (!owner || owner.file_path === filePath) return candidateId;
    const suffix = createHash("sha256").update(filePath).digest("hex").slice(0, 8);
    return `${candidateId}#${suffix}`;
  }

  private commitPreparedChunkInTx(
    filePath: string,
    chunk: PreparedChunk,
    fileSize: number,
    mtimeMs: number,
    ino: number | null,
  ): { turnsAdded: number; treeRecomputed: boolean } {
    const db = this.db!;
    const pathInfo = this.adapter.inspectFilePath(filePath, this.sessionsDir);
    const isSubagent = pathInfo.isSubagentPath || chunk.isSidechain;
    const agentId = chunk.agentId ?? pathInfo.agentIdFromPath;
    const parentSession = isSubagent
      ? (pathInfo.parentSessionFromPath ?? chunk.sessionIdFromJson ?? chunk.parentSession)
      : chunk.parentSession;

    const existing = db
      .prepare("SELECT id FROM sessions WHERE file_path = ? LIMIT 1")
      .get(filePath) as { id: string } | undefined;

    let sessionId: string | null = existing?.id ?? null;
    if (!sessionId) {
      let candidateId: string;
      if (isSubagent) {
        const parentPart = parentSession ?? "subagent";
        const agentPart = agentId ? `agent-${agentId}` : path.basename(filePath, ".jsonl");
        candidateId = `${parentPart}::${agentPart}`;
      } else {
        candidateId = chunk.sessionIdFromJson ?? pathInfo.baseSessionId;
      }
      sessionId = this.resolveUniqueSessionIdInTx(candidateId, filePath);
    }

    const hasAnything = Boolean(
      existing || chunk.turns.length > 0 || chunk.name || chunk.cwd || chunk.sessionIdFromJson,
    );
    if (hasAnything) {
      db.prepare(
        `INSERT INTO sessions (
           id, file_path, cwd, project, git_branch, name, version,
           is_subagent, agent_id, agent_name, parent_session, started_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           file_path = excluded.file_path,
           cwd = COALESCE(excluded.cwd, sessions.cwd),
           project = COALESCE(excluded.project, sessions.project),
           git_branch = COALESCE(excluded.git_branch, sessions.git_branch),
           name = COALESCE(excluded.name, sessions.name),
           version = COALESCE(excluded.version, sessions.version),
           is_subagent = MAX(sessions.is_subagent, excluded.is_subagent),
           agent_id = COALESCE(excluded.agent_id, sessions.agent_id),
           agent_name = COALESCE(excluded.agent_name, sessions.agent_name),
           parent_session = COALESCE(excluded.parent_session, sessions.parent_session),
           started_at = CASE
             WHEN sessions.started_at IS NULL THEN excluded.started_at
             WHEN excluded.started_at IS NOT NULL AND excluded.started_at < sessions.started_at THEN excluded.started_at
             ELSE sessions.started_at
           END`,
      ).run(
        sessionId,
        filePath,
        chunk.cwd,
        pathInfo.projectSlug,
        chunk.gitBranch,
        chunk.name,
        chunk.version,
        isSubagent ? 1 : 0,
        agentId,
        chunk.agentName,
        parentSession,
        chunk.startedAt,
        chunk.updatedTs ?? chunk.startedAt,
      );
    }

    const insertTurn = db.prepare(
      `INSERT INTO turns (
         session_id, entry_id, parent_id, seq, byte_offset, byte_len,
         ts, type, role, tool_name, is_on_active_branch, chars, content_text
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    );
    const insertFts = db.prepare("INSERT INTO turns_fts (rowid, content_text) VALUES (?, ?)");

    for (const t of chunk.turns) {
      const info = insertTurn.run(
        sessionId,
        t.entryId,
        t.parentId,
        t.seq,
        t.byteOffset,
        t.byteLen,
        t.ts,
        t.type,
        t.role,
        t.toolName,
        t.scrubbedText.length,
        t.scrubbedText,
      );
      const rowid = Number(info.lastInsertRowid);
      if (t.searchable && t.scrubbedText.length > 0) {
        insertFts.run(rowid, t.scrubbedText);
      }
    }

    let treeRecomputed = false;
    if (hasAnything) {
      db.prepare(
        `UPDATE sessions SET
           updated_at = CASE
             WHEN ? IS NULL THEN updated_at
             WHEN updated_at IS NULL OR ? > updated_at THEN ?
             ELSE updated_at
           END,
           turns = turns + ?,
           user_msgs = user_msgs + ?,
           assistant_msgs = assistant_msgs + ?,
           tool_results = tool_results + ?,
           active_leaf_id = COALESCE(?, active_leaf_id)
         WHERE id = ?`,
      ).run(
        chunk.updatedTs,
        chunk.updatedTs,
        chunk.updatedTs,
        chunk.turns.length,
        chunk.counts.user,
        chunk.counts.assistant,
        chunk.counts.toolResults,
        chunk.prevEntryId,
        sessionId,
      );

      if (chunk.branchingDetected) {
        this.recomputeTreeFlags(sessionId);
        treeRecomputed = true;
      }
    }

    this.updateFilesRow(filePath, fileSize, chunk.consumedBytes, chunk.finalSeq, mtimeMs, ino);
    return { turnsAdded: chunk.turns.length, treeRecomputed };
  }

  private recomputeTreeFlags(sessionId: string): void {
    const db = this.db!;
    const rows = db
      .prepare(
        `SELECT rowid, seq, entry_id, parent_id, is_on_active_branch
         FROM turns
         WHERE session_id = ?
         ORDER BY seq ASC`,
      )
      .all(sessionId) as Array<{
      rowid: number;
      seq: number;
      entry_id: string | null;
      parent_id: string | null;
      is_on_active_branch: number;
    }>;

    if (rows.length === 0) return;

    const byEntryId = new Map<string, (typeof rows)[number]>();
    const hasChild = new Set<string>();
    for (const r of rows) {
      if (r.entry_id) byEntryId.set(r.entry_id, r);
      if (r.parent_id) hasChild.add(r.parent_id);
    }

    const activeLeaf = rows[rows.length - 1];
    const activeRowids = new Set<number>();
    const visitedIds = new Set<string>();
    let cur: (typeof rows)[number] | undefined = activeLeaf;
    while (cur) {
      activeRowids.add(cur.rowid);
      if (cur.entry_id) {
        if (visitedIds.has(cur.entry_id)) break;
        visitedIds.add(cur.entry_id);
      }
      cur = cur.parent_id ? byEntryId.get(cur.parent_id) : undefined;
    }

    let leafCount = 0;
    for (const r of rows) {
      if (r.entry_id && !hasChild.has(r.entry_id)) {
        leafCount++;
      }
    }
    const branchCount = Math.max(1, leafCount);

    const updateTurn = db.prepare("UPDATE turns SET is_on_active_branch = ? WHERE rowid = ?");
    for (const r of rows) {
      const nextActive = activeRowids.has(r.rowid) ? 1 : 0;
      if (r.is_on_active_branch !== nextActive) {
        updateTurn.run(nextActive, r.rowid);
      }
    }

    db.prepare("UPDATE sessions SET branch_count = ?, active_leaf_id = ? WHERE id = ?").run(
      branchCount,
      activeLeaf.entry_id,
      sessionId,
    );
  }

  private updateFilesRow(
    filePath: string,
    size: number,
    parsedBytes: number,
    parsedLines: number,
    mtimeMs: number,
    ino: number | null,
  ): void {
    this.db!.prepare(
      `INSERT INTO files (path, size, parsed_bytes, parsed_lines, mtime_ms, ino, last_sync_ms)
       VALUES (?, ?, ?, ?, ?, ?, strftime('%s','now') * 1000)
       ON CONFLICT(path) DO UPDATE SET
         size = excluded.size,
         parsed_bytes = excluded.parsed_bytes,
         parsed_lines = excluded.parsed_lines,
         mtime_ms = excluded.mtime_ms,
         ino = excluded.ino,
         last_sync_ms = excluded.last_sync_ms`,
    ).run(filePath, size, parsedBytes, parsedLines, mtimeMs, ino);
  }

  // ---------- agent-facing queries ----------

  listSessions(opts?: {
    project?: string;
    cwd?: string;
    gitBranch?: string;
    nameContains?: string;
    since?: string;
    until?: string;
    includeSubagents?: boolean;
    parentSession?: string;
    limit?: number;
  }): SessionRow[] {
    this.ensureOpen();
    const clauses: string[] = [];
    const args: SQLInputValue[] = [];
    if (opts?.project) {
      clauses.push("project LIKE ? ESCAPE '\\'");
      args.push(`%${escapeLikePattern(opts.project)}%`);
    }
    if (opts?.cwd) {
      clauses.push("cwd LIKE ? ESCAPE '\\'");
      args.push(`%${escapeLikePattern(opts.cwd)}%`);
    }
    if (opts?.gitBranch) {
      clauses.push("git_branch LIKE ? ESCAPE '\\'");
      args.push(`%${escapeLikePattern(opts.gitBranch)}%`);
    }
    if (opts?.nameContains) {
      clauses.push("name LIKE ? ESCAPE '\\'");
      args.push(`%${escapeLikePattern(opts.nameContains)}%`);
    }
    if (opts?.since) {
      clauses.push("updated_at >= ?");
      args.push(opts.since);
    }
    if (opts?.until) {
      clauses.push("updated_at <= ?");
      args.push(opts.until);
    }
    if (opts?.parentSession) {
      clauses.push("parent_session = ?");
      args.push(opts.parentSession);
    } else if (opts?.includeSubagents === false) {
      clauses.push("is_subagent = 0");
    }
    const limit = clampFiniteInt(opts?.limit, 50, 1, 500);
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db!
      .prepare(
        `SELECT id, file_path AS filePath, cwd, project, git_branch AS gitBranch, name, version,
                is_subagent AS isSubagent, agent_id AS agentId, agent_name AS agentName,
                parent_session AS parentSession, started_at AS startedAt,
                updated_at AS updatedAt, turns, user_msgs AS userMsgs,
                assistant_msgs AS assistantMsgs, tool_results AS toolResults,
                branch_count AS branchCount, active_leaf_id AS activeLeafId
         FROM sessions ${where}
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`,
      )
      .all(...args, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      ...(r as unknown as SessionRow),
      isSubagent: Number(r.isSubagent) === 1,
    }));
  }

  private buildSearchFilters(opts: {
    sessionId?: string;
    cwd?: string;
    gitBranch?: string;
    since?: string;
    until?: string;
    activeBranchOnly?: boolean;
    includeSubagents?: boolean;
  }): { sqlClause: string; args: SQLInputValue[] } {
    const clauses: string[] = [];
    const args: SQLInputValue[] = [];
    if (opts.sessionId) {
      clauses.push("(t.session_id = ? OR s.parent_session = ?)");
      args.push(opts.sessionId, opts.sessionId);
    }
    if (opts.cwd) {
      clauses.push("s.cwd LIKE ? ESCAPE '\\'");
      args.push(`%${escapeLikePattern(opts.cwd)}%`);
    }
    if (opts.gitBranch) {
      clauses.push("s.git_branch LIKE ? ESCAPE '\\'");
      args.push(`%${escapeLikePattern(opts.gitBranch)}%`);
    }
    if (opts.since) {
      clauses.push("COALESCE(t.ts, s.updated_at) >= ?");
      args.push(opts.since);
    }
    if (opts.until) {
      clauses.push("COALESCE(t.ts, s.updated_at) <= ?");
      args.push(opts.until);
    }
    if (opts.activeBranchOnly) {
      clauses.push("t.is_on_active_branch = 1");
    }
    if (opts.includeSubagents === false) {
      clauses.push("s.is_subagent = 0");
    }
    return {
      sqlClause: clauses.length ? ` AND ${clauses.join(" AND ")}` : "",
      args,
    };
  }

  private searchSessionsFallback(
    rawQuery: string,
    opts: {
      cwd?: string;
      gitBranch?: string;
      since?: string;
      until?: string;
      activeBranchOnly?: boolean;
      includeSubagents?: boolean;
      limit: number;
    },
  ): { query: string; candidates: SessionCandidate[] } {
    const built = buildSessionFallbackQuery(rawQuery);
    if (!built) return { query: "", candidates: [] };
    const { query, terms, ftsTerms } = built;
    const db = this.db!;
    const filters = this.buildSearchFilters(opts);

    const orSql = `SELECT bm25(turns_fts) AS rank,
                          t.session_id AS sessionId,
                          t.seq AS seq,
                          snippet(turns_fts, 0, ?, ?, '…', 24) AS hl
                   FROM turns_fts
                   JOIN turns t ON t.rowid = turns_fts.rowid
                   JOIN sessions s ON s.id = t.session_id
                   WHERE turns_fts MATCH ?${filters.sqlClause}
                   ORDER BY rank LIMIT 250`;

    let rows: Array<{ rank: number; sessionId: string; seq: number; hl: string }>;
    try {
      rows = db
        .prepare(orSql)
        .all(HIGHLIGHT_OPEN, HIGHLIGHT_CLOSE, query, ...filters.args) as typeof rows;
    } catch {
      return { query, candidates: [] };
    }
    if (rows.length === 0) return { query, candidates: [] };

    interface SessionAgg {
      sessionId: string;
      scores: number[];
      matchedTurns: number;
      minSeq: number;
      maxSeq: number;
      bestSeq: number;
      topSnippets: Array<{ seq: number; snippet: string }>;
      matchedTerms: string[];
    }

    const bySession = new Map<string, SessionAgg>();
    const addRows = (
      list: Array<{ rank: number; sessionId: string; seq: number; hl: string }>,
    ): void => {
      for (const r of list) {
        const posScore = Math.max(0, -Number(r.rank));
        let agg = bySession.get(r.sessionId);
        if (!agg) {
          agg = {
            sessionId: r.sessionId,
            scores: [],
            matchedTurns: 0,
            minSeq: r.seq,
            maxSeq: r.seq,
            bestSeq: r.seq,
            topSnippets: [],
            matchedTerms: [],
          };
          bySession.set(r.sessionId, agg);
        }
        agg.scores.push(posScore);
        agg.matchedTurns++;
        if (r.seq < agg.minSeq) agg.minSeq = r.seq;
        if (r.seq > agg.maxSeq) agg.maxSeq = r.seq;
        if (agg.topSnippets.length < 2 && !agg.topSnippets.some((s) => s.seq === r.seq)) {
          agg.topSnippets.push({ seq: r.seq, snippet: makeSnippet(r.hl, 60, 120) });
        }
      }
    };
    addRows(rows);

    const termsToCheck = Math.min(ftsTerms.length, 8);
    if (termsToCheck === 1) {
      for (const agg of bySession.values()) {
        agg.matchedTerms.push(terms[0]);
      }
    } else {
      const termSql = `SELECT DISTINCT t.session_id AS sessionId
                       FROM turns_fts
                       JOIN turns t ON t.rowid = turns_fts.rowid
                       JOIN sessions s ON s.id = t.session_id
                       WHERE turns_fts MATCH ?${filters.sqlClause}`;
      const termStmt = db.prepare(termSql);
      const termHitsBySession = new Map<string, string[]>();
      for (let i = 0; i < termsToCheck; i++) {
        try {
          const hitSessions = termStmt.all(ftsTerms[i], ...filters.args) as Array<{
            sessionId: string;
          }>;
          for (const hs of hitSessions) {
            let arr = termHitsBySession.get(hs.sessionId);
            if (!arr) {
              arr = [];
              termHitsBySession.set(hs.sessionId, arr);
            }
            arr.push(terms[i]);
          }
        } catch {
          /* ignore malformed individual term */
        }
      }

      const starvedIds = [...termHitsBySession.entries()]
        .filter(([sid, matched]) => !bySession.has(sid) && matched.length >= 2)
        .sort((a, b) => b[1].length - a[1].length)
        .slice(0, 20)
        .map(([sid]) => sid);

      if (starvedIds.length > 0) {
        const starvedPh = starvedIds.map(() => "?").join(",");
        const rescueSql = `SELECT bm25(turns_fts) AS rank,
                                  t.session_id AS sessionId,
                                  t.seq AS seq,
                                  snippet(turns_fts, 0, ?, ?, '…', 24) AS hl
                           FROM turns_fts
                           JOIN turns t ON t.rowid = turns_fts.rowid
                           JOIN sessions s ON s.id = t.session_id
                           WHERE turns_fts MATCH ?${filters.sqlClause}
                             AND t.session_id IN (${starvedPh})
                           ORDER BY rank LIMIT 100`;
        try {
          const rescued = db
            .prepare(rescueSql)
            .all(
              HIGHLIGHT_OPEN,
              HIGHLIGHT_CLOSE,
              query,
              ...filters.args,
              ...starvedIds,
            ) as typeof rows;
          addRows(rescued);
        } catch {
          /* ignore */
        }
      }

      for (const [sid, agg] of bySession.entries()) {
        agg.matchedTerms = termHitsBySession.get(sid) ?? [];
      }
    }

    const sessionIds = [...bySession.keys()];
    const placeholders = sessionIds.map(() => "?").join(",");
    const metaRows = db
      .prepare(
        `SELECT id, name, cwd, project, git_branch AS gitBranch,
                is_subagent AS isSubagent, parent_session AS parentSession,
                agent_id AS agentId, agent_name AS agentName,
                started_at AS startedAt, updated_at AS updatedAt, turns
         FROM sessions WHERE id IN (${placeholders})`,
      )
      .all(...sessionIds) as Array<{
      id: string;
      name: string | null;
      cwd: string | null;
      project: string | null;
      gitBranch: string | null;
      isSubagent: number;
      parentSession: string | null;
      agentId: string | null;
      agentName: string | null;
      startedAt: string | null;
      updatedAt: string | null;
      turns: number;
    }>;
    const metaById = new Map(metaRows.map((m) => [m.id, m]));

    const candidates: SessionCandidate[] = [];
    for (const agg of bySession.values()) {
      agg.scores.sort((a, b) => b - a);
      const top3Weighted =
        (agg.scores[0] ?? 0) + 0.5 * (agg.scores[1] ?? 0) + 0.25 * (agg.scores[2] ?? 0);
      const coverageRatio = termsToCheck > 0 ? agg.matchedTerms.length / termsToCheck : 1;
      const densityBoost = 0.5 * Math.log2(1 + agg.matchedTurns);
      const score = Number(((1 + 2 * coverageRatio) * top3Weighted + densityBoost).toFixed(3));
      const meta = metaById.get(agg.sessionId);

      let matchSummary = agg.topSnippets
        .map((s) => `[seq ${s.seq}] ${s.snippet.replace(/\s+/g, " ").trim()}`)
        .join(" | ");
      if (matchSummary.length > 400) {
        matchSummary = `${sliceUtf16HeadSafe(matchSummary, 397)}…`;
      }

      candidates.push({
        sessionId: agg.sessionId,
        name: meta?.name ?? null,
        cwd: meta?.cwd ?? null,
        project: meta?.project ?? null,
        gitBranch: meta?.gitBranch ?? null,
        isSubagent: Number(meta?.isSubagent ?? 0) === 1,
        parentSession: meta?.parentSession ?? null,
        agentId: meta?.agentId ?? null,
        agentName: meta?.agentName ?? null,
        startedAt: meta?.startedAt ?? null,
        updatedAt: meta?.updatedAt ?? null,
        totalTurns: Number(meta?.turns ?? agg.matchedTurns),
        score,
        matchedTurns: agg.matchedTurns,
        matchedTerms: agg.matchedTerms,
        seqRange: [agg.minSeq, agg.maxSeq],
        bestSeq: agg.bestSeq,
        matchSummary,
      });
    }

    candidates.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      if (b.matchedTerms.length !== a.matchedTerms.length) {
        return b.matchedTerms.length - a.matchedTerms.length;
      }
      if (b.matchedTurns !== a.matchedTurns) return b.matchedTurns - a.matchedTurns;
      const ua = a.updatedAt ?? "";
      const ub = b.updatedAt ?? "";
      if (ub !== ua) return ub.localeCompare(ua);
      return a.sessionId.localeCompare(b.sessionId);
    });

    return { query, candidates: candidates.slice(0, opts.limit) };
  }

  searchDetailed(opts: {
    query: string;
    limit?: number;
    sessionId?: string;
    cwd?: string;
    gitBranch?: string;
    since?: string;
    until?: string;
    sort?: "relevance" | "newest" | "oldest";
    activeBranchOnly?: boolean;
    includeSubagents?: boolean;
    sessionFallback?: boolean;
    sessionFallbackMinHits?: number;
    sessionFallbackLimit?: number;
  }): SearchResult {
    this.ensureOpen();
    const rawQuery = opts.query.replace(/\u0000/g, " ").trim();
    if (!rawQuery) {
      return {
        hits: [],
        effectiveQuery: "",
        usedFallback: false,
        fallback: null,
        usedSessionFallback: false,
      };
    }

    const limit = clampFiniteInt(opts.limit, 10, 1, 100);
    const filters = this.buildSearchFilters(opts);
    const orderBy =
      opts.sort === "newest"
        ? "COALESCE(t.ts, s.updated_at) DESC, rank ASC"
        : opts.sort === "oldest"
          ? "COALESCE(t.ts, s.updated_at) ASC, rank ASC"
          : "rank ASC";

    const runFts = (ftsQuery: string): SearchHit[] => {
      const sql = `SELECT bm25(turns_fts) AS rank,
                          t.rowid AS rowid, t.session_id AS sessionId,
                          s.name AS sessionName, s.cwd AS cwd, s.git_branch AS gitBranch,
                          s.is_subagent AS isSubagent, s.parent_session AS parentSession,
                          s.agent_id AS agentId, s.agent_name AS agentName,
                          t.entry_id AS entryId, t.seq AS seq, t.ts AS ts,
                          t.type AS type, t.role AS role, t.tool_name AS toolName,
                          t.is_on_active_branch AS isOnActiveBranch,
                          snippet(turns_fts, 0, ?, ?, '…', 48) AS hl
                   FROM turns_fts
                   JOIN turns t ON t.rowid = turns_fts.rowid
                   JOIN sessions s ON s.id = t.session_id
                   WHERE turns_fts MATCH ?${filters.sqlClause}
                   ORDER BY ${orderBy}
                   LIMIT ?`;

      const rows = this.db!
        .prepare(sql)
        .all(HIGHLIGHT_OPEN, HIGHLIGHT_CLOSE, ftsQuery, ...filters.args, limit) as Array<
        Record<string, unknown>
      >;

      return rows.map((r) => ({
        rowid: Number(r.rowid),
        sessionId: String(r.sessionId),
        sessionName: (r.sessionName as string | null) ?? null,
        cwd: (r.cwd as string | null) ?? null,
        gitBranch: (r.gitBranch as string | null) ?? null,
        isSubagent: Number(r.isSubagent) === 1,
        parentSession: (r.parentSession as string | null) ?? null,
        agentId: (r.agentId as string | null) ?? null,
        agentName: (r.agentName as string | null) ?? null,
        entryId: (r.entryId as string | null) ?? null,
        seq: Number(r.seq),
        ts: (r.ts as string | null) ?? null,
        type: String(r.type),
        role: (r.role as string | null) ?? null,
        toolName: (r.toolName as string | null) ?? null,
        isOnActiveBranch: Number(r.isOnActiveBranch) === 1,
        branch: Number(r.isOnActiveBranch) === 1 ? "active" : "abandoned",
        rank: Number(r.rank),
        snippet: makeSnippet(String(r.hl ?? "")),
      }));
    };

    let hits: SearchHit[];
    let effectiveQuery = rawQuery;
    let usedFallback = false;
    let fallback: string | null = null;

    try {
      hits = runFts(rawQuery);
    } catch {
      const fb = buildFallbackFtsQuery(rawQuery);
      if (!fb) {
        hits = [];
        effectiveQuery = "";
        usedFallback = true;
        fallback = "punctuation";
      } else {
        try {
          hits = runFts(fb);
          effectiveQuery = fb;
          usedFallback = true;
          fallback = "punctuation";
        } catch {
          hits = [];
          effectiveQuery = "";
          usedFallback = true;
          fallback = "punctuation";
        }
      }
    }

    const enableSessionFallback = opts.sessionFallback ?? this.sessionFallbackDefault;
    const minHits = Math.min(
      clampFiniteInt(opts.sessionFallbackMinHits, this.sessionFallbackMinHitsDefault, 1, 50),
      limit,
    );
    const fbLimit = clampFiniteInt(
      opts.sessionFallbackLimit,
      this.sessionFallbackLimitDefault,
      1,
      25,
    );

    if (enableSessionFallback && !opts.sessionId && hits.length < minHits) {
      const fbRes = this.searchSessionsFallback(rawQuery, {
        cwd: opts.cwd,
        gitBranch: opts.gitBranch,
        since: opts.since,
        until: opts.until,
        activeBranchOnly: opts.activeBranchOnly,
        includeSubagents: opts.includeSubagents,
        limit: fbLimit,
      });
      if (fbRes.candidates.length > 0 || this.adapter.reportEmptySessionFallback) {
        return {
          hits,
          effectiveQuery,
          usedFallback,
          fallback: "session-level",
          usedSessionFallback: true,
          sessionFallbackQuery: fbRes.query,
          sessionCandidates: fbRes.candidates,
        };
      }
    }

    return {
      hits,
      effectiveQuery,
      usedFallback,
      fallback,
      usedSessionFallback: false,
    };
  }

  search(opts: Parameters<CoreLogIndex["searchDetailed"]>[0]): SearchHit[] {
    return this.searchDetailed(opts).hits;
  }

  readWindow(opts: {
    sessionId: string;
    fromSeq?: number;
    toSeq?: number;
    limit?: number;
    maxLines?: number;
    maxCharsPerLine?: number;
    activeBranchOnly?: boolean;
    raw?: boolean;
  }): ReadWindowResult {
    this.ensureOpen();
    const session = this.db!
      .prepare(
        `SELECT id, file_path AS filePath, cwd, git_branch AS gitBranch, name,
                is_subagent AS isSubagent, parent_session AS parentSession,
                agent_id AS agentId, agent_name AS agentName,
                turns, branch_count AS branchCount
         FROM sessions WHERE id = ?`,
      )
      .get(opts.sessionId) as
      | {
          id: string;
          filePath: string;
          cwd: string | null;
          gitBranch: string | null;
          name: string | null;
          isSubagent: number;
          parentSession: string | null;
          agentId: string | null;
          agentName: string | null;
          turns: number;
          branchCount: number;
        }
      | undefined;

    if (!session) {
      throw new Error(`Unknown session: ${opts.sessionId}`);
    }

    if (!this.isContainedSessionFile(session.filePath, this.realSessionsRoot())) {
      throw new Error(`Refusing to read non-contained or symlinked session file: ${session.filePath}`);
    }

    const requestedLimit = opts.limit ?? opts.maxLines;
    const limit = clampFiniteInt(requestedLimit, DEFAULT_READ_MAX_LINES, 1, 200);
    const fromSeq = clampFiniteInt(opts.fromSeq, 0, 0, 1_000_000_000);
    const hasToSeq = opts.toSeq !== undefined && Number.isFinite(opts.toSeq);
    const toSeq = hasToSeq
      ? clampFiniteInt(opts.toSeq, fromSeq + limit - 1, fromSeq, 1_000_000_000)
      : null;
    const maxCharsPerLine =
      opts.maxCharsPerLine !== undefined
        ? clampFiniteInt(opts.maxCharsPerLine, 8000, 200, 64_000)
        : null;

    const clauses = ["session_id = ?", "seq >= ?"];
    const args: SQLInputValue[] = [opts.sessionId, fromSeq];
    if (toSeq !== null) {
      clauses.push("seq <= ?");
      args.push(toSeq);
    }
    if (opts.activeBranchOnly) {
      clauses.push("is_on_active_branch = 1");
    }

    const rows = this.db!
      .prepare(
        `SELECT seq, entry_id AS entryId, byte_offset AS byteOffset, byte_len AS byteLen,
                ts, type, role, is_on_active_branch AS isOnActiveBranch
         FROM turns
         WHERE ${clauses.join(" AND ")}
         ORDER BY seq ASC
         LIMIT ?`,
      )
      .all(...args, limit + 1) as Array<{
      seq: number;
      entryId: string | null;
      byteOffset: number;
      byteLen: number;
      ts: string | null;
      type: string;
      role: string | null;
      isOnActiveBranch: number;
    }>;

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const nextFromSeq = hasMore ? rows[limit].seq : null;

    const branchSql = opts.activeBranchOnly ? " AND is_on_active_branch = 1" : "";
    const firstSeq = pageRows.length > 0 ? pageRows[0].seq : fromSeq;
    const lastSeq = pageRows.length > 0 ? pageRows[pageRows.length - 1].seq : fromSeq;
    const hasMoreBefore = Boolean(
      this.db!
        .prepare(`SELECT 1 FROM turns WHERE session_id = ? AND seq < ?${branchSql} LIMIT 1`)
        .get(opts.sessionId, firstSeq),
    );
    const hasMoreAfter =
      hasMore ||
      Boolean(
        this.db!
          .prepare(`SELECT 1 FROM turns WHERE session_id = ? AND seq > ?${branchSql} LIMIT 1`)
          .get(opts.sessionId, lastSeq),
      );

    const MAX_LINE_BYTES = 128 * 1024;
    const lines: VerbatimLine[] = [];
    const fd = fs.openSync(session.filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    try {
      for (const r of pageRows) {
        const overByteCap = r.byteLen > MAX_LINE_BYTES;
        const toRead = Math.min(r.byteLen, MAX_LINE_BYTES);
        const buf = Buffer.allocUnsafe(toRead);
        const n = fs.readSync(fd, buf, 0, toRead, r.byteOffset);
        const safeSlice = overByteCap
          ? trimIncompleteUtf8Tail(buf.subarray(0, n))
          : buf.subarray(0, n);
        const rawStr = safeSlice.toString("utf8");
        const suffix = overByteCap ? "\n[...line truncated at 128KB]" : "";
        const isOnActiveBranch = r.isOnActiveBranch === 1;
        const branch: "active" | "abandoned" = isOnActiveBranch ? "active" : "abandoned";

        let verbatimStr = rawStr.replace(/\r?\n$/, "");
        let truncated = overByteCap;
        if (maxCharsPerLine !== null && verbatimStr.length > maxCharsPerLine) {
          verbatimStr = sliceUtf16HeadSafe(verbatimStr, maxCharsPerLine);
          truncated = true;
        }

        if (opts.raw || !this.adapter.renderVerbatimLine) {
          lines.push({
            seq: r.seq,
            entryId: r.entryId,
            ts: r.ts,
            type: r.type,
            role: r.role,
            isOnActiveBranch,
            branch,
            raw: `${rawStr}${suffix}`,
            verbatim: verbatimStr,
            truncated,
          });
        } else {
          const clean = this.adapter.renderVerbatimLine(rawStr);
          let contentStr = `${clean.text}${suffix}`;
          if (maxCharsPerLine !== null && contentStr.length > maxCharsPerLine) {
            contentStr = sliceUtf16HeadSafe(contentStr, maxCharsPerLine);
            truncated = true;
          }
          lines.push({
            seq: r.seq,
            entryId: r.entryId,
            ts: r.ts ?? clean.ts ?? null,
            type: r.type,
            role: r.role ?? clean.role ?? null,
            isOnActiveBranch,
            branch,
            content: contentStr,
            verbatim: verbatimStr,
            truncated,
          });
        }
      }
    } finally {
      fs.closeSync(fd);
    }

    const subagents = this.db!
      .prepare(
        `SELECT id, agent_id AS agentId, agent_name AS agentName, turns, updated_at AS updatedAt
         FROM sessions WHERE parent_session = ? AND is_subagent = 1
         ORDER BY started_at ASC`,
      )
      .all(opts.sessionId) as Array<{
      id: string;
      agentId: string | null;
      agentName: string | null;
      turns: number;
      updatedAt: string | null;
    }>;

    return {
      sessionId: session.id,
      filePath: session.filePath,
      cwd: session.cwd,
      gitBranch: session.gitBranch,
      name: session.name,
      isSubagent: session.isSubagent === 1,
      parentSession: session.parentSession,
      agentId: session.agentId,
      agentName: session.agentName,
      subagents,
      totalTurns: Number(session.turns),
      branchCount: Number(session.branchCount),
      fromSeq,
      toSeq,
      returnedCount: lines.length,
      hasMore,
      nextFromSeq,
      hasMoreBefore,
      hasMoreAfter,
      lines,
    };
  }

  query(
    sql: string,
    opts?: { maxRows?: number; params?: ReadonlyArray<SQLInputValue> } | number,
    params?: ReadonlyArray<SQLInputValue>,
  ): QueryResult {
    this.ensureOpen();
    const maxRows = typeof opts === "number" ? opts : opts?.maxRows;
    const effectiveParams = params ?? (typeof opts === "object" ? opts?.params : undefined);
    const ro = openHardenedReadOnlyDb(this.dbPath);
    try {
      return runReadonlyQuery(ro, sql, maxRows, effectiveParams);
    } finally {
      try {
        ro.close();
      } catch {
        /* ignore */
      }
    }
  }

  getStats(): IndexStats {
    const db = this.ensureOpen();
    const fileCount = (db.prepare("SELECT COUNT(*) AS n FROM files").get() as { n: number }).n;
    const sessionCount = (
      db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }
    ).n;
    const subagentCount = (
      db.prepare("SELECT COUNT(*) AS n FROM sessions WHERE is_subagent = 1").get() as { n: number }
    ).n;
    const turnCount = (db.prepare("SELECT COUNT(*) AS n FROM turns").get() as { n: number }).n;
    const ftsTurnCount = (
      db.prepare("SELECT COUNT(*) AS n FROM turns_fts_docsize").get() as { n: number }
    ).n;
    const verRow = db
      .prepare("SELECT value FROM index_meta WHERE key = 'schema_version'")
      .get() as { value: string } | undefined;
    const lastSyncRow = db
      .prepare("SELECT MAX(last_sync_ms) AS m FROM files")
      .get() as { m: number | null };

    let dbSizeBytes = 0;
    try {
      dbSizeBytes = fs.statSync(this.dbPath).size;
    } catch {
      /* ignore */
    }

    return {
      dbPath: this.dbPath,
      sessionsDir: this.sessionsDir,
      projectsDir: this.projectsDir,
      schemaVersion: verRow?.value ?? null,
      fileCount: Number(fileCount),
      sessionCount: Number(sessionCount),
      subagentCount: Number(subagentCount),
      turnCount: Number(turnCount),
      ftsTurnCount: Number(ftsTurnCount),
      dbSizeBytes,
      lastSyncMs: lastSyncRow.m !== null ? Number(lastSyncRow.m) : null,
    };
  }
}
