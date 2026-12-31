// 2026-12-30: the Foreman was locked out of GitHub GraphQL again and again. One listing of merged PRs cost 30 to 40
// points because gh's own query asks for every commit's authors; the token is answered from two counters and both the
// guard and the back-off probe could read the one with points left; and a listing refused by the lockout was read as
// "no merged PR closes it", which held three cards for a person.
import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mergedPrsArgs, parseMergedPrs } from "../dist/github/merged-prs.js";
import { BudgetGuard, GraphqlCounters, graphqlCounters, readingOf, setBudgetReader } from "../dist/gh-budget.js";
import { probeGitHub, readBudget } from "../dist/github/gh.js";
import { findIssuesMergedToBase } from "../dist/github/lifecycle-scan.js";
import { tryVerify } from "../dist/phases/verify.js";
import { registerPlugin, startPlugins, setCodeHost, resetRegistryForTests } from "../dist/plugins/registry.js";
import { registerWorkSource } from "../dist/work-source.js";
import { InMemoryRecordStore } from "../dist/record-store.js";
import { ForemanRuntime } from "../dist/runtime.js";
import { DEFAULT_BACKOFF } from "../dist/backoff.js";
import { recordOf } from "./issue-records.mjs";

const quiet = { info() {}, warn() {}, error() {}, debug() {}, child() { return quiet; } };
const tmp = mkdtempSync(join(tmpdir(), "foreman-worst-counter-"));
const bin = join(tmp, "bin");
mkdirSync(bin);
writeFileSync(join(bin, "package.json"), '{"type":"commonjs"}');
// Each GraphQL call takes the next answer in turn, as GitHub's two counters do; every call is logged.
writeFileSync(join(bin, "gh"), `#!/usr/bin/env node
const fs = require("node:fs");
const s = JSON.parse(fs.readFileSync(${JSON.stringify(join(tmp, "answers.json"))}, "utf8"));
const args = process.argv.slice(2);
if (args[1] === "rate_limit") { process.stdout.write(JSON.stringify({ resources: s.free })); process.exit(0); }
fs.appendFileSync(${JSON.stringify(join(tmp, "calls.log"))}, args[1] + "\\n");
const n = fs.readFileSync(${JSON.stringify(join(tmp, "calls.log"))}, "utf8").split("\\n").length - 2;
if (s.refuse) { process.stderr.write("HTTP 403: boom"); process.exit(1); }
process.stdout.write(JSON.stringify({ data: { rateLimit: s.graphql[n % s.graphql.length] } }));
`);
chmodSync(join(bin, "gh"), 0o755);
const answers = (a) => { writeFileSync(join(tmp, "answers.json"), JSON.stringify(a)); writeFileSync(join(tmp, "calls.log"), ""); };
const saved = { PATH: process.env.PATH, FOREMAN_GITHUB_TOKEN: process.env.FOREMAN_GITHUB_TOKEN };
test.before(() => { process.env.PATH = `${bin}:${saved.PATH}`; process.env.FOREMAN_GITHUB_TOKEN = "test-token"; });
test.after(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  rmSync(tmp, { recursive: true, force: true });
});
const inSec = (s) => Math.floor(Date.now() / 1000) + s;
const iso = (sec) => new Date(sec * 1000).toISOString();
/** The counters are process-wide; every reset lies before the end of time, so this drops them all. */
const forgetCounters = () => graphqlCounters.worst(Infinity);
test.beforeEach(forgetCounters);

test("the merged-PR listing asks for commit messages and never for authors", () => {
  const args = mergedPrsArgs("example/app", "develop", 40);
  assert.deepEqual(args.slice(0, 2), ["api", "graphql"]);
  assert.match(args[3], /states: MERGED, baseRefName: "develop", first: 40/);
  assert.match(args[3], /messageHeadline messageBody/);
  assert.doesNotMatch(args[3], /author/i);
});

test("no source lists several PRs with `gh pr list --json …commits`", () => {
  const files = readdirSync("src", { recursive: true }).filter((f) => f.endsWith(".ts"));
  assert.ok(files.length > 50);
  const costly = [];
  for (const f of files) {
    const text = readFileSync(join("src", f), "utf8");
    for (const m of text.matchAll(/"pr",\s*"list"[^\]]*?"--json",\s*"([^"]*)"[^\]]*/g)) {
      if (m[1].split(",").includes("commits") && !/"--limit",\s*"1"/.test(m[0])) costly.push(f);
    }
  }
  assert.deepEqual(costly, [], "use mergedPrsArgs: gh's own query costs a point per PR listed");
});

test("the listing's answer keeps what the readers use, and an unread one throws", () => {
  const pr = { number: 5, url: "u", state: "MERGED", title: "t (#4)", body: "", headRefName: "h", mergedAt: "2026-12-30T00:00:00Z" };
  const out = { data: { repository: { pullRequests: { nodes: [{ ...pr, commits: { nodes: [{ commit: { oid: "a", messageHeadline: "x (#4)", messageBody: "" } }] } }] } } } };
  assert.deepEqual(parseMergedPrs(JSON.stringify(out)), [{ ...pr, commits: [{ oid: "a", messageHeadline: "x (#4)", messageBody: "" }] }]);
  assert.throws(() => parseMergedPrs(""), /not read/);
  assert.throws(() => parseMergedPrs(JSON.stringify({ data: { repository: null }, errors: [{ message: "gone" }] })), /gone/);
});

test("the scarcest counter not yet reset is the budget", () => {
  const c = new GraphqlCounters();
  c.note({ remaining: 3926, limit: 5000, reset: 1000 });
  c.note({ remaining: 2986, limit: 5000, reset: 700 });
  c.note({ remaining: 3900, limit: 5000, reset: 1001 });
  assert.equal(c.worst(600_000).remaining, 2986);
  assert.equal(c.worst(800_000).remaining, 3900, "the spent counter reset, so the other one is the budget");
  assert.equal(c.worst(1_002_000), undefined);
  assert.equal(readingOf({ remaining: 1 }), undefined);
});

test("the guard slows on a counter `rate_limit` does not report, and the point meter still follows one counter", async () => {
  const soon = inSec(600), later = inSec(900);
  answers({ free: { graphql: { remaining: 4900, limit: 5000, reset: later }, core: { remaining: 5000, limit: 5000, reset: later } }, graphql: [] });
  graphqlCounters.note({ remaining: 500, limit: 5000, reset: soon });
  const r = await readBudget();
  assert.equal(r.graphql.remaining, 500);
  assert.equal(r.metered.remaining, 4900);
  setBudgetReader(readBudget);
  assert.equal(await new BudgetGuard(quiet).factor(), 4);
});

test("a GraphQL trip clears only when every probe has points left", async () => {
  const spent = inSec(300), other = inSec(660);
  const left = { remaining: 3900, limit: 5000, resetAt: iso(other) };
  answers({ free: {}, graphql: [left, { remaining: 0, limit: 5000, resetAt: iso(spent) }] });
  assert.deepEqual(await probeGitHub({ token: "test-token", resource: "graphql" }), { clear: false, resetAtMs: spent * 1000 });
  answers({ free: {}, graphql: [left] });
  assert.deepEqual(await probeGitHub({ token: "test-token", resource: "graphql" }), { clear: false, resetAtMs: spent * 1000 },
    "the spent counter is remembered though every probe now lands on the other one");
  forgetCounters();
  assert.deepEqual(await probeGitHub({ token: "test-token", resource: "graphql" }), { clear: true });
  answers({ free: {}, graphql: [left], refuse: true });
  assert.deepEqual(await probeGitHub({ token: "test-token", resource: "graphql" }), { clear: false });
});

test("a counter the fleet query saw spent holds the back-off until it resets, then healthy probes clear it", async (t) => {
  const start = Date.now(), now = Math.floor(start / 1000);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  graphqlCounters.note(readingOf({ remaining: 0, limit: 5000, resetAt: iso(now + 1800) }));
  answers({ free: {}, graphql: [{ remaining: 3000, limit: 5000, resetAt: iso(now + 2400) }] });
  const probe = () => probeGitHub({ token: "test-token", resource: "graphql" });
  assert.deepEqual(await probe(), { clear: false, resetAtMs: (now + 1800) * 1000 });
  t.mock.timers.setTime((now + 1801) * 1000);
  assert.deepEqual(await probe(), { clear: true });
});

test("a scarce counter seen through `rate_limit` still slows polling after another counter resets", async (t) => {
  const start = Date.now(), now = Math.floor(start / 1000);
  t.mock.timers.enable({ apis: ["Date"], now: start });
  setBudgetReader(readBudget);
  const core = { remaining: 5000, limit: 5000, reset: now + 3600 };
  answers({ free: { graphql: { remaining: 500, limit: 5000, reset: now + 1800 }, core }, graphql: [] });
  graphqlCounters.note({ remaining: 450, limit: 5000, reset: now + 60 });
  assert.equal((await readBudget()).graphql.remaining, 450);
  t.mock.timers.setTime((now + 120) * 1000);
  answers({ free: { graphql: { remaining: 4900, limit: 5000, reset: now + 3660 }, core }, graphql: [] });
  assert.deepEqual((await readBudget()).graphql, { remaining: 500, limit: 5000, reset: now + 1800 });
  assert.equal(await new BudgetGuard(quiet).factor(), 4);
});

test("another account's probe does not enter the Foreman's budget", async () => {
  const reset = inSec(2400);
  answers({ free: {}, graphql: [{ remaining: 1, limit: 5000, resetAt: iso(reset) }] });
  await probeGitHub({ token: "someone-else", resource: "graphql" });
  assert.notEqual(graphqlCounters.worst()?.remaining, 1);
});

test("a failed merged-PR read is empty by default and thrown when the caller asks", async () => {
  answers({ free: {}, graphql: [], refuse: true });
  const cfg = { githubRepo: "example/app", baseBranch: "develop", repoPath: tmp };
  assert.deepEqual(await findIssuesMergedToBase(cfg, [7], quiet), []);
  await assert.rejects(findIssuesMergedToBase(cfg, [7], quiet, { throwOnFailure: true }));
});

/** One verify pass over #407 with no merged PR found: `read` is what the listing does. */
async function verifyPass(read) {
  resetRegistryForTests();
  const rt = new ForemanRuntime();
  const store = new InMemoryRecordStore();
  const blocked = [];
  registerWorkSource({
    record: async (e) => { if (e.kind === "blocked") blocked.push(e.reason); return true; },
    loadRecord: (k, rc) => store.loadRecord(k, rc), saveRecord: (k, r, rc) => store.saveRecord(k, r, rc),
  });
  registerPlugin({ id: "fake-sre", roles: ["verifier"], enabled: () => true, fills: (role) => role === "verifier", verifier: { verifyDev: async () => { throw new Error("nothing to verify"); } } });
  const config = { qaRepos: [], stages: [], paperclip: { enabled: false }, backoff: DEFAULT_BACKOFF, qaGate: false };
  await startPlugins(config, { logger: quiet, configText: () => null });
  const impl = { findIssuesAwaitingVerify: async () => [407], getOpenIssues: async () => [{ number: 407 }], findIssuesMergedToBase: read, forgetOpenPrs() {} };
  setCodeHost(new Proxy({}, { get: (_, k) => (k === "then" || typeof k === "symbol" ? undefined : impl[k] ?? (async () => { throw new Error(`unexpected ${String(k)}`); })) }));
  const repo = { name: "r", githubRepo: "o/r", repoPath: "/nonexistent", baseBranch: "develop", productionBranch: "main", featureBranch: "develop",
    lifecycleLabels: { prMerged: "pr merged", prApproved: "pr approved", readyForRelease: "ready for prod release" }, github: { blockedLabel: "blocked" } };
  await tryVerify(rt, repo, config, quiet, 1);
  const held = (await recordOf(rt, repo, 407))?.verifyHeld;
  resetRegistryForTests(); registerWorkSource(null); setCodeHost(null);
  return { held, blocked };
}

test("a merged-PR listing GitHub refused holds nothing; one that answered 'none' still does", async () => {
  // As the code host behaves: empty unless the caller asked to be told of a failure.
  const refused = await verifyPass(async (_c, _n, _l, opts) => { if (opts?.throwOnFailure) throw new Error("GitHub back-off active"); return []; });
  assert.deepEqual(refused, { held: undefined, blocked: [] });
  const none = await verifyPass(async () => []);
  assert.equal(none.held?.reason, "no-merged-pr");
  assert.equal(none.blocked.length, 1);
});
