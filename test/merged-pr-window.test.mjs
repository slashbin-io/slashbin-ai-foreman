// The merged-PR read behind netZeroOffProduction, against GitHub's 500,000-node cap per query. A window over the cap
// throws on every release scan: 2026-11-19, `--limit 100` with each commit's authors asked for 1,000,000 nodes and held
// two issues at release pending for 16 hours. `mergedPrsArgs` asks for each PR and up to 100 commits, no authors.
import { test } from "node:test";
import assert from "node:assert/strict";
import { MERGED_PR_WINDOW } from "../dist/github/release.js";
import { mergedPrsArgs } from "../dist/github/merged-prs.js";

test("the merged-PR window fits GitHub's node cap with commits selected", () => {
  const query = mergedPrsArgs("example/app", "develop", MERGED_PR_WINDOW).at(-1);
  const [prs, commits, ...more] = [...query.matchAll(/first: (\d+)/g)].map((m) => Number(m[1]));
  assert.deepEqual([prs, commits, more], [MERGED_PR_WINDOW, 100, []]);
  assert.ok(prs * (1 + commits) <= 500_000);
});
