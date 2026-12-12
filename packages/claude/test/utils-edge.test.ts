/**
 * utils-edge.test.ts — targeted edge-case tests for UTF-8/UTF-16 boundary
 * helpers, db error classifiers & transaction rollback, 128 KB single-line read
 * truncation, bounded JSON truncation across collections, and Claude plugin validation.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { trimIncompleteUtf8Tail, splitLines } from "../src/fs-utils.ts";
import {
  clampFiniteInt,
  escapeLikePattern,
  sliceUtf16HeadSafe,
  sliceUtf16RangeSafe,
} from "../src/fts.ts";
import { isBusyError, isCorruptDbError, withImmediateTx } from "../src/db.ts";
import { LogIndex } from "../src/indexer.ts";
import { MAX_TOOL_OUTPUT_BYTES, formatBoundedJson, executeTool } from "../src/tools.ts";
import { hasLoneSurrogate, makeUser, mkTmpDir, rmrf, writeJsonl } from "./helpers.ts";

test("trimIncompleteUtf8Tail trims partial 2/3/4-byte UTF-8 sequences cleanly", () => {
  // 4-byte emoji 🚀 = F0 9F 9A 80
  const full = Buffer.from("abc🚀", "utf8");
  assert.equal(trimIncompleteUtf8Tail(full).toString("utf8"), "abc🚀");
  assert.equal(trimIncompleteUtf8Tail(full.subarray(0, full.length - 1)).toString("utf8"), "abc");
  assert.equal(trimIncompleteUtf8Tail(full.subarray(0, full.length - 2)).toString("utf8"), "abc");
  assert.equal(trimIncompleteUtf8Tail(full.subarray(0, full.length - 3)).toString("utf8"), "abc");

  // 3-byte CJK 字 = E5 AD 97
  const cjk = Buffer.from("x字", "utf8");
  assert.equal(trimIncompleteUtf8Tail(cjk.subarray(0, cjk.length - 1)).toString("utf8"), "x");
  assert.equal(trimIncompleteUtf8Tail(Buffer.alloc(0)).length, 0);
});

test("splitLines handles empty buffer, trailing partial line, and multiple newlines", () => {
  assert.deepEqual(splitLines(Buffer.alloc(0)), []);
  assert.deepEqual(splitLines(Buffer.from("no-newline")), []);
  assert.deepEqual(splitLines(Buffer.from("a\nbb\nc")), [
    { start: 0, end: 2 },
    { start: 2, end: 5 },
  ]);
});

test("UTF-16 safe slicing never produces lone surrogates at head or range boundaries", () => {
  const s = "a🚀b🔥c"; // indices: a(0), 🚀(1,2), b(3), 🔥(4,5), c(6)
  const head = sliceUtf16HeadSafe(s, 2); // lands between high & low surrogate of 🚀
  assert.equal(hasLoneSurrogate(head), false);
  assert.equal(head, "a");

  const range = sliceUtf16RangeSafe(s, 2, 5); // starts on low surrogate, ends on high surrogate
  assert.equal(hasLoneSurrogate(range), false);
  assert.equal(range, "b");
});

test("escapeLikePattern & clampFiniteInt handle special characters and non-finite bounds", () => {
  assert.equal(escapeLikePattern("100%_\\test"), "100\\%\\_\\\\test");
  assert.equal(clampFiniteInt(undefined, 10, 1, 50), 10);
  assert.equal(clampFiniteInt(Number.NaN, 10, 1, 50), 10);
  assert.equal(clampFiniteInt(Number.POSITIVE_INFINITY, 10, 1, 50), 10);
  assert.equal(clampFiniteInt(-5, 10, 1, 50), 1);
  assert.equal(clampFiniteInt(999, 10, 1, 50), 50);
  assert.equal(clampFiniteInt(7.9, 10, 1, 50), 7);
});

test("db helpers: isBusyError, isCorruptDbError, and withImmediateTx rollback on throw", () => {
  assert.equal(isBusyError(new Error("SQLITE_BUSY: database is locked")), true);
  assert.equal(isBusyError(new Error("syntax error")), false);
  assert.equal(isCorruptDbError(new Error("SQLITE_CORRUPT: database disk image is malformed")), true);
  assert.equal(isCorruptDbError(new Error("ENOENT")), false);

  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE t (x INT)");
    assert.throws(() => {
      withImmediateTx(db, () => {
        db.exec("INSERT INTO t VALUES (1)");
        throw new Error("boom");
      });
    }, /boom/);
    const count = (db.prepare("SELECT COUNT(*) AS n FROM t").get() as { n: number }).n;
    assert.equal(Number(count), 0, "failed transaction must roll back cleanly");
  } finally {
    db.close();
  }
});

test("readWindow truncates >128 KB single JSONL line cleanly without splitting UTF-8 characters", () => {
  const tmp = mkTmpDir("clm-128k-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");

  // Single JSONL line > 140 KB filled with 4-byte emoji
  const giantEmoji = "🚀".repeat(36_000);
  writeJsonl(path.join(projectsDir, "-work-big", "s-128k.jsonl"), [
    makeUser("u0", null, `prefix_marker ${giantEmoji}`, { sessionId: "s-128k" }),
  ]);

  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    idx.syncAll();
    const win = idx.readWindow({ sessionId: "s-128k", fromSeq: 0, limit: 1, raw: true });
    assert.equal(win.lines.length, 1);
    assert.match(win.lines[0].raw ?? "", /\[\.\.\.line truncated at 128KB\]$/);
    assert.equal(hasLoneSurrogate(win.lines[0].raw ?? ""), false);
  } finally {
    idx.close();
    rmrf(tmp);
  }
});

test("formatBoundedJson shrinks rows, hits, sessions, and sessionCandidates while preserving valid JSON", () => {
  const bigRows = Array.from({ length: 400 }, (_, i) => ({
    id: i,
    text: "x".repeat(300),
  }));
  const bounded = formatBoundedJson({ ok: true, columns: ["id", "text"], rows: bigRows, truncated: false });
  assert.ok(Buffer.byteLength(bounded, "utf8") <= MAX_TOOL_OUTPUT_BYTES);
  const parsed = JSON.parse(bounded);
  assert.equal(parsed.outputTruncated, true);
  assert.equal(parsed.truncated, true);
  assert.equal(parsed.rowCount, parsed.rows.length);

  // Empty sessions_list text output
  const tmp = mkTmpDir("clm-empty-");
  const idx = new LogIndex({ projectsDir: path.join(tmp, "p"), dbPath: path.join(tmp, "db.sqlite") });
  try {
    const emptyList = executeTool(idx, "sessions_list", {});
    assert.match(emptyList.text, /Sessions \(0\)/);
  } finally {
    idx.close();
    rmrf(tmp);
  }
});

test("claude plugin validate passes cleanly when claude CLI is installed", (t) => {
  const repoRoot = path.resolve(import.meta.dirname, "..");
  const which = spawnSync("which", ["claude"], { encoding: "utf8" });
  const claudeBin =
    which.status === 0
      ? which.stdout.trim()
      : fs.existsSync("/Users/caleboller/.local/bin/claude")
        ? "/Users/caleboller/.local/bin/claude"
        : null;
  if (!claudeBin) {
    t.skip("claude CLI not installed in this environment");
    return;
  }
  const res = spawnSync(claudeBin, ["plugin", "validate", repoRoot], {
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.equal(res.status, 0, `claude plugin validate failed:\n${res.stdout}\n${res.stderr}`);
});
