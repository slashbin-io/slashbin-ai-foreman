// The unstick pass reports a handoff that gives up and a due epic nobody answers to the stall clock (dark behind FOREMAN_STALL_CLOCK).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { mkTmp } from "./tmp-dir.mjs";
import { setStateDir } from "../dist/state-dir.js";
import { tryUnstick, resetDecomposeThrottle, heldEpics } from "../dist/phases/unstick.js";
import { dropIssueSnapshot } from "../dist/github/cache.js";
import { ForemanRuntime } from "../dist/runtime.js";
import { startAgentPlugins } from "./agent-plugins.mjs";
import { releaseGateReason, decomposeTag } from "../dist/unstick.js";
import { report as reportStall } from "../dist/stall-clock.js";
import { memoryRecords, seed, recordOf, repoRecordOf, breakRecords } from "./issue-records.mjs";
import { existsSync, readFileSync } from "node:fs";

await startAgentPlugins();
const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
process.env.EM_GITHUB_TOKEN ||= "test-token-not-real";
process.env.FOREMAN_GITHUB_TOKEN ||= "test-token-not-real";
const ghBin = mkTmp("stall-gh-");
const openFile = join(ghBin, "open.json");
writeFileSync(openFile, '[{"number":7,"title":"t","labels":[]}]');
writeFileSync(join(ghBin, "gh"), `#!/bin/sh\ncat ${JSON.stringify(openFile)}\n`);
chmodSync(join(ghBin, "gh"), 0o755);
process.env.PATH = `${ghBin}:${process.env.PATH}`;

const iso = (ms) => new Date(ms).toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const APPROVED = iso(Date.now() - 200 * 60_000), CLOSED = iso(Date.now() - 120 * 60_000);

function world({ flag = true, due = [], asked = due } = {}) {
  if (flag) process.env.FOREMAN_STALL_CLOCK = "1"; else delete process.env.FOREMAN_STALL_CLOCK;
  setStateDir(mkTmp("stall-state-"));
  memoryRecords();
  resetDecomposeThrottle();
  const em = mkTmp("stall-em-");
  mkdirSync(join(em, "bin"));
  writeFileSync(join(em, "due.json"), JSON.stringify(due));
  writeFileSync(join(em, "bin/em.mjs"), `import fs from "node:fs";
const a = process.argv.slice(2);
if (a[0] === "decompose-candidates") { console.log(fs.readFileSync(${JSON.stringify(join(em, "due.json"))}, "utf8")); process.exit(0); }
if (a[0] === "unstick") { fs.appendFileSync(${JSON.stringify(join(em, "calls.log"))}, a.join(" ") + "\\n"); process.exit(1); }
console.log("[]");`);
  const repo = { name: "host", githubRepo: "o/host", repoPath: em, lifecycleLabels: { prApproved: "pr approved", readyForProd: "ready for prod release" }, epicRefLabel: "epic", epicRepo: "o/epics", github: { shippedDarkLabel: "shipped dark" } };
  const config = { emRepoPath: em, sessionEnv: [], repos: [repo], epicRepo: "o/epics", unstickEscalationOwner: "owner-login", backoff: { verifyRetry: { maxAttempts: 3 }, handoff: { baseMs: 1, capMs: 1, factor: 1, maxRecalls: 1 } } };
  let rt = new ForemanRuntime();
  // The breakdown questions already asked: only an asked epic can be stalled (EM#1414). Invoked, so none is in flight.
  const ask = (cs) => rt.records.updateRepoRecord(repo, (d) => {
    d.unstick ??= {};
    for (const c of cs) d.unstick[`0:epic-decompose:${decomposeTag(c)}`] = { kind: "epic-decompose", issue: 0, tag: decomposeTag(c), reason: "r", status: "invoked", attempts: 1 };
  });
  const seeded = asked.length ? ask(asked) : Promise.resolve();
  return {
    seeded, ask,
    repo, em, get rt() { return rt; },
    restart() { rt = new ForemanRuntime(); resetDecomposeThrottle(); },
    setDue(d) { writeFileSync(join(em, "due.json"), JSON.stringify(d)); },
    pass: async (i) => { await seeded; dropIssueSnapshot("o/host"); await sleep(5); resetDecomposeThrottle(); return tryUnstick(rt, repo, config, logger, i, { comment: () => {} }); },
    epicStall: async (n) => (await recordOf(rt, { ...repo, githubRepo: "o/epics" }, n)).stalls?.["epic-unanswered"],
    stall: async (n, cause) => (await recordOf(rt, repo, n)).stalls?.[cause],
    /** The EM calls about the `stalled` question of (issue, cause) so far. */
    stalledCalls: (n, cause) => (existsSync(join(em, "calls.log")) ? readFileSync(join(em, "calls.log"), "utf8") : "").split("\n").filter((l) => l.includes(`--issue ${n} --kind stalled`) && l.includes(cause)).length,
  };
}

test("a due epic's stall starts at afterClosedAt, else approvedAt, and a repeat keeps it", async () => {
  const w = world({ due: [{ epic: 11, approvedAt: APPROVED, after: "o/svc#3", afterClosedAt: CLOSED }, { epic: 12, approvedAt: APPROVED }, { epic: 13, approvedAt: APPROVED, after: "o/svc#4", afterClosedAt: null }] });
  await w.pass(1);
  assert.equal((await w.epicStall(11)).startedAt, CLOSED);
  assert.equal((await w.epicStall(12)).startedAt, APPROVED);
  assert.equal((await w.epicStall(13)).startedAt, APPROVED, "a null afterClosedAt falls back to approvedAt");
  assert.deepEqual((await w.epicStall(11)).affected, ["o/epics#11"]);
  await w.pass(2);
  assert.equal((await w.epicStall(11)).startedAt, CLOSED);
});

test("a stalled card's stall opens only when the EM's call is spent, and clears when the card moves", async () => {
  const card = { epic: 14, approvedAt: APPROVED, after: "o/svc#40, untouched since x: build or finish it", afterClosedAt: CLOSED, stalled: true };
  const w = world({ due: [card], asked: [] });
  await w.pass(1); // asked; the call fails with attempts left
  await w.pass(2);
  assert.equal(await w.epicStall(14), undefined, "queued or in flight is not stalled");
  for (let i = 3; i <= 6; i++) await w.pass(i);
  const s = await w.epicStall(14);
  assert.equal(s.startedAt, CLOSED);
  assert.equal(s.nextAction, `build or finish the untouched card: ${card.after}`);
  w.setDue([]); // the card moved
  await w.pass(7);
  assert.equal((await w.epicStall(14)).state, "resolved");
});

test("a restart between scans never leaves a stale epic stall open", async () => {
  const w = world({ due: [{ epic: 12, approvedAt: APPROVED }] });
  await w.pass(1);
  assert.notEqual((await w.epicStall(12)).state, "resolved"); // aged past the bound, the sweep may have escalated it
  assert.deepEqual((await repoRecordOf(w.rt, w.repo)).epicStalls, [12]);
  w.restart(); // the in-memory view of the prior scan is gone
  w.setDue([]);
  await w.pass(2);
  assert.equal((await w.epicStall(12)).state, "resolved");
  assert.equal((await repoRecordOf(w.rt, w.repo)).epicStalls, undefined);
});

test("flag off: nothing is written", async () => {
  const w = world({ flag: false, due: [{ epic: 12, approvedAt: APPROVED }] });
  await seed(w.rt, w.repo, 7, { verifyHeld: { heldAt: "t", prNumber: 5, reason: "r", attempts: 3 } });
  for (let i = 1; i <= 3; i++) await w.pass(i);
  assert.equal(await w.epicStall(12), undefined);
  assert.equal(await w.stall(7, "handoff-gave-up"), undefined);
  assert.equal((await repoRecordOf(w.rt, w.repo)).epicStalls, undefined);
});

test("an epic's stall lives under the epic's repo and number, survives a restart and escalates there", async () => {
  const w = world({ due: [{ epic: 900, approvedAt: APPROVED }] });
  await w.pass(1);
  assert.equal((await recordOf(w.rt, w.repo, 900)).stalls, undefined, "nothing is written under the host's number 900");
  assert.equal(w.epicStall ? (await w.epicStall(900)).id : "", "o/epics#900:epic-unanswered");
  w.restart();
  await w.pass(2);
  const s = await w.epicStall(900);
  assert.equal(s.startedAt, APPROVED);
  assert.equal(s.state, "escalated", "aged past the bound, the sweep raised it from the durable index");
  const q = Object.values((await recordOf(w.rt, { ...w.repo, githubRepo: "o/epics" }, 900)).unstick ?? {});
  assert.deepEqual(q.map((e) => e.kind), ["stalled"]);
  assert.equal((await recordOf(w.rt, w.repo, 900)).unstick, undefined);
});

test("a due epic whose breakdown was never asked is queued, not stalled, and its stall opens once it is asked", async () => {
  const queued = { epic: 1414, approvedAt: APPROVED, after: "o/svc#230", afterClosedAt: CLOSED };
  const w = world({ due: [queued], asked: [] });
  await w.pass(1);
  assert.equal(await w.epicStall(1414), undefined, "unasked: no stall, so no stalled session that cannot file the child");
  w.restart();
  await w.ask([queued]); // its breakdown was asked and answered (invoked), and it is still due
  await w.pass(2);
  assert.equal((await w.epicStall(1414)).startedAt, CLOSED, "asked and still due: the stall is tracked from the boundary");
});

test("the epic whose breakdown is in flight is stalled from the next scan, also after a restart; the queued one is not", async () => {
  const w = world({ due: [{ epic: 21, approvedAt: APPROVED, after: "o/svc#3", afterClosedAt: CLOSED }, { epic: 22, approvedAt: iso(Date.now() - 100 * 60_000) }], asked: [] });
  await w.pass(1); // asks #21; the call fails with attempts left
  w.restart();
  await w.pass(2);
  assert.equal((await w.epicStall(21))?.startedAt, CLOSED);
  assert.equal(await w.epicStall(22), undefined, "queued behind #21");
});

test("a give-up opens one handoff-gave-up stall that resolves when the hold clears", async () => {
  const w = world();
  await seed(w.rt, w.repo, 7, { verifyHeld: { heldAt: "t", prNumber: 5, reason: "r", attempts: 3 } });
  for (let i = 1; i <= 3; i++) await w.pass(i);
  const s = await w.stall(7, "handoff-gave-up");
  assert.equal(s.state, "open");
  assert.equal(s.resolver, "owner-login");
  await seed(w.rt, w.repo, 7, { verifyHeld: undefined });
  await w.pass(4);
  assert.equal((await w.stall(7, "handoff-gave-up")).state, "resolved");
});

async function giveUp(w) {
  writeFileSync(openFile, '[{"number":7,"title":"t","labels":[]}]');
  await seed(w.rt, w.repo, 7, { verifyHeld: { heldAt: "t", prNumber: 5, reason: "r", attempts: 3 } });
  for (let i = 1; i <= 3; i++) await w.pass(i);
  assert.equal((await w.stall(7, "handoff-gave-up")).state, "open");
}

test("a give-up on an issue that then closes resolves, also after a restart", async () => {
  const w = world();
  await giveUp(w);
  assert.deepEqual((await repoRecordOf(w.rt, w.repo)).handoffStalls, [7]);
  writeFileSync(openFile, "[]");
  w.restart();
  await w.pass(4);
  assert.equal((await w.stall(7, "handoff-gave-up")).state, "resolved");
  assert.equal((await repoRecordOf(w.rt, w.repo)).handoffStalls, undefined);
});

test("a terminal EM answer resolves the give-up while the hold remains", async () => {
  const w = world();
  await giveUp(w);
  await w.rt.records.updateIssueRecord(w.repo, 7, (d) => { for (const e of Object.values(d.unstick ?? {})) { e.status = "declined"; e.lastCallAt = iso(Date.now() + 60_000); } });
  await w.pass(4);
  assert.equal((await w.stall(7, "handoff-gave-up")).state, "resolved");
});

test("a give-up with the flag off writes no index", async () => {
  const w = world({ flag: false });
  await seed(w.rt, w.repo, 7, { verifyHeld: { heldAt: "t", prNumber: 5, reason: "r", attempts: 3 } });
  for (let i = 1; i <= 3; i++) await w.pass(i);
  assert.equal((await repoRecordOf(w.rt, w.repo)).handoffStalls, undefined);
});

test("flag off: a closed issue's open stall and its index are left alone, and resolve once tracking is back", async () => {
  const w = world();
  await giveUp(w);
  writeFileSync(openFile, "[]");
  delete process.env.FOREMAN_STALL_CLOCK;
  w.restart();
  await w.pass(4);
  assert.deepEqual((await repoRecordOf(w.rt, w.repo)).handoffStalls, [7]);
  assert.equal((await w.stall(7, "handoff-gave-up")).state, "open");
  process.env.FOREMAN_STALL_CLOCK = "1";
  w.restart();
  await w.pass(5);
  assert.equal((await w.stall(7, "handoff-gave-up")).state, "resolved");
});

test("an escalation after the Foreman's own give-up notice is the EM's answer; the notice itself is not", async () => {
  const w = world();
  await giveUp(w);
  const entry = async () => Object.values((await recordOf(w.rt, w.repo, 7)).unstick ?? {}).find((e) => e.status === "escalated");
  const local = await entry();
  assert.equal(local.status, "escalated");
  assert.ok(local.gaveUpAt, "the local notice stamps gaveUpAt");
  await w.pass(4);
  assert.equal((await w.stall(7, "handoff-gave-up")).state, "open", "the local notice alone resolves nothing");
  await w.rt.records.updateIssueRecord(w.repo, 7, (d) => { for (const e of Object.values(d.unstick ?? {})) e.lastCallAt = iso(Date.now() + 60_000); });
  await w.pass(5);
  assert.equal((await w.stall(7, "handoff-gave-up")).state, "resolved");
});

test("a batch of give-ups widens the index in one write, not one per issue", async () => {
  const w = world();
  const issues = Array.from({ length: 40 }, (_, i) => i + 100);
  writeFileSync(openFile, JSON.stringify(issues.map((number) => ({ number, title: "t", labels: [] }))));
  for (const n of issues) await seed(w.rt, w.repo, n, { verifyHeld: { heldAt: "t", prNumber: 5, reason: "r", attempts: 3 } });
  await w.pass(1);
  await w.pass(2);
  let saves = 0;
  const real = w.rt.records.updateRepoRecord.bind(w.rt.records);
  w.rt.records.updateRepoRecord = (...args) => { saves++; return real(...args); };
  await w.pass(3);
  assert.ok(saves < 10, `repo-record writes in the giving-up pass (40 issues): ${saves}`);
  assert.equal((await repoRecordOf(w.rt, w.repo)).handoffStalls.length, 40);
  for (const n of issues) assert.equal((await w.stall(n, "handoff-gave-up")).state, "open");
});

test("failed recalls of handed-off questions are indexed in one write too", async () => {
  const w = world();
  const issues = Array.from({ length: 40 }, (_, i) => i + 100);
  writeFileSync(openFile, JSON.stringify(issues.map((number) => ({ number, title: "t", labels: [] }))));
  for (const n of issues) await seed(w.rt, w.repo, n, { verifyHeld: { heldAt: "t", prNumber: 5, reason: "r", attempts: 3 } });
  await w.pass(1);
  for (const n of issues) await w.rt.records.updateIssueRecord(w.repo, n, (d) => { for (const e of Object.values(d.unstick ?? {})) { e.status = "invoked"; e.attempts = 2; e.recalls = 0; e.lastCallAt = iso(Date.now() - 3_600_000); } });
  let saves = 0;
  const real = w.rt.records.updateRepoRecord.bind(w.rt.records);
  w.rt.records.updateRepoRecord = (...args) => { saves++; return real(...args); };
  await w.pass(2);
  assert.ok(saves < 10, `repo-record writes (40 failed recalls): ${saves}`);
  assert.equal((await repoRecordOf(w.rt, w.repo)).handoffStalls?.length, 40);
});

test("heldEpics reads the index and the asked-about epics, nothing else", () => {
  assert.deepEqual(heldEpics(null), []);
  const unstick = { "0:epic-decompose:21-t": { issue: 0, kind: "epic-decompose", tag: "21-t" } };
  assert.deepEqual(heldEpics({ epicStalls: [12, 21], unstick }).sort(), [12, 21]);
});

// #385: a release-gate the EM took is delivered, not a stall. The give-up stalls the old watch opened are closed on deploy.
test("a release gate taken by the EM is never given up on, and a handoff-gave-up stall open at deploy resolves", async () => {
  const w = world();
  writeFileSync(openFile, '[{"number":7,"title":"t","labels":[{"name":"pr approved"}]}]');
  const reason = releaseGateReason(["pr approved"], "[]");
  const old = iso(Date.now() - 48 * 3_600_000);
  // What the old build left: the gate taken, recalled to its cap, given up on, one open stall.
  await seed(w.rt, w.repo, 7, { unstick: { "7:release-gate": { issue: 7, kind: "release-gate", reason, status: "invoked", attempts: 4, recalls: 3, since: old, lastCallAt: old, gaveUpAt: old } } });
  await reportStall(w.rt, w.repo, { issue: 7, cause: "handoff-gave-up", eventAt: old, affected: ["o/host#7"], resolver: "owner-login", nextAction: "take release-gate: the EM handoff gave up", resumptionCondition: "x", evidence: "e" });
  await w.rt.records.updateRepoRecord(w.repo, (d) => { d.handoffStalls = [7]; });
  assert.equal((await w.stall(7, "handoff-gave-up")).state, "open");
  assert.equal(await w.pass(1), 0, "no EM call on the unchanged reason");
  assert.equal((await w.stall(7, "handoff-gave-up")).state, "resolved", "the delivered handoff is not a stall");
  assert.equal((await repoRecordOf(w.rt, w.repo)).handoffStalls, undefined);
  const e = (await recordOf(w.rt, w.repo, 7)).unstick["7:release-gate"];
  assert.equal(e.status, "invoked", "the entry stands, so the card keeps its wait reason");
  for (let i = 2; i <= 5; i++) assert.equal(await w.pass(i), 0);
  assert.equal((await w.stall(7, "handoff-gave-up")).state, "resolved", "and no new stall opens");
});

test("a legacy escalated release gate (recalled, then given up on) resolves its stall on deploy; a never-delivered one keeps it", async () => {
  const w = world();
  writeFileSync(openFile, '[{"number":7,"title":"t","labels":[{"name":"pr approved"}]}]');
  const reason = releaseGateReason(["pr approved"], "[]");
  const old = iso(Date.now() - 48 * 3_600_000);
  const gaveUp = iso(Date.now() - 24 * 3_600_000);
  await seed(w.rt, w.repo, 7, { unstick: { "7:release-gate": { issue: 7, kind: "release-gate", reason, status: "escalated", attempts: 4, recalls: 3, since: old, lastCallAt: old, gaveUpAt: gaveUp } } });
  await reportStall(w.rt, w.repo, { issue: 7, cause: "handoff-gave-up", eventAt: gaveUp, affected: ["o/host#7"], resolver: "owner-login", nextAction: "take release-gate", resumptionCondition: "x", evidence: "e" });
  await w.rt.records.updateRepoRecord(w.repo, (d) => { d.handoffStalls = [7]; });
  assert.equal(await w.pass(1), 0, "no EM call on the unchanged reason");
  assert.equal((await w.stall(7, "handoff-gave-up")).state, "resolved");
  assert.equal((await repoRecordOf(w.rt, w.repo)).handoffStalls, undefined, "the index clears");
});

// --- Stage stalls: approved / prodVerifyHeld -> Foreman, awaitingRelease -> the escalation owner (stage-stalls.ts) ---
import { activeWorkSource } from "../dist/plugins/registry.js";
import { registerWorkSource } from "../dist/work-source.js";
import { gateAnswered, planStageStalls, releaseWaits } from "../dist/stage-stalls.js";

/** Runs `body` with the work source's snapshot answering `stages()` ({ issue: stage }), or throwing when it returns null. */
async function withStages(stages, body) {
  const real = activeWorkSource();
  registerWorkSource({ ...real, snapshot: async () => {
    const s = stages();
    if (s === null) throw new Error("source down");
    return Object.entries(s).map(([n, stage]) => ({ item: { issueNumber: Number(n), repo: "o/host" }, stage, detail: "" }));
  } });
  try { await body(); } finally { registerWorkSource(real); }
}

test("an approved card opens a Foreman-owned stage stall that keeps its start and resolves when the card moves", async () => {
  const w = world();
  writeFileSync(openFile, '[{"number":7,"title":"t","labels":[]}]');
  let stage = "approved";
  await withStages(() => ({ 7: stage }), async () => {
    await w.pass(1);
    const s = await w.stall(7, "stage-approved");
    assert.equal(s.state, "open");
    assert.equal(s.resolver, "Foreman");
    assert.deepEqual(s.affected, ["o/host#7"]);
    assert.deepEqual((await repoRecordOf(w.rt, w.repo)).stageStalls, [7]);
    await w.pass(2);
    assert.equal((await w.stall(7, "stage-approved")).startedAt, s.startedAt, "a repeat never re-stamps the start");
    stage = "implementing";
    await w.pass(3);
    assert.equal((await w.stall(7, "stage-approved")).state, "resolved");
    assert.equal((await repoRecordOf(w.rt, w.repo)).stageStalls, undefined);
  });
});

test("prod verification held is the Foreman's; awaiting release is the escalation owner's; a move between them swaps the stall", async () => {
  const w = world();
  writeFileSync(openFile, '[{"number":7,"title":"t","labels":[]},{"number":8,"title":"t","labels":[]}]');
  let s7 = "awaitingRelease";
  await withStages(() => ({ 7: s7, 8: "prodVerifyHeld" }), async () => {
    await w.pass(1);
    assert.equal((await w.stall(7, "stage-awaiting-release")).resolver, "owner-login");
    assert.equal((await w.stall(8, "stage-prod-verify-held")).resolver, "Foreman");
    s7 = "prodVerifyHeld";
    await w.pass(2);
    assert.equal((await w.stall(7, "stage-awaiting-release")).state, "resolved");
    assert.equal((await w.stall(7, "stage-prod-verify-held")).state, "open");
    assert.deepEqual((await repoRecordOf(w.rt, w.repo)).stageStalls, [7, 8]);
  });
});

test("a stage stall on a card that closes resolves through the index, also after a restart", async () => {
  const w = world();
  writeFileSync(openFile, '[{"number":7,"title":"t","labels":[]}]');
  await withStages(() => ({ 7: "awaitingRelease" }), async () => {
    await w.pass(1);
    assert.equal((await w.stall(7, "stage-awaiting-release")).state, "open");
    writeFileSync(openFile, "[]");
    w.restart();
    await w.pass(2);
    assert.equal((await w.stall(7, "stage-awaiting-release")).state, "resolved");
    assert.equal((await repoRecordOf(w.rt, w.repo)).stageStalls, undefined);
  });
});

test("stage stalls: flag off writes nothing, and an unreadable source touches nothing", async () => {
  writeFileSync(openFile, '[{"number":7,"title":"t","labels":[]}]');
  const off = world({ flag: false });
  await withStages(() => ({ 7: "approved" }), async () => { await off.pass(1); });
  assert.equal(await off.stall(7, "stage-approved"), undefined);
  const w = world();
  let up = true;
  await withStages(() => (up ? { 7: "approved" } : null), async () => {
    await w.pass(1);
    up = false;
    await w.pass(2);
    assert.equal((await w.stall(7, "stage-approved")).state, "open", "a failed stage read resolves nothing");
    assert.deepEqual((await repoRecordOf(w.rt, w.repo)).stageStalls, [7]);
  });
});

test("planStageStalls keeps an unreadable indexed card and resolves a closed card's live stall only", () => {
  const live = { "stage-approved": { state: "open", cause: "stage-approved", affected: [] } };
  const done = { "stage-approved": { state: "resolved", cause: "stage-approved", affected: [] } };
  const plan = planStageStalls(new Map([[1, "approved"], [2, "merged"]]), new Map([[1, undefined], [2, live]]), new Map([[3, live], [4, done]]), [5], "o/host");
  assert.deepEqual(plan.report.map((r) => [r.issue, r.rule.cause]), [[1, "stage-approved"]]);
  assert.deepEqual(plan.resolve, [{ issue: 2, cause: "stage-approved" }, { issue: 3, cause: "stage-approved" }]);
  assert.deepEqual(plan.index, [1, 5]);
});

test("a card another stall already owns opens no stage stall, on its own record or named in a release stall's affected", () => {
  const release = { "release-sign-off": { state: "escalated", cause: "release-sign-off", affected: ["o/host#1", "o/host#2"] } };
  const plan = planStageStalls(new Map([[1, "awaitingSignoff"], [2, "awaitingSignoff"], [3, "releasing"], [4, "pendingVerification"]]),
    new Map([[1, release], [2, undefined], [3, undefined], [4, undefined]]), new Map(), [], "o/host");
  // #3 is in the same release the release stall owns: no stall of its own. #4 is outside the release.
  assert.deepEqual(plan.report.map((r) => [r.issue, r.rule.cause, r.rule.resolver]), [[4, "stage-pending-verification", "EM"]]);
  assert.deepEqual(plan.index, [4]);
});

test("a signed card in a release a release-level stall holds opens no stage stall, and its live one resolves (no new episode per sign-off flip)", () => {
  // 2026-12-07: a docs repo's #1127 was signed and sat in release PR #1130, which #1118's `release-sign-off` stall held.
  // The sign-off status flipped between pending and failing on each new head, so the card moved releasing <-> awaitingSignoff,
  // each move resolved one stage stall and opened the next episode, and the EM seat ran a new session every ~2 hours.
  const release = { "release-sign-off": { state: "escalated", cause: "release-sign-off", affected: ["o/host#1118"] } };
  const flipped = { "stage-awaiting-signoff": { state: "escalated", cause: "stage-awaiting-signoff", affected: ["o/host#1127"], episode: 7 } };
  for (const stage of ["awaitingSignoff", "releasing"]) {
    const plan = planStageStalls(new Map([[1118, "pendingVerification"], [1127, stage], [1134, stage]]),
      new Map([[1118, release], [1127, flipped], [1134, undefined]]), new Map(), [], "o/host");
    assert.deepEqual(plan.report.filter((r) => r.issue !== 1118), [], `${stage}: a covered card reports nothing`);
    assert.deepEqual(plan.resolve, [{ issue: 1127, cause: "stage-awaiting-signoff" }], `${stage}: the standing stage stall resolves`);
  }
  // Without the release stall the same card is the EM's wait again.
  const alone = planStageStalls(new Map([[1127, "awaitingSignoff"]]), new Map([[1127, undefined]]), new Map(), [], "o/host");
  assert.deepEqual(alone.report.map((r) => r.rule.cause), ["stage-awaiting-signoff"]);
  // A resolved release stall covers nothing.
  const over = { "release-sign-off": { ...release["release-sign-off"], state: "resolved" } };
  const after = planStageStalls(new Map([[1118, "done"], [1127, "releasing"]]), new Map([[1118, over], [1127, undefined]]), new Map(), [], "o/host");
  assert.deepEqual(after.report.map((r) => [r.issue, r.rule.cause]), [[1127, "stage-releasing"]]);
});

/** Ages issue 7's `cause` stall past the escalation bound, as if it opened 200 minutes ago. */
async function age(w, cause) {
  const r = await recordOf(w.rt, w.repo, 7);
  await seed(w.rt, w.repo, 7, { stalls: { ...r.stalls, [cause]: { ...r.stalls[cause], startedAt: APPROVED } } });
}
const stalledKeys = async (w) => Object.values((await recordOf(w.rt, w.repo, 7)).unstick ?? {}).filter((e) => e.kind === "stalled").length;

test("an escalated stage stall whose card moves is resolved, its question dropped, and the EM is not called about it again", async () => {
  const w = world();
  writeFileSync(openFile, '[{"number":7,"title":"t","labels":[]}]');
  let stage = "approved";
  await withStages(() => ({ 7: stage }), async () => {
    await w.pass(1);
    await age(w, "stage-approved");
    await w.pass(2);
    assert.equal((await w.stall(7, "stage-approved")).state, "escalated");
    const delivered = w.stalledCalls(7, "stage-approved");
    assert.ok(delivered >= 1, "the escalation reached the EM");
    stage = "merged";
    await w.pass(3);
    await w.pass(4);
    assert.equal((await w.stall(7, "stage-approved")).state, "resolved");
    assert.equal(await stalledKeys(w), 0, "no stalled question stands or is recreated");
    assert.equal(w.stalledCalls(7, "stage-approved"), delivered, "no call about the resolved stall");
  });
});

test("a stage stall that ages past the bound in the same pass its card moves is never delivered", async () => {
  const w = world();
  writeFileSync(openFile, '[{"number":7,"title":"t","labels":[]}]');
  let stage = "approved";
  await withStages(() => ({ 7: stage }), async () => {
    await w.pass(1);
    await age(w, "stage-approved");
    stage = "merged";
    await w.pass(2);
    await w.pass(3);
    assert.equal((await w.stall(7, "stage-approved")).state, "resolved");
    assert.equal(await stalledKeys(w), 0);
    assert.equal(w.stalledCalls(7, "stage-approved"), 0);
  });
});

test("a closed card whose resolve cannot be saved stays in the stage-stall index and resolves once the save works", async () => {
  const w = world();
  writeFileSync(openFile, '[{"number":7,"title":"t","labels":[]}]');
  await withStages(() => ({ 7: "awaitingRelease" }), async () => {
    await w.pass(1);
    writeFileSync(openFile, "[]");
    const source = activeWorkSource();
    const save = source.saveRecord;
    breakRecords([7], { saves: true });
    await w.pass(2);
    assert.equal((await w.stall(7, "stage-awaiting-release")).state, "open");
    assert.deepEqual((await repoRecordOf(w.rt, w.repo)).stageStalls, [7], "the index keeps the unresolved card");
    source.saveRecord = save;
    await w.pass(3);
    assert.equal((await w.stall(7, "stage-awaiting-release")).state, "resolved");
    assert.equal((await repoRecordOf(w.rt, w.repo)).stageStalls, undefined);
  });
});

test("an approved card queued behind a build in the same repo opens no stall, and a live one resolves", () => {
  const live = { "stage-approved": { state: "open", cause: "stage-approved", affected: [] } };
  for (const busy of ["implementing", "inReview", "reviewing", "changesRequested", "revising"]) {
    const plan = planStageStalls(new Map([[1, "approved"], [2, "approved"], [3, busy]]), new Map([[1, undefined], [2, live], [3, undefined]]), new Map(), [], "o/host");
    assert.deepEqual(plan.report, [], `${busy}: a queued card is not reported`);
    assert.deepEqual(plan.resolve, [{ issue: 2, cause: "stage-approved" }], `${busy}: a live stall on a queued card resolves`);
  }
  const free = planStageStalls(new Map([[1, "approved"], [3, "merged"]]), new Map([[1, undefined], [3, undefined]]), new Map(), [], "o/host");
  assert.deepEqual(free.report.map((r) => [r.issue, r.rule.cause]), [[1, "stage-approved"]], "with the build free the stall opens");
  const held = planStageStalls(new Map([[1, "prodVerifyHeld"], [3, "inReview"]]), new Map([[1, undefined], [3, undefined]]), new Map(), [], "o/host");
  assert.deepEqual(held.report.map((r) => [r.issue, r.rule.cause]), [[1, "stage-prod-verify-held"]], "only approved cards queue");
});

// The board cannot show a build in flight: the card being built keeps `approved` until its PR is labelled (Tech Lead
// review of PR 441, R1-R4). The unstick pass reads the picker's own occupancy instead.
import { codeHost as realCodeHost, setCodeHost as setHost } from "../dist/plugins/registry.js";

async function withFeaturePr(pr, body) {
  const real = realCodeHost();
  setHost(new Proxy(real, { get: (t, k) => (k === "findOpenFeaturePR" ? async () => pr() : Reflect.get(t, k)) }));
  try { await body(); } finally { setHost(null); }
}

test("an approved card behind a build in flight (both cards still approved on the board) opens no stall; a live one resolves and its clock restarts once the build is free", async () => {
  const w = world();
  writeFileSync(openFile, '[{"number":1,"title":"t","labels":[]},{"number":3,"title":"t","labels":[]}]');
  await withFeaturePr(() => null, () => withStages(() => ({ 1: "approved", 3: "approved" }), async () => {
    await w.pass(1);
    const first = await w.stall(1, "stage-approved");
    assert.equal(first.state, "open", "build free: the clock runs");
    w.rt.builds.started(w.repo.name); // #3's implement session claims the build; the board still shows approved
    await w.pass(2);
    assert.equal((await w.stall(1, "stage-approved")).state, "resolved", "R2: a live stall on a queued card resolves");
    assert.equal((await w.stall(3, "stage-approved")).state, "resolved", "the card being built is not stalled either");
    await w.pass(3);
    assert.equal((await w.stall(1, "stage-approved")).state, "resolved", "R1: no stall reopens while the build is taken");
    w.rt.builds.ended(w.repo.name);
    await w.pass(4);
    const fresh = await w.stall(1, "stage-approved");
    assert.equal(fresh.state, "open", "R3: the build free, the clock starts again");
    assert.notEqual(fresh.startedAt, first.startedAt, "R3: a fresh clock, not the old start");
  }));
});

test("a merge awaiting dev verification holds the build: an approved card behind it opens no stall, and stalls once the picker finds the build free", async () => {
  // 2026-11-29: a card queued behind another's dev verification (implement gate 2) was raised twice as a Foreman fault.
  const w = world();
  writeFileSync(openFile, '[{"number":1,"title":"t","labels":[]},{"number":2,"title":"t","labels":[]}]');
  await withFeaturePr(() => null, () => withStages(() => ({ 1: "approved", 2: "merged" }), async () => {
    w.rt.memory.buildHeldBy.set(w.repo.name, "#2's dev verification"); // the picker's last pass queued behind it
    await w.pass(1);
    assert.equal(await w.stall(1, "stage-approved"), undefined, "queued behind the verification");
    w.rt.memory.buildHeldBy.delete(w.repo.name); // the picker's next pass found nothing holding the build
    await w.pass(2);
    assert.equal((await w.stall(1, "stage-approved")).state, "open", "build free and still approved: the clock runs");
  }));
});

test("an open feature PR holds the build: approved cards behind it open no stall; a failed PR read is not occupancy", async () => {
  const w = world();
  writeFileSync(openFile, '[{"number":1,"title":"t","labels":[]}]');
  let pr = () => ({ number: 73, issueNumbers: [9] });
  await withFeaturePr(() => pr(), () => withStages(() => ({ 1: "approved" }), async () => {
    await w.pass(1);
    assert.equal(await w.stall(1, "stage-approved"), undefined, "queued behind PR #73");
    pr = () => { throw new Error("gh down"); };
    await w.pass(2);
    assert.equal((await w.stall(1, "stage-approved")).state, "open", "an unreadable PR still stalls");
    pr = () => null;
    await w.pass(3);
    assert.equal((await w.stall(1, "stage-approved")).state, "open", "no PR: the clock keeps running");
  }));
});

test("an approved card the picker holds on a precondition opens no stall, and a live one resolves", () => {
  const live = { "stage-approved": { state: "open", cause: "stage-approved", affected: [] } };
  const plan = planStageStalls(new Map([[1, "approved"], [2, "approved"], [3, "approved"]]), new Map([[1, undefined], [2, live], [3, undefined]]), new Map(), [], "o/host", false, new Set([1, 2]));
  assert.deepEqual(plan.report.map((r) => r.issue), [3], "only the unheld approved card is reported");
  assert.deepEqual(plan.resolve, [{ issue: 2, cause: "stage-approved" }], "a live stall on a held card resolves");
  const notApproved = planStageStalls(new Map([[1, "prodVerifyHeld"]]), new Map([[1, undefined]]), new Map(), [], "o/host", false, new Set([1]));
  assert.deepEqual(notApproved.report.map((r) => [r.issue, r.rule.cause]), [[1, "stage-prod-verify-held"]], "a hold only excuses approved");
});

// A releasing card whose merged release waits on a time the SRE named is live and needs nobody.
const HOUR = 3600_000;
const releaseOf = (over = {}) => ({ pr: 100, headSha: "a".repeat(40), issues: [7], phase: "merged", mergeSha: "b".repeat(40), attempts: 0, since: iso(Date.now() - 2 * HOUR), ...over });

test("a releasing card in the SRE's timed wait opens no stage stall, an open one resolves, and it stalls once the time passes", async () => {
  const w = world();
  writeFileSync(openFile, '[{"number":7,"title":"t","labels":[]}]');
  const save = (over) => w.rt.releases.putRelease(w.repo, releaseOf(over));
  await withStages(() => ({ 7: "releasing" }), async () => {
    await save({ phase: "deploying", mergeSha: undefined });
    await w.pass(1);
    assert.equal((await w.stall(7, "stage-releasing")).state, "open", "a release that has not merged still stalls");
    await save({ retryAt: iso(Date.now() + 4 * HOUR) });
    await w.pass(2);
    assert.equal((await w.stall(7, "stage-releasing")).state, "resolved");
    assert.equal((await repoRecordOf(w.rt, w.repo)).stageStalls, undefined);
    await w.pass(3);
    assert.equal((await w.stall(7, "stage-releasing")).state, "resolved", "the wait opens no new episode");
    await save({ retryAt: iso(Date.now() - HOUR) });
    await w.pass(4);
    assert.equal((await w.stall(7, "stage-releasing")).state, "open", "a re-verification that is due and has not closed it stalls");
  });
});

test("releases that cannot be read are not a wait: the releasing card still stalls", async () => {
  const w = world();
  writeFileSync(openFile, '[{"number":7,"title":"t","labels":[]}]');
  for (const answer of [async () => null, async () => { throw new Error("down"); }]) {
    w.restart();
    w.rt.releases.loadReleases = answer;
    await withStages(() => ({ 7: "releasing" }), async () => { await w.pass(1); });
    assert.equal((await w.stall(7, "stage-releasing")).state, "open");
  }
});

test("releaseWaits: only a merged release with a time still ahead, and not a card another release is still deploying", () => {
  const now = Date.now(), ahead = iso(now + HOUR);
  assert.deepEqual([...releaseWaits([releaseOf({ issues: [7, 8], retryAt: ahead })], now)], [7, 8]);
  assert.deepEqual([...releaseWaits([releaseOf(), releaseOf({ issues: [8], retryAt: iso(now) }), releaseOf({ issues: [9], phase: "held", retryAt: ahead }), releaseOf({ issues: [10], retryAt: "not a time" })], now)], []);
  assert.deepEqual([...releaseWaits([releaseOf({ issues: [7, 8], retryAt: ahead }), releaseOf({ pr: 101, issues: [8], phase: "deploying" })], now)], [7]);
  const plan = planStageStalls(new Map([[1, "releasing"], [2, "releasing"], [3, "awaitingSignoff"]]), new Map([[1, undefined], [2, undefined], [3, undefined]]), new Map(), [], "o/host", false, new Set(), new Set([1, 3]));
  assert.deepEqual(plan.report.map((r) => r.issue), [2, 3], "the wait covers the releasing stage only");
});

// The outcome gate already has an owner's answer: a card on hold is not "waiting on the EM to run the gate".
test("a card whose release gate the EM answered opens no outcome-gate stall, and a live one resolves; any other gate state still stalls", () => {
  const entry = (status) => ({ "7:release-gate": { issue: 7, kind: "release-gate", reason: "r", status, attempts: 1, since: APPROVED } });
  for (const status of ["escalated", "declined"]) assert.equal(gateAnswered(7, entry(status), "shipped dark"), true, status);
  for (const status of ["pending", "invoked", "refused", "held", "failed"]) assert.equal(gateAnswered(7, entry(status), "shipped dark"), false, status);
  assert.equal(gateAnswered(7, undefined, "shipped dark"), false, "never asked");
  assert.equal(gateAnswered(8, entry("declined"), "shipped dark"), false, "another card's answer");
  const live = { "stage-pending-verification": { state: "escalated", cause: "stage-pending-verification", affected: [] } };
  const plan = planStageStalls(new Map([[1, "pendingVerification"], [2, "pendingVerification"], [3, "pendingVerification"], [4, "awaitingSignoff"]]),
    new Map([[1, undefined], [2, live], [3, undefined], [4, undefined]]), new Map(), [], "o/host", false, new Set(), new Set(), new Set([1, 2, 4]));
  assert.deepEqual(plan.report.map((r) => r.issue), [3, 4], "the answer covers the outcome gate only");
  assert.deepEqual(plan.resolve, [{ issue: 2, cause: "stage-pending-verification" }]);
});

test("in an open release, answered cards and the signed card waiting only on them open no stage stall", () => {
  const plan = (answered) => planStageStalls(new Map([[1, "awaitingRelease"], [2, "awaitingRelease"], [3, "awaitingSignoff"]]),
    new Map([[1, undefined], [2, undefined], [3, undefined]]), new Map(), [], "o/host", false, new Set(), new Set(), new Set(answered)).report.map((r) => r.issue);
  assert.deepEqual(plan([1, 2]), []);
  assert.deepEqual(plan([1]), [2, 3], "one unanswered card keeps the release waiting on the EM");
});

test("a taken gate counts as answered only while the grant state holds the whole repo out of production", () => {
  const entry = (status, grant) => ({ "7:release-gate": { issue: 7, kind: "release-gate", reason: releaseGateReason(["pr approved"], grant), status, attempts: 1, since: APPROVED } });
  const held = JSON.stringify({ granted: false, missing: ["o/r#7 carries no grant"], repoHold: '2026-12-28: "not to production yet [dev only]"', ungrantedEpics: [] });
  assert.equal(gateAnswered(7, entry("invoked", held), "shipped dark"), true);
  for (const status of ["pending", "refused", "held", "failed"]) assert.equal(gateAnswered(7, entry(status, held), "shipped dark"), false, status);
  assert.equal(gateAnswered(7, entry("invoked", JSON.stringify({ granted: true, repoHold: "held" })), "shipped dark"), false, "the card has its own grant: the gate must run");
  assert.equal(gateAnswered(7, entry("invoked", JSON.stringify({ granted: false })), "shipped dark"), false, "no repo hold");
  assert.equal(gateAnswered(7, entry("invoked", "{not json}"), "shipped dark"), false, "unreadable grant state");
});

test("a taken gate counts as answered when it was asked with the shipped-dark label on the card, a granted card included", () => {
  const grant = JSON.stringify({ granted: true, missing: [] });
  const entry = (status, labels) => ({ "7:release-gate": { issue: 7, kind: "release-gate", reason: releaseGateReason(labels, grant), status, attempts: 1, since: APPROVED } });
  const dark = ["pr approved", "deliver-to-prod", "shipped dark"];
  assert.equal(gateAnswered(7, entry("invoked", dark), "shipped dark"), true);
  for (const status of ["pending", "refused", "held", "failed"]) assert.equal(gateAnswered(7, entry(status, dark), "shipped dark"), false, status);
  assert.equal(gateAnswered(7, entry("invoked", ["pr approved", "deliver-to-prod"]), "shipped dark"), false, "asked before it shipped dark: the gate must run again");
  assert.equal(gateAnswered(7, entry("invoked", ["not shipped dark"]), "shipped dark"), false, "a whole label, not a part of one");
  assert.equal(gateAnswered(7, entry("invoked", dark), "dark launch"), false, "the configured label decides");
});

test("a taken gate counts as answered when it was asked with dev-only on an ungranted card", () => {
  const entry = (status, labels, grant) => ({ "7:release-gate": { issue: 7, kind: "release-gate", reason: releaseGateReason(labels, grant), status, attempts: 1, since: APPROVED } });
  const ungranted = JSON.stringify({ granted: false, held: "label `dev-only`", missing: ["o/r#7 carries no `deliver-to-prod` label", "held: label `dev-only`"], ungrantedEpics: [] });
  const labels = ["pr approved", "dev-only"];
  assert.equal(gateAnswered(7, entry("invoked", labels, ungranted), "shipped dark"), true);
  for (const status of ["pending", "refused", "held", "failed"]) assert.equal(gateAnswered(7, entry(status, labels, ungranted), "shipped dark"), false, status);
  assert.equal(gateAnswered(7, entry("invoked", labels, JSON.stringify({ granted: true })), "shipped dark"), false, "granted: the gate must run");
  assert.equal(gateAnswered(7, entry("invoked", labels, "{not json}"), "shipped dark"), false, "unreadable grant state");
  assert.equal(gateAnswered(7, entry("invoked", ["pr approved"], ungranted), "shipped dark"), false, "asked before the label");
  assert.equal(gateAnswered(7, entry("invoked", ["not dev-only"], ungranted), "shipped dark"), false, "a whole label, not a part of one");
});

test("an ungranted dev-only card the EM answered resolves its stage stall through the pass", async () => {
  const w = world();
  writeFileSync(openFile, '[{"number":7,"title":"t","labels":[{"name":"pr approved"},{"name":"dev-only"}]}]');
  await withStages(() => ({ 7: "pendingVerification" }), async () => {
    await w.pass(1);
    assert.equal((await w.stall(7, "stage-pending-verification")).state, "open", "nobody has answered yet");
    const reason = releaseGateReason(["pr approved", "dev-only"], JSON.stringify({ granted: false }));
    await w.rt.records.updateIssueRecord(w.repo, 7, (d) => {
      d.unstick = { ...d.unstick, "7:release-gate": { issue: 7, kind: "release-gate", reason, status: "invoked", attempts: 1, since: APPROVED } };
    });
    await w.pass(2);
    assert.equal((await w.stall(7, "stage-pending-verification")).state, "resolved");
  });
});

test("the pass reads the gate's answer off the card's record: a declined gate resolves the stall, a gate asked again stalls", async () => {
  const w = world();
  writeFileSync(openFile, '[{"number":7,"title":"t","labels":[]}]');
  const answer = (status) => w.rt.records.updateIssueRecord(w.repo, 7, (d) => {
    d.unstick = { ...d.unstick, "7:release-gate": { issue: 7, kind: "release-gate", reason: "r", status, attempts: 1, since: APPROVED } };
  });
  await withStages(() => ({ 7: "pendingVerification" }), async () => {
    await w.pass(1);
    assert.equal((await w.stall(7, "stage-pending-verification")).state, "open");
    await answer("declined");
    await w.pass(2);
    assert.equal((await w.stall(7, "stage-pending-verification")).state, "resolved");
    await answer("pending");
    await w.pass(3);
    assert.equal((await w.stall(7, "stage-pending-verification")).state, "open");
  });
});

test("a granted card the EM took after it shipped dark resolves its stage stall through the pass", async () => {
  const w = world();
  writeFileSync(openFile, '[{"number":7,"title":"t","labels":[{"name":"pr approved"},{"name":"shipped dark"}]}]');
  await withStages(() => ({ 7: "pendingVerification" }), async () => {
    await w.pass(1);
    assert.equal((await w.stall(7, "stage-pending-verification")).state, "open", "nobody has answered yet");
    const reason = releaseGateReason(["pr approved", "shipped dark"], JSON.stringify({ granted: true }));
    await w.rt.records.updateIssueRecord(w.repo, 7, (d) => {
      d.unstick = { ...d.unstick, "7:release-gate": { issue: 7, kind: "release-gate", reason, status: "invoked", attempts: 1, since: APPROVED } };
    });
    await w.pass(2);
    assert.equal((await w.stall(7, "stage-pending-verification")).state, "resolved");
  });
});
