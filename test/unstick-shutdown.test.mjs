// A shutdown requested mid-pass stops the unstick loop from starting new EM sessions (#462).
import test from "node:test";
import { mkTmp } from "./tmp-dir.mjs";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setStateDir as setStatePath } from "../dist/state-dir.js";
import { tryUnstick } from "../dist/phases/unstick.js";
import { DEFAULT_BACKOFF } from "../dist/backoff.js";
import { startAgentPlugins } from "./agent-plugins.mjs";
import { memoryRecords, seed } from "./issue-records.mjs";
import { ForemanRuntime } from "../dist/runtime.js";

await startAgentPlugins();
const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
process.env.EM_GITHUB_TOKEN ||= "test-token-not-real";
process.env.FOREMAN_GITHUB_TOKEN ||= "test-token-not-real";
const ghBin = mkTmp("emsd-gh-");
writeFileSync(join(ghBin, "gh"), `#!/bin/sh\necho '[{"number":7,"title":"t","labels":[]},{"number":8,"title":"t","labels":[]},{"number":9,"title":"t","labels":[]}]'\n`);
chmodSync(join(ghBin, "gh"), 0o755);
process.env.PATH = `${ghBin}:${process.env.PATH}`;

test("three candidates, shutdown requested after the first call: the stub unsticker is called once", async () => {
  setStatePath(mkTmp("emsd-state-"));
  const rt = new ForemanRuntime();
  memoryRecords();
  const em = mkTmp("emsd-em-");
  mkdirSync(join(em, "bin"));
  const calls = join(em, "calls");
  writeFileSync(join(em, "bin/em.mjs"), `(await import("node:fs")).appendFileSync(${JSON.stringify(calls)}, "x"); console.error("em unstick failed: boom"); process.exit(1);`);
  const repo = { name: "rs", githubRepo: "o/rs", repoPath: em, lifecycleLabels: { prApproved: "pr approved", readyForProd: "ready for prod release" } };
  const config = { emRepoPath: em, sessionEnv: [], backoff: { ...DEFAULT_BACKOFF, verifyRetry: { maxAttempts: 3 } }, unstickEscalationOwner: "someone" };
  for (const n of [7, 8, 9]) await seed(rt, repo, n, { verifyHeld: { heldAt: "t", prNumber: 5, reason: "r", attempts: 3 } });
  const made = () => (existsSync(calls) ? readFileSync(calls, "utf8").length : 0);

  assert.equal(await tryUnstick(rt, repo, config, logger, 1, { shutdownRequested: () => made() >= 1 }), 1, "the pass counts the one call");
  assert.equal(made(), 1, "the EM was asked once; the other two candidates were not started");
});
