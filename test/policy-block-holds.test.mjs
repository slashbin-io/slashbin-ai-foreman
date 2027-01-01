// A Claude policy block holds only the card that hit it (src/refusal.ts kind "policy_block"): the custom stage launches
// no further session for that card until its blocked label is lifted, and an EM run it blocks spends no attempt.
// Run with `npm test` (reads dist).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../dist/config.js";
import { ForemanRuntime } from "../dist/runtime.js";
import { tryCustomStage } from "../dist/phases/custom.js";
import { registerWorkSource } from "../dist/work-source.js";
import { setCodeHost } from "../dist/plugins/registry.js";
import { isUpstreamBlocked, resetPolicyBlocks, clearUpstreamHold } from "../dist/upstream-backoff.js";
import { applyOutcome } from "../dist/phases/unstick.js";
import { nextStep } from "../dist/unstick.js";
import { emRunEnd, unstickViaEm } from "../dist/plugins/em.js";
import { DEFAULT_BACKOFF } from "../dist/backoff.js";

const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

// The three stated signals, on each stream. Each must be recognised on stdout and on stderr.
const STOP_REASON = '{"type":"result","stop_reason":"refusal","result":"I cannot help with that"}';
const STOP_DETAILS = '{"type":"assistant","message":{"stop_details":{"type":"refusal","category":null,"explanation":null}}}';
const SAFEGUARDS_STRAIGHT = "Claude's safeguards flagged this message.";
const SAFEGUARDS_CURLY = "Claude’s safeguards flagged this message.";
const SIGNALS = { stop_reason: STOP_REASON, stop_details: STOP_DETAILS, "safeguards (straight apostrophe)": SAFEGUARDS_STRAIGHT, "safeguards (curly apostrophe)": SAFEGUARDS_CURLY };
const CASES = Object.entries(SIGNALS).flatMap(([name, text]) => [[`${name} on stdout`, "stdout", text], [`${name} on stderr`, "stderr", text]]);

const fixture = (stream, text) => {
  const home = mkdtempSync(join(tmpdir(), "foreman-policy-"));
  const repoDir = join(home, "repo");
  mkdirSync(repoDir);
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "package.json"), '{"type":"commonjs"}');
  const launches = join(home, "launches");
  writeFileSync(join(bin, "claude"),
    `#!/usr/bin/env node\nrequire("fs").appendFileSync(${JSON.stringify(launches)}, "x");\n` +
    `process.${stream}.write(${JSON.stringify(text + "\n")});\nprocess.exitCode = 1;\n`);
  chmodSync(join(bin, "claude"), 0o755);
  writeFileSync(join(bin, "gh"), "#!/bin/sh\necho '[]'\n");
  chmodSync(join(bin, "gh"), 0o755);
  const cfgPath = join(home, "cfg.json");
  writeFileSync(cfgPath, JSON.stringify({ confineSessions: false, repos: [{ name: "t", repoPath: repoDir, githubRepo: "example/t" }] }));
  return { home, bin, launches, repo: loadConfig(cfgPath).repos[0] };
};

for (const [name, stream, text] of CASES) {
  test(`custom stage: a policy block (${name}) holds the card, later passes launch nothing, lifting the label runs it again`, async () => {
    resetPolicyBlocks();
    clearUpstreamHold("Claude");
    const f = fixture(stream, text);
    const held = new Set();
    const comments = [];
    const pr = { number: 7, headSha: "a".repeat(40), headBranch: "feat", issueNumbers: [7] };
    setCodeHost({
      findOpenFeaturePR: async () => pr,
      blockedAmong: async (_c, ns) => ns.filter((n) => held.has(n)),
      commentOnIssue: async (_c, n, body) => { comments.push([n, body]); },
    });
    const recorded = [];
    registerWorkSource({ record: async (e) => { recorded.push(e); if (e.kind === "progress" && e.add.includes("blocked")) held.add(e.item.issueNumber); return true; }, loadRecord: async () => null, saveRecord: async () => {} });
    const saved = { ...process.env };
    const cwd = process.cwd();
    Object.assign(process.env, { PATH: `${f.bin}:${saved.PATH}`, HOME: f.home, FOREMAN_GITHUB_TOKEN: "dummy" });
    delete process.env.CLAUDE_CONFIG_DIR;
    process.chdir(f.home);
    try {
      const rt = new ForemanRuntime();
      rt.trust.configure({ enabled: false });
      const stage = { id: "lint", skillPath: "/opt/lint/SKILL.md" };
      const launched = () => (existsSync(f.launches) ? readFileSync(f.launches, "utf8").length : 0);
      const pass = () => tryCustomStage(rt, f.repo, stage, logger, []);

      const first = await pass();
      assert.equal(first.outcome, "blocked");
      assert.deepEqual([...held], [7], "the card is labelled blocked");
      assert.equal(launched(), 1);
      assert.equal(comments.length, 1, "the card gets one visible stop note");
      assert.match(comments[0][1], /stopped: Claude policy block/);
      assert.ok(recorded.some((e) => e.kind === "blocked" && e.item.issueNumber === 7 && /policy block/.test(e.reason)), "the block is reported as an event");
      assert.ok(recorded.some((e) => e.kind === "blocked" && /EM or a person/.test(e.reason) && /removes the blocked label/.test(e.reason)), "the card text names the resolver and the release condition");
      const events = [];
      const fresh = new ForemanRuntime(); // a restart: no verdict in memory, the label still stands
      fresh.trust.configure({ enabled: false });
      assert.equal((await tryCustomStage(fresh, f.repo, stage, logger, events)).outcome, "blocked");
      assert.equal(launched(), 1, "a fresh runtime reads the label and launches nothing");
      for (let i = 0; i < 3; i++) assert.equal((await pass()).outcome, "blocked", "held passes stay blocked");
      assert.equal(launched(), 1, "no session is launched while the label stands, and so no further refusal is reported");
      assert.equal(isUpstreamBlocked("Claude"), false, "held passes feed no burst: another repo keeps running");

      held.clear(); // a person lifts the label
      await pass();
      assert.equal(launched(), 2, "lifting the label permits admission again");
      assert.deepEqual([...held], [7], "and the next block holds it again");
    } finally {
      process.chdir(cwd);
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
      setCodeHost(null);
      registerWorkSource(null);
      resetPolicyBlocks();
    }
  });
}

// --- the EM path ---------------------------------------------------------------------------------------------------

const emRepo = { name: "r", githubRepo: "o/r" };
const fakeEm = (body) => {
  const dir = mkdtempSync(join(tmpdir(), "foreman-em-"));
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "em.mjs"), body);
  return { emRepoPath: dir, emAgentTimeoutMs: 20_000 };
};

for (const [name, stream, text] of CASES) {
  test(`EM unstick: a policy block (${name}) is held: no attempt spent, recalls kept, not retried until the reason changes`, async () => {
    process.env.EM_GITHUB_TOKEN ||= "test-token-not-real";
    resetPolicyBlocks();
    const r = await unstickViaEm(emRepo, fakeEm(`process.${stream}.write(${JSON.stringify(text + "\n")}); process.exit(1);`), 9, "release-gate", "why", logger);
    assert.equal(r.kind, "held", name);
    assert.match(r.detail, /stopped: Claude policy block/);

    const t0 = Date.parse("2026-11-05T12:00:00Z");
    const up = DEFAULT_BACKOFF.upstream;
    const cand = { issue: 9, kind: "release-gate", reason: "why" };
    const pending = { issue: 9, kind: "release-gate", reason: "why", status: "pending", attempts: 0, since: "t" };
    const e = applyOutcome(pending, r, t0, up);
    assert.equal(e.status, "held");
    assert.equal(e.attempts, 0, "no attempt is spent");
    const policy = { maxAttempts: 3, handoff: { baseMs: 0, capMs: 0, factor: 1, maxRecalls: 5 } };
    assert.equal(nextStep(e, cand, t0 + 99 * 3_600_000, policy), "wait", "the same question is never retried");
    assert.equal(nextStep(e, { ...cand, reason: "new" }, t0, policy), "call", "a changed reason is a new question");

    // A standing handoff keeps its recall count through a block.
    const handed = { ...pending, status: "invoked", attempts: 2, recalls: 1, lastCallAt: "2026-11-05T10:00:00Z" };
    const h = applyOutcome(handed, r, t0, up);
    assert.deepEqual([h.status, h.attempts, h.recalls], ["held", 2, 1]);

    assert.match(emRunEnd(r, null).detail, /^held: stopped: Claude policy block/, "the session report keeps the policy reason");
  });
}

test("EM unstick: an account limit is still refused (shared back-off), a genuine escalation still spends its attempt", async () => {
  process.env.EM_GITHUB_TOKEN ||= "test-token-not-real";
  const refused = await unstickViaEm(emRepo, fakeEm(`console.log("You've hit your session limit"); process.exit(1);`), 9, "release-gate", "why", logger);
  assert.equal(refused.kind, "refused");
  const esc = await unstickViaEm(emRepo, fakeEm(`console.log("ruling needed"); process.exit(2);`), 9, "release-gate", "why", logger);
  assert.equal(esc.kind, "escalated");
  const e = applyOutcome({ issue: 9, kind: "release-gate", reason: "why", status: "pending", attempts: 0, since: "t" }, esc, Date.now(), DEFAULT_BACKOFF.upstream);
  assert.equal(e.attempts, 1);
});
