// A card skipped because a live stall covers it is named in that stall's `affected`, and stays named across refreshes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkTmp } from "./tmp-dir.mjs";
import { setStateDir } from "../dist/state-dir.js";
import { ForemanRuntime } from "../dist/runtime.js";
import { planStageStalls } from "../dist/stage-stalls.js";
import * as clock from "../dist/stall-clock.js";
import { startAgentPlugins } from "./agent-plugins.mjs";
import { memoryRecords, recordOf } from "./issue-records.mjs";

await startAgentPlugins();

process.env.FOREMAN_STALL_CLOCK = "1";
const repo = { name: "host", githubRepo: "o/host", repoPath: "/nonexistent" };
const ref = (n) => `o/host#${n}`;
const AT = "2026-01-01T00:00:00.000Z";

function world() {
  setStateDir(mkTmp("owner-state-"));
  const store = memoryRecords();
  const rt = new ForemanRuntime();
  const hold = (cause, holder, held) => clock.report(rt, repo, { issue: holder, cause, eventAt: AT, affected: held.map(ref), resolver: "EM", nextAction: "sign", resumptionCondition: "signed" });
  const stall = async (n, cause) => (await recordOf(rt, repo, n)).stalls?.[cause];
  /** One stage-stall pass over `stages` ([issue, stage]), with the assignments persisted as unstick does. */
  const pass = async (stages) => {
    const open = new Map();
    for (const [n] of stages) open.set(n, (await recordOf(rt, repo, n)).stalls);
    const plan = planStageStalls(new Map(stages), open, new Map(), [], "o/host");
    for (const g of plan.own) await clock.nameAffected(rt, repo, g.holder, g.cause, g.cards.map((c) => ref(c.issue)));
    return plan;
  };
  return { rt, store, hold, stall, pass };
}

for (const cause of ["release-sign-off", "release-blocked-label"]) {
  for (const stage of ["releasing", "awaitingSignoff"]) {
    test(`a card at ${stage} stays named on the ${cause} stall across two refreshes`, async () => {
      const w = world();
      await w.hold(cause, 10, [10]);
      const before = await w.stall(10, cause);
      const stages = [[10, "awaitingSignoff"], [20, stage]];
      const plan = await w.pass(stages);
      assert.deepEqual(plan.report, []);
      const assigned = await w.stall(10, cause);
      assert.deepEqual(assigned.affected, [ref(10), ref(20)]);
      for (const k of ["startedAt", "state", "evidence", "lastNotifiedAt"]) assert.deepEqual(assigned[k], before[k], k);
      await w.hold(cause, 10, [10]);
      await w.hold(cause, 10, [10]);
      assert.deepEqual((await w.stall(10, cause)).affected, [ref(10), ref(20)]);
      assert.deepEqual(JSON.parse(clock.stallReason(await w.stall(10, cause))).affected, [ref(10)], "the EM question names the holders only");
      const again = await w.pass(stages);
      assert.deepEqual([again.own, again.report], [[], []]);
    });
  }
}

test("a signed holder at awaitingRelease stays named on its own release stall", async () => {
  const w = world();
  await w.hold("release-sign-off", 10, [30]);
  const plan = await w.pass([[10, "awaitingRelease"], [30, "awaitingSignoff"]]);
  assert.deepEqual(plan.report, []);
  await w.hold("release-sign-off", 10, [30]);
  assert.deepEqual((await w.stall(10, "release-sign-off")).affected, [ref(30), ref(10)]);
});

test("a covered card that leaves the release stages gets its own stage stall", async () => {
  const w = world();
  await w.hold("release-sign-off", 10, [10]);
  await w.pass([[10, "awaitingSignoff"], [20, "awaitingSignoff"]]);
  const plan = await w.pass([[10, "awaitingSignoff"], [20, "awaitingRelease"]]);
  assert.deepEqual(plan.report.map((r) => [r.issue, r.rule.cause]), [[20, "stage-awaiting-release"]]);
});

for (const n of [25, 50, 100]) {
  test(`${n} covered cards are assigned in one record write`, async () => {
    const w = world();
    await w.hold("release-sign-off", 1, [1]);
    const stages = Array.from({ length: n + 1 }, (_, i) => [i + 1, "awaitingSignoff"]);
    const update = w.rt.records.updateIssueRecord.bind(w.rt.records);
    let writes = 0;
    w.rt.records.updateIssueRecord = (...a) => { writes++; return update(...a); };
    await w.pass(stages);
    assert.equal(writes, 1);
    await w.hold("release-sign-off", 1, [1]);
    writes = 0;
    await w.pass(stages);
    assert.equal(writes, 0, "a refresh does not undo the assignments");
    assert.equal((await w.stall(1, "release-sign-off")).affected.length, n + 1);
  });
}

test("release-holder selection takes linear work and picks the lowest holder", () => {
  const ids = Array.from({ length: 500 }, (_, i) => ((i * 263) % 500) + 1);
  const stall = { "release-sign-off": { cause: "release-sign-off", state: "open", affected: [] } };
  const open = new Map(ids.map((n) => [n, n === 7 || n === 400 ? stall : undefined]));
  const sort = Array.prototype.sort;
  let compared = 0;
  Array.prototype.sort = function (cmp) { return sort.call(this, cmp && ((a, b) => { compared++; return cmp(a, b); })); };
  let plan;
  try { plan = planStageStalls(new Map([[900, "awaitingSignoff"]]).set(1, "awaitingSignoff"), open, new Map(), [], "o/host"); }
  finally { Array.prototype.sort = sort; }
  assert.ok(compared <= 500, `${compared} comparisons`);
  assert.equal(plan.own[0].holder, 7);
});
