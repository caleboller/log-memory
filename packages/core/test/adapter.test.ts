/**
 * adapter.test.ts — Verifies that any custom HarnessAdapter plugs directly
 * into CoreLogIndex with full FTS5 search, session fallback, DAG branching,
 * secret scrubbing, verbatim byte-offset reads, and read-only SQL.
 */

import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  CoreLogIndex,
  formatBoundedJson,
  formatReadText,
  formatSearchText,
  formatSessionsText,
  type HarnessAdapter,
} from "../src/index.ts";

function makeCustomAdapter(rootDir: string, dbFile: string): HarnessAdapter {
  return {
    name: "custom",
    defaultSessionsDir: () => rootDir,
    defaultDbPath: () => dbFile,
    maxDiscoveryDepth: 1,
    inspectFilePath(filePath: string) {
      return {
        projectSlug: path.basename(path.dirname(filePath)),
        isSubagentPath: false,
        parentSessionFromPath: null,
        agentIdFromPath: null,
        baseSessionId: path.basename(filePath, ".jsonl"),
      };
    },
    parseLine(rawLine, ctx) {
      const obj = JSON.parse(rawLine) as {
        id: string;
        parent?: string | null;
        role: string;
        text: string;
        ts?: string;
        cwd?: string;
      };
      return {
        ok: true,
        type: "message",
        entryId: obj.id ?? `line-${ctx.seq}`,
        parentId: obj.parent !== undefined ? obj.parent : ctx.prevEntryId,
        ts: obj.ts ?? null,
        role: obj.role,
        toolName: null,
        content: obj.text,
        isTurn: true,
        searchable: obj.text.trim().length > 0,
        sessionMeta: obj.cwd ? { cwd: obj.cwd } : undefined,
      };
    },
    truncateContent: (s) => s,
    renderVerbatimLine(rawLine) {
      const obj = JSON.parse(rawLine) as { role?: string; text?: string; ts?: string };
      return { role: obj.role ?? null, ts: obj.ts ?? null, text: obj.text ?? rawLine };
    },
  };
}

test("CoreLogIndex works end-to-end with a minimal custom HarnessAdapter", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "lm-core-custom-"));
  const sessionsDir = path.join(tmp, "sessions");
  const dbPath = path.join(tmp, "index.sqlite");
  fs.mkdirSync(path.join(sessionsDir, "proj-alpha"), { recursive: true });

  const secret = "sk-ant-api03-TESTSECRETVALUE1234567890abcdef";
  const filePath = path.join(sessionsDir, "proj-alpha", "custom-1.jsonl");
  const lines = [
    JSON.stringify({
      id: "t1",
      parent: null,
      role: "user",
      text: `Configure cobalt_gateway with token ${secret}`,
      ts: "2026-04-01T10:00:00.000Z",
      cwd: "/work/alpha",
    }),
    JSON.stringify({
      id: "t2",
      parent: "t1",
      role: "assistant",
      text: "Abandoned approach using legacy_proxy",
      ts: "2026-04-01T10:01:00.000Z",
    }),
    JSON.stringify({
      id: "t3",
      parent: "t1",
      role: "assistant",
      text: "Active approach using quantum_router on port 9443",
      ts: "2026-04-01T10:02:00.000Z",
    }),
  ];
  fs.writeFileSync(filePath, `${lines.join("\n")}\n`, "utf8");

  const adapter = makeCustomAdapter(sessionsDir, dbPath);
  const idx = new CoreLogIndex(adapter);
  try {
    const sync = idx.syncAll();
    assert.equal(sync.scanned, 1);
    assert.equal(sync.turnsAdded, 3);
    assert.equal(sync.errors.length, 0);

    // Secrets scrubbed from FTS & SQL
    assert.equal(idx.search({ query: "TESTSECRETVALUE1234567890abcdef" }).length, 0);

    // DAG active-branch filtering works out of the box
    assert.equal(idx.search({ query: "legacy_proxy", activeBranchOnly: true }).length, 0);
    assert.equal(idx.search({ query: "quantum_router", activeBranchOnly: true }).length, 1);

    // Cross-turn session fallback works out of the box
    const fb = idx.searchDetailed({ query: "cobalt_gateway quantum_router" });
    assert.equal(fb.usedSessionFallback, true);
    assert.equal(fb.sessionCandidates?.[0]?.sessionId, "custom-1");

    // Verbatim read preserves raw source (never mutates JSONL)
    const win = idx.readWindow({ sessionId: "custom-1", fromSeq: 0, limit: 10 });
    assert.equal(win.returnedCount, 3);
    assert.ok(win.lines[0].content?.includes(secret));

    // Read-only SQL + shared tool formatters work cleanly
    const sqlRes = idx.query("SELECT id, branch_count FROM sessions");
    assert.equal(sqlRes.rows.length, 1);
    assert.equal(sqlRes.rows[0].branch_count, 2);
    assert.match(formatSessionsText(idx.listSessions()), /custom-1/);
    assert.match(formatSearchText(fb), /Session candidates/);
    assert.match(formatReadText(win), /Session: custom-1/);
    assert.doesNotThrow(() => JSON.parse(formatBoundedJson({ ok: true, rows: sqlRes.rows })));
  } finally {
    idx.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
