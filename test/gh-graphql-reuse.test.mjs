// 2026-11-28: after the idle-poll fix the Foreman still spent ~3,776 GraphQL points an hour; `pr list` from the
// merge-state sweep (~1,560) and a `pr view` per carried merge (~600) led. A sweep result is replayed while the
// fleet state's PR versions and the base branch are unchanged, and dropped by a write that can change a PR in that repo; carried
// merges are read with one listing instead of a `pr view` each.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, chmodSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkTmp } from "./tmp-dir.mjs";
import { fleetState } from "../dist/github-state.js";
import { configureIssueCache, sweepEvictionFor, invalidateSnapshotIfMutating, reads, ghRepoArg } from "../dist/github/cache.js";
import { sweepOpenPrStates, configureSweepGate } from "../dist/github/branch.js";
import { ghAsync } from "../dist/github/gh.js";
import { listCarriedMerges, configureCarryGate } from "../dist/github/release-carry.js";
import { createLogger } from "../dist/logger.js";

const dir = mkTmp("fake-gh-reuse-");
const log = join(dir, "calls");
const mergeState = join(dir, "state");
writeFileSync(join(dir, "gh"), `#!/bin/sh
echo "$1 $2 $3" >> "${log}"
case "$1 $2" in
  "pr list")
    case "$*" in
      *) printf '[{"number":7,"headRefName":"f7","isDraft":false,"mergeStateStatus":"%s"}]' "$(cat "${mergeState}")" ;;
    esac ;;
  "api graphql") echo "$*" > "${join(dir, "merged-args")}"; printf '{"data":{"repository":{"pullRequests":{"nodes":[{"number":5,"state":"MERGED","title":"a","body":"Closes #40","headRefName":"x","commits":{"nodes":[]}},{"number":7,"state":"MERGED","title":"b","body":"Closes #41","headRefName":"y","commits":{"nodes":[]}}]}}}}' ;;
  "api repos/o/r/compare"*) printf '%s\\n' '{"sha":"a1","headline":"Merge pull request #5 from o/x"}' '{"sha":"a2","headline":"Merge pull request #7 from o/y"}' ;;
esac
exit 0
`);
chmodSync(join(dir, "gh"), 0o755);
process.env.PATH = `${dir}:${process.env.PATH}`;
process.env.FOREMAN_GITHUB_TOKEN = "t-test-token";
const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
const lists = () => calls().filter((c) => c.startsWith("pr list")).length;

const logger = createLogger({ format: "text", level: "error" });
const conn = (nodes) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
const pr = (updatedAt) => ({ number: 7, url: "u/7", title: "t", body: "", state: "OPEN", headRefName: "f7", baseRefName: "develop", headRefOid: "h", updatedAt });
configureIssueCache({ ttlMs: 60_000 });
const setup = (updatedAt = "2026-11-28T11:59:00Z") => fleetState.configure({
  repos: ["a/x", "b/y"], refreshMs: 30_000, logger,
  runAsync: async () => JSON.stringify({ data: {
    r0: { issues: conn([]), pullRequests: conn([pr(updatedAt)]) },
    r1: { issues: conn([]), pullRequests: conn([pr(updatedAt)]) },
  } }),
});
let baseMoved = false;
const reset = (state = "CLEAN") => {
  writeFileSync(log, ""); writeFileSync(mergeState, state); baseMoved = false;
  configureSweepGate(async () => baseMoved);
  setup();
};
const sweep = (repo = "a/x") => sweepOpenPrStates(repo, "develop", "main", tmpdir(), logger, { featureBranch: "features", branchPrefix: "f" });

test("a quiet repo's sweep is read once, then replayed", async () => {
  reset();
  for (let i = 0; i < 5; i++) await sweep();
  assert.equal(lists(), 1);
});

test("a write to the repo on the same pass drops the replay", async () => {
  reset();
  await sweep();
  await ghAsync(["issue", "edit", "7", "--repo", "a/x", "--add-label", "x"], tmpdir());
  writeFileSync(log, "");
  await sweep();
  assert.equal(lists(), 1, "re-read after the write");
  await sweep();
  assert.equal(lists(), 1, "and replayed again after that");
});

test("a REST write that can change a PR (its labels) drops it too", async () => {
  reset();
  await sweep();
  await ghAsync(["api", "--method", "POST", "repos/a/x/issues/7/labels", "-f", "labels[]=x"], tmpdir());
  writeFileSync(log, "");
  await sweep();
  assert.equal(lists(), 1);
});

// 2026-11-29: the record store's comment PATCH (~146/h) cleared every repo's sweep, so the replay never held.
test("a record-comment PATCH keeps the replay", async () => {
  reset();
  await sweep();
  await ghAsync(["api", "-X", "PATCH", "repos/a/x/issues/comments/99", "-f", "body=x"], tmpdir());
  await ghAsync(["api", "-X", "POST", "repos/a/x/issues/7/comments", "-f", "body=x"], tmpdir());
  await ghAsync(["issue", "comment", "7", "--repo", "a/x", "--body", "x"], tmpdir());
  writeFileSync(log, "");
  await sweep();
  assert.equal(lists(), 0, "replayed: a comment cannot change merge state");
});

test("a PR-affecting write to one repo keeps the other repo's replay", async () => {
  reset();
  await sweep("a/x");
  await sweep("b/y");
  await ghAsync(["api", "-X", "PUT", "repos/a/x/pulls/7/update-branch"], tmpdir());
  await ghAsync(["pr", "edit", "7", "--repo", "a/x", "--base", "main"], tmpdir());
  writeFileSync(log, "");
  await sweep("b/y");
  assert.equal(lists(), 0, "b/y replayed");
  await sweep("a/x");
  assert.equal(lists(), 1, "a/x re-read");
});

test("a write naming no repo (a GraphQL mutation) drops every replay", async () => {
  reset();
  await sweep("a/x");
  await sweep("b/y");
  await ghAsync(["api", "graphql", "-f", "query=mutation { x }"], tmpdir());
  writeFileSync(log, "");
  await sweep("a/x");
  await sweep("b/y");
  assert.equal(lists(), 2);
});

test("a short-form -X REST write (no --repo) drops it too", async () => {
  reset();
  await sweep();
  await ghAsync(["api", "-X", "PUT", "repos/a/x/pulls/7/update-branch"], tmpdir());
  writeFileSync(log, "");
  await sweep();
  assert.equal(lists(), 1);
});

test("a base branch move re-reads", async () => {
  reset();
  await sweep();
  baseMoved = true;
  writeFileSync(log, "");
  await sweep();
  assert.equal(lists(), 1);
});

test("a changed PR (new update time in the fleet state) re-reads", async () => {
  reset();
  await sweep();
  setup("2026-11-28T12:30:00Z");
  writeFileSync(log, "");
  await sweep();
  assert.equal(lists(), 1);
});

test("no gate installed: every pass reads live", async () => {
  reset();
  configureSweepGate(null);
  await sweep(); await sweep();
  assert.equal(lists(), 2);
});

test("a BEHIND PR is never replayed: its update is retried live", async () => {
  reset("BEHIND");
  await sweep();
  writeFileSync(log, "");
  await sweep();
  assert.equal(lists(), 1);
  assert.ok(calls().some((c) => c.startsWith("api -X PUT") || c.startsWith("api -X")), "update-branch attempted again");
});

test("carried merges: one listing, no pr view per merge", async () => {
  configureCarryGate(null);
  writeFileSync(log, "");
  const cfg = { githubRepo: "o/r", repoPath: tmpdir(), productionBranch: "main", baseBranch: "develop", github: { dependencyBranchPrefixes: [] } };
  const merges = await listCarriedMerges(cfg, logger);
  assert.deepEqual(merges.map((m) => [m.pr, m.issues]), [[5, [40]], [7, [41]]]);
  assert.equal(calls().filter((c) => c.startsWith("pr view")).length, 0);
  assert.equal(calls().filter((c) => c.startsWith("api graphql")).length, 1);
  assert.match(readFileSync(join(dir, "merged-args"), "utf8"), /first: 40\b/, "batch stays inside the node cap");
});

test("sweepEvictionFor: comments and new issues are neutral; PR, ref, status and label writes name their repo", () => {
  assert.equal(sweepEvictionFor(["pr", "list", "--repo", "a/x"]), null, "a read");
  assert.equal(sweepEvictionFor(["api", "-X", "PATCH", "repos/a/x/issues/comments/9", "-f", "body=x"]), null);
  assert.equal(sweepEvictionFor(["api", "-XPATCH", "/repos/a/x/issues/comments/9", "-f", "body=x"]), null);
  assert.equal(sweepEvictionFor(["api", "--method=POST", "repos/a/x/issues/7/comments", "-f", "body=x"]), null);
  assert.equal(sweepEvictionFor(["api", "-X", "POST", "repos/a/x/issues", "-f", "title=t"]), null);
  assert.equal(sweepEvictionFor(["api", "repos/a/x/issues/7/comments", "-f", "body=x"]), null, "fields without a method POST");
  assert.equal(sweepEvictionFor(["issue", "comment", "7", "--repo", "a/x"]), null);
  assert.equal(sweepEvictionFor(["api", "-X", "PATCH", "repos/a/x/issues/7", "-f", "state=closed"]), "a/x", "closing #7 may close a PR");
  assert.equal(sweepEvictionFor(["api", "-X", "POST", "repos/a/x/statuses/abc"]), "a/x");
  assert.equal(sweepEvictionFor(["api", "-X", "POST", "repos/a/x/merges"]), "a/x");
  assert.equal(sweepEvictionFor(["api", "-X", "PATCH", "repos/a/x/git/refs/heads/develop"]), "a/x");
  assert.equal(sweepEvictionFor(["pr", "merge", "7", "--repo", "a/x"]), "a/x");
  assert.equal(sweepEvictionFor(["issue", "edit", "7", "--repo", "a/x", "--add-label", "x"]), "a/x");
  assert.equal(sweepEvictionFor(["pr", "merge", "7"]), "all", "no repo named");
  assert.equal(sweepEvictionFor(["api", "graphql", "-f", "query=mutation { x }"]), "all");
});

// Tech Lead review of #472: every repo-selector and payload spelling gh accepts must evict the same way, through the
// real entry point. Three seeded sweeps: a/x on two bases, b/y on one.
const seedSweeps = () => {
  reads.sweeps.clear();
  for (const k of ["a/x\u0000develop", "a/x\u0000main", "b/y\u0000develop"]) reads.sweeps.set(k, { key: "v", at: Date.now(), prs: [] });
};
const kept = () => [...reads.sweeps.keys()].map((k) => k.replace("\u0000", "@")).sort();
const ALL = ["a/x@develop", "a/x@main", "b/y@develop"];

test("repo selector: no selector clears every sweep; each spelling of a/x drops only a/x's", () => {
  setup();
  seedSweeps();
  invalidateSnapshotIfMutating(["pr", "merge", "7"]);
  assert.deepEqual(kept(), [], "no selector: every repo's sweep");
  for (const sel of [["--repo", "a/x"], ["--repo=a/x"], ["-R", "a/x"], ["-Ra/x"], ["-R=a/x"]]) {
    seedSweeps();
    invalidateSnapshotIfMutating(["pr", "merge", "7", ...sel]);
    assert.deepEqual(kept(), ["b/y@develop"], `pr merge ${sel.join(" ")}`);
    assert.equal(ghRepoArg(["pr", "merge", "7", ...sel]), "a/x");
  }
  for (const ctl of [["pr", "list", "-R", "a/x"], ["pr", "view", "7", "--repo=a/x"], ["issue", "comment", "7", "-Ra/x", "--body", "x"], ["pr", "comment", "7"]]) {
    seedSweeps();
    invalidateSnapshotIfMutating(ctl);
    assert.deepEqual(kept(), ALL, `${ctl.join(" ")} keeps every sweep`);
  }
});

test("implicit POST: every payload spelling drops the endpoint repo's sweeps; an explicit GET keeps them", () => {
  setup();
  const forms = [["--field", "x=1"], ["--field=x=1"], ["-F", "x=1"], ["-Fx=1"], ["-F=x=1"],
    ["--raw-field", "x=1"], ["--raw-field=x=1"], ["-f", "x=1"], ["-fx=1"], ["-f=x=1"], ["--input", "f.json"], ["--input=f.json"]];
  for (const form of forms) {
    seedSweeps();
    invalidateSnapshotIfMutating(["api", "repos/a/x/issues/7/labels", ...form]);
    assert.deepEqual(kept(), ["b/y@develop"], `implicit POST with ${form.join(" ")}`);
    seedSweeps();
    invalidateSnapshotIfMutating(["api", ...form, "repos/a/x/issues/7/labels"]);
    assert.deepEqual(kept(), ["b/y@develop"], `payload ${form.join(" ")} before the endpoint`);
    for (const get of [["-X", "GET"], ["-XGET"], ["--method", "GET"], ["--method=GET"]]) {
      seedSweeps();
      invalidateSnapshotIfMutating(["api", ...get, "repos/a/x/issues/7/labels", ...form]);
      assert.deepEqual(kept(), ALL, `explicit ${get.join(" ")} with ${form.join(" ")}`);
    }
    seedSweeps();
    invalidateSnapshotIfMutating(["api", "repos/a/x/issues/comments/9", ...form]);
    assert.deepEqual(kept(), ALL, `comment write with ${form.join(" ")} is neutral`);
  }
  seedSweeps();
  invalidateSnapshotIfMutating(["api", "repos/a/x/pulls/7"]);
  assert.deepEqual(kept(), ALL, "a bare read");
});

// Tech Lead S3 on #472: an option's text value starting with -R is not a repo selector.
test("repo selector: a free-text value that starts with -R or reads --repo is not the repo", () => {
  assert.equal(ghRepoArg(["pr", "edit", "7", "--title", "-Release fixes", "--repo", "a/x"]), "a/x");
  assert.equal(ghRepoArg(["pr", "edit", "7", "--body", "--repo", "--repo", "a/x"]), "a/x");
  assert.equal(ghRepoArg(["issue", "comment", "7", "-b", "-Ra/b", "-R", "a/x"]), "a/x");
  assert.equal(ghRepoArg(["pr", "edit", "7", "--title", "-Release fixes"]), undefined);
  assert.equal(ghRepoArg(["pr", "merge", "7", "-Ra/x"]), "a/x");
  assert.equal(ghRepoArg(["pr", "merge", "7", "-R=a/x"]), "a/x");
  setup();
  seedSweeps();
  invalidateSnapshotIfMutating(["pr", "edit", "7", "--title", "-Release fixes", "--repo", "a/x"]);
  assert.deepEqual(kept(), ["b/y@develop"], "a/x's sweeps dropped, b/y kept");
});

// Tech Lead S3 on #473: a boolean flag must not swallow the selector after it (`gh help pr review`, `gh help pr merge`).
test("repo selector: boolean flags (pr review --comment/-c, pr merge -m) do not swallow the selector", () => {
  assert.equal(ghRepoArg(["pr", "review", "7", "--comment", "--repo", "a/x", "--body", "ok"]), "a/x");
  assert.equal(ghRepoArg(["pr", "review", "7", "-c", "-R", "a/x"]), "a/x");
  assert.equal(ghRepoArg(["pr", "merge", "7", "-m", "-R", "a/x"]), "a/x");
  assert.equal(ghRepoArg(["pr", "close", "7", "--comment", "-Rsoon/x", "--repo", "a/x"]), "a/x", "close: --comment carries text");
  assert.equal(ghRepoArg(["issue", "close", "7", "-c", "--repo", "--repo", "a/x"]), "a/x");
  setup();
  seedSweeps();
  invalidateSnapshotIfMutating(["pr", "review", "7", "--comment", "--repo", "a/x", "--body", "ok"]);
  assert.deepEqual(kept(), ["b/y@develop"], "a/x's sweeps dropped, b/y kept");
});
