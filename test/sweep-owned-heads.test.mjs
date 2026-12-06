// The open-PR sweep (sweepOpenPrStates) branch-updates a BEHIND PR, which is a write to its head. 2026-12-06 (3.0.0
// pre-release review): it updated every non-draft BEHIND head that was not a sync or production head, so it merged
// the base into people's branches, and on a sync-only (review-only) repo it ran before the review intake. Only
// Foreman-owned feature heads (isForemanOwnedHead) are swept, and a sync-only repo's review lane sweeps nothing.
import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, chmodSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkTmp } from "./tmp-dir.mjs";
import { sweepOpenPrStates, MERGE_STALL_WARN_CYCLES } from "../dist/github/branch.js";
import * as branch from "../dist/github/branch.js";
import { setCodeHost, setProcessModeSource } from "../dist/plugins/registry.js";
import { runLanePass } from "../dist/orchestrator.js";
import { ForemanRuntime } from "../dist/runtime.js";

const dir = mkTmp("fake-gh-sweep-owned-");
const log = join(dir, "calls");
writeFileSync(join(dir, "gh"), `#!/bin/sh
echo "$*" >> "${log}"
case "$1 $2" in
  "pr list") cat "${dir}/list";;
esac
exit 0
`);
chmodSync(join(dir, "gh"), 0o755);
process.env.PATH = `${dir}:${process.env.PATH}`;
process.env.TECHLEAD_GITHUB_KEY = "t-test-token";
process.env.FOREMAN_GITHUB_TOKEN = "f-test-token";
const lines = { warn: [] };
const logger = { debug() {}, info() {}, warn: (m) => lines.warn.push(m), error() {}, child() { return this; } };
const reset = () => { writeFileSync(log, ""); lines.warn = []; };
const updates = () => [...readFileSync(log, "utf8").matchAll(/update-branch/g)].length;
const list = (head, state, isDraft = false) =>
  writeFileSync(join(dir, "list"), JSON.stringify([{ number: 7, headRefName: head, mergeStateStatus: state, isDraft }]));

const DEFAULT = { featureBranch: "features" };
const BOT = { featureBranch: "features", branchPrefix: "bot/" };

// [case, ownership, head, mergeStateStatus, isDraft, updated?]
const table = [
  ["default-prefix head", DEFAULT, "foreman/12-add-x", "BEHIND", false, true],
  ["configured-prefix head", BOT, "bot/3-add-y", "BEHIND", false, true],
  ["default prefix under a configured prefix (not owned)", BOT, "foreman/3-add-y", "BEHIND", false, false],
  ["exact legacy featureBranch head", DEFAULT, "features", "BEHIND", false, true],
  ["a head that only starts with the legacy featureBranch", DEFAULT, "features-extra", "BEHIND", false, false],
  ["human head (feature/)", DEFAULT, "feature/7-human-work", "BEHIND", false, false],
  ["human head (person/)", DEFAULT, "alice/live-work", "BEHIND", false, false],
  ["dedicated sync head", DEFAULT, "foreman/sync-main-into-develop", "BEHIND", false, false],
  ["production head", DEFAULT, "main", "BEHIND", false, false],
  ["draft Foreman head", DEFAULT, "foreman/13-draft", "BEHIND", true, false],
  ["non-BEHIND Foreman head (DIRTY)", DEFAULT, "foreman/14-dirty", "DIRTY", false, false],
  ["non-BEHIND Foreman head (CLEAN)", DEFAULT, "foreman/15-clean", "CLEAN", false, false],
  ["non-BEHIND Foreman head (BLOCKED)", DEFAULT, "foreman/16-blocked", "BLOCKED", false, false],
];

for (const [name, ownership, head, state, isDraft, expected] of table) {
  test(`sweep: ${name} (${head}, ${state}${isDraft ? ", draft" : ""}) is ${expected ? "" : "not "}updated`, async () => {
    reset();
    list(head, state, isDraft);
    const got = await sweepOpenPrStates("o/r", "develop", "main", tmpdir(), logger, ownership);
    assert.deepEqual(got, expected ? [7] : []);
    assert.equal(updates(), expected ? 1 : 0);
  });
}

test("a person's PR stuck in a refused state gets no stall warning: it is not the Foreman's to move", async () => {
  reset();
  list("feature/7-human-work", "DIRTY");
  for (let i = 0; i < MERGE_STALL_WARN_CYCLES; i++) await sweepOpenPrStates("o/r", "develop", "main", tmpdir(), logger, DEFAULT);
  assert.deepEqual(lines.warn, []);
});

test("a Foreman PR stuck in a refused state still warns on its fifth sweep", async () => {
  reset();
  list("foreman/21-stuck", "DIRTY");
  for (let i = 0; i < MERGE_STALL_WARN_CYCLES; i++) await sweepOpenPrStates("o/r2", "develop", "main", tmpdir(), logger, DEFAULT);
  assert.equal(lines.warn.length, 1);
  assert.match(lines.warn[0], /o\/r2#7 refused for 5 consecutive cycles/);
});

test("syncOnly review lane: zero update-branch requests before (or during) the review intake", async () => {
  reset();
  // A person's BEHIND PR on a sync-only repo, and a Foreman-prefixed one: neither head may move.
  writeFileSync(join(dir, "list"), JSON.stringify([
    { number: 7, headRefName: "feature/7-human-work", mergeStateStatus: "BEHIND", isDraft: false },
    { number: 8, headRefName: "foreman/8-x", mergeStateStatus: "BEHIND", isDraft: false },
  ]));
  const order = [];
  // The real sweep (so a write would reach the fake gh), wrapped to record when it runs.
  setCodeHost(new Proxy({}, {
    get: (_t, prop) => prop === "sweepOpenPrStates"
      ? async (...args) => { order.push(`sweep@${updates()}`); return branch.sweepOpenPrStates(...args); }
      : undefined,
  }));
  setProcessModeSource(async () => { order.push(`intake@${updates()}`); return "review-only"; });
  try {
    const repoConfig = {
      name: "human-svc", githubRepo: "o/human", repoPath: tmpdir(), baseBranch: "develop", productionBranch: "main",
      featureBranch: "features", branchPrefix: "foreman/", syncOnly: true,
    };
    const config = { repos: [repoConfig], reviewMaxDurationMs: 3_600_000 };
    await runLanePass(new ForemanRuntime(), repoConfig, config, { name: "review", stages: [{ type: "review" }] }, logger, "never");
  } finally {
    setCodeHost(null);
    setProcessModeSource(null);
  }
  assert.ok(order.some((o) => o.startsWith("intake@")), `the review intake ran (${order.join(", ")})`);
  assert.ok(order.every((o) => o.endsWith("@0")), `no update-branch before any step (${order.join(", ")})`);
  assert.equal(updates(), 0, "no branch head of a sync-only repo was updated");
});
