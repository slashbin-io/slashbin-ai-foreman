// A refused fix-forward re-review raises `landed-changes-requested` at once (EM#4646 follow-up; upload#25 waited 95 min
// on the stall clock). Drives `blockedHold` with a fake code host and a fake Tech Lead.
import test from "node:test";
import assert from "node:assert/strict";
import { blockedHold, releaseRefusalReason } from "../dist/phases/release.js";
import { registerPlugin, startPlugins, setCodeHost } from "../dist/plugins/registry.js";
import { HandoffNotSaved, noticeTaken } from "../dist/unstick.js";
import { loadConfig } from "../dist/config.js";
import { ForemanRuntime } from "../dist/runtime.js";

const warns = [];
const logger = { info() {}, warn(m) { warns.push(m); }, error() {}, debug() {}, child() { return logger; } };
let verdict = "REQUEST_CHANGES";
registerPlugin({
  id: "fake-tl", roles: ["reviewer"], enabled: () => true,
  reviewer: { reviewLanded: async () => ({ kind: "verdict", verdict }) },
});
const config = loadConfig();
await startPlugins(config, { logger, configText: () => null });
const repoConfig = { ...config, name: "r", githubRepo: "o/r", baseBranch: "features", github: { ...config.github, blockedLabel: "blocked" } };
const host = {
  fixForwardOf: async () => ({ kind: "fixed", via: ["o/r#30"] }),
  blockedByPerson: async () => false,
  findReleaseStop: async () => ({ hold: "tech-lead-refusal" }),
  viewReleasePr: async () => ({ headSha: "bbbbbbbbbbbb" }),
  productionHead: async () => "aaaaaaaaaaaa",
  removeBlockedLabel: async () => {},
  commentOnIssue: async () => {},
};
setCodeHost(host);

function runtime(raise) {
  const rt = new ForemanRuntime();
  const raised = [];
  rt.handoffs = { raise: async (_r, a) => { raised.push(a); if (raise) await raise(); } };
  return { rt, raised };
}

test("a refused re-review raises landed-changes-requested once, with a repo-level subject, range key and reason", async () => {
  verdict = "REQUEST_CHANGES";
  const { rt, raised } = runtime();
  await blockedHold(rt, repoConfig, config, 25, [27, 28], new Map(), logger);
  assert.equal(raised.length, 1);
  assert.deepEqual(raised[0], {
    kind: "landed-changes-requested",
    subject: 0,
    dedupeKey: "release#25@aaaaaaaaaaaa..bbbbbbbbbbbb",
    reason: releaseRefusalReason("o/r", 25, [27, 28], "aaaaaaaaaaaa", "bbbbbbbbbbbb"),
  });
  // judged once per release head: a second pass does not raise again
  await blockedHold(rt, repoConfig, config, 25, [27, 28], new Map(), logger);
  assert.equal(raised.length, 1);
});

test("an unsaved hand-off is tolerated: the hold still ends in the re-review track, nothing throws", async () => {
  verdict = "REQUEST_CHANGES";
  warns.length = 0;
  const { rt, raised } = runtime(async () => { throw new HandoffNotSaved("landed-changes-requested", "o/r"); });
  await blockedHold(rt, repoConfig, config, 26, [27], new Map(), logger);
  assert.equal(raised.length, 1);
  assert.ok(warns.some((w) => /not saved; the stall clock/.test(w)));
  assert.ok(rt.memory.fixForwardJudged.has("o/r#26@bbbbbbbbbbbb"));
});

test("an approving re-review raises nothing", async () => {
  verdict = "APPROVE";
  const { rt, raised } = runtime();
  await blockedHold(rt, repoConfig, config, 27, [27], new Map(), logger);
  assert.equal(raised.length, 0);
});

test("releaseRefusalReason names the repo, PR, range and every held card", () => {
  const r = releaseRefusalReason("o/r", 25, [27, 28], "aaa", "bbb");
  for (const s of ["o/r release PR #25", "aaa..bbb", "#27, #28 stays blocked", "blocked by"]) assert.ok(r.includes(s), s);
});

test("the raised notice is terminal once the EM took it (a repo-level subject, never recalled)", async () => {
  verdict = "REQUEST_CHANGES";
  const { rt, raised } = runtime();
  await blockedHold(rt, repoConfig, config, 28, [27], new Map(), logger);
  assert.equal(noticeTaken({ kind: raised[0].kind, issue: raised[0].subject, status: "invoked" }), true);
});
