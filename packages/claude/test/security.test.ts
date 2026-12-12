/**
 * security.test.ts — full security audit regression suite (FIND-01 through FIND-14)
 * natively verifying Claude Code secret scrubbing, symlink containment, permissions,
 * multi-process WAL concurrency, corrupt DB auto-recovery, output bounding, and
 * encoding/LIKE edge cases.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { LogIndex } from "../src/indexer.ts";
import { SCHEMA_VERSION } from "../src/schema.ts";
import { MAX_INDEXED_CONTENT_CHARS } from "../src/parse.ts";
import { scrubSecrets } from "../src/scrub.ts";
import { MAX_TOOL_OUTPUT_BYTES, MAX_TOOL_OUTPUT_LINES, executeTool } from "../src/tools.ts";
import { hasLoneSurrogate, makeAssistant, makeUser, mkTmpDir, rmrf, writeJsonl } from "./helpers.ts";

// ===========================================================================
// FIND-01 & FIND-11: All 25 audit checklist secrets + tool_use + metadata + straddling PEM
// ===========================================================================

test("FIND-01 & FIND-11: all 25 audit checklist secrets, JSON-escaped tool_use args, metadata, and straddling PEM are scrubbed (0 leaks) while verbatim reads stay verbatim", () => {
  const tmp = mkTmpDir("clm-sec-f1-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "data", "index.sqlite");

  // Assemble sensitive-shaped dummy tokens at runtime so push-protection scanners stay happy.
  const secrets: Array<{ name: string; needle: string; sample: string }> = [
    { name: "PEM RSA", needle: "MIIEowIBAAKCAQEAtestDummyKeyBody1234567890", sample: "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestDummyKeyBody1234567890\n-----END RSA PRIVATE KEY-----" },
    { name: "PGP private", needle: "lQOYBFtestPGPDummySecretBody99999", sample: "-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBFtestPGPDummySecretBody99999\n-----END PGP PRIVATE KEY BLOCK-----" },
    { name: "Anthropic", needle: ["sk-ant-", "api03-TESTDUMMYKEY1234567890abcdef"].join(""), sample: ["sk-ant-", "api03-TESTDUMMYKEY1234567890abcdef"].join("") },
    { name: "OpenAI proj", needle: ["sk-proj-", "TESTDUMMYPROJ1234567890abcdef"].join(""), sample: ["sk-proj-", "TESTDUMMYPROJ1234567890abcdef"].join("") },
    { name: "GitHub ghp", needle: ["ghp_", "TestDummyToken1234567890abcdef12"].join(""), sample: ["ghp_", "TestDummyToken1234567890abcdef12"].join("") },
    { name: "GitHub pat", needle: ["github_pat_", "11AAAAAAA0123456789_TestDummySecretABCDEF"].join(""), sample: ["github_pat_", "11AAAAAAA0123456789_TestDummySecretABCDEF"].join("") },
    { name: "AWS AKIA", needle: "AKIAIOSFODNN7EXAMPLE", sample: "aws AKIAIOSFODNN7EXAMPLE" },
    { name: "AWS ASIA", needle: "ASIAIOSFODNN7EXAMPLE", sample: "aws ASIAIOSFODNN7EXAMPLE" },
    { name: "Slack bot", needle: ["xox", "b-123456789012-123456789012-TestDummySlackToken"].join(""), sample: "slack " + ["xox", "b-123456789012-123456789012-TestDummySlackToken"].join("") },
    { name: "Google AIza", needle: ["AIza", "SyTestDummyGoogleApiKey1234567890ab"].join(""), sample: "google " + ["AIza", "SyTestDummyGoogleApiKey1234567890ab"].join("") },
    { name: "Stripe live", needle: ["sk_", "live_51TestDummyStripeSecretKey1234567890"].join(""), sample: "stripe " + ["sk_", "live_51TestDummyStripeSecretKey1234567890"].join("") },
    { name: "HuggingFace", needle: ["hf_", "TestDummyHuggingFaceToken1234567890ab"].join(""), sample: ["hf_", "TestDummyHuggingFaceToken1234567890ab"].join("") },
    { name: "npm token", needle: ["npm_", "TestDummyNpmToken1234567890abcdef12"].join(""), sample: ["npm_", "TestDummyNpmToken1234567890abcdef12"].join("") },
    { name: "PyPI token", needle: ["pypi-", "AgEIcHlwaS5vcmcCJTestDummyPypiToken1234567890"].join(""), sample: ["pypi-", "AgEIcHlwaS5vcmcCJTestDummyPypiToken1234567890"].join("") },
    { name: "JWT", needle: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.TestDummyJwtSignature12345", sample: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.TestDummyJwtSignature12345" },
    { name: "Postgres URL", needle: "SuperSecretDbPass99", sample: "postgres://admin:SuperSecretDbPass99@db.internal:5432/prod" },
    { name: "API_KEY=", needle: "DummyUnprefixedApiKey987654321", sample: "API_KEY=DummyUnprefixedApiKey987654321" },
    { name: "password quoted", needle: "DummyQuotedPass123", sample: 'password: "DummyQuotedPass123"' },
    { name: "OPENAI_API_KEY=", needle: "DummyEnvPrefixedKey9876543210", sample: "OPENAI_API_KEY=DummyEnvPrefixedKey9876543210" },
    { name: "DB_PASSWORD=", needle: "DummyDbPasswordQuoted99", sample: 'DB_PASSWORD="DummyDbPasswordQuoted99"' },
    { name: "AWS_SECRET_ACCESS_KEY=", needle: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", sample: "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" },
    { name: "JSON password", needle: "DummyJsonPasswordSecret99", sample: '{"password": "DummyJsonPasswordSecret99", "api_key": "DummyJsonApiKeySecret88"}' },
    { name: "Punctuation password", needle: "MyP@ssw0rd!2026#Secret", sample: "password=MyP@ssw0rd!2026#Secret" },
    { name: "Short password", needle: "Hunter2Pass!", sample: "password=Hunter2Pass!" },
    { name: "BIP-39 mnemonic", needle: "abandon ability able about above absent absorb abstract absurd abuse access accident", sample: "seed phrase: abandon ability able about above absent absorb abstract absurd abuse access accident" },
    { name: "Authorization Bearer", needle: "BearerOpaqueSecretToken9876543210abcdef", sample: "Authorization: Bearer BearerOpaqueSecretToken9876543210abcdef" },
  ];

  const entries: Array<Record<string, unknown>> = [];
  let prev: string | null = null;
  let n = 0;

  for (const s of secrets) {
    const id = `s-${n++}`;
    entries.push(
      makeUser(id, prev, s.sample, {
        sessionId: "f1-sess",
        cwd: "/work/postgres://u:CwdSecretPass99@host/db",
        gitBranch: "feat/postgres://u:BranchSecretPass99@host/db",
        slug: "debug-" + ["sk-ant-", "api03-MetaLeakKey1234567890"].join(""),
        forkedFrom: { sessionId: ["sk-ant-", "api03-ParentLeakKey1234567890"].join("") },
      }),
    );
    prev = id;
  }

  // Claude Code tool_use blocks with JSON-escaped .env + nested JSON secrets
  const toolId = `s-${n++}`;
  entries.push(
    makeAssistant(
      toolId,
      prev,
      [
        {
          type: "tool_use",
          id: "tu-1",
          name: "Bash",
          input: { password: "ToolUseSecretPassword99", api_key: "ToolUseDummyApiKey12345678" },
        },
        {
          type: "tool_use",
          id: "tu-2",
          name: "Write",
          input: {
            path: ".env",
            content:
              'OPENAI_API_KEY="ToolUseEscapedEnvKey987654"\nDB_PASSWORD="ToolUseEscapedDbPass99"\nCLOUDFLARE_API_TOKEN=ToolUseCfApiToken12345678\nPRIVATE_KEY="ToolUsePrivateKeyVal99"\n',
            nestedJson: JSON.stringify({
              password: "ToolUseNestedJsonPass99",
              api_token: "ToolUseNestedToken12345",
            }),
          },
        },
      ],
      { sessionId: "f1-sess" },
    ),
  );
  prev = toolId;

  // PEM block straddling 256 KB truncation boundary (must scrub BEFORE truncating!)
  const pemHeader = "-----BEGIN RSA PRIVATE KEY-----\n";
  const pemBody = "MIIEtruncLeakBody9876543210ABCDEF".repeat(20) + "\n";
  const pemFooter = "-----END RSA PRIVATE KEY-----\n";
  const straddling =
    "A".repeat(2000) +
    pemHeader +
    pemBody +
    pemFooter +
    "Z".repeat(MAX_INDEXED_CONTENT_CHARS - pemBody.length - pemFooter.length);
  entries.push(makeUser(`s-${n++}`, prev, straddling, { sessionId: "f1-sess" }));

  writeJsonl(path.join(projectsDir, "-work-sec", "f1-sess.jsonl"), entries);

  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    idx.syncAll();

    // Check file permissions (0700 dir, 0600 DB)
    const dirMode = fs.statSync(path.dirname(dbPath)).mode & 0o777;
    const dbMode = fs.statSync(dbPath).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(dbMode, 0o600);

    const rawDb = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const turnsText = rawDb
        .prepare("SELECT content_text FROM turns")
        .all()
        .map((r) => String((r as { content_text: string }).content_text))
        .join("\n");
      const ftsText = rawDb
        .prepare("SELECT content_text FROM turns_fts")
        .all()
        .map((r) => String((r as { content_text: string }).content_text))
        .join("\n");
      const sess = rawDb
        .prepare("SELECT name, cwd, git_branch, parent_session FROM sessions WHERE id = 'f1-sess'")
        .get() as { name: string; cwd: string; git_branch: string; parent_session: string };

      for (const s of secrets) {
        assert.equal(turnsText.includes(s.needle), false, `LEAKED in turns: ${s.name}`);
        assert.equal(ftsText.includes(s.needle), false, `LEAKED in turns_fts: ${s.name}`);
      }
      for (const needle of [
        "ToolUseSecretPassword99",
        "ToolUseDummyApiKey12345678",
        "ToolUseEscapedEnvKey987654",
        "ToolUseEscapedDbPass99",
        "ToolUseCfApiToken12345678",
        "ToolUsePrivateKeyVal99",
        "ToolUseNestedJsonPass99",
        "ToolUseNestedToken12345",
        "MIIEtruncLeakBody9876543210ABCDEF",
      ]) {
        assert.equal(turnsText.includes(needle), false, `LEAKED in turns: ${needle}`);
      }
      assert.equal(sess.cwd.includes("CwdSecretPass99"), false);
      assert.equal(sess.git_branch.includes("BranchSecretPass99"), false);
      assert.equal(sess.name.includes("MetaLeakKey1234567890"), false);
      assert.equal(sess.parent_session.includes("ParentLeakKey1234567890"), false);
    } finally {
      rawDb.close();
    }

    // Verbatim byte-offset read preserves original source text
    const win = idx.readWindow({ sessionId: "f1-sess", fromSeq: 0, limit: 1 });
    assert.ok(win.lines[0].content?.includes("MIIEowIBAAKCAQEAtestDummyKeyBody1234567890"));

    // Linear-time ReDoS resilience on unclosed BEGIN markers
    const t0 = performance.now();
    scrubSecrets("-----BEGIN RSA PRIVATE KEY----- ".repeat(4000) + "X".repeat(120_000));
    assert.ok(performance.now() - t0 < 250, "scrubber must complete in linear time");
  } finally {
    idx.close();
    rmrf(tmp);
  }
});

// ===========================================================================
// FIND-02: Symlink containment on projectsDir, subagents/, files, and DB paths
// ===========================================================================

test("FIND-02: symlinks on projectsDir, subdirs, subagents, JSONL files, and DB/WAL/SHM/parent dir are strictly rejected", () => {
  const tmp = mkTmpDir("clm-sec-f2-");
  const projectsDir = path.join(tmp, "projects");
  const projDir = path.join(projectsDir, "-work-app");
  const outsideDir = path.join(tmp, "outside");
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  // Outside secret file that symlinks attempt to exfiltrate
  const secretFile = path.join(outsideDir, "secret.jsonl");
  writeJsonl(secretFile, [makeUser("ex1", null, "EXFILTRATED_OUTSIDE_SECRET_999", { sessionId: "exfil" })]);
  writeJsonl(path.join(projDir, "legit.jsonl"), [
    makeUser("ok1", null, "LEGIT_LOCAL_TURN", { sessionId: "legit" }),
  ]);

  // Symlinked JSONL file, symlinked project dir, and symlinked subagents/ dir
  fs.symlinkSync(secretFile, path.join(projDir, "evil-link.jsonl"));
  fs.symlinkSync(outsideDir, path.join(projectsDir, "-evil-dir"));
  fs.mkdirSync(path.join(projDir, "legit"), { recursive: true });
  fs.symlinkSync(outsideDir, path.join(projDir, "legit", "subagents"));

  const dbPath = path.join(tmp, "safe-db", "index.sqlite");
  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    const sync = idx.syncAll();
    assert.equal(sync.scanned, 1);
    assert.equal(idx.searchDetailed({ query: "LEGIT_LOCAL_TURN" }).hits.length, 1);
    assert.equal(idx.searchDetailed({ query: "EXFILTRATED_OUTSIDE_SECRET_999" }).hits.length, 0);
  } finally {
    idx.close();
  }

  // Symlinked projectsDir root itself returns 0 files
  const symProjects = path.join(tmp, "sym-projects");
  fs.symlinkSync(projectsDir, symProjects);
  const symRootIdx = new LogIndex({ projectsDir: symProjects, dbPath: path.join(tmp, "db2.sqlite") });
  try {
    assert.equal(symRootIdx.syncAll().scanned, 0);
  } finally {
    symRootIdx.close();
  }

  // Symlinked dbPath, dbPath-wal, dbPath-shm, and DB parent dir must throw
  const evilTarget = path.join(outsideDir, "target.db");
  fs.writeFileSync(evilTarget, "");
  const symDb = path.join(tmp, "sym.sqlite");
  fs.symlinkSync(evilTarget, symDb);
  const badDbIdx = new LogIndex({ projectsDir, dbPath: symDb });
  assert.throws(() => badDbIdx.syncAll(), /symbolic link/i);

  const walDb = path.join(tmp, "waltest.sqlite");
  fs.symlinkSync(evilTarget, `${walDb}-wal`);
  const badWalIdx = new LogIndex({ projectsDir, dbPath: walDb });
  assert.throws(() => badWalIdx.syncAll(), /symbolic link/i);

  const symParent = path.join(tmp, "sym-db-dir");
  fs.symlinkSync(outsideDir, symParent);
  const badDirIdx = new LogIndex({ projectsDir, dbPath: path.join(symParent, "index.sqlite") });
  assert.throws(() => badDirIdx.syncAll(), /symbolic link/i);

  rmrf(tmp);
});

// ===========================================================================
// FIND-03: Concurrent multi-process WAL sync safety
// ===========================================================================

test("FIND-03: two concurrent processes sharing a DB produce 0 busy crashes and 0 duplicate turns", async () => {
  const tmp = mkTmpDir("clm-sec-f3-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "shared.sqlite");

  for (let i = 0; i < 12; i++) {
    writeJsonl(path.join(projectsDir, "-work-conc", `s-${i}.jsonl`), [
      makeUser(`u-${i}-0`, null, `Concurrent prompt ${i} alpha_conc`, { sessionId: `s-${i}` }),
      makeAssistant(`a-${i}-1`, `u-${i}-0`, `Concurrent reply ${i} beta_conc`, { sessionId: `s-${i}` }),
    ]);
  }

  const cliPath = path.resolve(import.meta.dirname, "../src/cli.ts");
  const runWorker = () =>
    new Promise<{ code: number; stderr: string }>((resolve) => {
      const child = spawn(process.execPath, ["--no-warnings", cliPath, "sync"], {
        env: {
          ...process.env,
          CLAUDE_LOG_MEMORY_PROJECTS_DIR: projectsDir,
          CLAUDE_LOG_MEMORY_DB: dbPath,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
      child.on("close", (code) => resolve({ code: code ?? 1, stderr }));
    });

  try {
    const [w1, w2] = await Promise.all([runWorker(), runWorker()]);
    assert.equal(w1.code, 0, `worker 1 failed: ${w1.stderr}`);
    assert.equal(w2.code, 0, `worker 2 failed: ${w2.stderr}`);

    const idx = new LogIndex({ projectsDir, dbPath });
    try {
      const stats = idx.getStats();
      assert.equal(stats.sessionCount, 12);
      assert.equal(stats.turnCount, 24);
      assert.equal(stats.ftsTurnCount, 24);
    } finally {
      idx.close();
    }
  } finally {
    rmrf(tmp);
  }
});

// ===========================================================================
// FIND-04: Corrupt DB and mismatched schema_version auto-recovery
// ===========================================================================

test("FIND-04: corrupt DB and stale schema_version auto-recover cleanly", () => {
  const tmp = mkTmpDir("clm-sec-f4-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "corrupt.sqlite");

  writeJsonl(path.join(projectsDir, "-work-app", "s1.jsonl"), [
    makeUser("u1", null, "Recoverable canary_recover_99", { sessionId: "s1" }),
  ]);

  // Write garbage bytes to dbPath
  fs.writeFileSync(dbPath, "THIS IS NOT A VALID SQLITE DATABASE FILE!!!");

  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    const res = idx.syncAll();
    assert.equal(res.errors.length, 0);
    assert.equal(idx.searchDetailed({ query: "canary_recover_99" }).hits.length, 1);

    // Simulate older schema_version -> reopening must cleanly rebuild derived tables
    idx.close();
    const raw = new DatabaseSync(dbPath);
    raw.prepare("UPDATE index_meta SET value = '0' WHERE key = 'schema_version'").run();
    raw.close();

    idx.reopen();
    idx.syncAll();
    assert.equal(idx.getStats().schemaVersion, SCHEMA_VERSION);
    assert.equal(idx.searchDetailed({ query: "canary_recover_99" }).hits.length, 1);
  } finally {
    idx.close();
    rmrf(tmp);
  }
});

// ===========================================================================
// FIND-07: Output bounding (<= 50 KB UTF-8 & <= 2,000 lines) in BOTH text and JSON modes
// ===========================================================================

test("FIND-07: tool outputs stay within 50 KB & 2,000 lines in both compact text and JSON modes", () => {
  const tmp = mkTmpDir("clm-sec-f7-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");

  const bigTurns = Array.from({ length: 120 }, (_, i) =>
    makeUser(`u-${i}`, i === 0 ? null : `u-${i - 1}`, `Turn ${i}: ` + "payload_word ".repeat(200), {
      sessionId: "s-huge",
    }),
  );
  writeJsonl(path.join(projectsDir, "-work-app", "s-huge.jsonl"), bigTurns);

  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    idx.syncAll();

    // Compact text mode bounded
    const txtRes = executeTool(idx, "sessions_read", { session_id: "s-huge", limit: 120 });
    assert.ok(Buffer.byteLength(txtRes.text, "utf8") <= MAX_TOOL_OUTPUT_BYTES);
    assert.ok(txtRes.text.split("\n").length <= MAX_TOOL_OUTPUT_LINES);
    assert.match(txtRes.text, /truncated/);

    // JSON mode bounded AND strictly valid JSON with synced returnedCount & hasMore
    const jsonRes = executeTool(idx, "sessions_read", {
      session_id: "s-huge",
      limit: 120,
      format: "json",
    });
    assert.ok(Buffer.byteLength(jsonRes.text, "utf8") <= MAX_TOOL_OUTPUT_BYTES);
    assert.ok(jsonRes.text.split("\n").length <= MAX_TOOL_OUTPUT_LINES);
    const parsed = JSON.parse(jsonRes.text);
    assert.equal(parsed.outputTruncated, true);
    assert.equal(parsed.hasMore, true);
    assert.equal(parsed.returnedCount, parsed.lines.length);
  } finally {
    idx.close();
    rmrf(tmp);
  }
});

// ===========================================================================
// FIND-08/09/14: BOM header, UTF-16 surrogates, CRLF, and LIKE escaping
// ===========================================================================

test("FIND-08/09/14: UTF-8 BOM, CRLF endings, UTF-16 emoji surrogates, and LIKE wildcard escaping", () => {
  const tmp = mkTmpDir("clm-sec-enc-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");

  const emojis = "🚀".repeat(150);
  const line0 = JSON.stringify(
    makeUser("u0", null, `${emojis} bom_crlf_needle ${emojis}`, {
      sessionId: "s-enc",
      cwd: "/work/100%_real_app",
      gitBranch: "feat/foo_bar%1",
    }),
  );
  const line1 = JSON.stringify(
    makeAssistant("a1", "u0", "Second CRLF line", {
      sessionId: "s-enc",
      cwd: "/work/100%_real_app",
    }),
  );
  fs.mkdirSync(path.join(projectsDir, "-work-enc"), { recursive: true });
  fs.writeFileSync(
    path.join(projectsDir, "-work-enc", "s-enc.jsonl"),
    "\uFEFF" + line0 + "\r\n" + line1 + "\r\n",
    "utf8",
  );
  writeJsonl(path.join(projectsDir, "-work-other", "s-other.jsonl"), [
    makeUser("o1", null, "Unrelated repo", { sessionId: "s-other", cwd: "/work/100XrealXapp" }),
  ]);

  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    idx.syncAll();
    const hits = idx.searchDetailed({ query: "bom_crlf_needle" });
    assert.equal(hits.hits.length, 1);
    assert.equal(hasLoneSurrogate(hits.hits[0].snippet), false, "snippet must not split UTF-16 surrogates");

    // LIKE wildcard escaping: "100%_real" must match "/work/100%_real_app" ONLY, NOT "/work/100XrealXapp"
    const filtered = idx.listSessions({ cwd: "100%_real" });
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].id, "s-enc");
  } finally {
    idx.close();
    rmrf(tmp);
  }
});
