import { test } from "node:test";
import assert from "node:assert/strict";
import * as conditions from "../dist/conditions.js";
import * as work from "../dist/work-source.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

test("a problem is announced once when it starts and once when it ends, and a poisoned observer stops nothing", async () => {
  const got = [];
  work.addObserver({ onEvent: async (e) => { if (e.kind === "condition") throw new Error("poisoned"); } });
  work.addObserver({ onEvent: async (e) => { if (e.kind === "condition") got.push([e.condition, e.subject, e.active, e.reason]); } });
  conditions.clearCondition("pass-failed", "example/a implement", quiet);
  conditions.raiseCondition("pass-failed", "example/a implement", "boom", quiet);
  conditions.raiseCondition("pass-failed", "example/a implement", "again", quiet);
  assert.deepEqual(conditions.activeSubjects("pass-failed"), ["example/a implement"]);
  conditions.clearCondition("pass-failed", "example/a implement", quiet);
  conditions.clearCondition("pass-failed", "example/a implement", quiet);
  await work.flushObservers();
  assert.deepEqual(got, [["pass-failed", "example/a implement", true, "boom"], ["pass-failed", "example/a implement", false, undefined]]);
  assert.deepEqual(conditions.activeSubjects("pass-failed"), []);
});
