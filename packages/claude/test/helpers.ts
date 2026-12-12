/**
 * helpers.ts — shared deterministic test helpers for claude-log-memory.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export function mkTmpDir(prefix = "clm-test-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function rmrf(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true });
}

export function writeJsonl(filePath: string, entries: Array<Record<string, unknown> | string>): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const body =
    entries.map((e) => (typeof e === "string" ? e : JSON.stringify(e))).join("\n") + "\n";
  fs.writeFileSync(filePath, body, "utf8");
}

export function makeUser(
  uuid: string,
  parentUuid: string | null,
  content: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "user",
    uuid,
    parentUuid,
    isSidechain: false,
    sessionId: "sess-default",
    cwd: "/work/app",
    gitBranch: "main",
    version: "2.1.346",
    timestamp: "2026-03-01T10:00:00.000Z",
    ...extra,
    message: { role: "user", content },
  };
}

export function makeAssistant(
  uuid: string,
  parentUuid: string | null,
  content: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    type: "assistant",
    uuid,
    parentUuid,
    isSidechain: false,
    sessionId: "sess-default",
    cwd: "/work/app",
    gitBranch: "main",
    version: "2.1.346",
    timestamp: "2026-03-01T10:01:00.000Z",
    ...extra,
    message: { role: "assistant", content },
  };
}

export function hasLoneSurrogate(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

export function buildSampleProjects(projectsDir: string): void {
  writeJsonl(path.join(projectsDir, "-work-billing", "sess-a.jsonl"), [
    makeUser("u1", null, "Investigate PgBouncer error PGPOOL_ERR_4419 in src/db/pool.ts:88", {
      sessionId: "sess-a",
      cwd: "/work/billing",
      gitBranch: "fix/pgbouncer",
      slug: "pgbouncer-fix",
      timestamp: "2026-02-01T10:00:00.000Z",
    }),
    makeAssistant("a1", "u1", "Set prepare: false in src/db/pool.ts:88 to fix PGPOOL_ERR_4419.", {
      sessionId: "sess-a",
      cwd: "/work/billing",
      gitBranch: "fix/pgbouncer",
      timestamp: "2026-02-01T10:01:00.000Z",
    }),
  ]);

  writeJsonl(path.join(projectsDir, "-work-billing", "sess-a", "subagents", "agent-sec1.jsonl"), [
    makeUser("su1", null, "Audit webhook HMAC verification.", {
      sessionId: "sess-a",
      isSidechain: true,
      agentId: "sec1",
      attributionAgent: "security-auditor",
      cwd: "/work/billing",
      gitBranch: "fix/pgbouncer",
      timestamp: "2026-02-01T10:02:00.000Z",
    }),
    makeAssistant("sa1", "su1", "Use crypto.timingSafeEqual instead of === on HMAC digests.", {
      sessionId: "sess-a",
      isSidechain: true,
      agentId: "sec1",
      attributionAgent: "security-auditor",
      cwd: "/work/billing",
      gitBranch: "fix/pgbouncer",
      timestamp: "2026-02-01T10:02:30.000Z",
    }),
  ]);

  writeJsonl(path.join(projectsDir, "-work-search", "sess-b.jsonl"), [
    makeUser("bu1", null, "Tune Tantivy BM25 parameters for product search.", {
      sessionId: "sess-b",
      cwd: "/work/search",
      gitBranch: "feat/bm25",
      slug: "tantivy-bm25",
      timestamp: "2026-03-10T14:00:00.000Z",
    }),
    makeAssistant("ba1", "bu1", "Locked in k1=1.35 and b=0.62 in crates/ranker/src/bm25.rs.", {
      sessionId: "sess-b",
      cwd: "/work/search",
      gitBranch: "feat/bm25",
      timestamp: "2026-03-10T14:05:00.000Z",
    }),
  ]);
}
