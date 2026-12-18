// A dead-zone hold is released once its issue has left the dead zone. Reconcile raises the hold when recovery's label
// write fails, but a later recovery that succeeds is only a transition, so the hold stood on a verified card and the EM was
// asked about it four times (2026-12-17).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, existsSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { mkTmp } from "./tmp-dir.mjs";
import { setStateDir } from "../dist/state-dir.js";
import { tryUnstick, resetDecomposeThrottle } from "../dist/phases/unstick.js";
import { dropIssueSnapshot } from "../dist/github/cache.js";
import { addObserver, drainObservers } from "../dist/work-source.js";
import { ForemanRuntime } from "../dist/runtime.js";
import { startAgentPlugins } from "./agent-plugins.mjs";
import { memoryRecords, recordOf } from "./issue-records.mjs";

const ITEM = 90;
await startAgentPlugins();
const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
process.env.EM_GITHUB_TOKEN ||= "test-token-not-real";
process.env.FOREMAN_GITHUB_TOKEN ||= "test-token-not-real";
const ghBin = mkTmp("dead-zone-gh-");
const openFile = join(ghBin, "open.json");
writeFileSync(join(ghBin, "gh"), `#!/bin/sh\ncat ${JSON.stringify(openFile)}\n`);
chmodSync(join(ghBin, "gh"), 0o755);
process.env.PATH = `${ghBin}:${process.env.PATH}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const events = [];
addObserver({ onEvent: async (e) => { events.push(e); } });

const DEAD = "PR #93 merged but the issue never advanced and recovery could not move it; recovery retries every 10 minutes";

async function world(labels, holds) {
  writeFileSync(openFile, JSON.stringify([{ number: ITEM, title: "t", labels: labels.map((name) => ({ name })) }]));
  events.length = 0;
  setStateDir(mkTmp("dead-zone-state-"));
  memoryRecords();
  resetDecomposeThrottle();
  const em = mkTmp("dead-zone-em-");
  mkdirSync(join(em, "bin"));
  const calls = join(em, "calls.log");
  writeFileSync(join(em, "bin/em.mjs"), `import fs from "node:fs";
const a = process.argv.slice(2);
if (a[0] === "unstick") { fs.appendFileSync(${JSON.stringify(calls)}, a.join(" ") + "\\n"); process.exit(1); }
console.log("[]");`);
  const repo = { name: "host", githubRepo: "o/host", repoPath: em, lifecycleLabels: { prMerged: "pr merged", prApproved: "pr approved", readyForProd: "ready for prod release", releasePending: "release pending" } };
  const config = { emRepoPath: em, sessionEnv: [], repos: [repo], unstickEscalationOwner: "owner-login", backoff: { verifyRetry: { maxAttempts: 3 }, handoff: { baseMs: 1, capMs: 1, factor: 1, maxRecalls: 1 } } };
  const rt = new ForemanRuntime();
  for (const h of holds) {
    if (h.tag) assert.equal(await rt.handoffs.raise(repo, { kind: h.kind, subject: ITEM, dedupeKey: h.tag, reason: h.reason }), true);
    else assert.equal(await rt.handoffs.noteStuck(repo, ITEM, h.kind, h.reason), true);
  }
  return {
    pass: async (i) => { dropIssueSnapshot("o/host"); await sleep(5); resetDecomposeThrottle(); const n = await tryUnstick(rt, repo, config, logger, i, { comment: () => {} }); await drainObservers(); return n; },
    calls: () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").length : 0),
    questions: async () => Object.keys((await recordOf(rt, repo, ITEM)).unstick ?? {}),
    unblocked: () => events.filter((e) => e.kind === "unblocked" && e.item.issueNumber === ITEM),
  };
}

test("an issue still in the dead zone keeps its hold and the EM is asked", async () => {
  const w = await world(["approved"], [{ kind: "dead-zone", reason: DEAD }]);
  await w.pass(1);
  assert.deepEqual(await w.questions(), [`${ITEM}:dead-zone`]);
  assert.equal(w.unblocked().length, 0);
  assert.equal(w.calls(), 1);
});

// The stage the card moved to may raise its own question (`pr approved` waits on the release gate): only the dead-zone one goes.
const noDeadZone = (qs) => qs.filter((q) => q.includes("dead-zone"));

test("an issue that moved on releases its dead-zone hold: the card is unblocked", async () => {
  for (const label of ["pr merged", "pr approved", "ready for prod release", "release pending"]) {
    const w = await world(["approved", label], [{ kind: "dead-zone", reason: DEAD }]);
    await w.pass(1);
    assert.deepEqual(noDeadZone(await w.questions()), [], label);
    assert.equal(w.unblocked().length, 1, `${label}: one unblocked event moves the card`);
  }
});

test("the give-up stall on the hold is not another blocker: the card is still unblocked", async () => {
  const w = await world(["approved", "pr approved"], [{ kind: "dead-zone", reason: DEAD }, { kind: "stalled", tag: "handoff-gave-up", reason: "the EM handoff gave up" }]);
  await w.pass(1);
  assert.deepEqual(noDeadZone(await w.questions()), []);
  assert.equal(w.unblocked().length, 1);
});

test("another blocker on the issue: only the dead-zone hold is dropped, the card stays blocked", async () => {
  const w = await world(["approved", "pr approved"], [{ kind: "dead-zone", reason: DEAD }, { kind: "verify-held", reason: "dev verification failed" }]);
  await w.pass(1);
  const qs = await w.questions();
  assert.deepEqual(noDeadZone(qs), []);
  assert.ok(qs.includes(`${ITEM}:verify-held`));
  assert.equal(w.unblocked().length, 0);
});
