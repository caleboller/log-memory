/**
 * indexer.test.ts — comprehensive tests for LogIndex discovery, subagents,
 * parentUuid DAG branch tracking, incremental sync, inode replacement,
 * FTS5 external-content delete integrity, WAL-safe rebuild, snippet centering,
 * readWindow pagination, and search/list filters.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { LogIndex } from "../src/indexer.ts";
import { inspectClaudeFilePath } from "../src/fs-utils.ts";
import { makeSnippet } from "../src/fts.ts";
import { buildSampleProjects, makeAssistant, makeUser, mkTmpDir, rmrf, writeJsonl } from "./helpers.ts";

test("full sync discovers main sessions, nested subagents, and flat files", () => {
  const tmp = mkTmpDir("clm-idx-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");
  buildSampleProjects(projectsDir);
  // Also add a flat top-level session JSONL
  writeJsonl(path.join(projectsDir, "flat-session.jsonl"), [
    makeUser("fu1", null, "Flat session turn", { sessionId: "flat-session", cwd: "/work/flat" }),
  ]);

  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    const res = idx.syncAll();
    assert.equal(res.scanned, 4);
    assert.equal(res.rebuilt, 4);
    assert.equal(res.errors.length, 0);

    const stats = idx.getStats();
    assert.equal(stats.fileCount, 4);
    assert.equal(stats.sessionCount, 4);
    assert.equal(stats.subagentCount, 1);
    assert.equal(stats.turnCount, 7);
    assert.equal(stats.ftsTurnCount, 7);
    assert.ok(stats.dbSizeBytes > 0);
  } finally {
    idx.close();
    rmrf(tmp);
  }
});

test("inspectClaudeFilePath parses main sessions and nested subagents cleanly", () => {
  const main = inspectClaudeFilePath("/x/projects/-work-api/sess-1.jsonl", "/x/projects");
  assert.equal(main.isSubagentPath, false);
  assert.equal(main.projectSlug, "-work-api");
  assert.equal(main.baseSessionId, "sess-1");

  const sub = inspectClaudeFilePath(
    "/x/projects/-work-api/sess-1/subagents/agent-sec01.jsonl",
    "/x/projects",
  );
  assert.equal(sub.isSubagentPath, true);
  assert.equal(sub.projectSlug, "-work-api");
  assert.equal(sub.parentSessionFromPath, "sess-1");
  assert.equal(sub.agentIdFromPath, "sec01");
  assert.equal(sub.baseSessionId, "sess-1::agent-sec01");
});

test("parentUuid DAG: linear append skips recompute, rewind branch flips is_on_active_branch, cycle guard terminates", () => {
  const tmp = mkTmpDir("clm-dag-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");
  const filePath = path.join(projectsDir, "-work-app", "s-dag.jsonl");

  writeJsonl(filePath, [
    makeUser("u1", null, "Root prompt about caching", { sessionId: "s-dag" }),
    makeAssistant("a-dead-1", "u1", "Abandoned draft using memcached_v1", { sessionId: "s-dag" }),
  ]);

  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    const s1 = idx.syncAll();
    assert.equal(s1.treesRecomputed, 0);

    // Linear append on active leaf -> no branch recompute needed
    fs.appendFileSync(
      filePath,
      JSON.stringify(
        makeUser("u-dead-2", "a-dead-1", "Follow-up on abandoned memcached_v1 branch", {
          sessionId: "s-dag",
        }),
      ) + "\n",
    );
    const s2 = idx.deltaSync();
    assert.equal(s2.synced, 1);
    assert.equal(s2.treesRecomputed, 0);

    // Rewind to u1 (branch event!) -> recomputes DAG flags
    fs.appendFileSync(
      filePath,
      JSON.stringify(
        makeAssistant("a-live-1", "u1", "Shipped redis_sliding_v2 on active branch", {
          sessionId: "s-dag",
        }),
      ) + "\n",
    );
    const s3 = idx.deltaSync();
    assert.equal(s3.synced, 1);
    assert.equal(s3.treesRecomputed, 1);

    const sessions = idx.listSessions();
    assert.equal(sessions[0].branchCount, 2);
    assert.equal(sessions[0].activeLeafId, "a-live-1");

    // Search sees dead branch marked isOnActiveBranch=false, excluded by activeBranchOnly
    const allDead = idx.searchDetailed({ query: "memcached_v1" });
    assert.equal(allDead.hits.length, 2);
    assert.ok(allDead.hits.every((h) => h.isOnActiveBranch === false));

    const activeDead = idx.searchDetailed({ query: "memcached_v1", activeBranchOnly: true });
    assert.equal(activeDead.hits.length, 0);

    const activeLive = idx.searchDetailed({ query: "redis_sliding_v2", activeBranchOnly: true });
    assert.equal(activeLive.hits.length, 1);
    assert.equal(activeLive.hits[0].isOnActiveBranch, true);

    // Corrupted parentUuid cycle does not hang recomputeTreeFlags
    writeJsonl(path.join(projectsDir, "-work-app", "s-cycle.jsonl"), [
      makeUser("c1", "c2", "Cycle node 1", { sessionId: "s-cycle" }),
      makeAssistant("c2", "c1", "Cycle node 2", { sessionId: "s-cycle" }),
    ]);
    const s4 = idx.deltaSync();
    assert.equal(s4.errors.length, 0);
  } finally {
    idx.close();
    rmrf(tmp);
  }
});

test("incremental sync: appends without duplicating, holds partial trailing line, handles non-newline JSON + bare newline", () => {
  const tmp = mkTmpDir("clm-inc-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");
  const filePath = path.join(projectsDir, "-work-app", "s-inc.jsonl");

  writeJsonl(filePath, [makeUser("u1", null, "First line alpha_one", { sessionId: "s-inc" })]);

  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    idx.syncAll();
    assert.equal(idx.getStats().turnCount, 1);

    // Append incomplete/truncated JSON without newline -> must NOT be consumed yet
    fs.appendFileSync(filePath, '{"type":"assistant","uuid":"a2","message":{"role":"assistant","con');
    const partial = idx.deltaSync();
    assert.equal(partial.turnsAdded, 0);
    assert.equal(idx.getStats().turnCount, 1);

    // Idle sync with same partial trailing bytes stays unchanged
    const idlePartial = idx.deltaSync();
    assert.equal(idlePartial.unchanged, 1);

    // Complete the JSON object WITHOUT trailing newline -> consumed immediately
    fs.appendFileSync(filePath, 'tent":"Second line beta_two"}}');
    const completed = idx.deltaSync();
    assert.equal(completed.turnsAdded, 1);
    assert.equal(idx.getStats().turnCount, 2);

    // Later append starts with bare newline + third line -> seq stays clean (FIND-10)
    fs.appendFileSync(
      filePath,
      "\n" + JSON.stringify(makeUser("u3", "a2", "Third line gamma_three", { sessionId: "s-inc" })) + "\n",
    );
    const s3 = idx.deltaSync();
    assert.equal(s3.turnsAdded, 1);
    assert.equal(idx.getStats().turnCount, 3);
    assert.equal(idx.searchDetailed({ query: "gamma_three" }).hits.length, 1);
  } finally {
    idx.close();
    rmrf(tmp);
  }
});

test("truncated file, atomic inode replacement with larger file, and deleted file stay consistent with FTS5", () => {
  const tmp = mkTmpDir("clm-mut-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");
  const filePath = path.join(projectsDir, "-work-app", "s-mut.jsonl");

  writeJsonl(filePath, [
    { type: "system", subtype: "turn_duration", uuid: "sys1", sessionId: "s-mut" },
    { type: "system", subtype: "turn_duration", uuid: "sys2", sessionId: "s-mut" },
    makeUser("u1", "sys2", "Original unique_orig_term in session", { sessionId: "s-mut" }),
    makeAssistant("a1", "u1", "Second turn original_reply_term", { sessionId: "s-mut" }),
  ]);

  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    idx.syncAll();
    assert.equal(idx.getStats().turnCount, 4);
    assert.equal(idx.getStats().ftsTurnCount, 2); // 2 unindexed system rows excluded

    // Truncate/rewrite to smaller file -> triggers rebuild & clean FTS5 delete with >=2 unindexed rows
    writeJsonl(filePath, [makeUser("u-rew", null, "Rewritten shorter_term", { sessionId: "s-mut" })]);
    const r1 = idx.deltaSync();
    assert.equal(r1.rebuilt, 1);
    assert.equal(idx.searchDetailed({ query: "unique_orig_term" }).hits.length, 0);
    assert.equal(idx.searchDetailed({ query: "shorter_term" }).hits.length, 1);
    assert.equal(idx.getStats().ftsTurnCount, 1);

    // Atomic inode replacement with a STRICTLY LARGER file -> inode check forces rebuild
    const tmpFile = `${filePath}.tmp`;
    writeJsonl(tmpFile, [
      makeUser(
        "u-ino",
        null,
        "Inode replaced inode_brand_new_term with plenty of extra padding bytes so size grows strictly larger than prior version",
        { sessionId: "s-mut" },
      ),
    ]);
    fs.renameSync(tmpFile, filePath);
    const r2 = idx.deltaSync();
    assert.equal(r2.rebuilt, 1);
    assert.equal(idx.searchDetailed({ query: "shorter_term" }).hits.length, 0);
    assert.equal(idx.searchDetailed({ query: "inode_brand_new_term" }).hits.length, 1);

    // Delete file -> removed cleanly from files, sessions, turns, turns_fts_docsize
    fs.unlinkSync(filePath);
    const r3 = idx.deltaSync();
    assert.equal(r3.removed, 1);
    assert.equal(idx.getStats().fileCount, 0);
    assert.equal(idx.getStats().sessionCount, 0);
    assert.equal(idx.getStats().turnCount, 0);
    assert.equal(idx.getStats().ftsTurnCount, 0);

    // Verify SQLite FTS5 internal integrity check passes
    const ro = new DatabaseSync(dbPath);
    try {
      ro.exec("INSERT INTO turns_fts(turns_fts) VALUES('integrity-check');");
    } finally {
      ro.close();
    }
  } finally {
    idx.close();
    rmrf(tmp);
  }
});

test("WAL-safe rebuild resets healthy DB in-place without unlinking DB inode", () => {
  const tmp = mkTmpDir("clm-reb-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");
  buildSampleProjects(projectsDir);

  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    idx.syncAll();
    const inoBefore = fs.statSync(dbPath).ino;
    const res = idx.rebuild();
    const inoAfter = fs.statSync(dbPath).ino;
    assert.equal(inoAfter, inoBefore, "healthy rebuild must preserve DB inode");
    assert.equal(res.scanned, 3);
    assert.equal(idx.getStats().sessionCount, 3);
  } finally {
    idx.close();
    rmrf(tmp);
  }
});

test("duplicate sessionId across copied JSONL files is disambiguated without collision", () => {
  const tmp = mkTmpDir("clm-dup-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");

  writeJsonl(path.join(projectsDir, "-work-a", "copy1.jsonl"), [
    makeUser("u1", null, "Copy one content alpha_copy_one", { sessionId: "shared-uuid" }),
  ]);
  writeJsonl(path.join(projectsDir, "-work-b", "copy2.jsonl"), [
    makeUser("u1", null, "Copy two content beta_copy_two", { sessionId: "shared-uuid" }),
  ]);

  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    const res = idx.syncAll();
    assert.equal(res.errors.length, 0);
    assert.equal(idx.getStats().sessionCount, 2);
    assert.equal(idx.searchDetailed({ query: "alpha_copy_one" }).hits.length, 1);
    assert.equal(idx.searchDetailed({ query: "beta_copy_two" }).hits.length, 1);
    const ids = idx.listSessions().map((s) => s.id);
    assert.ok(ids.includes("shared-uuid"));
    assert.ok(ids.some((id) => id.startsWith("shared-uuid#")));
  } finally {
    idx.close();
    rmrf(tmp);
  }
});

test("monotonic updated_at and NUL byte handling in search queries", () => {
  const tmp = mkTmpDir("clm-ts-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");
  const filePath = path.join(projectsDir, "-work-app", "s-ts.jsonl");

  writeJsonl(filePath, [
    makeUser("u1", null, "Newer timestamp turn first", {
      sessionId: "s-ts",
      timestamp: "2026-04-10T12:00:00.000Z",
    }),
  ]);

  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    idx.syncAll();
    // Append an entry with an OLDER timestamp -> updated_at must NOT regress
    fs.appendFileSync(
      filePath,
      JSON.stringify(
        makeAssistant("a1", "u1", "Backdated note with canary_nul_token", {
          sessionId: "s-ts",
          timestamp: "2026-01-01T00:00:00.000Z",
        }),
      ) + "\n",
    );
    idx.deltaSync();
    assert.equal(idx.listSessions()[0].updatedAt, "2026-04-10T12:00:00.000Z");

    // NUL bytes in search query do not crash or poison FTS5
    const hits = idx.searchDetailed({ query: "canary_nul_token\u0000" });
    assert.equal(hits.hits.length, 1);
  } finally {
    idx.close();
    rmrf(tmp);
  }
});

test("makeSnippet centers on matched sentinel even inside bracket-heavy [tool-result] and [thinking] prefixes", () => {
  const prefix = "[tool-result Bash] " + "log line [0] [1] [2] ".repeat(30);
  const highlighted = `${prefix}\uE000PGPOOL_ERR_4419\uE001 tail context`;
  const snip = makeSnippet(highlighted, 40, 60);
  assert.match(snip, /\[PGPOOL_ERR_4419\]/);
  assert.ok(snip.startsWith("…"), "should center past the long prefix");
});

test("readWindow: pagination, activeBranchOnly skipping large abandoned gaps, raw vs clean verbatim, and child subagents", () => {
  const tmp = mkTmpDir("clm-rw-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");

  const entries: Array<Record<string, unknown>> = [
    makeUser("root", null, "Root turn seq 0", { sessionId: "s-big", cwd: "/work/app" }),
  ];
  let deadPrev = "root";
  for (let i = 1; i <= 40; i++) {
    const id = `dead-${i}`;
    entries.push(makeAssistant(id, deadPrev, `Abandoned turn ${i}`, { sessionId: "s-big" }));
    deadPrev = id;
  }
  entries.push(
    makeAssistant("live-1", "root", [
      { type: "thinking", thinking: "Keep clean", signature: "BASE64_SIG_STRIP_ME" },
      { type: "text", text: "Active branch turn after gap" },
    ], { sessionId: "s-big" }),
  );
  writeJsonl(path.join(projectsDir, "-work-app", "s-big.jsonl"), entries);
  writeJsonl(path.join(projectsDir, "-work-app", "s-big", "subagents", "agent-p1.jsonl"), [
    makeUser("su1", null, "Subagent check", {
      sessionId: "s-big",
      isSidechain: true,
      agentId: "p1",
      attributionAgent: "perf-profiler",
    }),
  ]);

  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    idx.syncAll();

    // activeBranchOnly with small limit=5 must skip the 40-turn abandoned gap and still find live-1!
    const activeWin = idx.readWindow({ sessionId: "s-big", limit: 5, activeBranchOnly: true });
    assert.equal(activeWin.lines.length, 2);
    assert.equal(activeWin.lines[0].seq, 0);
    assert.equal(activeWin.lines[1].seq, 41);
    assert.equal(activeWin.hasMore, false);
    assert.match(activeWin.lines[1].content ?? "", /Active branch turn after gap/);
    assert.doesNotMatch(activeWin.lines[1].content ?? "", /BASE64_SIG_STRIP_ME/);
    assert.equal(activeWin.subagents.length, 1);
    assert.equal(activeWin.subagents[0].agentName, "perf-profiler");

    // raw=true returns literal JSONL string from disk (including signature)
    const rawWin = idx.readWindow({ sessionId: "s-big", fromSeq: 41, limit: 1, raw: true });
    assert.match(rawWin.lines[0].raw ?? "", /BASE64_SIG_STRIP_ME/);

    // Paginate full file
    const page1 = idx.readWindow({ sessionId: "s-big", fromSeq: 0, limit: 10 });
    assert.equal(page1.returnedCount, 10);
    assert.equal(page1.hasMore, true);
    assert.equal(page1.nextFromSeq, 10);

    // Unknown session throws cleanly
    assert.throws(() => idx.readWindow({ sessionId: "does-not-exist" }), /Unknown session/);
  } finally {
    idx.close();
    rmrf(tmp);
  }
});

test("listSessions & searchDetailed filters: cwd, gitBranch, since, until, sort, includeSubagents, sessionId scoping", () => {
  const tmp = mkTmpDir("clm-flt-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");
  buildSampleProjects(projectsDir);
  // Add a newer billing session to test sort=newest/oldest and since/until
  writeJsonl(path.join(projectsDir, "-work-billing", "sess-c.jsonl"), [
    makeUser("cu1", null, "PgBouncer update: switched pool mode to session.", {
      sessionId: "sess-c",
      cwd: "/work/billing",
      gitBranch: "main",
      slug: "pgbouncer-v2",
      timestamp: "2026-04-01T10:00:00.000Z",
    }),
  ]);

  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    idx.syncAll();

    // listSessions filters
    assert.equal(idx.listSessions({ cwd: "/work/billing", includeSubagents: false }).length, 2);
    assert.equal(idx.listSessions({ cwd: "/work/billing", includeSubagents: true }).length, 3);
    assert.equal(idx.listSessions({ parentSession: "sess-a" }).length, 1);
    assert.equal(idx.listSessions({ gitBranch: "feat/bm25" }).length, 1);
    assert.equal(idx.listSessions({ nameContains: "pgbouncer" }).length, 2);
    assert.equal(idx.listSessions({ since: "2026-03-01", until: "2026-03-31" }).length, 1);

    // searchDetailed sort newest vs oldest
    const newest = idx.searchDetailed({ query: "PgBouncer", sort: "newest" });
    assert.equal(newest.hits[0].sessionId, "sess-c");
    const oldest = idx.searchDetailed({ query: "PgBouncer", sort: "oldest" });
    assert.equal(oldest.hits[0].sessionId, "sess-a");

    // searchDetailed sessionId includes its child subagents
    const scoped = idx.searchDetailed({ query: "timingSafeEqual", sessionId: "sess-a" });
    assert.equal(scoped.hits.length, 1);
    assert.equal(scoped.hits[0].isSubagent, true);
    assert.equal(scoped.hits[0].agentName, "security-auditor");

    // includeSubagents=false excludes subagent hits
    const noSub = idx.searchDetailed({ query: "timingSafeEqual", includeSubagents: false });
    assert.equal(noSub.hits.length, 0);

    // close() blocks operations until reopen()
    idx.close();
    assert.throws(() => idx.listSessions(), /closed/);
    idx.reopen();
    assert.ok(idx.listSessions().length >= 3);
  } finally {
    idx.close();
    rmrf(tmp);
  }
});
