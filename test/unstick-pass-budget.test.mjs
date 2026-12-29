// An unstick pass stops starting EM sessions once its time budget is spent, so the next pass (whose first step is the
// epic-decompose scan) is not starved behind a long queue of calls (EM#4078: one pass ran 4 h+ and no epic was woken).
import test from "node:test";
import { mkTmp } from "./tmp-dir.mjs";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setStateDir as setStatePath } from "../dist/state-dir.js";
import { tryUnstick, UNSTICK_PASS_BUDGET_MS, EPIC_DECOMPOSE_CHECK_MS } from "../dist/phases/unstick.js";
import { DEFAULT_BACKOFF } from "../dist/backoff.js";
import { startAgentPlugins } from "./agent-plugins.mjs";
import { memoryRecords, seed } from "./issue-records.mjs";
import { ForemanRuntime } from "../dist/runtime.js";

await startAgentPlugins();
const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
process.env.EM_GITHUB_TOKEN ||= "test-token-not-real";
process.env.FOREMAN_GITHUB_TOKEN ||= "test-token-not-real";
const ghBin = mkTmp("emub-gh-");
writeFileSync(join(ghBin, "gh"), `#!/bin/sh\necho '[{"number":7,"title":"t","labels":[]},{"number":8,"title":"t","labels":[]},{"number":9,"title":"t","labels":[]}]'\n`);
chmodSync(join(ghBin, "gh"), 0o755);
process.env.PATH = `${ghBin}:${process.env.PATH}`;

test("the default budget is the decompose scan's interval: a pass never outlasts one scan period by more than a call", () => {
  assert.equal(UNSTICK_PASS_BUDGET_MS, EPIC_DECOMPOSE_CHECK_MS);
});

test("each call costs the whole budget: one call per pass, and the next pass asks the next question, not the first again", async () => {
  setStatePath(mkTmp("emub-state-"));
  const rt = new ForemanRuntime();
  memoryRecords();
  const em = mkTmp("emub-em-");
  mkdirSync(join(em, "bin"));
  const calls = join(em, "calls");
  writeFileSync(join(em, "bin/em.mjs"), `(await import("node:fs")).appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + "\\n"); console.error("em unstick failed: boom"); process.exit(1);`);
  const repo = { name: "rb", githubRepo: "o/rb", repoPath: em, lifecycleLabels: { prApproved: "pr approved", readyForProd: "ready for prod release" } };
  const config = { emRepoPath: em, sessionEnv: [], backoff: { ...DEFAULT_BACKOFF, verifyRetry: { maxAttempts: 3 } }, unstickEscalationOwner: "someone" };
  for (const n of [7, 8, 9]) await seed(rt, repo, n, { verifyHeld: { heldAt: "t", prNumber: 5, reason: "r", attempts: 3 } });
  const made = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []);
  const now = () => made().length * 60_000;

  assert.equal(await tryUnstick(rt, repo, config, logger, 1, { passBudgetMs: 60_000, now }), 1, "the pass stops after the call that spent the budget");
  assert.equal(made().length, 1, "the other two candidates were not started");
  assert.equal(await tryUnstick(rt, repo, config, logger, 2, { passBudgetMs: 60_000, now }), 1, "the next pass makes one call too");
  assert.equal(await tryUnstick(rt, repo, config, logger, 3, { passBudgetMs: 60_000, now }), 1, "and the third");
  const [first, second, third] = made();
  assert.notEqual(first, second, "the question already asked is on its back-off; the next pass reaches another");
  assert.equal(new Set([first, second, third]).size, 3, "three one-call passes reach all three questions: no question is asked twice before each is asked once");
});

test("an unspent budget changes nothing: every candidate is asked in one pass", async () => {
  setStatePath(mkTmp("emub-state-"));
  const rt = new ForemanRuntime();
  memoryRecords();
  const em = mkTmp("emub-em-");
  mkdirSync(join(em, "bin"));
  const calls = join(em, "calls");
  writeFileSync(join(em, "bin/em.mjs"), `(await import("node:fs")).appendFileSync(${JSON.stringify(calls)}, "x"); console.error("em unstick failed: boom"); process.exit(1);`);
  const repo = { name: "rc", githubRepo: "o/rc", repoPath: em, lifecycleLabels: { prApproved: "pr approved", readyForProd: "ready for prod release" } };
  const config = { emRepoPath: em, sessionEnv: [], backoff: { ...DEFAULT_BACKOFF, verifyRetry: { maxAttempts: 3 } }, unstickEscalationOwner: "someone" };
  for (const n of [7, 8, 9]) await seed(rt, repo, n, { verifyHeld: { heldAt: "t", prNumber: 5, reason: "r", attempts: 3 } });
  assert.equal(await tryUnstick(rt, repo, config, logger, 1, { now: () => 0 }), 3);
});
