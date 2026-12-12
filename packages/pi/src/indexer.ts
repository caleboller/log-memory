/**
 * indexer.ts — Pi harness facade over shared core/indexer.ts (CoreLogIndex).
 * Preserves 100% backwards-compatible exports, SyncSummary shape, and types
 * for pi-log-memory and all 81 Pi tests.
 */

import type { SQLInputValue } from "node:sqlite";
import {
  CoreLogIndex,
  DEFAULT_READ_MAX_LINES,
  buildFallbackFtsQuery,
  buildFtsQuery,
  buildSessionFallbackQuery,
  extractRelaxedTerms,
  type CoreLogIndexOptions,
  type IndexStats,
  type ReadWindowResult,
  type SearchHit,
  type SearchResult,
  type SessionCandidate,
  type SessionRow as CoreSessionRow,
  type SyncResult,
} from "./core/indexer.ts";
import { openHardenedReadOnlyDb } from "./core/db.ts";
import { deriveSessionIdFromFilename, piAdapter, projectSlug } from "./adapter.ts";

export {
  DEFAULT_READ_MAX_LINES,
  openHardenedReadOnlyDb,
  buildFallbackFtsQuery,
  buildFtsQuery,
  buildSessionFallbackQuery,
  extractRelaxedTerms,
  deriveSessionIdFromFilename,
  projectSlug,
};

export const DEFAULT_SESSION_FALLBACK_MIN_HITS = 3;
export const DEFAULT_SESSION_FALLBACK_LIMIT = 5;
export const HARD_MAX_SESSION_FALLBACK_LIMIT = 20;

export type { IndexStats, ReadWindowResult, SearchHit, SearchResult, SessionCandidate };

export interface LogIndexOptions extends CoreLogIndexOptions {}

export interface SyncSummary {
  discovered: number;
  synced: string[];
  skippedUnchanged: number;
  rebuilt: string[];
  removed: string[];
  turnsAdded: number;
  treeRecomputes: number;
  durationMs: number;
  errors: Array<{ file: string; error: string }>;
}

export interface SessionRow extends Omit<CoreSessionRow, "version"> {
  version: number | null;
}

function toSyncSummary(r: SyncResult): SyncSummary {
  return {
    discovered: r.scanned,
    synced: r.syncedFiles,
    skippedUnchanged: r.unchanged,
    rebuilt: r.rebuiltFiles,
    removed: r.removedFiles,
    turnsAdded: r.turnsAdded,
    treeRecomputes: r.treesRecomputed,
    durationMs: r.durationMs,
    errors: r.fileErrors,
  };
}

export class LogIndex {
  private readonly core: CoreLogIndex;
  readonly dbPath: string;
  readonly sessionsDir: string;

  constructor(opts: LogIndexOptions = {}) {
    this.core = new CoreLogIndex(piAdapter, opts);
    this.dbPath = this.core.dbPath;
    this.sessionsDir = this.core.sessionsDir;
  }

  getDbPath(): string {
    return this.core.getDbPath();
  }

  getSessionsDir(): string {
    return this.core.getSessionsDir();
  }

  isSessionFallbackEnabled(): boolean {
    return this.core.isSessionFallbackEnabled();
  }

  getSessionFallbackMinHits(): number {
    return this.core.getSessionFallbackMinHits();
  }

  getSessionFallbackLimit(): number {
    return this.core.getSessionFallbackLimit();
  }

  open(): void {
    this.core.open();
  }

  close(): void {
    this.core.close();
  }

  reopen(): void {
    this.core.reopen();
  }

  readOnlyDb() {
    return this.core.readOnlyDb();
  }

  syncAll(): SyncSummary {
    return toSyncSummary(this.core.syncAll());
  }

  async syncAllAsync(): Promise<SyncSummary> {
    return toSyncSummary(await this.core.syncAllAsync());
  }

  deltaSync(): SyncSummary {
    return toSyncSummary(this.core.deltaSync());
  }

  syncFile(filePath: string) {
    return this.core.syncFile(filePath);
  }

  rebuild(): SyncSummary {
    return toSyncSummary(this.core.rebuild());
  }

  listSessions(opts?: Parameters<CoreLogIndex["listSessions"]>[0]): SessionRow[] {
    return this.core.listSessions(opts).map((r) => ({
      ...r,
      version:
        typeof r.version === "number"
          ? r.version
          : r.version !== null && /^\d+$/.test(r.version)
            ? Number(r.version)
            : null,
    }));
  }

  searchDetailed(opts: Parameters<CoreLogIndex["searchDetailed"]>[0]): SearchResult {
    return this.core.searchDetailed(opts);
  }

  search(opts: Parameters<CoreLogIndex["search"]>[0]): SearchHit[] {
    return this.core.search(opts);
  }

  readWindow(opts: Parameters<CoreLogIndex["readWindow"]>[0]): ReadWindowResult {
    try {
      return this.core.readWindow(opts);
    } catch (e) {
      if (e instanceof Error && e.message.startsWith("Unknown session:")) {
        throw new Error(`unknown session id: ${opts.sessionId}`);
      }
      throw e;
    }
  }

  query(
    sql: string,
    maxRows?: number | { maxRows?: number; params?: ReadonlyArray<SQLInputValue> },
    params?: ReadonlyArray<SQLInputValue>,
  ) {
    return this.core.query(sql, maxRows, params);
  }

  getStats(): IndexStats {
    return this.core.getStats();
  }
}
