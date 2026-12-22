// Stage stalls: a card skipped at a ruled stage is named by the live stall that owns it (planStageStalls `own`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { planStageStalls } from "../dist/stage-stalls.js";

const release = (affected) => ({ "release-sign-off": { state: "escalated", cause: "release-sign-off", affected } });

test("a release-stage card a live release stall does not name is added to that stall, and opens no stage stall", () => {
  for (const stage of ["awaitingSignoff", "releasing"]) {
    const plan = planStageStalls(new Map([[10, "pendingVerification"], [20, stage], [30, stage]]),
      new Map([[10, release(["o/host#10", "o/host#30"])], [20, undefined], [30, undefined]]), new Map(), [], "o/host");
    assert.deepEqual(plan.own, [{ issue: 20, stage, holder: 10, cause: "release-sign-off" }], `${stage}: only the unnamed card is assigned`);
    assert.deepEqual(plan.report.filter((r) => r.issue !== 10), [], `${stage}: no covered card opens a stage stall`);
  }
});

test("an awaitingRelease card no live stall names reports its own stage stall", () => {
  const plan = planStageStalls(new Map([[10, "pendingVerification"], [20, "awaitingRelease"]]),
    new Map([[10, release(["o/host#10"])], [20, undefined]]), new Map(), [], "o/host");
  assert.deepEqual(plan.report.filter((r) => r.issue === 20).map((r) => r.rule.cause), ["stage-awaiting-release"]);
  assert.deepEqual(plan.own.filter((o) => o.issue === 20), []);
});

test("a card skipped because it holds another live stall that does not name it is added to that stall", () => {
  // The release stall sits on its first holder, #10, after #10 was signed: affected names only #30.
  const plan = planStageStalls(new Map([[10, "awaitingRelease"], [30, "awaitingSignoff"]]),
    new Map([[10, release(["o/host#30"])], [30, undefined]]), new Map(), [], "o/host");
  assert.deepEqual(plan.own, [{ issue: 10, stage: "awaitingRelease", holder: 10, cause: "release-sign-off" }]);
  assert.deepEqual(plan.report, []);
  // Already named: nothing to assign.
  const named = planStageStalls(new Map([[10, "awaitingRelease"]]), new Map([[10, release(["o/host#10"])]]), new Map(), [], "o/host");
  assert.deepEqual(named.own, []);
});

test("a queued approved card behind a build is unchanged: no stall, no assignment", () => {
  const plan = planStageStalls(new Map([[1, "approved"], [2, "implementing"]]), new Map([[1, undefined], [2, undefined]]), new Map(), [], "o/host");
  assert.deepEqual(plan.report, []);
  assert.deepEqual(plan.own, []);
});
