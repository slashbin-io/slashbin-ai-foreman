// A stale open-issue snapshot must never cause a drift handoff: `noteStall` drops the snapshot before it reads the
// issues that decide whether to file (slashbin_kits#6, 2026-12-02: `pr merged` written 3s before the handoff, unseen).
import test from "node:test";
import assert from "node:assert/strict";
import { setCodeHost, resetRegistryForTests } from "../dist/plugins/registry.js";
import { ForemanRuntime } from "../dist/runtime.js";
import { tryPromotion } from "../dist/phases/promote.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };
const REPO = {
  name: "r", githubRepo: "o/r", repoPath: "/nonexistent", baseBranch: "develop", productionBranch: "main",
  lifecycleLabels: { prUnderReview: "pr under review", prPendingActions: "pr pending actions", prMerged: "pr merged", prApproved: "pr approved", readyForProd: "ready for prod release", releasePending: "release pending", prodVerifyHeld: "prod verification held", readyToClose: "ready to close" },
  github: { blockedLabel: "blocked", shippedDarkLabel: "shipped dark" },
};

const SYNC = new Set(["hasLabel", "productionDriftFiles", "dropIssueSnapshot"]);
function fakeHost() {
  const calls = [];
  const state = { stale: true, created: 0 };
  const fresh = [{ number: 1, title: "Real work", labels: [{ name: "pr merged" }] }];
  const host = new Proxy({}, {
    get(_, key) {
      if (key === "then" || typeof key === "symbol") return undefined;
      return (...args) => {
        calls.push(key);
        const r = answer(key, args);
        return SYNC.has(key) ? r : Promise.resolve(r);
      };
    },
  });
  function answer(key, args) {
  switch (key) {
          case "dropIssueSnapshot": state.stale = false; return undefined;
          case "getOpenIssues": return state.stale ? [] : fresh; // the cached snapshot predates the label write
          case "hasLabel": return args[0].labels.some((l) => l.name === args[1]);
          case "findReadyForProdIssues": return [];
          case "checkBranchDrift": return { developAheadOfMain: 4, developAheadFiles: 3 };
          case "productionDriftFiles": return 3;
          case "createIssue": state.created++; return 6;
          case "findOpenPromotionPR": case "findReleaseStop": return null;
          default: return undefined;
        }
  }
  return { host, calls, state };
}

test("a stale snapshot cannot file a drift handoff: the snapshot is dropped before the carriers read", async () => {
  resetRegistryForTests();
  const { host, calls, state } = fakeHost();
  setCodeHost(host);
  const rt = new ForemanRuntime();
  rt.records = { loadIssueRecords: async () => ({ records: new Map(), unavailable: new Set() }), updateIssueRecord: async () => {} };
  await tryPromotion(rt, REPO, quiet, 0, false).catch((e) => { throw new Error("tryPromotion: " + e.stack); });
  assert.equal(state.created, 0, "no handoff when a `pr merged` issue carries the work");
  const drop = calls.indexOf("dropIssueSnapshot");
  assert.ok(drop >= 0, "the snapshot was dropped");
  assert.ok(drop < calls.lastIndexOf("getOpenIssues"), "dropped before the decisive read");
  resetRegistryForTests();
});
