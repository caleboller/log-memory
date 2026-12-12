/**
 * mcp-cli.test.ts — tests for the zero-dependency MCP stdio server (newline and
 * Content-Length framing, fragmented pipe delivery, JSON-RPC error codes, all 4
 * tools in text & json modes, around_seq), operator CLI subcommands, and Claude
 * Code plugin manifest invariants.
 */
import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { LogIndex } from "../src/indexer.ts";
import { TOOL_DEFINITIONS, executeTool } from "../src/tools.ts";
import { buildSampleProjects, makeAssistant, makeUser, mkTmpDir, rmrf, writeJsonl } from "./helpers.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "src/cli.ts");

function runCli(args: string[], env: Record<string, string>, input?: string) {
  return spawnSync(process.execPath, ["--no-warnings", CLI_PATH, ...args], {
    input,
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 10_000,
  });
}

test("MCP stdio (newline framing): initialize, notifications, ping, tools/list annotations, and all 4 tools", () => {
  const tmp = mkTmpDir("clm-mcp-nl-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");
  buildSampleProjects(projectsDir);

  const requests = [
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "1" } },
    },
    { jsonrpc: "2.0", method: "notifications/initialized" }, // no response expected
    { jsonrpc: "2.0", id: 2, method: "ping" },
    { jsonrpc: "2.0", id: 3, method: "tools/list", params: {} },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "sessions_list", arguments: { cwd: "/work/billing" } } },
    { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "sessions_search", arguments: { query: "timingSafeEqual" } } },
    { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "sessions_read", arguments: { session_id: "sess-a" } } },
    { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "sessions_query", arguments: { sql: "SELECT COUNT(*) AS n FROM sessions" } } },
    { jsonrpc: "2.0", id: 8, method: "resources/list" },
    { jsonrpc: "2.0", id: 9, method: "prompts/list" },
  ];

  try {
    const proc = runCli(
      ["serve"],
      { CLAUDE_LOG_MEMORY_PROJECTS_DIR: projectsDir, CLAUDE_LOG_MEMORY_DB: dbPath },
      requests.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
    assert.equal(proc.status, 0, proc.stderr);
    const out = proc.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);

    // 9 responses (notification produced none)
    assert.equal(out.length, 9);

    const init = out[0].result as Record<string, unknown>;
    assert.equal(init.protocolVersion, "2024-11-05");
    assert.ok(typeof init.instructions === "string" && init.instructions.length > 0);

    const toolsRes = (out[2].result as { tools: typeof TOOL_DEFINITIONS }).tools;
    assert.equal(toolsRes.length, 4);
    for (const t of toolsRes) {
      assert.equal(t.annotations.readOnlyHint, true);
      assert.equal(t.annotations.destructiveHint, false);
      assert.equal(t.annotations.idempotentHint, true);
      assert.equal(t.annotations.openWorldHint, false);
    }

    // sessions_list text output
    const listText = (out[3].result as { content: Array<{ text: string }> }).content[0].text;
    assert.match(listText, /sess-a/);

    // sessions_search text output includes subagent agentName!
    const searchText = (out[4].result as { content: Array<{ text: string }> }).content[0].text;
    assert.match(searchText, /SUBAGENT\(security-auditor\/sec1 parent=sess-a\)/);

    // sessions_read text output lists child subagents
    const readText = (out[5].result as { content: Array<{ text: string }> }).content[0].text;
    assert.match(readText, /Child subagents: sess-a::agent-sec1 \(security-auditor/);

    // sessions_query compact JSON
    const queryObj = JSON.parse(
      (out[6].result as { content: Array<{ text: string }> }).content[0].text,
    );
    assert.equal(Number(queryObj.rows[0].n), 3);
  } finally {
    rmrf(tmp);
  }
});

test("MCP stdio (Content-Length framing & split chunks): parses LSP-framed requests and returns JSON-RPC error codes", async () => {
  const tmp = mkTmpDir("clm-mcp-cl-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");
  buildSampleProjects(projectsDir);

  const frame = (obj: unknown): string => {
    const body = typeof obj === "string" ? obj : JSON.stringify(obj);
    return `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n${body}`;
  };

  const wire =
    frame({ jsonrpc: "2.0", id: 1, method: "ping" }) +
    frame({ jsonrpc: "2.0", id: 2, method: "unknown/method" }) +
    frame("{broken json");

  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(process.execPath, ["--no-warnings", CLI_PATH], {
        env: {
          ...process.env,
          CLAUDE_LOG_MEMORY_PROJECTS_DIR: projectsDir,
          CLAUDE_LOG_MEMORY_DB: dbPath,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => (out += d.toString("utf8")));
      child.stderr.on("data", (d) => (err += d.toString("utf8")));
      child.on("close", (code) => {
        if (code !== 0) reject(new Error(`exit ${code}: ${err}`));
        else resolve(out);
      });

      // Deliver fragmented chunks across ticks to test stream reassembly
      const chunkSize = 11;
      for (let i = 0; i < wire.length; i += chunkSize) {
        child.stdin.write(wire.slice(i, i + chunkSize));
      }
      child.stdin.end();
    });

    // Parse Content-Length framed responses
    const responses: Array<Record<string, unknown>> = [];
    let rest = stdout;
    while (rest.length > 0) {
      const idx = rest.indexOf("\r\n\r\n");
      assert.ok(idx > 0, `expected Content-Length header in: ${rest}`);
      const m = /Content-Length:\s*(\d+)/i.exec(rest.slice(0, idx));
      assert.ok(m);
      const len = Number.parseInt(m[1], 10);
      const body = rest.slice(idx + 4, idx + 4 + len);
      responses.push(JSON.parse(body));
      rest = rest.slice(idx + 4 + len);
    }

    assert.equal(responses.length, 3);
    assert.deepEqual(responses[0].result, {});
    assert.equal((responses[1].error as { code: number }).code, -32601);
    assert.equal((responses[2].error as { code: number }).code, -32700);
  } finally {
    rmrf(tmp);
  }
});

test("executeTool: around_seq centers window, format='json' returns structured data, invalid args return isError=true", () => {
  const tmp = mkTmpDir("clm-around-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");

  const turns = Array.from({ length: 40 }, (_, i) =>
    i % 2 === 0
      ? makeUser(`u-${i}`, i === 0 ? null : `a-${i - 1}`, `Turn number ${i}`, { sessionId: "s-40" })
      : makeAssistant(`a-${i}`, `u-${i - 1}`, `Reply number ${i}`, { sessionId: "s-40" }),
  );
  writeJsonl(path.join(projectsDir, "-work-app", "s-40.jsonl"), turns);

  const idx = new LogIndex({ projectsDir, dbPath });
  try {
    idx.syncAll();
    const res = executeTool(idx, "sessions_read", {
      session_id: "s-40",
      around_seq: 25,
      limit: 10,
      format: "json",
    });
    assert.equal(res.isError, undefined);
    const parsed = JSON.parse(res.text);
    assert.equal(parsed.fromSeq, 20);
    assert.equal(parsed.returnedCount, 10);
    assert.equal(parsed.lines[0].seq, 20);
    assert.equal(parsed.lines[9].seq, 29);

    // Missing params & unknown tool return isError=true
    for (const [tool, args] of [
      ["sessions_search", {}],
      ["sessions_read", {}],
      ["sessions_query", {}],
      ["nonexistent_tool", {}],
    ] as const) {
      const err = executeTool(idx, tool, args as Record<string, unknown>);
      assert.equal(err.isError, true, `${tool} should return isError=true`);
    }
  } finally {
    idx.close();
    rmrf(tmp);
  }
});

test("CLI subcommands: sync, status, rebuild, search, --help, and unknown command exit code", () => {
  const tmp = mkTmpDir("clm-cli-");
  const projectsDir = path.join(tmp, "projects");
  const dbPath = path.join(tmp, "index.sqlite");
  buildSampleProjects(projectsDir);
  const env = { CLAUDE_LOG_MEMORY_PROJECTS_DIR: projectsDir, CLAUDE_LOG_MEMORY_DB: dbPath };

  try {
    const sync = runCli(["sync"], env);
    assert.equal(sync.status, 0, sync.stderr);
    assert.equal(JSON.parse(sync.stdout).stats.sessionCount, 3);

    const status = runCli(["status"], env);
    assert.equal(status.status, 0);
    assert.equal(JSON.parse(status.stdout).subagentCount, 1);

    const search = runCli(["search", "PGPOOL_ERR_4419"], env);
    assert.equal(search.status, 0);
    assert.equal(JSON.parse(search.stdout).hits[0].sessionId, "sess-a");

    const rebuild = runCli(["rebuild"], env);
    assert.equal(rebuild.status, 0);
    assert.equal(JSON.parse(rebuild.stdout).stats.sessionCount, 3);

    const help = runCli(["--help"], env);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /claude-log-memory/);

    const bad = runCli(["bogus-subcmd"], env);
    assert.equal(bad.status, 1);
  } finally {
    rmrf(tmp);
  }
});

test("plugin packaging invariants: zero runtime deps, valid plugin.json, no claude- prefix, SKILL.md present", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(pkg.dependencies, undefined, "package must have zero runtime dependencies");

  const manifest = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, ".claude-plugin/plugin.json"), "utf8"),
  );
  assert.equal(manifest.name, "log-memory");
  assert.ok(!manifest.name.startsWith("claude-"), "Claude Code plugin name cannot start with claude-");
  assert.ok(manifest.mcpServers["log-memory"]);
  assert.ok(fs.existsSync(path.join(REPO_ROOT, "skills/log-memory/SKILL.md")));
  assert.ok(!fs.existsSync(path.join(REPO_ROOT, "bin")), "no bin/ directory (claude.ai directory rule)");
});
