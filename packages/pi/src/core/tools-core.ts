// AUTO-GENERATED from packages/core/src/ — edit packages/core/src/ and run `npm run sync:core`.
/**
 * tools-core.ts — shared 50 KB UTF-8 / 2,000-line output bounding (both text
 * and structured JSON) plus token-efficient compact text formatters shared
 * across all harness tool layers.
 */

import type { ReadWindowResult, SearchResult, SessionRow } from "./indexer.ts";
import { sliceUtf16HeadSafe } from "./fts.ts";

export const MAX_TOOL_OUTPUT_BYTES = 50 * 1024;
export const MAX_TOOL_OUTPUT_LINES = 2000;

export function fitsOutputBudget(
  text: string,
  maxBytes = MAX_TOOL_OUTPUT_BYTES,
  maxLines = MAX_TOOL_OUTPUT_LINES,
): boolean {
  if (Buffer.byteLength(text, "utf8") > maxBytes) return false;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lines++;
      if (lines > maxLines) return false;
    }
  }
  return true;
}

export function boundTextOutput(
  text: string,
  maxBytes = MAX_TOOL_OUTPUT_BYTES,
  maxLines = MAX_TOOL_OUTPUT_LINES,
): string {
  if (fitsOutputBudget(text, maxBytes, maxLines)) return text;
  const lines = text.split("\n");
  const out: string[] = [];
  let bytes = 0;
  const softMaxBytes = maxBytes - 120;
  for (let i = 0; i < lines.length && i < maxLines - 2; i++) {
    const lineBytes = Buffer.byteLength(lines[i], "utf8") + 1;
    if (bytes + lineBytes > softMaxBytes) break;
    out.push(lines[i]);
    bytes += lineBytes;
  }
  out.push("[...output truncated at 50KB/2000 lines; narrow query or use from_seq/limit]");
  return out.join("\n");
}

/**
 * Serialize a structured JSON tool payload within 50 KB UTF-8 and 2,000 lines,
 * shrinking array collections cleanly (keeping valid JSON and synced counts).
 */
export function formatBoundedJson(
  payload: Record<string, unknown>,
  opts?: { pretty?: boolean; maxBytes?: number; maxLines?: number },
): string {
  const indent = opts?.pretty ? 2 : undefined;
  const maxBytes = opts?.maxBytes ?? MAX_TOOL_OUTPUT_BYTES;
  const maxLines = opts?.maxLines ?? MAX_TOOL_OUTPUT_LINES;

  const initial = JSON.stringify(payload, null, indent);
  if (fitsOutputBudget(initial, maxBytes, maxLines)) return initial;

  const clone: Record<string, unknown> = { ...payload };
  const arrayKeys = ["lines", "hits", "rows", "sessions", "sessionCandidates"] as const;

  for (const key of arrayKeys) {
    if (!Array.isArray(clone[key])) continue;
    const arr = clone[key] as unknown[];
    let lo = 0;
    let hi = arr.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const trial: Record<string, unknown> = {
        ...clone,
        [key]: arr.slice(0, mid),
        outputTruncated: true,
      };
      if (key === "lines") {
        trial.returnedCount = mid;
        trial.hasMore = true;
      } else if (key === "rows") {
        trial.rowCount = mid;
        trial.truncated = true;
      } else if (key === "sessions") {
        trial.count = mid;
      }
      const encoded = JSON.stringify(trial, null, indent);
      if (fitsOutputBudget(encoded, maxBytes, maxLines)) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    clone[key] = arr.slice(0, lo);
    clone.outputTruncated = true;
    if (key === "lines") {
      clone.returnedCount = lo;
      clone.hasMore = true;
    } else if (key === "rows") {
      clone.rowCount = lo;
      clone.truncated = true;
    } else if (key === "sessions") {
      clone.count = lo;
    }
    const candidate = JSON.stringify(clone, null, indent);
    if (fitsOutputBudget(candidate, maxBytes, maxLines)) return candidate;
  }

  return JSON.stringify(
    {
      outputTruncated: true,
      note: "Response exceeded 50KB/2000-line output budget; narrow your query or reduce limit.",
    },
    null,
    indent,
  );
}

function shortTs(ts: string | null): string {
  if (!ts) return "?";
  return ts.length >= 16 ? `${ts.slice(0, 10)} ${ts.slice(11, 16)}Z` : ts;
}

export function formatSessionsText(sessions: SessionRow[]): string {
  if (sessions.length === 0) return "Sessions (0): none found.";
  const out = [`Sessions (${sessions.length}):`];
  for (const s of sessions) {
    const parts = [s.id, shortTs(s.updatedAt ?? s.startedAt), `${s.turns}t`];
    if (s.branchCount > 1) parts.push(`${s.branchCount}br`);
    if (s.cwd) parts.push(`cwd=${s.cwd}`);
    if (s.gitBranch) parts.push(`git=${s.gitBranch}`);
    if (s.name) parts.push(`name=${s.name}`);
    if (s.isSubagent) {
      parts.push(`subagent=${s.agentName || s.agentId || "yes"} parent=${s.parentSession || "?"}`);
    }
    out.push(`- ${parts.join(" | ")}`);
  }
  return boundTextOutput(out.join("\n"));
}

export function formatSearchText(res: SearchResult): string {
  const out: string[] = [];
  const fbTag = res.usedFallback ? ` (fallback=${res.fallback})` : "";
  out.push(`Hits (${res.hits.length}${fbTag}):`);
  for (let i = 0; i < res.hits.length; i++) {
    const h = res.hits[i];
    const meta = [`s=${h.sessionId}`, `seq=${h.seq}`, shortTs(h.ts), h.role || h.type];
    if (h.cwd) meta.push(`cwd=${h.cwd}`);
    if (h.gitBranch && h.gitBranch !== "main") meta.push(`git=${h.gitBranch}`);
    if (h.isSubagent) {
      const who = h.agentName ? `${h.agentName}/${h.agentId || "?"}` : h.agentId || "?";
      meta.push(`SUBAGENT(${who} parent=${h.parentSession || "?"})`);
    }
    if (!h.isOnActiveBranch) meta.push("ABANDONED_BRANCH");
    out.push(`${i + 1}. ${meta.join(" | ")}`);
    const cleanSnip = h.snippet.replace(/\s+/g, " ").trim();
    out.push(`   ${cleanSnip.length > 260 ? `${sliceUtf16HeadSafe(cleanSnip, 257)}…` : cleanSnip}`);
  }

  if (res.usedSessionFallback && res.sessionCandidates && res.sessionCandidates.length > 0) {
    out.push("");
    out.push(`Session candidates (cross-turn rollup, ${res.sessionCandidates.length}):`);
    for (let i = 0; i < res.sessionCandidates.length; i++) {
      const c = res.sessionCandidates[i];
      const meta = [
        `s=${c.sessionId}`,
        shortTs(c.updatedAt ?? c.startedAt),
        `terms=[${c.matchedTerms.join(",")}]`,
        `seq=${c.seqRange[0]}..${c.seqRange[1]}`,
        `best=${c.bestSeq}/${c.totalTurns}`,
      ];
      if (c.cwd) meta.push(`cwd=${c.cwd}`);
      if (c.isSubagent) {
        const who = c.agentName ? `${c.agentName}/${c.agentId || "?"}` : c.agentId || "?";
        meta.push(`SUBAGENT(${who} parent=${c.parentSession || "?"})`);
      }
      out.push(`${i + 1}. ${meta.join(" | ")}`);
      out.push(`   ${c.matchSummary}`);
    }
  }

  return boundTextOutput(out.join("\n"));
}

export function formatReadText(res: ReadWindowResult): string {
  const hdr = [
    `Session: ${res.sessionId}`,
    `turns=${res.totalTurns}`,
    `showing=${res.returnedCount} (from=${res.fromSeq}${res.hasMore ? `, next=${res.nextFromSeq}` : ", end"})`,
  ];
  if (res.branchCount > 1) hdr.push(`branches=${res.branchCount}`);
  if (res.cwd) hdr.push(`cwd=${res.cwd}`);
  if (res.gitBranch) hdr.push(`git=${res.gitBranch}`);
  if (res.name) hdr.push(`name=${res.name}`);
  if (res.isSubagent) {
    const who = res.agentName ? `${res.agentName}/${res.agentId || "?"}` : res.agentId || "?";
    hdr.push(`SUBAGENT(${who} parent=${res.parentSession || "?"})`);
  }

  const out: string[] = [hdr.join(" | ")];
  if (res.subagents.length > 0) {
    out.push(
      `Child subagents: ${res.subagents.map((s) => `${s.id} (${s.agentName || s.agentId || "sub"}, ${s.turns}t)`).join("; ")}`,
    );
  }
  for (const l of res.lines) {
    const branchFlag = l.isOnActiveBranch ? "" : " ABANDONED_BRANCH";
    const body = l.raw ?? l.content ?? l.verbatim ?? "";
    out.push(`[${l.seq} ${shortTs(l.ts)} ${l.role || l.type}${branchFlag}] ${body}`);
  }
  return boundTextOutput(out.join("\n"));
}
