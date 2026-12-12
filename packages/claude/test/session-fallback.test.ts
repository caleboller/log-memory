/**
 * session-fallback.test.ts — tests for relaxed term extraction, punctuation
 * fallback, cross-turn session-level BM25 rollup, starved multi-term rescue,
 * additive co-occurrence ranking, and filter composition.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as path from "node:path";
import {
  LogIndex,
  buildFallbackFtsQuery,
  buildFtsQuery,
  buildSessionFallbackQuery,
  extractRelaxedTerms,
} from "../src/indexer.ts";
import { makeAssistant, makeUser, mkTmpDir, rmrf, writeJsonl } from "./helpers.ts";

test("extractRelaxedTerms & buildSessionFallbackQuery strip stopwords, possessives, operators, and unsafe stars", () => {
  const terms = extractRelaxedTerms("What's Caroline's AND *broken ** prefix* OR NOT museum?");
  assert.ok(terms.includes("Caroline"));
  assert.ok(terms.includes("broken"));
  assert.ok(terms.includes("prefix*"));
  assert.ok(terms.includes("museum"));
  assert.ok(!terms.some((t) => /^(AND|OR|NOT|what)$/i.test(t)));

  // Cap at 12 terms
  const many = extractRelaxedTerms(
    "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron",
  );
  assert.equal(many.length, 12);

  // Stopword-only input falls back to raw tokens
  const stopOnly = extractRelaxedTerms("what is this");
  assert.ok(stopOnly.length > 0);

  const built = buildSessionFallbackQuery("zebra_worker quartz*");
  assert.ok(built);
  assert.equal(built.query, '"zebra_worker" OR quartz*');

  // Punctuation query builders
  assert.equal(buildFtsQuery('foo "bar baz"'), '"foo" "bar baz"');
  assert.equal(buildFallbackFtsQuery("src/db/pool.ts:88 (AND)"), '"src/db/pool.ts" "88"');
});

test("punctuation fallback handles file paths, line numbers, hyphens, and unbalanced quotes cleanly", () => {
  const tmp = mkTmpDir("clm-punc-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");

  writeJsonl(path.join(projectsDir, "-work-app", "s-punc.jsonl"), [
    makeUser("u1", null, "Fixed route-based bug at src/db/pool.ts:88 with --no-mmap-prefault", {
      sessionId: "s-punc",
    }),
  ]);

  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    idx.syncAll();
    for (const q of [
      "src/db/pool.ts:88",
      "route-based",
      '"route-based pool.ts',
      "--no-mmap-prefault",
    ]) {
      const res = idx.searchDetailed({ query: q });
      assert.ok(res.hits.length >= 1, `expected hit for punctuation query: ${q}`);
    }
  } finally {
    idx.close();
    rmrf(tmp);
  }
});

test("session fallback triggers on 0/thin turn hits, stays silent on rich hits, and respects disable flags", () => {
  const tmp = mkTmpDir("clm-fb-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");

  writeJsonl(path.join(projectsDir, "-work-app", "s-cross.jsonl"), [
    makeUser("u1", null, "Debugging the orion_reconciler daemon.", { sessionId: "s-cross" }),
    makeAssistant("a1", "u1", "Fix: set ADVISORY_LOCK_MS=14250.", { sessionId: "s-cross" }),
  ]);
  writeJsonl(path.join(projectsDir, "-work-app", "s-rich.jsonl"), [
    makeUser("r1", null, "common_widget hit one", { sessionId: "s-rich" }),
    makeAssistant("r2", "r1", "common_widget hit two", { sessionId: "s-rich" }),
    makeUser("r3", "r2", "common_widget hit three", { sessionId: "s-rich" }),
  ]);

  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    idx.syncAll();

    // Cross-turn query -> 0 single-turn hits -> triggers session fallback
    const fb = idx.searchDetailed({ query: "orion_reconciler ADVISORY_LOCK_MS" });
    assert.equal(fb.hits.length, 0);
    assert.equal(fb.usedSessionFallback, true);
    assert.equal(fb.sessionCandidates?.[0].sessionId, "s-cross");
    assert.equal(fb.sessionCandidates?.[0].matchedTerms.length, 2);

    // Per-call disable
    const disabled = idx.searchDetailed({
      query: "orion_reconciler ADVISORY_LOCK_MS",
      sessionFallback: false,
    });
    assert.equal(disabled.usedSessionFallback, false);
    assert.equal(disabled.sessionCandidates, undefined);

    // Rich hits (>= 3) do NOT trigger session fallback
    const rich = idx.searchDetailed({ query: "common_widget" });
    assert.equal(rich.hits.length, 3);
    assert.equal(rich.usedSessionFallback, false);
  } finally {
    idx.close();
    rmrf(tmp);
  }

  // Env var CLAUDE_LOG_MEMORY_SESSION_FALLBACK=0 disables by default
  const prev = process.env.CLAUDE_LOG_MEMORY_SESSION_FALLBACK;
  process.env.CLAUDE_LOG_MEMORY_SESSION_FALLBACK = "0";
  const envIdx = new LogIndex({ projectsDir, dbPath });
  try {
    assert.equal(envIdx.sessionFallbackDefault, false);
  } finally {
    envIdx.close();
    if (prev === undefined) delete process.env.CLAUDE_LOG_MEMORY_SESSION_FALLBACK;
    else process.env.CLAUDE_LOG_MEMORY_SESSION_FALLBACK = prev;
  }
});

test("starved-session rescue prevents 300-turn single-term spam from drowning out a multi-term gold session", () => {
  const tmp = mkTmpDir("clm-starve-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");

  // Background corpus so IDF reflects real multi-session distributions
  for (let b = 0; b < 20; b++) {
    writeJsonl(path.join(projectsDir, "-work-app", `s-bg-${b}.jsonl`), [
      makeUser(`bg-${b}`, null, `Unrelated engineering maintenance turn ${b} on module_${b}`, {
        sessionId: `s-bg-${b}`,
      }),
    ]);
  }

  // Spam session: 300 ultra-short turns matching ONLY "deploy" (crowds out LIMIT 250)
  const spamTurns = Array.from({ length: 300 }, (_, i) =>
    makeUser(`sp-${i}`, i === 0 ? null : `sp-${i - 1}`, "deploy", { sessionId: "s-spam" }),
  );
  writeJsonl(path.join(projectsDir, "-work-app", "s-spam.jsonl"), spamTurns);

  // Gold session: turns containing BOTH "deploy" and rare "kestrel_canary" across separate turns
  writeJsonl(path.join(projectsDir, "-work-app", "s-gold.jsonl"), [
    makeUser("g1", null, "Started the staging deploy pipeline check.", { sessionId: "s-gold" }),
    makeAssistant("g2", "g1", "Verified kestrel_canary rollback health check.", { sessionId: "s-gold" }),
  ]);

  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    idx.syncAll();
    const res = idx.searchDetailed({ query: "deploy kestrel_canary" });
    assert.equal(res.usedSessionFallback, true);
    assert.ok(res.sessionCandidates && res.sessionCandidates.length >= 1);
    assert.equal(
      res.sessionCandidates[0].sessionId,
      "s-gold",
      "multi-term gold session must be rescued and ranked #1 above 300-turn single-term spam",
    );
    assert.equal(res.sessionCandidates[0].matchedTerms.length, 2);
  } finally {
    idx.close();
    rmrf(tmp);
  }
});

test("additive per-turn BM25 ranks co-occurring multi-term sessions above scattered single-term sessions", () => {
  const tmp = mkTmpDir("clm-add-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");

  // Background corpus so rare terms have realistic positive IDF
  for (let b = 0; b < 15; b++) {
    writeJsonl(path.join(projectsDir, "-work-app", `s-bg-${b}.jsonl`), [
      makeUser(`bg-${b}`, null, `Routine unrelated build output number ${b}`, { sessionId: `s-bg-${b}` }),
    ]);
  }
  // Equal-length turns isolate additive BM25 from length-normalization bias
  writeJsonl(path.join(projectsDir, "-work-app", "s-scattered.jsonl"), [
    makeUser("sc1", null, "alpha_rare_term context word one two three", { sessionId: "s-scattered" }),
    makeAssistant("sc2", "sc1", "beta_rare_term context word one two three", { sessionId: "s-scattered" }),
  ]);
  writeJsonl(path.join(projectsDir, "-work-app", "s-cooccur.jsonl"), [
    makeUser("co1", null, "alpha_rare_term beta_rare_term context word one two", {
      sessionId: "s-cooccur",
    }),
  ]);

  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    idx.syncAll();
    // 3-term query with 0 exact hits forces session fallback; co-occurring turn gets additive BM25 boost
    const res = idx.searchDetailed({ query: "alpha_rare_term beta_rare_term missing_third_term" });
    assert.equal(res.usedSessionFallback, true);
    assert.equal(res.sessionCandidates?.[0].sessionId, "s-cooccur");
  } finally {
    idx.close();
    rmrf(tmp);
  }
});

test("session fallback honors cwd, gitBranch, activeBranchOnly, includeSubagents, and hydrates agentName", () => {
  const tmp = mkTmpDir("clm-fb-flt-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");

  writeJsonl(path.join(projectsDir, "-work-payments", "s-p1.jsonl"), [
    makeUser("u1", null, "Root prompt", { sessionId: "s-p1", cwd: "/work/payments", gitBranch: "main" }),
    makeAssistant("d1", "u1", "Abandoned phoenix_dead_a", { sessionId: "s-p1", cwd: "/work/payments", gitBranch: "main" }),
    makeAssistant("d2", "d1", "Abandoned phoenix_dead_b", { sessionId: "s-p1", cwd: "/work/payments", gitBranch: "main" }),
    makeAssistant("l1", "u1", "Active turn only", { sessionId: "s-p1", cwd: "/work/payments", gitBranch: "main" }),
  ]);

  writeJsonl(path.join(projectsDir, "-work-payments", "s-p1", "subagents", "agent-aud1.jsonl"), [
    makeUser("su1", null, "Inspect falcon_sub_a", {
      sessionId: "s-p1",
      isSidechain: true,
      agentId: "aud1",
      attributionAgent: "security-auditor",
      cwd: "/work/payments",
      gitBranch: "main",
    }),
    makeAssistant("sa1", "su1", "Found falcon_sub_b", {
      sessionId: "s-p1",
      isSidechain: true,
      agentId: "aud1",
      attributionAgent: "security-auditor",
      cwd: "/work/payments",
      gitBranch: "main",
    }),
  ]);

  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    idx.syncAll();

    // activeBranchOnly excludes abandoned-branch-only fallback match
    const deadFb = idx.searchDetailed({
      query: "phoenix_dead_a phoenix_dead_b",
      activeBranchOnly: true,
    });
    assert.equal(deadFb.usedSessionFallback, false);

    // Subagent fallback hydrates agentName + parentSession
    const subFb = idx.searchDetailed({ query: "falcon_sub_a falcon_sub_b", cwd: "/work/payments" });
    assert.equal(subFb.usedSessionFallback, true);
    assert.equal(subFb.sessionCandidates?.[0].isSubagent, true);
    assert.equal(subFb.sessionCandidates?.[0].agentName, "security-auditor");
    assert.equal(subFb.sessionCandidates?.[0].parentSession, "s-p1");

    // Wrong cwd filters it out
    const wrongCwd = idx.searchDetailed({ query: "falcon_sub_a falcon_sub_b", cwd: "/work/other" });
    assert.equal(wrongCwd.usedSessionFallback, false);

    // includeSubagents=false filters it out
    const noSub = idx.searchDetailed({
      query: "falcon_sub_a falcon_sub_b",
      includeSubagents: false,
    });
    assert.equal(noSub.usedSessionFallback, false);
  } finally {
    idx.close();
    rmrf(tmp);
  }
});
