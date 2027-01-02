#!/usr/bin/env node
// Acceptance: a work source can hold a run before it starts (`runHold`) and stop it while it runs (`runStarted`).
//
//   npm run build && node scripts/acceptance/run-seam.mjs [--only "<part of a name>"]
//
// Every case drives the built stage functions the daemon's pass calls (review, QA before the merge, revise, build, verify,
// a custom stage, release) with a stand-in code host, reviewer, QA, verifier and deployer, and a stand-in `claude` on
// PATH for the sessions the Foreman spawns itself. Nothing here calls the two methods: only the Foreman does.
// Each case is its own process, four at a time. No network, no GitHub. Exit 0 when every case holds, 2 with no build.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const self = fileURLToPath(import.meta.url);
const root = join(dirname(self), "..", "..");
const AT_ONCE = 4;
const arg = (name) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const SHA = "a".repeat(40);

if (!existsSync(join(root, "dist", "phases", "review.js"))) {
  console.error("no build: run `npm run build` first");
  process.exit(2);
}

/** One Foreman, its work source and everything outside it. `methods` is what the work source adds to the required ones.
 *  `isReal` uses the Foreman's own Tech Lead runner (over a stand-in Tech Lead checkout) and its own batch ranking. */
async function world(methods = {}, { isQaOn = false, batch = 1, isReal = false } = {}) {
  const dist = (p) => import(join(root, "dist", p));
  const tmp = mkdtempSync(join(tmpdir(), "run-seam-"));
  process.setMaxListeners(0);
  process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
  for (const d of ["bin", "repo", "state", "em"]) mkdirSync(join(tmp, d));
  const file = { go: join(tmp, "go"), out: join(tmp, "out"), runs: join(tmp, "runs"), sha: join(tmp, "sha"), techLead: join(tmp, "tech-lead-runs") };
  writeFileSync(file.sha, SHA);
  writeFileSync(file.out, "FOREMAN_REVISION no-commit reason=nothing to change\n");
  // The session the Foreman spawns: it says it runs, waits to be let go, then answers. An abort kills it.
  writeFileSync(join(tmp, "bin", "claude"), `#!/bin/sh\necho run >> "${file.runs}"\nwhile [ ! -f "${file.go}" ]; do sleep 0.05; done\ncat "${file.out}"\n`);
  // The Tech Lead's command line, as the Foreman's own runner starts it: it says it runs, then waits to be let go.
  writeFileSync(join(tmp, "bin", "tech-lead.mjs"), `import { appendFileSync, existsSync } from "node:fs";
appendFileSync(${JSON.stringify(file.techLead)}, process.pid + " " + process.argv[2] + "\\n");
setInterval(() => { if (existsSync(${JSON.stringify(file.go)})) process.exit(0); }, 20);
`);
  // Any read that bypassed the stand-in code host fails.
  writeFileSync(join(tmp, "bin", "gh"), "#!/bin/sh\nexit 1\n");
  for (const f of ["claude", "gh"]) chmodSync(join(tmp, "bin", f), 0o755);
  process.env.PATH = `${join(tmp, "bin")}:${process.env.PATH}`;
  process.env.FOREMAN_GITHUB_TOKEN = process.env.TECHLEAD_GITHUB_KEY = process.env.EM_GITHUB_TOKEN = "not-a-real-token";
  process.env.FOREMAN_STATE_DIR = join(tmp, "state");
  process.env.FOREMAN_QA_DIR = join(tmp, "state");
  process.chdir(tmp);

  const { loadConfig } = await dist("config.js");
  const registry = await dist("plugins/registry.js");
  const { approvePromotionViaTechLead, reviewViaTechLead } = await dist("plugins/tech-lead.js");
  const { discoveryBatch } = await dist("github/discovery.js");
  const { addObserver, drainObservers } = await dist("work-source.js");
  const { ForemanRuntime } = await dist("runtime.js");
  (await dist("state-dir.js")).setStateDir(join(tmp, "state"));
  (await dist("review-bar.js")).setReviewBarReader(async () => ({ text: "the bar", hash: "h", commit: "0".repeat(40) }));
  const verbose = (l) => (m) => { w.logs.push(String(m)); if (process.env.ACCEPTANCE_VERBOSE) console.error(`[${l}] ${m}`); };
  const logger = { info: (m) => verbose("info")(m), warn: (m) => verbose("warn")(m), error: (m) => verbose("error")(m), debug: (m) => verbose("debug")(m), child: () => logger };

  const w = {
    logs: [], ran: [], said: [], told: [], moves: [], sessions: [], blocked: [], notes: [], hold: null,
    approved: [1, 2], labels: {}, merged: [], release: null, signals: {}, offered: [], letGo: false, atOnce: [], answer: {},
  };
  const config0 = {
    codeHost: "stand-in", workSource: "stand-in", techLeadPath: tmp, srePath: tmp, qaPath: tmp, emRepoPath: join(tmp, "em"),
    paperclip: { enabled: false }, confineSessions: false, buildBatchSize: batch, qaBeforeMerge: isQaOn, qaRepos: ["example/t"],
    repos: [{ name: "t", repoPath: join(tmp, "repo"), githubRepo: "example/t", baseBranch: "develop", productionBranch: "main", featureBranch: "feature/ai", reviewEnabled: true, reviewerLogin: "reviewer" }],
  };
  writeFileSync(join(tmp, "config.json"), JSON.stringify(config0));
  const config = loadConfig(join(tmp, "config.json"));
  const repo = config.repos[0];

  const issues = () => [...new Set([1, 2, 3, ...w.approved])].map((number) => ({ number, title: `issue ${number}`, state: "OPEN", body: "", labels: (w.labels[number] ?? []).map((name) => ({ name })) }));
  const pr = { number: 7, url: "https://github.com/example/t/pull/7", headRefName: "foreman/1-x", baseRefName: "develop", headRefOid: SHA, title: "x", body: "Closes #1" };
  const answers = {
    RELEASE_STOP_MARK: "<!-- stand-in-stop -->",
    hasLabel: (i, name) => (i.labels ?? []).some((l) => l.name === name),
    getOpenIssues: async () => issues(),
    findPRsNeedingReview: async () => ({ prNumber: 7, prUrl: pr.url, issueNumbers: [1], adopted: [] }),
    findQaPendingPr: async () => (w.qaDeps ? { prNumber: 7, issueNumbers: [1], headSha: SHA } : null),
    findPendingRevisions: async () => ({ pr, issueNumbers: [1] }),
    hasPendingRevisions: async () => false,
    findOpenFeaturePR: async () => w.openPr ?? null,
    getPRCheckVerdict: async () => ({ state: "passing", pending: [], failing: [] }),
    readPrState: async () => "OPEN",
    readPrHeadSha: async () => SHA,
    prChangedFiles: async () => ["a.ts"],
    hasCommentContaining: async () => false,
    readRulingState: async () => ({ rulingAt: null, latestReviewAt: null }),
    discoveryBatch: async (_r, offered, _l, size, labelsOf) => { w.offered.push([...offered]); return isReal ? discoveryBatch(_r, offered, _l, size, labelsOf) : offered.slice(0, size); },
    relationsOf: async () => new Map(),
    darkIssues: async () => new Map(),
    canonicalRepoOf: async () => "example/t",
    getRemoteBranchSha: () => readFileSync(file.sha, "utf8"),
    skipGate: () => ({ run: true }),
    foremanLogin: async () => "foreman",
    issueLastEditedAt: async () => null,
    findIssuesAwaitingVerify: async () => w.merged.map((m) => m.issueNumber),
    findIssuesMergedToBase: async () => w.merged,
    findOpenPromotionPR: async () => w.release && { ...w.release, url: "https://github.com/example/t/pull/90" },
    viewReleasePr: async (_r, number) => ({ number, url: "https://github.com/example/t/pull/90", state: "OPEN", headSha: SHA, body: w.release.body }),
    featurePrUrlFallback: async () => null,
    unsignedInHead: async () => ({ unsigned: [], unresolved: [] }),
    foremanAppliedOrHold: () => async () => false,
    ...w.host,
  };
  const host = new Proxy({}, { get: (_, key) => (key === "then" || typeof key === "symbol" ? undefined : key in answers ? answers[key] : async () => []) });

  /** A session that waits until it is let go or aborted, as the real ones do. */
  const session = (name, done, aborted) => async (signal, pr) => {
    w.ran.push(pr === undefined ? name : `${name} ${pr}`);
    w.signals[name] = signal;
    while (!w.letGo && !w.atOnce.includes(name) && !signal?.aborted) await new Promise((r) => setTimeout(r, 10));
    return signal?.aborted ? (w.late ?? aborted) : (w.answer[name] ?? done);
  };
  const review = session("review", { success: true, trailers: [], summary: "reviewed" }, { success: false, trailers: [], summary: "", error: "the session was aborted" });
  const merge = session("merge", { success: true, trailers: [], summary: "merged" }, { success: false, trailers: [], summary: "", error: "the session was aborted" });
  const verify = session("verify", { kind: "verdict", pass: true, trailer: { deploy: "SUCCESS" }, summary: "" }, { kind: "error", error: "the session was aborted" });
  const approve = session("approve", { kind: "approved" }, { kind: "retry", reason: "aborted" });
  const deploy = session("deploy", { kind: "retry", reason: "not merged" }, { kind: "retry", reason: "aborted" });
  const records = new Map();
  const key = (k) => `${k.kind}-${k.number ?? ""}`;
  const plugins = [
    { id: "stand-in-host", roles: ["codeHost"], codeHost: host },
    { id: "stand-in-source", roles: ["workSource"], workSource: {
      selectWork: async () => w.approved.map((n) => ({ issueNumber: n, title: `issue ${n}`, repo: "example/t", labels: [] })),
      selectEligible: async () => [],
      snapshot: async () => w.approved.map((n) => ({ item: { issueNumber: n, repo: "example/t" }, stage: "approved" })),
      loadRecord: async (k) => (records.has(key(k)) ? { status: "found", record: structuredClone(records.get(key(k))) } : { status: "absent" }),
      saveRecord: async (k, r) => { records.set(key(k), structuredClone(r)); return true; },
      record: async (e) => {
        if (e.kind === "transition") w.moves.push(`${e.move} ${e.item.issueNumber}`);
        if (e.kind === "blocked") w.blocked.push(`${e.item.issueNumber}: ${e.reason}`);
        return true;
      },
      ...methods(w),
    } },
    { id: "stand-in-reviewer", roles: ["reviewer"], reviewer: isReal ? { reviewPr: reviewViaTechLead, approvePromotion: approvePromotionViaTechLead } : {
      reviewPr: (_r, _c, n, _l, signal, _t, _p, _m, headSha) => (headSha ? merge(signal, n) : review(signal, n)),
      approvePromotion: (_r, _c, n, _h, _l, signal) => approve(signal, n),
    } },
    { id: "stand-in-verifier", roles: ["verifier"], verifier: { verifyDev: (_r, _c, n, _l, signal) => verify(signal, n) } },
    { id: "stand-in-deployer", roles: ["deployer"], deployer: { deploy: (_r, _c, n, _h, _l, signal) => deploy(signal, n) } },
    { id: "stand-in-qa", roles: ["qa"], qa: { covers: () => true, check: async () => ({ kind: "errored", detail: "unused" }) } },
  ];
  registry.resetRegistryForTests();
  for (const p of plugins) registry.registerPlugin({ enabled: () => true, fills: (role) => p.roles.includes(role), ...p });
  await registry.startPlugins(config, { logger, configText: () => null });
  addObserver({ id: "sessions", onEvent: (e) => { if (e.kind === "session" && e.session.status !== "started") w.sessions.push(`${e.session.phase} ${e.session.status} ${e.session.outcome}`); } });

  const rt = new ForemanRuntime();
  const notes = [];
  const qaDeps = {
    readComments: async () => [], comments: async () => [], login: async () => "foreman", now: () => Date.now(),
    post: async (_n, body) => { w.notes.push(body); },
    ...Object.fromEntries(["run", "runQa", "check", "runLocal"].map((k) => [k, async () => { throw new Error(`unused ${k}`); }])),
  };
  const phase = (name) => dist(`phases/${name}.js`);
  const stages = {
    review: async () => (await phase("review")).tryReview(rt, repo, config, logger, 1, notes),
    qa: async () => (await phase("qa-before-merge")).tryQaBeforeMerge(rt, repo, config, logger, 1, notes, w.qaDeps ?? qaDeps),
    revise: async () => (await phase("revise")).tryRevision(rt, repo, config, logger, 1, notes),
    implement: async () => (await phase("implement")).tryBatchImplementation(rt, repo, config, logger, 1, notes),
    verify: async () => (await phase("verify")).tryVerify(rt, repo, config, logger, 1, notes),
    release: async () => (await phase("release")).tryRelease(rt, repo, config, logger, 1),
    custom: async () => (await phase("custom")).tryCustomStage(rt, repo, { id: "lint", ...w.stage }, logger, notes),
  };
  return Object.assign(w, {
    rt, repo, config, tmp, file, answers, events: notes,
    async run(name) { const r = await stages[name](); await drainObservers(); return r; },
    claudes: () => (existsSync(file.runs) ? readFileSync(file.runs, "utf8").trim().split("\n").length : 0),
    /** The Tech Lead processes the Foreman's own runner started, each `{ pid, command }`. */
    techLeads: () => (existsSync(file.techLead) ? readFileSync(file.techLead, "utf8").trim().split("\n").map((l) => ({ pid: Number(l.split(" ")[0]), command: l.split(" ")[1] })) : []),
    finish() { w.letGo = true; writeFileSync(file.go, ""); },
    async until(what, holds, ms = 15_000) {
      for (const end = Date.now() + ms; !holds();) {
        if (Date.now() > end) assert.fail(`not seen in ${ms / 1000} s: ${what}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    },
  });
}

// --- the cases --------------------------------------------------------------------------------------------------------

/** A work source that holds what `w.hold` names, and remembers every run it was told of. */
const seam = (w) => ({
  runHold: async (run) => { w.said.push(run); return typeof w.hold === "function" ? w.hold(run) : w.hold; },
  runStarted: (run, _repo, stop) => {
    const told = { ...run, stop, ended: [] };
    w.told.push(told);
    return (worked) => { told.blockedAtEnd = w.blocked.length; told.ended.push(worked === undefined ? "all" : [...worked]); };
  },
});
/** A work source that stops each run while it is being told of it, for as long as `w.isStopping`. */
const stopsAtOnce = (w) => {
  w.isStopping = true;
  const { runHold, runStarted } = seam(w);
  return { runHold, runStarted: (run, repo, stop) => { const end = runStarted(run, repo, stop); if (w.isStopping) stop(STOPPED); return end; } };
};
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** The first run the work source was told of. */
const first = (w) => w.told[0] ?? assert.fail("the work source was not told of the run");
const asked = (w, phase) => w.said.filter((r) => r.phase === phase).map(({ items, pr }) => ({ items: [...items], ...(pr === undefined ? {} : { pr }) }));
const QA_PASS = { kind: "manifest", exitCode: 0, manifest: { verdict: "PASS", reason: "ok", pages: [{ route: "/" }], shots: ["a.png"], headSha: SHA, head: SHA, sha: SHA } };
const qaThat = (w, answer = QA_PASS) => {
  w.qaDeps = { run: async () => { w.ran.push("qa 7"); while (!w.letGo && !w.atOnce.includes("qa")) await new Promise((r) => setTimeout(r, 10)); return answer; }, hasReport: async () => false, post: async (_n, body) => { w.notes.push(body); } };
};
const release = (w, issues = [1, 2]) => {
  w.release = { number: 90, body: issues.map((n) => `- #${n}`).join("\n") };
  for (const n of issues) w.labels[n] = ["release pending"];
};
const charged = (w) => ({
  build: w.rt.memory.buildFailureCount?.get("t") ?? 0, review: w.rt.memory.reviewFailureCount.get("t") ?? 0, revise: w.rt.memory.revisionFailureCount.get("t") ?? 0,
});
const HELD = "the owner asked a question";
const STOPPED = "the owner took it back";

/** Nothing ran, nothing was charged or blocked, and the run asked about is the one that would have started. */
async function heldBefore(stage, phase, expected, set = () => {}) {
  const w = await world(seam, { isQaOn: stage === "qa" });
  w.hold = HELD;
  w.finish();
  set(w);
  await w.run(stage);
  assert.deepEqual(w.ran, [], "a session started");
  assert.equal(w.claudes(), 0, "a session was spawned");
  assert.deepEqual(asked(w, phase), expected);
  assert.deepEqual(w.told, [], "a held run was reported as started");
  assert.deepEqual(w.blocked, [], "a held card was blocked");
  assert.deepEqual(w.sessions, []);
  assert.ok(w.logs.some((l) => l.includes(HELD)), "the log does not say why it waits");
  const logged = w.logs.filter((l) => l.includes(`waits: ${HELD}`)).length;
  await w.run(stage);
  assert.equal(w.logs.filter((l) => l.includes(`waits: ${HELD}`)).length, logged, "a standing hold is logged on every pass");
  assert.deepEqual(w.ran, []);
  w.hold = null;
  await w.run(stage);
  assert.ok(w.ran.length + w.claudes() > 0, "nothing ran once the hold was lifted");
}

/** The run is stopped while its session works: the session is aborted, nothing is charged or blocked, and it can run again. */
async function stoppedDuring(stage, { name = null, set = () => {}, pr } = {}) {
  const w = await world(seam);
  set(w);
  const going = w.run(stage);
  const started = () => (name ? w.ran.some((r) => r.startsWith(name)) : w.claudes() > 0);
  await w.until("the session starts", started);
  assert.deepEqual(w.told.map((t) => ({ phase: t.phase, items: [...t.items], pr: t.pr })), [{ phase: stage, items: [1], pr }]);
  assert.deepEqual(first(w).ended, [], "the run was ended while it worked");
  first(w).stop(STOPPED);
  await going;
  assert.deepEqual(first(w).ended, ["all"], "the end was not told once");
  assert.deepEqual(w.blocked, [], "a stopped run blocked its card");
  assert.deepEqual(charged(w), { build: 0, review: 0, revise: 0 }, "a stopped run was charged");
  assert.deepEqual(w.moves, [], "a stopped run moved its card");
  assert.ok(w.sessions.includes(`${stage} finished noWork`), `its session ended as ${w.sessions.join(", ")}`);
  assert.ok(w.logs.some((l) => l.includes(`stopped: ${STOPPED}`)), "the log does not say why it stopped");
  return w;
}

const verifyPrs = (w) => { w.merged = [{ issueNumber: 1, prNumber: 11, prUrl: "", mergedAt: "2026-01-01T00:00:00Z" }, { issueNumber: 2, prNumber: 12, prUrl: "", mergedAt: "2026-01-02T00:00:00Z" }]; };
const openPr = (w) => { w.openPr = { number: 7, url: "u", headBranch: "foreman/1-x", headSha: SHA, issueNumbers: [1] }; };
const customStage = (w) => { openPr(w); };

const CASES = {
  "a held review does not start": () => heldBefore("review", "review", [{ items: [1], pr: 7 }]),
  "a held QA before the merge does not start": () => heldBefore("qa", "qa", [{ items: [1], pr: 7 }], (w) => qaThat(w)),
  "a held revise does not start": () => heldBefore("revise", "revise", [{ items: [1], pr: 7 }]),
  "a held custom stage does not start": () => heldBefore("custom", "lint", [{ items: [1], pr: 7 }], customStage),
  "a held release is neither approved nor deployed": () => heldBefore("release", "release", [{ items: [1, 2], pr: 90 }], (w) => release(w)),

  "a held item leaves the build and the next one is built": async () => {
    const w = await world(seam);
    w.hold = (run) => (run.items.includes(1) ? HELD : null);
    w.finish();
    await w.run("implement");
    assert.deepEqual(asked(w, "implement"), [{ items: [1] }, { items: [2] }]);
    assert.deepEqual(w.told.map((t) => [...t.items]), [[2]], "the free item was not built alone");
    assert.equal(w.claudes(), 1);
    assert.match(String(w.rt.memory.buildWait.get("t")?.(1)), new RegExp(HELD), "the held item does not say why it waits");
  },
  "every item held builds nothing": async () => {
    const w = await world(seam);
    w.hold = HELD;
    w.finish();
    await w.run("implement");
    assert.deepEqual(asked(w, "implement"), [{ items: [1] }, { items: [2] }], "each is asked about once in a pass");
    assert.equal(w.claudes(), 0);
    assert.deepEqual(w.blocked, []);
  },
  "many held items are each asked about once, and the free one behind them is built": async () => {
    for (const free of [true, false]) {
      const cost = [];
      for (const many of [400, 800]) {
        const w = await world(seam);
        w.approved = Array.from({ length: many }, (_, i) => i + 1);
        w.hold = (run) => (free && run.items.includes(many) ? null : HELD);
        w.finish();
        await w.run("implement");
        assert.deepEqual(asked(w, "implement").map((a) => a.items[0]), w.approved, "each is asked about once, oldest first");
        assert.deepEqual(w.told.map((t) => [...t.items]), free ? [[many]] : []);
        assert.equal(w.claudes(), free ? 1 : 0);
        cost.push(w.said.length + w.offered.flat().length);
        assert.ok(cost.at(-1) <= 4 * many, `${many} items were looked at ${cost.at(-1)} times`);
      }
      assert.ok(cost[1] <= 2.1 * cost[0], `twice the items cost ${cost[0]} and then ${cost[1]}`);
    }
  },
  "the batch is filled again in the order of the work source": async () => {
    const w = await world(seam, { batch: 2 });
    w.approved = [5, 3, 9, 4, 8];
    w.hold = (run) => (run.items.includes(5) || run.items.includes(9) ? HELD : null);
    w.finish();
    await w.run("implement");
    assert.deepEqual(w.offered.at(-1), [3, 4, 8], "the free items were not offered in their order");
    assert.deepEqual(w.told.map((t) => [...t.items]), [[3, 4]]);
  },
  "a long queue in no order is ranked and refilled in one walk each": async () => {
    const cost = [];
    for (const many of [400, 800, 1600]) {
      const w = await world(seam, { isReal: true });
      w.approved = Array.from({ length: many }, (_, i) => ((i * 7919) % many) + 1);
      w.hold = (run) => (run.items.includes(1) ? HELD : null);
      w.finish();
      // Every read of an item's tier and every comparison of a sort, over the whole pass.
      let work = 0;
      const tiers = w.repo.github.priorityLabels;
      w.repo.github = { ...w.repo.github, priorityLabels: new Proxy(tiers, { get: (t, k) => { if (k === "findIndex") work++; return Reflect.get(t, k); } }) };
      const { sort } = Array.prototype;
      Array.prototype.sort = function (by) { return sort.call(this, by && ((x, y) => { work++; return by(x, y); })); };
      try { await w.run("implement"); } finally { Array.prototype.sort = sort; }
      assert.deepEqual(w.told.map((t) => [...t.items]), [[2]], "the oldest free item was not the one built");
      assert.equal(new Set(w.said.map((r) => r.items[0])).size, w.said.length, "an item was asked about twice");
      cost.push(work + w.said.length);
    }
    assert.ok(cost[0] <= 5 * 400 && cost[1] <= 2.1 * cost[0] && cost[2] <= 2.1 * cost[1], `400, 800 and 1600 items cost ${cost.join(", ")}`);
  },
  "a refill keeps the priority, the age and the batch limit": async () => {
    for (const [batch, isGreenfield, built] of [[1, false, [9]], [3, false, [9, 2, 4]], [3, true, [9]], [20, false, [9, 2, 4, 6, 8]]]) {
      const w = await world(seam, { isReal: true, batch });
      if (isGreenfield) execFileSync("git", ["init", "-q", w.repo.repoPath]);
      w.approved = [8, 7, 4, 9, 2, 6];
      w.repo.github = { ...w.repo.github, priorityLabels: [["first"]] };
      w.labels = { 7: ["first"], 9: ["first"] };
      w.hold = (run) => (run.items.includes(7) ? HELD : null);
      w.finish();
      await w.run("implement");
      assert.deepEqual(w.told.map((t) => [...t.items]), [built], `a batch of ${batch}${isGreenfield ? " on a new repository" : ""}`);
    }
  },
  "a held pull request leaves the next one to be verified": async () => {
    const w = await world(seam);
    verifyPrs(w);
    w.hold = (run) => (run.pr === 11 ? HELD : null);
    w.finish();
    await w.run("verify");
    assert.deepEqual(asked(w, "verify"), [{ items: [1], pr: 11 }, { items: [2], pr: 12 }]);
    assert.deepEqual(w.ran, ["verify 12"]);
  },
  "a hold placed while the release is approved stops the deploy": async () => {
    const w = await world(seam);
    release(w);
    const going = w.run("release");
    await w.until("the approval starts", () => w.ran.includes("approve 90"));
    w.hold = HELD;
    w.finish();
    await going;
    assert.deepEqual(w.ran, ["approve 90"], "the release was deployed");
  },
  "a work source that cannot say holds the run": async () => {
    const w = await world(seam);
    w.hold = () => { throw new Error("no answer in 5 s"); };
    w.finish();
    await w.run("review");
    await w.run("implement");
    assert.deepEqual(w.ran, []);
    assert.equal(w.claudes(), 0);
    assert.ok(w.logs.some((l) => l.includes("could not say: no answer in 5 s")));
  },

  "a stopped review is aborted and not charged": async () => {
    const w = await stoppedDuring("review", { name: "review", pr: 7 });
    assert.equal(w.signals.review.aborted, true);
    w.finish();
    await w.run("review");
    assert.deepEqual(w.ran, ["review 7", "review 7"], "it does not run again once it may");
  },
  "a stopped QA merges nothing": async () => {
    const w = await world(seam, { isQaOn: true });
    qaThat(w);
    const going = w.run("qa");
    await w.until("QA starts", () => w.ran.includes("qa 7"));
    first(w).stop(STOPPED);
    w.finish();
    await going;
    assert.deepEqual(w.ran, ["qa 7"], "a merge followed a stopped QA");
    assert.deepEqual(w.blocked, []);
    assert.deepEqual(w.moves, []);
    assert.deepEqual(first(w).ended, ["all"]);
  },
  "a stopped merge after QA is not charged": async () => {
    const w = await world(seam, { isQaOn: true });
    qaThat(w);
    w.atOnce = ["qa"];
    const run = w.run("qa");
    await w.until("the merge starts", () => w.ran.includes("merge 7"));
    first(w).stop(STOPPED);
    await run;
    assert.equal(w.signals.merge.aborted, true);
    assert.deepEqual(w.blocked, []);
    assert.deepEqual(charged(w), { build: 0, review: 0, revise: 0 });
  },
  "a QA FAIL stands though its run was stopped": async () => {
    const w = await world(seam, { isQaOn: true });
    qaThat(w, { kind: "manifest", exitCode: 1, manifest: { ...QA_PASS.manifest, verdict: "FAIL", reason: "broken" } });
    const going = w.run("qa");
    await w.until("QA starts", () => w.ran.includes("qa 7"));
    first(w).stop(STOPPED);
    w.finish();
    await going;
    assert.deepEqual(w.moves, ["changesRequested 1"]);
  },
  "a stopped revise is killed and not charged": async () => { await stoppedDuring("revise", { pr: 7 }); },
  "a stopped build is killed and not charged": async () => {
    const w = await world(seam);
    const going = w.run("implement");
    await w.until("the build starts", () => w.claudes() > 0);
    w.moves.length = 0;
    first(w).stop(STOPPED);
    await going;
    assert.deepEqual(w.blocked, []);
    assert.deepEqual(charged(w), { build: 0, review: 0, revise: 0 });
    assert.equal(first(w).ended.length, 1);
    assert.ok(w.sessions.includes("implement finished noWork"), w.sessions.join(", "));
  },
  "a stopped verification spends no attempt": async () => { await stoppedDuring("verify", { name: "verify", set: (w) => { verifyPrs(w); w.merged.pop(); }, pr: 11 }); },
  "a stopped custom stage is not remembered": async () => {
    const w = await world(seam);
    customStage(w);
    const going = w.run("custom");
    await w.until("the stage starts", () => w.claudes() > 0);
    first(w).stop(STOPPED);
    assert.equal((await going).outcome, "blocked");
    assert.deepEqual(w.blocked, []);
    w.finish();
    await w.run("custom");
    assert.equal(w.claudes(), 2, "the stage does not run again");
  },
  "a stopped approval deploys nothing and is not charged": async () => {
    for (const late of [null, { kind: "approved" }, { kind: "refused", reason: "too late" }]) {
      const w = await world(seam);
      release(w);
      // An approval that had already answered when it was stopped.
      w.late = late;
      const going = w.run("release");
      await w.until("the approval starts", () => w.ran.includes("approve 90"));
      assert.deepEqual(w.told.map((t) => ({ phase: t.phase, items: [...t.items], pr: t.pr })), [{ phase: "release", items: [1, 2], pr: 90 }]);
      assert.deepEqual(first(w).ended, []);
      first(w).stop(STOPPED);
      first(w).stop("a second reason");
      await going;
      assert.equal(w.signals.approve.aborted, true, "the approval was not cut short");
      assert.deepEqual(w.ran, ["approve 90"], "a stopped release was deployed");
      assert.deepEqual(first(w).ended, ["all"], "the end was not told once");
      assert.deepEqual(w.blocked, [], "a stopped release blocked its cards");
      assert.deepEqual(w.moves, []);
      assert.ok(!w.logs.some((l) => l.includes("a second reason") || l.includes("retry in")), "a stopped approval was charged");
      w.late = null;
      w.finish();
      await w.run("release");
      assert.deepEqual(w.ran, ["approve 90", "approve 90", "deploy 90"], "it does not run again once it may");
    }
  },
  "a release stopped as it is told starts no approval": async () => {
    for (const isReal of [false, true]) {
      const w = await world(stopsAtOnce, { isReal });
      release(w);
      w.finish();
      await w.run("release");
      assert.deepEqual(w.ran, [], "an approval or a deploy started");
      assert.deepEqual(w.techLeads(), [], "the Tech Lead was started");
      assert.deepEqual(w.told.map((t) => t.ended), [["all"]], "the end was not told once");
      assert.deepEqual([w.blocked, w.moves], [[], []]);
      assert.ok(!w.logs.some((l) => l.includes("retry in")), "a stopped release was charged");
      w.isStopping = false;
      await w.run("release");
      assert.ok(w.ran.includes("deploy 90"), "it does not run again once it may");
    }
  },
  "a stop ends the approval the Tech Lead's runner started": async () => {
    const w = await world(seam, { isReal: true });
    release(w);
    const going = w.run("release");
    await w.until("the Tech Lead starts", () => w.techLeads().length > 0);
    const [{ pid, command }] = w.techLeads();
    assert.equal(command, "approve-promotion");
    first(w).stop(STOPPED);
    await going;
    assert.equal(isAlive(pid), false, "the Tech Lead still runs");
    assert.deepEqual(w.ran, [], "a stopped release was deployed");
    assert.deepEqual(w.told.map((t) => t.ended), [["all"]]);
    assert.deepEqual([w.blocked, w.moves], [[], []]);
    assert.ok(!w.logs.some((l) => l.includes("retry in")), "a stopped approval was charged");
  },
  "a run stopped as it is told spawns no session": async () => {
    for (const stage of ["review", "revise", "implement", "custom"]) {
      const w = await world(stopsAtOnce, { isReal: true });
      if (stage === "custom") customStage(w);
      w.finish();
      await w.run(stage);
      assert.equal(w.told.length, 1, `${stage}: the work source was not told`);
      assert.deepEqual([w.claudes(), w.techLeads()], [0, []], `${stage}: a session was spawned`);
      assert.equal(first(w).ended.length, 1, `${stage}: the end was not told once`);
      assert.deepEqual(w.blocked, [], `${stage}: a stopped run blocked its card`);
      assert.deepEqual(charged(w), { build: 0, review: 0, revise: 0 }, `${stage}: a stopped run was charged`);
    }
  },
  "a refused approval ends its run": async () => {
    const w = await world(seam);
    release(w);
    w.answer.approve = { kind: "refused", reason: "not this one" };
    w.finish();
    await w.run("release");
    assert.equal(w.blocked.length, 2);
    assert.equal(first(w).blockedAtEnd, 2, "the run was ended before what came of it was recorded");
    assert.deepEqual(first(w).ended, ["all"]);
  },
  "a deploy under way is not stopped": async () => {
    const w = await world(seam);
    release(w);
    w.atOnce = ["approve"];
    const going = w.run("release");
    await w.until("the deploy starts", () => w.ran.includes("deploy 90"));
    const told = first(w);
    assert.deepEqual([...told.items], [1, 2]);
    assert.deepEqual(told.ended, [], "the run was ended before its deploy");
    told.stop(STOPPED);
    assert.equal(w.signals.deploy.aborted, false, "the deploy was cut short");
    w.finish();
    await going;
    assert.equal(w.told.length, 1, "the approval and the deploy are one run");
    assert.deepEqual(told.ended, ["all"]);
    assert.ok(!w.logs.some((l) => l.includes(STOPPED)), "the log says a deploy was stopped");
  },
  "stopping one run leaves the others running": async () => {
    const w = await world(seam);
    const review = w.run("review");
    const build = w.run("implement");
    await w.until("both run", () => w.ran.includes("review 7") && w.claudes() > 0);
    (w.told.find((t) => t.phase === "implement") ?? first(w)).stop(STOPPED);
    await build;
    assert.equal(w.signals.review.aborted, false, "the review was stopped too");
    w.finish();
    await review;
    assert.ok(w.sessions.some((s) => s.startsWith("review finished")), w.sessions.join(", "));
  },
  "a stop after the end does nothing": async () => {
    const w = await world(seam);
    w.finish();
    await w.run("review");
    first(w).stop(STOPPED);
    assert.equal(w.signals.review.aborted, false);
    assert.ok(!w.logs.some((l) => l.includes(STOPPED)));
    assert.deepEqual(first(w).ended, ["all"]);
  },
  "a shutdown is not taken for a stop by the work source": async () => {
    const w = await world(seam);
    const going = w.run("review");
    await w.until("the review starts", () => w.ran.length > 0);
    const { activeRuns } = await import(join(root, "dist", "phases", "common.js"));
    for (const c of activeRuns.keys()) c.abort();
    await going;
    assert.ok(w.sessions.includes("review failed failed"), w.sessions.join(", "));
    assert.ok(!w.logs.some((l) => l.includes("stopped: null")));
  },
  "a work source that fails when it is told does not stop the run": async () => {
    const w = await world((w) => ({ ...seam(w), runStarted: () => { throw new Error("no such card"); } }));
    w.finish();
    await w.run("review");
    assert.deepEqual(w.ran, ["review 7"]);
    assert.ok(w.logs.some((l) => l.includes("no such card")));
  },
  "a build tells which items it worked": async () => {
    const w = await world(seam, { batch: 2 });
    w.finish();
    writeFileSync(w.file.out, 'FOREMAN_RESULT: skipped issue=2 reason="it asks for no code"\n');
    await w.run("implement");
    assert.deepEqual([...first(w).items], [1, 2]);
    assert.deepEqual(first(w).ended, [[2]], "the item it took up is not the one told");
  },

  // The guard: what every work source gets today. It passes before the change too.
  "with neither method every stage runs as before": async () => {
    const seen = {};
    for (const methods of [() => ({}), () => ({ runHold: async () => null, runStarted: () => () => {} })]) {
      const trace = [];
      for (const stage of ["review", "qa", "revise", "verify", "release", "implement", "custom"]) {
        const w = await world(methods, { isQaOn: stage === "qa" });
        w.finish();
        if (stage === "qa") qaThat(w);
        if (stage === "verify") verifyPrs(w);
        if (stage === "release") release(w);
        if (stage === "custom") { customStage(w); writeFileSync(w.file.out, "FOREMAN_STAGE pass\n"); }
        await w.run(stage);
        trace.push([stage, w.ran.join(","), w.claudes(), w.moves.join(","), w.blocked.length, w.sessions.join(",")].join(" | "));
      }
      seen[methods().runHold ? "both, saying nothing" : "neither"] = trace;
    }
    assert.deepEqual(seen.neither, AS_BEFORE);
    assert.deepEqual(seen["both, saying nothing"], AS_BEFORE);
  },
};
/** What each stage started, spawned, moved, blocked and reported, read from the Foreman before the two methods existed. */
const AS_BEFORE = [
  "review | review 7 | 0 |  | 0 | review finished noWork",
  "qa | qa 7,merge 7 | 0 |  | 0 | qa finished completed,review finished completed",
  "revise |  | 1 | revised 1 | 0 | revise finished noWork",
  "verify | verify 11 | 0 | verifyPassed 1 | 0 | verify finished completed",
  "release | approve 90,deploy 90 | 0 |  | 0 | ",
  "implement |  | 1 | implemented 1 | 0 | qaReport failed failed,implement finished completed",
  "custom |  | 1 |  | 0 | ",
];

// --- the runner ------------------------------------------------------------------------------------------------------

const one = arg("--case");
if (one !== undefined) {
  try {
    await CASES[one]();
    process.exit(0);
  } catch (err) {
    console.error(err instanceof Error ? (process.env.ACCEPTANCE_VERBOSE ? err.stack : err.message) : String(err));
    process.exit(1);
  }
}
const only = arg("--only");
const names = Object.keys(CASES).filter((n) => only === undefined || n.includes(only));
const results = new Map();
const queue = [...names];
await Promise.all(Array.from({ length: AT_ONCE }, async () => {
  for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
    results.set(name, await new Promise((resolve) => {
      const child = spawn(process.execPath, [self, "--case", name], { stdio: ["ignore", "ignore", "pipe"], env: process.env });
      const late = setTimeout(() => child.kill("SIGKILL"), 60_000);
      let err = "";
      child.stderr.on("data", (d) => { err += d; });
      child.on("close", (code) => { clearTimeout(late); resolve({ isOk: code === 0, why: err.trim() || `exit ${code}` }); });
    }));
  }
}));
for (const name of names) {
  const { isOk, why } = results.get(name);
  console.log(`${isOk ? "PASS" : "FAIL"} ${name}${isOk ? "" : `\n     ${why.split("\n").slice(0, process.env.ACCEPTANCE_VERBOSE ? 200 : 4).join("\n     ")}`}`);
}
const passed = [...results.values()].filter((r) => r.isOk).length;
console.log(`\n${passed}/${names.length} passed`);
process.exit(names.length > 0 && passed === names.length ? 0 : 1);
