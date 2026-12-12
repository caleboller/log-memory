/**
 * query.test.ts — 5-layer read-only SQL enforcement: lexer validation,
 * forbidden functions/TVFs/CTEs, hardened read-only connection, row/byte caps,
 * and schema_info discovery.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import { validateReadonlySql, maskSqlLiterals, HARD_MAX_ROWS } from "../src/query.ts";
import { openHardenedReadOnlyDb } from "../src/db.ts";
import { LogIndex } from "../src/indexer.ts";
import { buildSampleProjects, mkTmpDir, rmrf } from "./helpers.ts";

test("validateReadonlySql: accepts valid read-only queries, comments, and scalar replace()", () => {
  for (const sql of [
    "SELECT * FROM sessions",
    "select 1",
    "WITH x AS (SELECT 1 AS a) SELECT * FROM x",
    "VALUES (1, 2)",
    "EXPLAIN SELECT * FROM turns",
    "SELECT 1;",
    "  SELECT 1 -- trailing comment\n",
    "SELECT /* block comment */ 1",
    "SELECT 'DELETE FROM sessions; DROP TABLE turns' AS literal_text",
    "SELECT replace(content_text, 'a', 'b') FROM turns",
  ]) {
    assert.equal(validateReadonlySql(sql).ok, true, `should accept: ${sql}`);
  }
});

test("validateReadonlySql: rejects DML, DDL, PRAGMA, ATTACH, transactions, multi-statements, and empty input", () => {
  const bad = [
    "INSERT INTO sessions (id) VALUES ('x')",
    "UPDATE sessions SET name = 'x'",
    "DELETE FROM turns",
    "DROP TABLE sessions",
    "CREATE TABLE evil (a INT)",
    "ALTER TABLE sessions ADD COLUMN x TEXT",
    "REPLACE INTO sessions (id) VALUES ('x')",
    "PRAGMA journal_mode = WAL",
    "PRAGMA table_info(sessions)",
    "ATTACH DATABASE '/tmp/x.db' AS x",
    "DETACH DATABASE main",
    "BEGIN",
    "COMMIT",
    "ROLLBACK",
    "VACUUM",
    "REINDEX",
    "SELECT 1; DROP TABLE sessions",
    "SELECT 1; SELECT 2",
    "SELECT 1; -- comment\nINSERT INTO sessions (id) VALUES ('x')",
    "EXPLAIN DELETE FROM turns",
    "WITH x AS (SELECT 1) DELETE FROM turns",
    "",
    "   ",
    "SELECT 'unterminated string",
    "SELECT /* unterminated comment",
  ];
  for (const sql of bad) {
    assert.equal(validateReadonlySql(sql).ok, false, `should reject: ${sql}`);
  }
});

test("validateReadonlySql: blocks RECURSIVE CTEs, load_extension, pragma_* TVFs, and memory-DoS functions", () => {
  const attacks = [
    "WITH RECURSIVE cnt(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM cnt) SELECT * FROM cnt",
    "SELECT load_extension('/tmp/evil.so')",
    'SELECT "load_extension"(\'/tmp/evil.so\')',
    "SELECT * FROM pragma_table_info('sessions')",
    'SELECT * FROM "pragma_database_list"',
    "SELECT zeroblob(1000000000)",
    "SELECT randomblob(1000000000)",
    "SELECT printf('%999999999s', 'a')",
    "SELECT format('%999999999s', 'a')",
    'SELECT "printf"(\'%999999999s\', \'a\')',
    'SELECT "zeroblob"(1000000000)',
  ];
  for (const sql of attacks) {
    assert.equal(validateReadonlySql(sql).ok, false, `should block attack: ${sql}`);
  }
});

test("maskSqlLiterals blanks string literals, quoted identifiers, and comments", () => {
  const masked = maskSqlLiterals("SELECT 'secret' -- note\n/* block */ \"col\"");
  assert.doesNotMatch(masked, /secret/);
  assert.doesNotMatch(masked, /note/);
  assert.doesNotMatch(masked, /block/);
  assert.match(masked, /SELECT/);
});

test("openHardenedReadOnlyDb enforces readOnly, query_only=ON, trusted_schema=OFF, and blocks writes", () => {
  const tmp = mkTmpDir("clm-ro-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");
  buildSampleProjects(projectsDir);

  const idx = new LogIndex({ projectsDir, dbPath });
  idx.syncAll();
  idx.close();

  const ro = openHardenedReadOnlyDb(dbPath);
  try {
    const qo = ro.prepare("PRAGMA query_only").get() as { query_only: number };
    const ts = ro.prepare("PRAGMA trusted_schema").get() as { trusted_schema: number };
    assert.equal(Number(qo.query_only), 1);
    assert.equal(Number(ts.trusted_schema), 0);

    assert.throws(() => ro.exec("INSERT INTO sessions (id) VALUES ('evil')"), /readonly|read-only|not authorized/i);
    assert.throws(() => ro.exec("UPDATE sessions SET name = 'evil'"), /readonly|read-only|not authorized/i);
    assert.throws(() => ro.exec("CREATE TABLE z (a INT)"), /readonly|read-only|not authorized/i);

    const cnt = ro.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number };
    assert.equal(Number(cnt.n), 3);
  } finally {
    ro.close();
    rmrf(tmp);
  }
});

test("LogIndex.query enforces row caps, NaN cap defense, schema_info completeness, and clean error objects", () => {
  const tmp = mkTmpDir("clm-q-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");
  buildSampleProjects(projectsDir);

  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    idx.syncAll();

    // Valid analytics query
    const ok = idx.query(
      "SELECT cwd, COUNT(*) AS n FROM sessions WHERE is_subagent = 0 GROUP BY cwd ORDER BY cwd",
    );
    assert.equal(ok.ok, true);
    assert.equal(ok.rows.length, 2);
    assert.deepEqual(ok.columns, ["cwd", "n"]);

    // Row cap & truncated flag
    const capped = idx.query("SELECT rowid FROM turns", { maxRows: 2 });
    assert.equal(capped.ok, true);
    assert.equal(capped.rows.length, 2);
    assert.equal(capped.truncated, true);

    // NaN / huge maxRows cannot bypass HARD_MAX_ROWS
    const nanCap = idx.query("SELECT rowid FROM turns", { maxRows: Number.NaN });
    assert.equal(nanCap.ok, true);
    assert.ok(nanCap.rows.length <= HARD_MAX_ROWS);

    const hugeCap = idx.query("SELECT rowid FROM turns", { maxRows: 999999 });
    assert.equal(hugeCap.ok, true);
    assert.ok(hugeCap.rows.length <= HARD_MAX_ROWS);

    // schema_info lists Claude Code columns (git_branch, is_subagent, agent_name, is_on_active_branch)
    const info = idx.query("SELECT table_name, column_name FROM schema_info");
    assert.equal(info.ok, true);
    const cols = new Set(info.rows.map((r) => `${r.table_name}.${r.column_name}`));
    for (const expected of [
      "sessions.git_branch",
      "sessions.is_subagent",
      "sessions.agent_id",
      "sessions.agent_name",
      "sessions.parent_session",
      "turns.is_on_active_branch",
      "files.ino",
    ]) {
      assert.ok(cols.has(expected), `schema_info missing ${expected}`);
    }

    // Invalid SQL returns structured error instead of throwing
    const missingTbl = idx.query("SELECT * FROM no_such_table");
    assert.equal(missingTbl.ok, false);
    assert.match(missingTbl.error ?? "", /no such table/i);
  } finally {
    idx.close();
    rmrf(tmp);
  }
});
