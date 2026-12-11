// A release held by `blocked` is read for fix-forward first (EM#4646):
// fix cards linked "blocked by" on the held card mean wait on them, then re-judge; no link means the old reading.
import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyFixForward } from "../dist/github/fix-forward.js";

const L = { prUnderReview: "pr under review", prMerged: "pr merged", prPendingActions: "pr pending actions",
  prApproved: "pr approved", readyForProd: "ready for prod release", releasePending: "release pending",
  prodVerifyHeld: "prod verification held", readyToClose: "ready to close" };
const b = (number, state, ...labels) => ({ number, state, labels: labels.map((name) => ({ name })) });
const R = "o/r";
const of = (...entries) => new Map(entries);

test("no held issue, or a held issue with no blocked-by link: none (the old reading)", () => {
  assert.deepEqual(classifyFixForward(of(), L, R), { kind: "none" });
  assert.deepEqual(classifyFixForward(of([25, []]), L, R), { kind: "none" });
  assert.deepEqual(classifyFixForward(of([25, [b(34, "open")]], [26, []]), L, R), { kind: "none" }, "one unlinked issue keeps the old reading");
});

test("an open, unmerged fix card: waiting on it, refs sorted and unique", () => {
  assert.deepEqual(classifyFixForward(of([25, [b(35, "open", "approved"), b(34, "open", "pr merged")]]), L, R), { kind: "waiting", on: ["#35"] });
  assert.deepEqual(classifyFixForward(of([25, [b(35, "open")]], [26, [b(35, "open"), b(34, "open")]]), L, R), { kind: "waiting", on: ["#34", "#35"] });
});

test("every fix card merged or closed: fixed, naming them all", () => {
  assert.deepEqual(classifyFixForward(of([25, [b(34, "closed"), b(35, "open", "ready for prod release")]]), L, R), { kind: "fixed", via: ["#34", "#35"] });
});

test("a cross-repo fix card is named with its repo", () => {
  const x = { ...b(7, "open"), repository_url: "https://api.github.com/repos/a/b" };
  assert.deepEqual(classifyFixForward(of([25, [x]]), L, R), { kind: "waiting", on: ["a/b#7"] });
});
