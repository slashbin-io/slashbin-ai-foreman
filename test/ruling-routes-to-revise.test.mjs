// An EM scope ruling newer than a CHANGES_REQUESTED verdict sends the PR to revise, never to another review.
//
// 2026-11-29. The reviser answered the Tech Lead's verdict with no commit, which
// returns a PR to review at the same head. Review was held after three same-head attempts; the EM's ruling released
// the hold, and the Foreman re-reviewed the same head three more times (same verdict) and held it again. The
// reviser, the only stage that reads a ruling, never ran.

import { test } from "node:test";
import assert from "node:assert/strict";
import { githubSource } from "./source-text.mjs";

const github = githubSource();
const fn = github.slice(github.indexOf("export async function rulingAfterChangesRequested"));
const body = fn.slice(0, fn.indexOf("\n}\n"));

test("the ruling check runs before the no-commit re-review and returns a stranded (revise) candidate", () => {
  const find = github.slice(github.indexOf("export async function findPRsNeedingReview"));
  const guard = find.slice(find.indexOf("if (await hasFreshReview("), find.indexOf("needs review (issues"));
  const ruling = guard.indexOf("rulingAfterChangesRequested(");
  assert.ok(ruling > 0, "without it a ruled PR is re-reviewed at the same head");
  assert.ok(ruling < guard.indexOf("returnedToReviewSinceVerdict("), "the ruling wins over the no-commit re-review");
  const branch = guard.slice(ruling, guard.indexOf("returnedToReviewSinceVerdict("));
  assert.match(branch, /stranded: true/);
});

test("only a reviewer's latest CHANGES_REQUESTED, followed by an EM ruling comment, qualifies", () => {
  assert.match(body, /byReviewer\(r, reviewerLogin\)/);
  assert.match(body, /latest\?\.state !== "CHANGES_REQUESTED"\) return false/);
  assert.match(body, /EM_RULING_PATTERN\.test\(/);
  assert.match(body, /getTime\(\) > verdictMs/);
});

test("a failed read throws instead of routing blind (EM#1244 f5)", () => {
  assert.doesNotMatch(body, /catch \(/);
});
