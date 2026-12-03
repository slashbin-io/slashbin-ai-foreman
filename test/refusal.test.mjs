// Runner refusals are config, not code (src/refusal.ts): Claude's are the
// defaults; any other CLI is a `runner` block. Run with `npm test`.
import test from "node:test";
import assert from "node:assert/strict";
import { detectRefusal, parseReset, runnerConfigSchema, DEFAULT_RUNNER, configureRunner, runnerName, CLAUDE_REFUSAL_PATTERNS } from "../dist/refusal.js";

const NOW = Date.parse("2026-11-05T12:00:00Z");

test("defaults are Claude's: name, the 429 result and the limit banner", () => {
  assert.equal(DEFAULT_RUNNER.name, "Claude");
  assert.deepEqual([...DEFAULT_RUNNER.refusalPatterns], [...CLAUDE_REFUSAL_PATTERNS]);
  const hit = detectRefusal({ stdout: "You've hit your session limit · resets 9am (America/Chicago)\n" }, DEFAULT_RUNNER, NOW);
  assert.match(hit.reason, /hit your session limit/);
  assert.ok(hit.resetAtMs > NOW);
  assert.equal(detectRefusal({ stdout: "Implemented #12. We are near the session limit." }, DEFAULT_RUNNER, NOW), undefined);
});

test("another runner is config alone: its own patterns, exit codes and ISO reset", () => {
  const codex = runnerConfigSchema.parse({
    name: "Codex",
    refusalPatterns: [String.raw`\brate_limit_exceeded\b`],
    refusalExitCodes: [75],
    resetPattern: String.raw`retry after (?<iso>\S+Z)`,
  });
  const line = JSON.stringify({ error: "rate_limit_exceeded: retry after 2026-11-05T13:00:00Z" });
  const hit = detectRefusal({ stdout: `{"type":"start"}\n${line}\n` }, codex, NOW);
  assert.equal(hit.reason, "rate_limit_exceeded: retry after 2026-11-05T13:00:00Z", "the JSON line's own message");
  assert.equal(hit.resetAtMs, Date.parse("2026-11-05T13:00:00Z"));
  assert.deepEqual(detectRefusal({ stdout: "", exitCode: 75 }, codex, NOW), { reason: "exit 75", resetAtMs: undefined });
  assert.equal(detectRefusal({ stdout: "You've hit your session limit" }, codex, NOW), undefined, "Claude's banner is not Codex's refusal");
  assert.equal(detectRefusal({ stdout: "", stderr: "x", exitCode: 1 }, codex, NOW), undefined);
});

test("stderr is read too, and only the tail of each stream", () => {
  assert.ok(detectRefusal({ stdout: "", stderr: "You've hit your usage limit" }, DEFAULT_RUNNER, NOW));
  const buried = "You've hit your usage limit\n" + "x".repeat(20_000);
  assert.equal(detectRefusal({ stdout: buried }, DEFAULT_RUNNER, NOW), undefined, "a refusal is the run's last word");
});

test("a bad pattern fails at config load, not when a refusal needs recognising", () => {
  assert.throws(() => runnerConfigSchema.parse({ refusalPatterns: ["(unclosed"] }));
});

test("parseReset: past or unparseable resets are undefined", () => {
  assert.equal(parseReset("retry after 2020-01-01T00:00:00Z", String.raw`retry after (?<iso>\S+)`, NOW), undefined);
  assert.equal(parseReset("nothing", String.raw`retry after (?<iso>\S+)`, NOW), undefined);
  assert.equal(parseReset("x", "(bad", NOW), undefined);
});

test("configureRunner names the runner daemon-wide", () => {
  try {
    configureRunner(runnerConfigSchema.parse({ name: "Codex" }));
    assert.equal(runnerName(), "Codex");
  } finally {
    configureRunner(DEFAULT_RUNNER);
  }
});


test("a banner behind a wrapper's prefix is a refusal", () => {
  const r = detectRefusal({ stdout: "", stderr: "em unstick failed: session ERROR: You've hit your session limit · resets 9am (America/Chicago)", exitCode: 1 }, DEFAULT_RUNNER, NOW);
  assert.ok(r);
  assert.ok(r.resetAtMs > NOW);
});

// Policy blocks. Shapes: platform.claude.com/docs/en/test-and-evaluate/strengthen-guardrails/handle-streaming-refusals
// and /build-with-claude/refusals-and-fallback; the CLI notice is the string in the installed 2.1.335 binary.
const STOP_REFUSAL = JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Hello.." }], stop_reason: "refusal", stop_details: { type: "refusal", category: "cyber", explanation: "This request was declined because it could enable cyber harm." } } });
const STOP_DETAILS_NULL = JSON.stringify({ stop_details: { type: "refusal", category: null, explanation: null } });
const CLI_NOTICE = JSON.stringify({ type: "result", is_error: true, result: "This model's safeguards flagged this message. This sometimes happens with safe, normal conversations." });

test("a policy block is a refusal: stop_reason refusal, stop_details refusal, the CLI's safeguards notice", () => {
  for (const stdout of [STOP_REFUSAL, STOP_DETAILS_NULL, CLI_NOTICE, "Claude Opus 5.5’s safeguards flagged this message."]) {
    assert.ok(detectRefusal({ stdout }, DEFAULT_RUNNER, NOW), stdout);
  }
  assert.ok(detectRefusal({ stdout: "", stderr: STOP_REFUSAL }, DEFAULT_RUNNER, NOW));
});

test("prose, escaped quotes and other stop reasons that merely mention refusal or policy are not refusals", () => {
  const quiet = [
    "The model refused the request; see our usage policy.",
    "refusal handling: set stop_reason to refusal when classifiers fire",
    JSON.stringify({ type: "assistant", message: { stop_reason: "end_turn", content: [{ type: "text", text: "I added a refusal test" }] } }),
    JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: '{"stop_reason":"refusal"}' }] } }),
    JSON.stringify({ stop_details: null, stop_reason: "max_tokens" }),
    "Our safeguards flagged this message in the doc we are editing",
    "policy violation in the lint config",
  ];
  for (const stdout of quiet) assert.equal(detectRefusal({ stdout }, DEFAULT_RUNNER, NOW), undefined, stdout);
});
