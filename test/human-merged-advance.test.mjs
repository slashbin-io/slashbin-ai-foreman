// #519: a person-built (`approved-for-human`) issue a person merged to the base branch gets no lifecycle label, so the
// release PR lists it unsigned forever. Implement's merged-work pass advances it to `pr merged` so the verify path runs,
// with no release PR involved and without claiming the issue. The code host's reads are stubbed; the move itself runs
// through the real GitHub work source over a fake `gh`.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { advanceHumanMerged } from "../dist/phases/implement.js";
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

function setup(open, merged, { fail = false } = {}) {
  const asked = [];
  setCodeHost({
    hasLabel: (i, n) => i.labels.some((l) => l.name === n),
    getOpenIssues: async () => open,
    findIssuesMergedToBase: async (_c, cands) => {
      asked.push(cands);
      if (fail) throw new Error("boom");
      return cands.filter((n) => merged.includes(n)).map((n) => ({ issueNumber: n, prNumber: n + 100 }));
    },
  });
  writeFileSync(GH_LOG, "");
  return asked;
}
const run = (cfg = config) => advanceHumanMerged(new ForemanRuntime(), repoConfig, cfg, logger);
const edits = () => readFileSync(GH_LOG, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

test("a person-built issue with no lifecycle label, whose PR merged, is advanced to pr merged with no release PR present", async () => {
  const asked = setup([issue(1, "approved-for-human")], [1]);
  assert.deepEqual(await run(), [1]);
  assert.deepEqual(asked, [[1]]);
  const e = edits();
  assert.equal(e.length, 1);
  assert.deepEqual(e[0].slice(0, 3), ["issue", "edit", "1"]);
  assert.ok(e[0].includes("pr merged"), `adds pr merged: ${e[0]}`);
});

test("an unmerged one is unchanged", async () => {
  setup([issue(2, "approved-for-human")], []);
  assert.deepEqual(await run(), []);
  assert.deepEqual(edits(), []);
});

test("with no verifier nothing is read or changed", async () => {
  const asked = setup([issue(3, "approved-for-human")], [3]);
  assert.deepEqual(await run({ ...config, srePath: undefined }), []);
  assert.deepEqual(asked, []);
  assert.deepEqual(edits(), []);
});

test("a lookup error advances nothing", async () => {
  setup([issue(5, "approved-for-human")], [5], { fail: true });
  assert.deepEqual(await run(), []);
  assert.deepEqual(edits(), []);
});

test("an issue with a lifecycle label, or without approved-for-human, is never asked about", async () => {
  const asked = setup([issue(6, "approved-for-human", "pr merged"), issue(7, "approved"), issue(8, "approved-for-human", "pr approved")], [6, 7, 8]);
  assert.deepEqual(await run(), []);
  assert.deepEqual(asked, []);
  assert.deepEqual(edits(), []);
});

test.after(() => setCodeHost(null));
