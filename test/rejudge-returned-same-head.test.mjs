// A PR returned to review with no new commit is re-judged, not re-offered for nothing.
//
// A service PR, 2026-11-29. The Tech Lead requested changes at a head;
// the reviser answered with measurements and no commit, and the issue went back
// to `pr under review` (no-commit-rereview.test.mjs). The review phase offered the PR
// again, but the Tech Lead never re-judges a head its own CHANGES_REQUESTED sits on
// unless told `--rejudge`: it exited 0, wrote nothing, and moved no label. Three such
// runs held the review; each EM scope ruling released it for three more no-op runs. The
// reviser was never offered the card, so the PR could not move at all.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mkTmp } from "./tmp-dir.mjs";
import { reviewViaTechLead } from "../dist/plugins/tech-lead.js";

const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const src = (p) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf-8");
process.env.TECHLEAD_GITHUB_KEY ||= "test-token-not-real";

test("--rejudge is passed to the Tech Lead only when asked", async () => {
  const dir = mkTmp("fake-tl-");
  mkdirSync(join(dir, "bin"));
  const argsFile = join(dir, "args.json");
  writeFileSync(join(dir, "bin/tech-lead.mjs"), `
    import { writeFileSync } from "node:fs";
    writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
    console.log("FOREMAN_REVIEW pr=#5 verdict=REQUEST_CHANGES merged=no deploy=NA");
  `);
  const cfg = { techLeadPath: dir, emRepoPath: "/em", reviewMaxDurationMs: 30_000 };
  const repo = { name: "r", githubRepo: "o/r" };
  await reviewViaTechLead(repo, cfg, 5, logger, undefined, undefined, undefined, false, undefined, true);
  assert.deepEqual(JSON.parse(readFileSync(argsFile, "utf8")), ["review-pr", "--repo", "o/r", "--pr", "5", "--rejudge"]);
  await reviewViaTechLead(repo, cfg, 5, logger);
  assert.ok(!JSON.parse(readFileSync(argsFile, "utf8")).includes("--rejudge"), "an ordinary review never forces a re-judge");
});

test("the returned-with-no-new-commit path is the one candidate marked rejudge", () => {
  const queue = src("github/review-queue.ts");
  const find = queue.slice(queue.indexOf("export async function findPRsNeedingReview"));
  const returned = find.slice(find.indexOf("was returned to review after its last verdict"));
  assert.match(returned.slice(0, 400), /rejudge: true/, "the re-review of an unchanged head must ask the Tech Lead to re-judge it");
  assert.equal((find.match(/rejudge: true/g) ?? []).length, 1, "only that path forces a re-judge");
});

test("the review phase hands the candidate's rejudge to the reviewer", () => {
  assert.match(src("phases/review.ts"), /agent\.reviewPr\([^)]*candidate\.rejudge === true\)/);
});

// Tech Lead review of foreman#466 (S2): a PR whose "review" ledger was already capped by pre-deployment
// no-op runs, with its last ruling older than the last attempt, must still reach its first forced re-judge,
// across a restart, without another ruling or push; and the re-judge stays bounded.
test("an already-capped PR reaches its first forced re-judge across restart, and the re-judge is bounded", async () => {
  const { InputAttempts, MAX_REVIEW_ATTEMPTS_PER_HEAD, reviewAttemptStep } = await import("../dist/step-attempts.js");
  const head = "451ef399a55c";
  // The persisted record as it stands: three no-op attempts at this head, held.
  let stored = JSON.stringify({ attempts: { review: { input: head, count: 3, at: "2026-11-29T01:41:20.000Z", held: true } } });
  const store = {
    async loadPrRecord() { return JSON.parse(stored); },
    async updatePrRecord(_r, _n, change) { const d = JSON.parse(stored); change(d); stored = JSON.stringify(d); return true; },
  };
  const repo = { name: "r", githubRepo: "o/r" };
  const staleRuling = async () => false; // the newest ruling predates the last attempt
  const results = [];
  for (let pass = 0; pass < 5; pass++) {
    const attempts = new InputAttempts(store); // a fresh instance per pass: the restart
    results.push((await attempts.admit(repo, 5, reviewAttemptStep(true), head, MAX_REVIEW_ATTEMPTS_PER_HEAD, staleRuling)).status);
  }
  assert.deepEqual(results, ["admitted", "admitted", "admitted", "held", "held"], "first re-judge admitted, then bounded at the cap");
  const ordinary = await new InputAttempts(store).admit(repo, 5, reviewAttemptStep(false), head, MAX_REVIEW_ATTEMPTS_PER_HEAD, staleRuling);
  assert.equal(ordinary.status, "held", "the ordinary review ledger stays held");
});

test("the review phase admits and refunds on the rejudge-aware ledger", () => {
  const phase = src("phases/review.ts");
  assert.match(phase, /const attemptStep = reviewAttemptStep\(candidate\.rejudge === true\)/);
  assert.match(phase, /attempts\.admit\(repoConfig, candidate\.prNumber, attemptStep, head/);
  assert.match(phase, /attempts\.refund\(repoConfig, candidate\.prNumber, attemptStep, head\)/);
});
