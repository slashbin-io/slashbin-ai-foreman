// The not_planned close history (foreman PR #482): the reader runs `gh api .../issues/N/events --paginate --jq .[]`, which
// prints each RAW GitHub issue event (created_at, state_reason) as one JSON line, page after page. The real reader is driven
// through a fake `gh` on PATH serving that shape.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "../dist/config.js";
import { githubCodeHost } from "../dist/plugins/github.js";
import { setCodeHost, codeHost } from "../dist/plugins/registry.js";
import { lastCloseNotPlanned } from "../dist/github/release.js";

const M = Date.parse("2026-11-30T16:41:00Z");
const ev = (event, created_at, state_reason = null) => ({ id: 1, event, created_at, state_reason, actor: { login: "x", id: 1 }, commit_id: null });

/** A fake gh: the events call prints `lines` (raw event JSON, one per line, pages concatenated) or exits 1. */
function fakeGh(events, { fail = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "foreman-closehist-"));
  const half = Math.ceil(events.length / 2);
  const pages = [events.slice(0, half), events.slice(half)];
  writeFileSync(join(dir, "gh"), `#!/bin/sh
d="${dir}"
case "$*" in
  *"/issues/"*"/events"*"--paginate"*"--jq .[]"*)
    ${fail ? 'echo "HTTP 502: Bad Gateway" >&2; exit 1' : pages.map((pg) => pg.map((e) => `printf '%s\\n' '${JSON.stringify(e)}'`).join("\n    ")).filter(Boolean).join("\n    ")} ;;
  *) echo '[]' ;;
esac
`);
  chmodSync(join(dir, "gh"), 0o755);
  return dir;
}

async function withGh(dir, fn) {
  const saved = { PATH: process.env.PATH, T: process.env.FOREMAN_GITHUB_TOKEN };
  process.env.PATH = `${dir}:${saved.PATH}`;
  process.env.FOREMAN_GITHUB_TOKEN = "test";
  setCodeHost(githubCodeHost());
  try {
    return await fn({ ...loadConfig(), name: "r", githubRepo: "o/r", repoPath: dir, baseBranch: "develop" });
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.T === undefined) delete process.env.FOREMAN_GITHUB_TOKEN; else process.env.FOREMAN_GITHUB_TOKEN = saved.T;
  }
}

const CASES = [
  ["closed not_planned before the merge, still closed", [ev("labeled", "2026-11-30T10:00:00Z"), ev("closed", "2026-11-30T16:00:00Z", "not_planned")], true],
  ["closed not_planned before the merge, reopened after it", [ev("closed", "2026-11-30T16:00:00Z", "not_planned"), ev("reopened", "2026-11-30T17:00:00Z", "reopened")], true],
  ["closed not_planned after the merge (before a deploy finishes)", [ev("closed", "2026-11-30T16:50:00Z", "not_planned")], false],
  ["closed completed before the merge", [ev("closed", "2026-11-30T16:00:00Z", "completed")], false],
  ["closed not_planned, then reopened, both before the merge", [ev("closed", "2026-11-30T15:00:00Z", "not_planned"), ev("reopened", "2026-11-30T16:00:00Z", "reopened")], false],
  ["empty history", [], false],
  ["#1143 as served live", [ev("closed", "2026-11-30T16:03:20Z", "not_planned"), ev("reopened", "2026-11-30T17:23:24Z", "reopened")], true],
  ["a close, reopen, then a completed close before the merge", [ev("closed", "2026-11-30T14:00:00Z", "not_planned"), ev("reopened", "2026-11-30T15:00:00Z", "reopened"), ev("closed", "2026-11-30T16:00:00Z", "completed")], false],
];

for (const [name, events, want] of CASES) {
  test(`closedNotPlannedBefore over two pages of raw events: ${name} -> ${want}`, async () => {
    await withGh(fakeGh(events), async (cfg) => assert.equal(await codeHost().closedNotPlannedBefore(cfg, 1143, M), want));
  });
}

test("closedNotPlannedBefore: an unreadable history throws (the caller keeps the issue)", async () => {
  await withGh(fakeGh([], { fail: true }), async (cfg) => assert.rejects(() => codeHost().closedNotPlannedBefore(cfg, 1143, M)));
});

test("lastCloseNotPlanned: the pure table", () => {
  for (const [name, events, want] of CASES) assert.equal(lastCloseNotPlanned(events, M), want, name);
  assert.equal(lastCloseNotPlanned([{ event: "closed", created_at: "2026-11-30T16:00:00Z" }], M), false, "no state_reason");
  assert.equal(lastCloseNotPlanned([ev("closed", "2026-11-30T16:41:00Z", "not_planned")], M), true, "at the merge instant counts as before");
  assert.equal(lastCloseNotPlanned([ev("reopened", "2026-11-30T17:00:00Z", "reopened"), ev("closed", "2026-11-30T16:00:00Z", "not_planned")], M), true, "unsorted input");
});
