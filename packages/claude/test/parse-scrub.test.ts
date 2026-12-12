/**
 * parse-scrub.test.ts — unit tests for Claude Code JSONL parsing, verbatim
 * rendering, noise filtering, content caps, and secret scrubbing.
 */
import test from "node:test";
import assert from "node:assert/strict";
import {
  MAX_INDEXED_CONTENT_CHARS,
  MAX_TOOL_INPUT_CHARS,
  MAX_TOOL_RESULT_CHARS,
  flattenMessageContent,
  parseLine,
  renderCleanVerbatimLine,
  truncateContent,
} from "../src/parse.ts";
import { scrubSecrets } from "../src/scrub.ts";

// ---------- parseLine ----------

test("parseLine: user string content and session metadata extraction", () => {
  const res = parseLine(
    JSON.stringify({
      type: "user",
      uuid: "u-1",
      parentUuid: null,
      sessionId: "s-100",
      cwd: "/work/api",
      gitBranch: "feat/oauth",
      slug: "oauth-pkce",
      version: "2.1.346",
      timestamp: "2026-03-01T10:00:00.000Z",
      message: { role: "user", content: "Implement PKCE S256 verifier" },
    }),
    { seq: 0 },
  );
  assert.equal(res.ok, true);
  assert.equal(res.isTurn, true);
  assert.equal(res.searchable, true);
  assert.equal(res.role, "user");
  assert.equal(res.entryId, "u-1");
  assert.equal(res.parentId, null);
  assert.equal(res.content, "Implement PKCE S256 verifier");
  assert.deepEqual(res.sessionMeta, {
    sessionId: "s-100",
    cwd: "/work/api",
    gitBranch: "feat/oauth",
    version: "2.1.346",
    name: "oauth-pkce",
    timestamp: "2026-03-01T10:00:00.000Z",
  });
});

test("parseLine: assistant blocks (thinking, redacted_thinking, tool_use, text, image)", () => {
  const res = parseLine(
    JSON.stringify({
      type: "assistant",
      uuid: "a-1",
      parentUuid: "u-1",
      timestamp: "2026-03-01T10:01:00.000Z",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Inspect token expiry", signature: "BASE64_SIG_NOISE_999" },
          { type: "redacted_thinking", data: "ENCRYPTED_BLOB_SHOULD_NOT_INDEX" },
          { type: "tool_use", id: "tu-1", name: "Grep", input: { pattern: "refreshToken", path: "src/" } },
          { type: "image", source: { type: "base64", data: "iVBORw0KGgo=" } },
          { type: "text", text: "Checking refresh token logic." },
        ],
      },
    }),
    { seq: 1 },
  );
  assert.equal(res.ok, true);
  assert.equal(res.role, "assistant");
  assert.equal(res.toolName, "Grep");
  assert.match(res.content, /\[thinking\] Inspect token expiry/);
  assert.match(res.content, /\[tool-call Grep \{"pattern":"refreshToken","path":"src\/"\}\]/);
  assert.match(res.content, /Checking refresh token logic\./);
  assert.doesNotMatch(res.content, /BASE64_SIG_NOISE_999/);
  assert.doesNotMatch(res.content, /ENCRYPTED_BLOB_SHOULD_NOT_INDEX/);
  assert.doesNotMatch(res.content, /iVBORw0KGgo/);
});

test("parseLine: pure tool_result user message classified as toolResult with error tag", () => {
  const res = parseLine(
    JSON.stringify({
      type: "user",
      uuid: "tr-1",
      parentUuid: "a-1",
      timestamp: "2026-03-01T10:01:05.000Z",
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu-1",
            tool_name: "Bash",
            is_error: true,
            content: [{ type: "text", text: "ECONNREFUSED 127.0.0.1:5432" }],
          },
        ],
      },
    }),
    { seq: 2 },
  );
  assert.equal(res.role, "toolResult");
  assert.equal(res.toolName, "Bash");
  assert.equal(res.searchable, true);
  assert.match(res.content, /\[tool-result Bash error\] ECONNREFUSED 127\.0\.0\.1:5432/);
});

test("parseLine: image-only user turn is stored but marked non-searchable", () => {
  const res = parseLine(
    JSON.stringify({
      type: "user",
      uuid: "img-1",
      parentUuid: null,
      message: { role: "user", content: [{ type: "image", source: { type: "base64", data: "AAA" } }] },
    }),
    { seq: 0 },
  );
  assert.equal(res.isTurn, true);
  assert.equal(res.searchable, false);
});

test("parseLine: toolUseResult stdout/stderr fallback when message.content is empty", () => {
  const res = parseLine(
    JSON.stringify({
      type: "user",
      uuid: "tr-fallback",
      parentUuid: "a-1",
      toolUseResult: { stdout: "42 tests passed", stderr: "warn: deprecated flag" },
      message: { role: "user", content: [] },
    }),
    { seq: 3 },
  );
  assert.equal(res.searchable, true);
  assert.match(res.content, /42 tests passed/);
  assert.match(res.content, /warn: deprecated flag/);
});

test("parseLine: compaction summary, compact_boundary, summary, custom-title, forkedFrom, subagent metadata", () => {
  const compact = parseLine(
    JSON.stringify({
      type: "user",
      uuid: "c-1",
      parentUuid: "prev",
      isCompactSummary: true,
      message: { role: "user", content: "Migrated billing jobs to NATS JetStream." },
    }),
    { seq: 10 },
  );
  assert.equal(compact.type, "compaction");
  assert.equal(compact.searchable, true);
  assert.match(compact.content, /^\[compaction-summary\] Migrated billing/);

  const boundary = parseLine(
    JSON.stringify({
      type: "system",
      subtype: "compact_boundary",
      uuid: "cb-1",
      parentUuid: "p-9",
      content: "Compacted 110k tokens",
    }),
    { seq: 11 },
  );
  assert.equal(boundary.type, "system:compact_boundary");
  assert.equal(boundary.role, "system");
  assert.equal(boundary.searchable, true);
  assert.match(boundary.content, /\[compaction-boundary\] Compacted 110k tokens/);

  const nonCompactSys = parseLine(
    JSON.stringify({ type: "system", subtype: "turn_duration", uuid: "td-1", durationMs: 420 }),
    { seq: 12 },
  );
  assert.equal(nonCompactSys.isTurn, true);
  assert.equal(nonCompactSys.searchable, false);
  assert.equal(nonCompactSys.content, "");

  const summary = parseLine(
    JSON.stringify({ type: "summary", summary: "Fixed Redis OOM on settlement queue", uuid: "sum-1" }),
    { seq: 13 },
  );
  assert.equal(summary.type, "summary");
  assert.equal(summary.role, "summary");
  assert.equal(summary.searchable, true);
  assert.match(summary.content, /\[session-summary\] Fixed Redis OOM/);

  const customTitle = parseLine(
    JSON.stringify({ type: "custom-title", customTitle: "Q1 Billing Audit", sessionId: "s-1" }),
    { seq: 14 },
  );
  assert.equal(customTitle.ok, true);
  assert.equal(customTitle.isTurn, false);
  assert.equal(customTitle.sessionMeta?.name, "Q1 Billing Audit");

  const forked = parseLine(
    JSON.stringify({
      type: "user",
      uuid: "f-1",
      isSidechain: true,
      agentId: "sec-99",
      attributionAgent: "security-auditor",
      forkedFrom: { sessionId: "parent-sess-0", messageUuid: "m-5" },
      message: { role: "user", content: "Check HMAC" },
    }),
    { seq: 15 },
  );
  assert.equal(forked.sessionMeta?.isSidechain, true);
  assert.equal(forked.sessionMeta?.agentId, "sec-99");
  assert.equal(forked.sessionMeta?.agentName, "security-auditor");
  assert.equal(forked.sessionMeta?.parentSession, "parent-sess-0");
});

test("parseLine: operational Claude Code noise types are skipped from turns & FTS", () => {
  for (const noiseType of [
    "progress",
    "file-history-snapshot",
    "queue-operation",
    "last-prompt",
    "pr-link",
    "agent-name",
  ]) {
    const res = parseLine(JSON.stringify({ type: noiseType, uuid: "n1", payload: "ignore me" }), {
      seq: 1,
    });
    assert.equal(res.ok, true, noiseType);
    assert.equal(res.isTurn, false, noiseType);
    assert.equal(res.searchable, false, noiseType);
  }
});

test("parseLine: malformed JSON, arrays, primitives, and empty lines do not throw", () => {
  for (const bad of ["", "   \n", "{not valid json", "[1, 2, 3]", '"just a string"', "42", "null"]) {
    const res = parseLine(bad, { seq: 0 });
    assert.equal(res.ok, false, `expected ok=false for ${JSON.stringify(bad)}`);
    assert.equal(res.isTurn, false);
  }
});

test("parseLine & flattenMessageContent: oversized content, tool inputs, and tool results are bounded", () => {
  const hugeText = "x".repeat(MAX_INDEXED_CONTENT_CHARS + 5000);
  const truncated = truncateContent(hugeText);
  assert.ok(truncated.length < hugeText.length);
  assert.match(truncated, /\[\.\.\.truncated 5000 chars\]$/);

  const flat = flattenMessageContent([
    { type: "tool_use", name: "Write", input: { data: "A".repeat(MAX_TOOL_INPUT_CHARS + 500) } },
    { type: "tool_result", content: "B".repeat(MAX_TOOL_RESULT_CHARS + 500) },
  ]);
  assert.ok(flat.text.length < MAX_TOOL_INPUT_CHARS + MAX_TOOL_RESULT_CHARS + 200);
  assert.match(flat.text, /\[\.\.\.truncated\]/);
});

test("renderCleanVerbatimLine: strips transport envelope & thinking signature while keeping verbatim text", () => {
  const line = JSON.stringify({
    type: "assistant",
    uuid: "u-xyz",
    parentUuid: "u-abc",
    requestId: "req_12345",
    timestamp: "2026-03-01T12:00:00.000Z",
    message: {
      role: "assistant",
      usage: { input_tokens: 9999, output_tokens: 123 },
      content: [
        { type: "thinking", thinking: "Check port 6389", signature: "VERY_LONG_CRYPTO_SIG_XYZ" },
        { type: "text", text: "Redis port is 6389." },
      ],
    },
  });
  const rendered = renderCleanVerbatimLine(line);
  assert.equal(rendered.role, "assistant");
  assert.equal(rendered.ts, "2026-03-01T12:00:00.000Z");
  assert.match(rendered.text, /Check port 6389/);
  assert.match(rendered.text, /Redis port is 6389\./);
  assert.doesNotMatch(rendered.text, /VERY_LONG_CRYPTO_SIG_XYZ/);
  assert.doesNotMatch(rendered.text, /req_12345/);

  // Malformed JSON degrades cleanly
  const bad = renderCleanVerbatimLine("not-json-at-all");
  assert.equal(bad.type, "malformed");
  assert.equal(bad.text, "not-json-at-all");
});

// ---------- scrubSecrets ----------

test("scrubSecrets: redacts provider keys, PEM blocks, JWTs, URL creds, and assignments", () => {
  const slackTok = ["xox", "b-111111111111-222222222222-TestSlackSecretToken"].join("");
  const stripeTok = ["sk_", "live_51TestStripeSecretKey1234567890"].join("");
  const cases: Array<[string, string]> = [
    ["AWS", "export AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE"],
    ["OpenAI", "key=sk-proj-TestDummyOpenAIKey1234567890abcd"],
    ["Anthropic", "sk-ant-api03-TestDummyAnthropicKey1234567890"],
    ["GitHub", "ghp_TestDummyGitHubToken1234567890abcdef"],
    ["Slack", `token=${slackTok}`],
    ["Stripe", `key=${stripeTok}`],
    ["PEM", "-----BEGIN EC PRIVATE KEY-----\nMHcCAQEEITestDummyBody\n-----END EC PRIVATE KEY-----"],
    ["JWT", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.TestDummyJwtSignature123456"],
    ["URL cred", "postgres://alice:SecretDbPass42@db.prod:5432/app"],
    ["JSON secret", '{"password": "MySecretPassword99", "api_token": "MySecretApiToken88"}'],
  ];

  for (const [label, sample] of cases) {
    const out = scrubSecrets(sample);
    assert.ok(out.redactions.length > 0, `expected redaction for ${label}`);
    assert.match(out.text, /\[redacted:/, `missing redaction marker for ${label}`);
  }
  // URL username kept, password redacted
  const urlOut = scrubSecrets("postgres://alice:SecretDbPass42@db.prod:5432/app").text;
  assert.match(urlOut, /alice:/);
  assert.doesNotMatch(urlOut, /SecretDbPass42/);
});

test("scrubSecrets: leaves innocuous text, UUIDs, SHAs, and env-var placeholders untouched", () => {
  const safe = [
    "Commit e3b0c44298fc1c149afbf4c8996fb92427ae41e4 fixed session 550e8400-e29b-41d4-a716-446655440000.",
    "Run pg_isready -h localhost -p 5432 against https://docs.example.com/v1/guide",
    "OPENAI_API_KEY=$OPENAI_API_KEY",
    'DB_PASSWORD="<set-in-vault>"',
    "max_tokens: 4096, token_count: 18000",
  ];
  for (const s of safe) {
    const out = scrubSecrets(s);
    assert.equal(out.text, s, `false positive on: ${s}`);
    assert.equal(out.redactions.length, 0);
  }
});
