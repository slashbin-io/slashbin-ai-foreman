// The hourly gh-usage line reads every account's own quota, counts EM unstick runs, and an EM run that failed on a
// GitHub rate limit pauses EM calls until the account's reset without spending an attempt.
import test from "node:test";
import { mkTmp } from "./tmp-dir.mjs";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { setStateDir as setStatePath } from "../dist/state-dir.js";
import { tryUnstick, EM_UPSTREAM } from "../dist/phases/unstick.js";
import { isUpstreamBlocked } from "../dist/upstream-backoff.js";
import { DEFAULT_BACKOFF } from "../dist/backoff.js";
import { configureGhUsage } from "../dist/gh-usage.js";
import { readAccountQuotas } from "../dist/github/gh.js";
import { buildCommit } from "../dist/build-info.js";
import { unstickViaEm, resetEmGhBackoff, EM_GH_RATE_LIMIT_FALLBACK_MS } from "../dist/plugins/em.js";
import { startAgentPlugins } from "./agent-plugins.mjs";
import { memoryRecords, seed, recordOf } from "./issue-records.mjs";
import { ForemanRuntime } from "../dist/runtime.js";

await startAgentPlugins();
const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const resetEpoch = Math.floor(Date.now() / 1000) + 1800;
// A fake gh: `rate_limit` answers per token (the SRE's account fails, the EM's is spent), anything else is an empty list.
const ghBin = mkTmp("ghacct-gh-");
writeFileSync(join(ghBin, "gh"), `#!/bin/sh
if [ "$1" = "api" ] && [ "$2" = "rate_limit" ]; then
  case "$GH_TOKEN" in
    sre-secret) echo "HTTP 401 bad credentials sre-secret" >&2; exit 1;;
    em-secret) echo '{"resources":{"core":{"limit":5000,"used":5000,"remaining":0,"reset":${resetEpoch}},"graphql":{"limit":5000,"used":10,"remaining":4990,"reset":${resetEpoch}},"search":{"limit":30,"used":0,"remaining":30,"reset":${resetEpoch}}}}';;
    *) echo '{"resources":{"core":{"limit":5000,"used":1,"remaining":4999,"reset":${resetEpoch}},"graphql":{"limit":5000,"used":2,"remaining":4998,"reset":${resetEpoch}},"search":{"limit":30,"used":3,"remaining":27,"reset":${resetEpoch}}}}';;
  esac
else echo '[{"number":7,"title":"t","labels":[]}]'; fi
`);
chmodSync(join(ghBin, "gh"), 0o755);
process.env.PATH = `${ghBin}:${process.env.PATH}`;
process.env.FOREMAN_GITHUB_TOKEN = "foreman-secret";
process.env.EM_GITHUB_TOKEN = "em-secret";
process.env.SRE_GITHUB_KEY = "sre-secret";
delete process.env.TECHLEAD_GITHUB_KEY;

test("accountQuota: one reading per token present, a failed account reports an error, no token value is logged", async () => {
  const { accountQuota } = await readAccountQuotas();
  const q = JSON.parse(accountQuota);
  assert.deepEqual(Object.keys(q).sort(), ["em", "foreman", "sre"], "techlead has no token, so no entry");
  assert.deepEqual(q.foreman.core, { used: 1, remaining: 4999, reset: new Date(resetEpoch * 1000).toISOString() });
  assert.equal(q.em.core.remaining, 0);
  assert.equal(q.em.search.remaining, 30);
  assert.equal(q.foreman.graphql.used, 2);
  assert.ok(q.sre.error, "the failed account reports why");
  assert.ok(!accountQuota.includes("-secret"), "no token value in the line");
});

test("the hourly line carries the account quota, the EM unstick count and survives a failed account", async () => {
  const lines = [];
  const lg = { ...logger, info: (m, d) => lines.push(d) };
  configureGhUsage({ intervalMs: 50, logger: lg, extra: async () => ({ commit: buildCommit("dist"), ...(await readAccountQuotas()) }) });
  await new Promise((r) => setTimeout(r, 400));
  configureGhUsage({ intervalMs: 3_600_000, logger: { info() {} } });
  assert.ok(lines.length >= 1);
  assert.equal(lines[0].emUnsticks, 0);
  assert.equal(lines[0].emUnsticksRateLimited, 0);
  assert.equal(typeof lines[0].commit, "string");
  assert.ok(JSON.parse(lines[0].accountQuota).sre.error);
});

test("an EM run that fails on a GitHub rate limit pauses EM calls to the account's reset, spends no attempt and is counted", async () => {
  setStatePath(mkTmp("ghacct-state-"));
  const rt = new ForemanRuntime();
  memoryRecords();
  const em = mkTmp("ghacct-em-");
  mkdirSync(join(em, "bin"));
  const calls = join(em, "calls");
  writeFileSync(join(em, "bin/em.mjs"),
    `(await import("node:fs")).appendFileSync(${JSON.stringify(calls)}, "x"); console.error("em unstick failed: gh api comments failed: API rate limit exceeded for user ID 261992714"); process.exit(1);`);
  const repo = (name) => ({ name, githubRepo: `o/${name}`, repoPath: em, lifecycleLabels: { prApproved: "pr approved", readyForProd: "ready for prod release" } });
  const a = repo("ra"), b = repo("rb");
  const config = { emRepoPath: em, sessionEnv: [], backoff: { ...DEFAULT_BACKOFF, verifyRetry: { maxAttempts: 3 } }, unstickEscalationOwner: "someone" };
  for (const r of [a, b]) await seed(rt, r, 7, { verifyHeld: { heldAt: "t", prNumber: 5, reason: "r", attempts: 3 } });
  const lines = [];
  const lg = { ...logger, info: (m, d) => lines.push(d) };
  configureGhUsage({ intervalMs: 300, logger: lg });

  assert.equal(await tryUnstick(rt, a, config, logger, 1), 1);
  const e = (await recordOf(rt, a, 7)).unstick["7:verify-exhausted"];
  assert.equal(e.status, "refused");
  assert.equal(e.attempts, 0, "a skipped ask is not a call toward the escalation");
  assert.ok(Math.abs(Date.parse(e.waitUntil) - resetEpoch * 1000) < 2000, "waits until the EM account's reset");
  assert.ok(isUpstreamBlocked(EM_UPSTREAM));
  // Cycles 2 and 3 for the same card, and another repo's card: no EM call, no attempt, no escalation.
  assert.equal(await tryUnstick(rt, a, config, logger, 2), 0);
  assert.equal(await tryUnstick(rt, a, config, logger, 3), 0);
  assert.equal(await tryUnstick(rt, b, config, logger, 3), 0);
  assert.equal((await recordOf(rt, a, 7)).unstick["7:verify-exhausted"].attempts, 0);
  assert.equal((await import("node:fs")).readFileSync(calls, "utf8"), "x", "the EM was asked once");
  // Past the daemon-wide window's probe: a direct ask for any card is still refused without starting the EM.
  const direct = await unstickViaEm(b, config, 9, "verify-exhausted", "r", logger);
  assert.equal(direct.kind, "refused");
  assert.equal(direct.resetAtMs > Date.now(), true);
  assert.equal((await import("node:fs")).readFileSync(calls, "utf8"), "x", "still one EM start");
  await new Promise((r) => setTimeout(r, 450));
  configureGhUsage({ intervalMs: 3_600_000, logger: { info() {} } });
  assert.equal(lines[0].emUnsticks, 1);
  assert.equal(lines[0].emUnsticksRateLimited, 1);
});

// The banners the runner-refusal detector already classifies as `refused` must still get the account reset or the
// 15-minute fallback; before, only `failed` runs did and the ordinary two-minute window let the next ask through.
const banners = ["API rate limit exceeded for user ID 261992714", "rate limit exceeded", "API rate limit", "You've hit your GitHub API rate limit", "You’ve hit your GitHub API rate limit"];
for (const banner of banners) for (const prefix of ["", "em unstick failed: gh api comments failed: "]) for (const stream of ["stdout", "stderr"]) for (const readable of [true, false]) {
  test(`GitHub rate-limit banner "${prefix}${banner}" on ${stream}, reset ${readable ? "readable" : "unreadable"}: refused to the deadline, no attempt, one warning, no other ask`, async () => {
    resetEmGhBackoff();
    const saved = process.env.EM_GITHUB_TOKEN;
    const em = mkTmp("ghacct-tbl-");
    mkdirSync(join(em, "bin"));
    const calls = join(em, "calls");
    const out = stream === "stdout" ? "log" : "error";
    writeFileSync(join(em, "bin/em.mjs"),
      `(await import("node:fs")).appendFileSync(${JSON.stringify(calls)}, "x"); console.${out}(${JSON.stringify(prefix + banner)}); process.exit(1);`);
    const repo = (name) => ({ name, githubRepo: `o/${name}`, repoPath: em, lifecycleLabels: {} });
    const config = { emRepoPath: em, sessionEnv: [] };
    const warns = [];
    const lg = { ...logger, warn: (m) => warns.push(m) };
    try {
      // The unreadable path: the SRE fake token's rate_limit read fails.
      if (!readable) process.env.EM_GITHUB_TOKEN = "sre-secret";
      const t0 = Date.now();
      const first = await unstickViaEm(repo("ra"), config, 7, "verify-exhausted", "r", lg);
      assert.equal(first.kind, "refused");
      const expected = readable ? resetEpoch * 1000 : t0 + EM_GH_RATE_LIMIT_FALLBACK_MS;
      assert.ok(Math.abs(first.resetAtMs - expected) < 5000, `deadline ${first.resetAtMs} vs ${expected}`);
      assert.equal(warns.filter((w) => /rate-limited/.test(w)).length, 1);
      const other = await unstickViaEm(repo("rb"), config, 9, "verify-exhausted", "r", lg);
      assert.equal(other.kind, "refused");
      assert.equal((await import("node:fs")).readFileSync(calls, "utf8"), "x", "no other card's ask starts before the deadline");
    } finally { process.env.EM_GITHUB_TOKEN = saved; resetEmGhBackoff(); }
  });
}

test("an ordinary runner refusal (usage limit) is not given the GitHub back-off", async () => {
  resetEmGhBackoff();
  const em = mkTmp("ghacct-ord-");
  mkdirSync(join(em, "bin"));
  const calls = join(em, "calls");
  writeFileSync(join(em, "bin/em.mjs"),
    `(await import("node:fs")).appendFileSync(${JSON.stringify(calls)}, "x"); console.error("You've hit your usage limit"); process.exit(1);`);
  const repo = { name: "ro", githubRepo: "o/ro", repoPath: em, lifecycleLabels: {} };
  const config = { emRepoPath: em, sessionEnv: [] };
  await unstickViaEm(repo, config, 7, "verify-exhausted", "r", logger);
  await unstickViaEm(repo, config, 8, "verify-exhausted", "r", logger);
  assert.equal((await import("node:fs")).readFileSync(calls, "utf8"), "xx");
});
