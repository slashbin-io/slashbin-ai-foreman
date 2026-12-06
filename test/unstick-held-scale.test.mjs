// A held policy-block question is released by reading its card's blocked label. The read is one per repo for all of that
// repo's held questions, never one per question: each read scans the repo's issue snapshot, so a read per question makes
// the pass O(N x H) (Tech Lead review of Foreman#488). Run with `npm test` (reads dist).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { setStateDir } from "../dist/state-dir.js";
import { tryUnstick, blockedHeldQuestions } from "../dist/phases/unstick.js";
import { releaseGateCandidateReason, unstickKey } from "../dist/unstick.js";
import { codeHost, setCodeHost } from "../dist/plugins/registry.js";
import { startAgentPlugins } from "./agent-plugins.mjs";
import { memoryRecords, seed, recordOf } from "./issue-records.mjs";
import { mkTmp } from "./tmp-dir.mjs";
import { ForemanRuntime } from "../dist/runtime.js";

await startAgentPlugins();
const logger = { info() {}, warn() {}, error() {}, debug() {}, child() { return this; } };
const N = 40;
const ghBin = mkTmp("held-scale-gh-");
const list = Array.from({ length: N }, (_, i) => ({ number: i + 1, title: "t", labels: [{ name: "pr approved" }, { name: "blocked" }] }));
writeFileSync(join(ghBin, "gh"), `#!/bin/sh\ncat <<'EOF2'\n${JSON.stringify(list)}\nEOF2\n`);
chmodSync(join(ghBin, "gh"), 0o755);
process.env.FOREMAN_GITHUB_TOKEN ||= "test-token-not-real";
process.env.PATH = `${ghBin}:${process.env.PATH}`;

const counted = () => {
  const calls = [];
  const real = codeHost();
  setCodeHost(new Proxy(real, { get: (t, k) => (k === "blockedAmong" ? async (c, ns, l) => { calls.push([c.githubRepo, ns.length]); return real.blockedAmong(c, ns, l); } : Reflect.get(t, k)) }));
  return calls;
};

test("a pass with N held questions on one repo reads the blocked labels exactly once", async () => {
  setStateDir(mkTmp("held-scale-state-"));
  const rt = new ForemanRuntime();
  memoryRecords();
  const em = mkTmp("held-scale-em-");
  mkdirSync(join(em, "bin"));
  writeFileSync(join(em, "bin/em.mjs"), "process.exit(0);");
  const repo = { name: "hs", githubRepo: "o/hs", repoPath: em, github: { blockedLabel: "blocked" }, lifecycleLabels: { prApproved: "pr approved", readyForProd: "ready for prod release" } };
  const config = { emRepoPath: em, sessionEnv: [], backoff: { verifyRetry: { maxAttempts: 3 }, handoff: { baseMs: 1, capMs: 1, factor: 1, maxRecalls: 1 } } };
  const reason = releaseGateCandidateReason(["pr approved"], null, undefined, null);
  for (let n = 1; n <= N; n++) {
    await seed(rt, repo, n, { unstick: { [unstickKey(n, "release-gate")]: { issue: n, kind: "release-gate", reason, status: "held", attempts: 0, since: "t" } } });
  }
  const calls = counted();
  try {
    await tryUnstick(rt, repo, config, logger, 1);
  } finally { setCodeHost(null); }
  const held = [];
  for (let n = 1; n <= N; n++) if ((await recordOf(rt, repo, n)).unstick?.[unstickKey(n, "release-gate")]?.status === "held") held.push(n);
  assert.equal(held.length, N, "the questions stayed held (the blocked label stands), so the reads were of held questions");
  assert.deepEqual(calls, [["o/hs", N]], "one read, naming all N held questions");
});

test("held questions on two repos cost one read per repo", async () => {
  const mk = (githubRepo) => ({ name: githubRepo, githubRepo, repoPath: "/x", github: { blockedLabel: "blocked" } });
  const a = mk("o/a"), b = mk("o/b");
  const cands = [], entries = new Map(), homeOf = new Map();
  for (let i = 1; i <= 10; i++) {
    const c = { issue: i, kind: "release-gate", reason: "r" };
    cands.push(c);
    entries.set(c, { issue: i, kind: "release-gate", reason: "r", status: "held", attempts: 0, since: "t" });
    if (i > 5) homeOf.set(c, b);
  }
  const calls = [];
  setCodeHost({ blockedAmong: async (c, ns) => { calls.push([c.githubRepo, ns.length]); return ns.filter((n) => n % 2 === 0); } });
  try {
    const out = await blockedHeldQuestions(cands, entries, homeOf, a, logger);
    assert.deepEqual(calls, [["o/a", 5], ["o/b", 5]]);
    assert.deepEqual([...out.get(a)], [2, 4]);
    assert.deepEqual([...out.get(b)], [6, 8, 10]);
  } finally { setCodeHost(null); }
});

// Operation counts (Tech Lead, Foreman#488 round 4): admission work is O(N+H), not O(N x H) or O(H^2).
const { blockedAmong } = await import("../dist/github/review-queue.js");

test("building the per-repo held batch copies O(H) elements, not O(H^2)", async () => {
  const ArrayIter = Object.getPrototypeOf([][Symbol.iterator]());
  const realNext = ArrayIter.next;
  const repo = { name: "o/c", githubRepo: "o/c", repoPath: "/x", github: { blockedLabel: "blocked" } };
  const work = [];
  for (const H of [100, 200, 400]) {
    const cands = [], entries = new Map();
    for (let i = 1; i <= H; i++) {
      const c = { issue: i, kind: "release-gate", reason: "r" };
      cands.push(c);
      entries.set(c, { issue: i, kind: "release-gate", reason: "r", status: "held", attempts: 0, since: "t" });
    }
    setCodeHost({ blockedAmong: async () => [] });
    let steps = 0;
    ArrayIter.next = function (...a) { steps++; return realNext.apply(this, a); };
    try { await blockedHeldQuestions(cands, entries, new Map(), repo, logger); }
    finally { ArrayIter.next = realNext; setCodeHost(null); }
    work.push([H, steps]);
  }
  for (const [H, steps] of work) assert.ok(steps <= 3 * H, `H=${H}: ${steps} iterator steps (linear is <= ${3 * H})`);
});

test("blockedAmong tests membership in O(N+H) reads of the requested numbers", async () => {
  const reads = [];
  for (const H of [100, 200, 400]) {
    const dir = mkTmp("blocked-among-gh-");
    const issues = Array.from({ length: H }, (_, i) => ({ number: i + 1, title: "t", labels: [{ name: "blocked" }] }));
    writeFileSync(join(dir, "gh"), `#!/bin/sh\ncat <<'EOF2'\n${JSON.stringify(issues)}\nEOF2\n`);
    chmodSync(join(dir, "gh"), 0o755);
    const saved = process.env.PATH;
    process.env.PATH = `${dir}:${saved}`;
    let n = 0;
    const wanted = new Proxy(Array.from({ length: H }, (_, i) => i + 1), { get: (t, k, r) => { if (typeof k === "string" && /^\d+$/.test(k)) n++; return Reflect.get(t, k, r); } });
    try {
      const out = await blockedAmong({ githubRepo: `o/ba${H}`, repoPath: dir, github: { blockedLabel: "blocked" } }, wanted, logger);
      assert.equal(out.length, H);
    } finally { process.env.PATH = saved; }
    reads.push([H, n]);
  }
  for (const [H, n] of reads) assert.ok(n <= 3 * H, `H=${H}: ${n} element reads (linear is <= ${3 * H})`);
});
