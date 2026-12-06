// 2026-11-30: `pr list` 1,219 and `pr view` 716 GraphQL calls an hour. The merge-state sweep read one repo per pass
// (never replayable for a repo with no webhook feed); release carry re-viewed the issue numbers behind `(#N)` suffixes
// on every pass. The sweep now reads the whole fleet in one query, and carry keeps what cannot change.
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, rmSync, chmodSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkTmp } from "./tmp-dir.mjs";
import { fleetState } from "../dist/github-state.js";
import { configureIssueCache, dropSweeps } from "../dist/github/cache.js";
import { sweepOpenPrStates } from "../dist/github/branch.js";
import { listCarriedMerges, configureCarryGate } from "../dist/github/release-carry.js";
import { createLogger } from "../dist/logger.js";

const dir = mkTmp("fake-gh-batch-");
const log = join(dir, "calls");
writeFileSync(join(dir, "gh"), `#!/bin/sh
echo "$1 $2 $3" >> "${log}"
case "$1 $2" in
  "api graphql") [ -f "${dir}/slow" ] && sleep 1; cat "${dir}/graphql.json" ;;
  "pr list") echo '[]' ;;
  "api repos/o/r/compare"*) printf '%s\\n' '{"sha":"a2","headline":"fix (#6)"}' '{"sha":"a1","headline":"Merge pull request #5 from o/x"}' ;;
  "pr view") if [ "$3" = "6" ]; then echo "GraphQL: Could not resolve to a PullRequest with the number of 6." >&2; exit 1; fi; echo '{"state":"MERGED","title":"x","body":"Closes #40","headRefName":"x","commits":[]}' ;;
esac
`);
chmodSync(join(dir, "gh"), 0o755);
process.env.PATH = `${dir}:${process.env.PATH}`;
process.env.FOREMAN_GITHUB_TOKEN = "t-test-token";
const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
const logger = createLogger({ format: "text", level: "error" });

const conn = (nodes) => ({ pageInfo: { hasNextPage: false, endCursor: null }, nodes });
const statePr = (n) => ({ number: n, url: `u/${n}`, title: "t", body: "", state: "OPEN", headRefName: `f${n}`, baseRefName: "develop", headRefOid: "h", updatedAt: "2026-11-30T11:59:00Z" });
const sweepPr = (n, state) => ({ number: n, headRefName: `f${n}`, baseRefName: "develop", isDraft: false, mergeStateStatus: state });

test("the sweep of many repos is one GraphQL read, and a pass inside the window makes none", async () => {
  configureIssueCache({ ttlMs: 60_000 });
  fleetState.configure({
    repos: ["a/x", "a/y", "a/z"], refreshMs: 30_000, logger,
    runAsync: async () => JSON.stringify({ data: { r0: { issues: conn([]), pullRequests: conn([statePr(1)]) }, r1: { issues: conn([]), pullRequests: conn([statePr(2)]) }, r2: { issues: conn([]), pullRequests: conn([]) } } }),
  });
  writeFileSync(join(dir, "graphql.json"), JSON.stringify({ data: {
    r0: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [sweepPr(1, "CLEAN")] } },
    r1: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [sweepPr(2, "BLOCKED")] } },
  } }));
  await fleetState.openPrs("a/x"); await fleetState.openPrs("a/y"); await fleetState.openPrs("a/z");
  writeFileSync(log, "");
  for (let pass = 0; pass < 3; pass++) for (const r of ["a/x", "a/y", "a/z"]) await sweepOpenPrStates(r, "develop", "main", tmpdir(), logger, { featureBranch: "features", branchPrefix: "f" });
  assert.deepEqual(calls(), ["api graphql -f"], "nine repo passes, one GraphQL read, no pr list");
});

test("a repo the batch could not read, and a write to a repo, fall back to a live read", async () => {
  fleetState.configure({
    repos: ["a/x", "a/y"], refreshMs: 30_000, logger,
    runAsync: async () => JSON.stringify({ data: { r0: { issues: conn([]), pullRequests: conn([statePr(1)]) }, r1: { issues: conn([]), pullRequests: conn([statePr(2)]) } } }),
  });
  writeFileSync(join(dir, "graphql.json"), JSON.stringify({ data: { r0: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [sweepPr(1, "CLEAN")] } }, r1: null } }));
  await fleetState.openPrs("a/x"); await fleetState.openPrs("a/y");
  const { dropSweepSnapshot } = await import("../dist/github/sweep-snapshot.js");
  dropSweepSnapshot();
  writeFileSync(log, "");
  await sweepOpenPrStates("a/y", "develop", "main", tmpdir(), logger, { featureBranch: "features", branchPrefix: "f" });
  assert.deepEqual(calls().map((c) => c.split(" ").slice(0, 2).join(" ")), ["api graphql", "pr list"], "a/y was not in the batch: read live");
  writeFileSync(log, "");
  dropSweeps("a/x");
  await sweepOpenPrStates("a/x", "develop", "main", tmpdir(), logger, { featureBranch: "features", branchPrefix: "f" });
  assert.deepEqual(calls().map((c) => c.split(" ").slice(0, 2).join(" ")), ["pr list"], "a written repo reads live until the next window");
});

test("a number that is not a PR is asked about once; a merged PR's view is kept until the repo changes", async () => {
  const cfg = { githubRepo: "o/r", repoPath: tmpdir(), productionBranch: "main", baseBranch: "develop", github: { dependencyBranchPrefixes: [] } };
  let changed = false;
  configureCarryGate(async () => true, async () => changed);
  const views = () => calls().filter((c) => c.startsWith("pr view")).length;
  writeFileSync(log, "");
  for (let i = 0; i < 4; i++) await listCarriedMerges(cfg, logger, []);
  assert.equal(views(), 2, "pr 5 and issue 6 each viewed once over four passes");
  changed = true;
  await listCarriedMerges(cfg, logger, []);
  assert.equal(views(), 3, "a change re-reads the PR (a corrected body is seen), never the issue number");
});

test("a repo written to while the batch read is in flight is not published from that read", async () => {
  fleetState.configure({
    repos: ["a/x", "a/y"], refreshMs: 30_000, logger,
    runAsync: async () => JSON.stringify({ data: { r0: { issues: conn([]), pullRequests: conn([statePr(1)]) }, r1: { issues: conn([]), pullRequests: conn([statePr(2)]) } } }),
  });
  writeFileSync(join(dir, "graphql.json"), JSON.stringify({ data: {
    r0: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [sweepPr(1, "BEHIND")] } },
    r1: { pullRequests: { pageInfo: { hasNextPage: false }, nodes: [sweepPr(2, "CLEAN")] } },
  } }));
  await fleetState.openPrs("a/x"); await fleetState.openPrs("a/y");
  const { dropSweepSnapshot, sweepPrsFromSnapshot } = await import("../dist/github/sweep-snapshot.js");
  dropSweepSnapshot();
  writeFileSync(join(dir, "slow"), "");
  const pending = sweepPrsFromSnapshot("a/x", "develop", tmpdir(), Date.now() + 10 * 60_000);
  dropSweepSnapshot("a/x"); // the sweep updated a/x's branch while the read was out
  const [x, y] = [await pending, await sweepPrsFromSnapshot("a/y", "develop", tmpdir(), Date.now() + 10 * 60_000)];
  rmSync(join(dir, "slow"));
  assert.equal(x, null, "the written repo reads live, not from the pre-write rows");
  assert.equal(y?.[0]?.number, 2, "an untouched repo is served from the same read");
});
