/**
 * indexer.ts — Claude Code facade over shared core/indexer.ts (CoreLogIndex).
 */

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
  type SessionRow,
  type SyncResult,
  type VerbatimLine,
} from "./core/indexer.ts";
import { claudeAdapter, defaultDbPath, defaultProjectsDir } from "./adapter.ts";

export {
  DEFAULT_READ_MAX_LINES,
  buildFtsQuery,
  buildFallbackFtsQuery,
  extractRelaxedTerms,
  buildSessionFallbackQuery,
  defaultProjectsDir,
  defaultDbPath,
};

export type {
  IndexStats,
  ReadWindowResult,
  SearchHit,
  SearchResult,
  SessionCandidate,
  SessionRow,
  SyncResult,
  VerbatimLine,
};

export interface LogIndexOptions extends CoreLogIndexOptions {}

export class LogIndex extends CoreLogIndex {
  constructor(opts: LogIndexOptions = {}) {
    super(claudeAdapter, opts);
  }
}
