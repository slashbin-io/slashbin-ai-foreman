// #519: a person-built (`approved-for-human`) issue a person merged to the base branch gets no lifecycle label, so the
// release PR lists it unsigned forever. The release stage advances it to `pr merged` so the verify path signs it.
// The code host's merged-PR lookup is stubbed; the move itself runs through the real GitHub work source over a fake `gh`.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { advanceHumanMerged } from "../dist/phases/release.js";
import { setCodeHost } from "../dist/plugins/registry.js";
import { ForemanRuntime } from "../dist/runtime.js";
import { startAgentPlugins } from "./agent-plugins.mjs";

const tmp = mkdtempSync(join(tmpdir(), "foreman-human-merged-"));
const bin = join(tmp, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "package.json"), '{"type":"commonjs"}');
const GH_LOG = join(tmp, "gh.log");
writeFileSync(GH_LOG, "");
writeFileSync(join(bin, "gh"), `#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(GH_LOG)}, JSON.stringify(process.argv.slice(2)) + "\\n");
`);
chmodSync(join(bin, "gh"), 0o755);
process.env.PATH = `${bin}:${process.env.PATH}`;
process.env.FOREMAN_GITHUB_TOKEN = "t-test-token";

await startAgentPlugins();
const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };
const repoConfig = {
  githubRepo: "o/r", repoPath: tmp, baseBranch: "develop", triggerLabel: "approved",
  lifecycleLabels: { prMerged: "pr merged", prApproved: "pr approved", prUnderReview: "pr under review" },
};
const config = { techLeadPath: "/x", srePath: "/x", qaPath: "/x", emRepoPath: "/x", qaRepos: [], paperclip: { enabled: false } };
const issue = (number, ...labels) => ({ number, title: "t", labels: labels.map((name) => ({ name })) });

function setup(merged, { fail = false } = {}) {
  const asked = [];
  setCodeHost({
    hasLabel: (i, n) => i.labels.some((l) => l.name === n),
    findIssuesMergedToBase: async (_c, cands) => {
      asked.push(cands);
      if (fail) throw new Error("boom");
      return cands.filter((n) => merged.includes(n)).map((n) => ({ issueNumber: n, prNumber: n + 100 }));
    },
  });
  writeFileSync(GH_LOG, "");
  return asked;
}
const run = (issues, unsigned) => advanceHumanMerged(new ForemanRuntime(), repoConfig, config, issues, unsigned, logger);
const edits = () => readFileSync(GH_LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

test("an unsigned person-built issue with no lifecycle label, whose PR merged, is advanced with alreadyMerged", async () => {
  const asked = setup([1]);
  assert.deepEqual(await run([issue(1, "approved-for-human")], [1]), [1]);
  assert.deepEqual(asked, [[1]]);
  const e = edits();
  assert.equal(e.length, 1);
  assert.deepEqual(e[0].slice(0, 3), ["issue", "edit", "1"]);
  assert.ok(e[0].includes("pr merged"), `adds pr merged: ${e[0]}`);
});

test("an unmerged one is not advanced", async () => {
  setup([]);
  assert.deepEqual(await run([issue(2, "approved-for-human")], [2]), []);
  assert.deepEqual(edits(), []);
});

test("one with a lifecycle label, or without approved-for-human, or not unsigned, is never asked about", async () => {
  const asked = setup([3, 4, 6]);
  assert.deepEqual(await run([issue(3, "approved-for-human", "pr merged"), issue(4, "approved"), issue(6, "approved-for-human")], [3, 4]), []);
  assert.deepEqual(asked, []);
  assert.deepEqual(edits(), []);
});

test("a read error advances nothing", async () => {
  setup([5], { fail: true });
  assert.deepEqual(await run([issue(5, "approved-for-human")], [5]), []);
  assert.deepEqual(edits(), []);
});

test.after(() => setCodeHost(null));
