// trustedActors on the revise admission paths: with a list set, ordinary revision and the dead-zone recovery that would
// advance a failed card to `pr pending actions` start no code-writing session unless the issue's author AND its latest
// `approved` actor are listed; an unreadable author or approver blocks too. Real phase, fake `gh` and `claude` on PATH.
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { loadConfig } from "../dist/config.js";
import { tryRevision } from "../dist/phases/revise.js";
import { tryReview } from "../dist/phases/review.js";
import { tryQaBeforeMerge } from "../dist/phases/qa-before-merge.js";
import { configureIssueCache } from "../dist/github.js";
import { setStateDir as setStatePath } from "../dist/state-dir.js";
import { memoryRecords, prRecordOf, breakRecords } from "./issue-records.mjs";
import { activeWorkSource } from "../dist/plugins/registry.js";
import { registerPlugin, startPlugins, resetRegistryForTests } from "../dist/plugins/registry.js";
import { GitHubPlugin } from "../dist/plugins/github.js";
import { checkoutPathFor } from "../dist/review-checkout.js";
import { rulingState } from "../dist/github/reports.js";
import { qaFailStandsBody } from "../dist/qa-report.js";
import { REVIEW_ROUNDS_ALERT } from "../dist/phases/common.js";
import { createLogger } from "../dist/logger.js";
import { configureBackoff, DEFAULT_BACKOFF } from "../dist/backoff.js";
import { ForemanRuntime } from "../dist/runtime.js";
const withoutAt = (s) => { if (!s) return s; const { at, ...rest } = s; return rest; };
let rt = new ForemanRuntime();

const logger = createLogger({ format: "text", level: "error" });
const REPO = "example/fake";
const PR = 1597;
const ISSUE = 1596;
const SHA = "f15eb0c".padEnd(40, "0");
const NEW_SHA = "b".repeat(40);
const LABELS = { pending: "pr pending actions", review: "pr under review" };
let tmp, F, saved;
let reviewed = 0;

/** What the fake `gh` answers from: the issue's labels, the PR head, the Tech Lead's reviews. */
function world(w) {
  const cur = existsSync(F.world) ? JSON.parse(readFileSync(F.world, "utf8")) : {};
  writeFileSync(F.world, JSON.stringify({ ...cur, ...w }));
}
const labelIssue = (...names) => world({ labels: ["approved", ...names] });
const claudeRuns = () => (existsSync(F.claudeLog) ? readFileSync(F.claudeLog, "utf8").trim().split("\n").length : 0);

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), "foreman-167-"));
  const bin = join(tmp, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "package.json"), '{"type":"commonjs"}');
  F = { world: join(tmp, "world.json"), ghLog: join(tmp, "gh.log"), claudeLog: join(tmp, "claude.log") };
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(F.ghLog)}, args.join(" ") + "\\n");
const w = JSON.parse(fs.readFileSync(${JSON.stringify(F.world)}, "utf8"));
const has = (s) => args.join(" ").includes(s);
const out = (v) => process.stdout.write(typeof v === "string" ? v : JSON.stringify(v));
if (args[0] === "issue" && args[1] === "list") out([{ number: ${ISSUE}, title: "the issue", labels: w.labels.map((name) => ({ name })) }]);
else if (args[0] === "pr" && args[1] === "list") out([{ number: ${PR}, url: "https://github.com/${REPO}/pull/${PR}", title: "Build #${ISSUE}", body: "Closes #${ISSUE}", headRefName: "features", baseRefName: "develop" }]);
else if (args[0] === "pr" && args[1] === "view" && has("number,title,body,commits")) {
  if (w.linkDown) { process.stderr.write("gh: Server Error (HTTP 500)\\n"); process.exit(1); }
  out({ number: ${PR}, title: w.prTitle ?? "Build", body: w.prBody ?? "Closes #${ISSUE}", commits: w.commits ?? [], headRefOid: w.head, headRefName: "features" });
}
else if (args[0] === "pr" && args[1] === "view" && has("headRefOid")) out({ headRefOid: w.head });
else if (args[0] === "issue" && args[1] === "comment") { w.posted = [...(w.posted ?? []), { body: args[args.indexOf("--body") + 1], author: { login: "foreman-bot" } }]; fs.writeFileSync(${JSON.stringify(F.world)}, JSON.stringify(w)); }
else if (args[0] === "api" && args[1] === "user") out("foreman-bot");
else if (args[0] === "pr" && args[1] === "view" && has("--json state")) out({ state: "OPEN" });
else if (args[0] === "pr" && args[1] === "view" && has("reviews")) out({ reviews: w.reviews ?? [], commits: [{ committedDate: "2026-11-01T19:40:00Z" }] });
else if (args[0] === "pr" && args[1] === "view") out("{}");
else if (args[0] === "api" && has("/branches/")) {
  // branchDown: every read fails (a network error). branchOkLeft: that many reads answer, then they fail.
  const left = w.branchOkLeft;
  if (w.branchDown || (left !== undefined && left <= 0)) { process.stderr.write("error connecting to api.github.com\\n"); process.exit(1); }
  if (left !== undefined) { w.branchOkLeft = left - 1; fs.writeFileSync(${JSON.stringify(F.world)}, JSON.stringify(w)); }
  out(w.head);
}
else if (args[0] === "api" && has(".user.login")) { if (w.authorDown) { process.stderr.write("gh: Server Error (HTTP 500)\\n"); process.exit(1); } const n = (args[1].match(/issues\\/(\\d+)/) || [])[1]; out((w.authors && w.authors[n]) ?? w.author ?? "em-bot"); }
else if (args[0] === "api" && args[1] === "graphql") {
  if (w.labeledDown) { process.stderr.write("gh: Server Error (HTTP 500)\\n"); process.exit(1); }
  const q = args[args.indexOf("-f") + 1];
  const n = (args.find((x) => /^n=/.test(x)) || "").slice(2);
  if (!q.includes("timelineItems")) out({ data: { repository: { issue: { comments: { pageInfo: { hasPreviousPage: false, startCursor: null }, nodes: w.posted ?? [] } } } } });
  else out({ data: { repository: { issue: { timelineItems: { pageInfo: { hasPreviousPage: false, startCursor: null },
    nodes: ((w.approversBy && w.approversBy[n]) ?? w.approvers ?? []).map((login) => ({ label: { name: "approved" }, actor: { login } })) } } } } });
}
else if (args[0] === "api" && has('has("pull_request")')) { if (w.kindDown) { process.stderr.write("gh: Server Error (HTTP 500)\\n"); process.exit(1); } const n = Number((args[1].match(/issues\\/(\\d+)/) || [])[1]); out(String((w.prs ?? []).includes(n))); }
else if (args[0] === "api" && has("--jq")) out("");
else out("[]");
`);
  writeFileSync(join(bin, "claude"), `#!/usr/bin/env node
const fs = require("node:fs"); let input = ""; try { input = fs.readFileSync(0, "utf8"); } catch {}
fs.appendFileSync(${JSON.stringify(F.claudeLog)}, JSON.stringify(process.argv.slice(2).join(" ") + " " + input) + "\\n");
process.stdout.write("Read QA's report; the branch already does this.\\nFOREMAN_REVISION no-commit reason=the branch is already correct\\n");
`);
  chmodSync(join(bin, "gh"), 0o755);
  chmodSync(join(bin, "claude"), 0o755);
  saved = { PATH: process.env.PATH, FOREMAN_GITHUB_TOKEN: process.env.FOREMAN_GITHUB_TOKEN, cwd: process.cwd() };
  process.env.PATH = `${bin}:${saved.PATH}`;
  process.env.FOREMAN_GITHUB_TOKEN = "test-fake";
  process.env.TECHLEAD_GITHUB_KEY ||= "test-token-not-real";
  for (const k of Object.keys(process.env)) if (k.startsWith("AI_AGENT_")) delete process.env[k];
  process.chdir(tmp);
  setStatePath(tmp);
  configureIssueCache({ ttlMs: 0 });
  configureBackoff({ ...DEFAULT_BACKOFF, gh: { baseMs: 1, capMs: 1, factor: 1, maxAttempts: 2 } });

  resetRegistryForTests();
  registerPlugin(new GitHubPlugin());
  registerPlugin({ id: "fake-reviewer", roles: ["reviewer"], enabled: () => true,
    reviewer: { reviewPr: async () => { reviewed++; return { fallback: true, reason: "test" }; }, approvePromotion: async () => ({ kind: "retry", reason: "test" }) } });
  registerPlugin({ id: "fake-qa", roles: ["qa"], enabled: () => true, qa: { covers: () => true, check: async () => ({ kind: "errored", detail: "unused" }) } });
  await startPlugins(load(), { logger, configText: () => null });
});

after(() => {
  resetRegistryForTests();
  process.chdir(saved.cwd);
  process.env.PATH = saved.PATH;
  if (saved.FOREMAN_GITHUB_TOKEN === undefined) delete process.env.FOREMAN_GITHUB_TOKEN;
  else process.env.FOREMAN_GITHUB_TOKEN = saved.FOREMAN_GITHUB_TOKEN;
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  reviewed = 0;
  rt = new ForemanRuntime();
  memoryRecords();
  for (const f of [F.world, F.ghLog, F.claudeLog]) rmSync(f, { force: true });
  world({ labels: ["approved"], head: SHA, reviews: [] });
});

function load(top = {}) {
  const p = join(tmp, `cfg-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(p, JSON.stringify({
    reviewerLogin: "tl", techLeadPath: tmp, reviewCheckoutRoot: join(tmp, "rc"), ...top,
    repos: [{ name: `r-${Math.random().toString(36).slice(2)}`, repoPath: tmp, githubRepo: REPO }],
  }));
  return loadConfig(p);
}

const pendingPass = async (config, cycle) => tryRevision(rt, config.repos[0], config, logger, cycle, []);
const loadTrusted = (list) => {
  const config = load();
  config.repos[0].trustedActors = Object.freeze(list);
  return config;
};

test("no list: revision runs for any approver and author, as today", async () => {
  const config = load();
  labelIssue(LABELS.pending);
  world({ approvers: ["stranger"], author: "outsider" });
  assert.ok(await pendingPass(config, 1));
  assert.equal(claudeRuns(), 1);
});

test("a listed author and latest approver: revision runs", async () => {
  const config = loadTrusted(["Lead-One", "em-bot"]);
  labelIssue(LABELS.pending);
  world({ approvers: ["outsider", "lead-one"], author: "EM-Bot" });
  assert.ok(await pendingPass(config, 1));
  assert.equal(claudeRuns(), 1);
});

for (const [name, w] of [
  ["an unlisted latest approver", { approvers: ["lead-one", "outsider"], author: "em-bot" }],
  ["an unlisted author approved by a listed account", { approvers: ["lead-one"], author: "outsider" }],
  ["an unreadable approver", { approvers: ["lead-one"], author: "em-bot", labeledDown: true }],
  ["no approval event at all", { approvers: [], author: "em-bot" }],
  ["an unreadable author", { approvers: ["lead-one"], authorDown: true }],
]) {
  test(`ordinary revision: ${name} starts no session and advances nothing`, async () => {
    const config = loadTrusted(["lead-one", "em-bot"]);
    labelIssue(LABELS.pending);
    world(w);
    for (const cycle of [1, 2]) assert.equal(await pendingPass(config, cycle), null);
    assert.equal(claudeRuns(), 0, "no revise session, so no revisePRFeedback call");
    assert.ok(String(JSON.parse(readFileSync(F.world, "utf8")).labels).includes(LABELS.pending));
    assert.ok(!readFileSync(F.ghLog, "utf8").includes("issue edit"), "no label was written");
  });
}

test("recovered revision: dead-zone recovery does not advance an untrusted failed card to pr pending actions", async () => {
  const { GitHubIssueConnector } = await import("../dist/github-work-source.js");
  const config = loadTrusted(["lead-one", "em-bot"]);
  const repo = config.repos[0];
  labelIssue(LABELS.review);
  world({ approvers: ["outsider"], author: "em-bot" });
  assert.equal(await new GitHubIssueConnector().deadZoneResolve(repo, ISSUE, "fail", logger), false);
  assert.ok(!readFileSync(F.ghLog, "utf8").includes("issue edit"), "no label write");
  assert.equal(claudeRuns(), 0);
  // a trusted approver recovers as before
  world({ approvers: ["lead-one"] });
  assert.equal(await new GitHubIssueConnector().deadZoneResolve(repo, ISSUE, "fail", logger), true);
  assert.ok(readFileSync(F.ghLog, "utf8").includes("issue edit"));
});

const linkedIssue = (n, o = {}) => ({ prBody: `Closes #${n}`, ...o });

test("linked: a PR whose own linked issue is trusted revises, including after a trusted re-approval", async () => {
  const config = loadTrusted(["lead-one", "em-bot"]);
  labelIssue(LABELS.pending);
  world({ ...linkedIssue(ISSUE), authors: { [ISSUE]: "em-bot" }, approversBy: { [ISSUE]: ["outsider", "lead-one"] } });
  assert.ok(await pendingPass(config, 1));
  assert.equal(claudeRuns(), 1);
});

test("unrelated: a trusted pending issue never authorizes a PR that links another, untrusted issue", async () => {
  const config = loadTrusted(["lead-one", "em-bot"]);
  labelIssue(LABELS.pending); // the queue's pending issue (#ISSUE) is trusted
  world({ ...linkedIssue(1700), authors: { [ISSUE]: "em-bot", 1700: "outsider" }, approversBy: { [ISSUE]: ["lead-one"], 1700: ["lead-one"] } });
  for (const cycle of [1, 2]) assert.equal(await pendingPass(config, cycle), null);
  assert.equal(claudeRuns(), 0, "no revise session");
  // one explanation, on the linked issue, idempotent across cycles
  const posted = JSON.parse(readFileSync(F.world, "utf8")).posted ?? [];
  assert.equal(posted.length, 1, "exactly one trust comment across two cycles");
  assert.match(posted[0].body, /filed by @outsider/);
  assert.match(readFileSync(F.ghLog, "utf8"), /issue comment 1700 /);
});

test("unrelated: an untrusted latest approver on the linked issue is explained once and starts no session", async () => {
  const config = loadTrusted(["lead-one", "em-bot"]);
  labelIssue(LABELS.pending);
  world({ ...linkedIssue(1700), authors: { [ISSUE]: "em-bot", 1700: "em-bot" }, approversBy: { [ISSUE]: ["lead-one"], 1700: ["lead-one", "outsider"] } });
  for (const cycle of [1, 2]) assert.equal(await pendingPass(config, cycle), null);
  assert.equal(claudeRuns(), 0);
  const posted = JSON.parse(readFileSync(F.world, "utf8")).posted ?? [];
  assert.equal(posted.length, 1);
  assert.match(posted[0].body, /approved by @outsider/);
});

for (const [name, w] of [
  ["a PR that links no issue", { prBody: "No issue here" }],
  ["an unreadable PR-to-issue link", { linkDown: true }],
]) {
  test(`unestablished: ${name} starts no session and says nothing`, async () => {
    const config = loadTrusted(["lead-one", "em-bot"]);
    labelIssue(LABELS.pending);
    world({ authors: { [ISSUE]: "em-bot" }, approversBy: { [ISSUE]: ["lead-one"] }, ...w });
    assert.equal(await pendingPass(config, 1), null);
    assert.equal(claudeRuns(), 0);
    assert.equal((JSON.parse(readFileSync(F.world, "utf8")).posted ?? []).length, 0);
  });
}

test("recovery: an untrusted failed card gets the one explanation comment and no label move", async () => {
  const { GitHubIssueConnector } = await import("../dist/github-work-source.js");
  const config = loadTrusted(["lead-one", "em-bot"]);
  labelIssue(LABELS.review);
  world({ approvers: ["outsider"], author: "em-bot" });
  for (let i = 0; i < 2; i++) assert.equal(await new GitHubIssueConnector().deadZoneResolve(config.repos[0], ISSUE, "fail", logger), false);
  assert.equal((JSON.parse(readFileSync(F.world, "utf8")).posted ?? []).length, 1);
  assert.ok(!readFileSync(F.ghLog, "utf8").includes("issue edit"));
});

// ---- one issue set: the PR's own linked issues, everywhere (Tech Lead round 3: R1/R2/R3/R7/R8) ----
const OTHER = 1700; // the issue PR #1597 links
const OTHER_PR = 1599; // another pull request a reference may name
const claudeText = () => (existsSync(F.claudeLog) ? readFileSync(F.claudeLog, "utf8") : "");
const issueEdits = () => readFileSync(F.ghLog, "utf8").split("\n").filter((l) => /^issue edit /.test(l));

for (const [name, w] of [
  ["R1/R2/R7/R8: pending issue has an unlisted approver", { authors: { [ISSUE]: "em-bot", [OTHER]: "em-bot" }, approversBy: { [ISSUE]: ["outsider"], [OTHER]: ["lead-one"] } }],
  ["R3: pending issue has a trusted author and an outsider approver", { authors: { [ISSUE]: "lead-one", [OTHER]: "em-bot" }, approversBy: { [ISSUE]: ["lead-one", "outsider"], [OTHER]: ["lead-one"] } }],
  ["pending issue has an unlisted author", { authors: { [ISSUE]: "outsider", [OTHER]: "em-bot" }, approversBy: { [ISSUE]: ["lead-one"], [OTHER]: ["lead-one"] } }],
]) {
  test(`one issue set: ${name}; the pending issue is in no session, context, preflight, advance or return`, async () => {
    const config = loadTrusted(["lead-one", "em-bot"]);
    labelIssue(LABELS.pending); // the queue's pick is #ISSUE
    world({ ...linkedIssue(OTHER), ...w });
    const got = await pendingPass(config, 1);
    assert.ok(got, "the trusted linked issue is revised");
    assert.deepEqual(got.issueNumbers, [OTHER], "the returned set is the PR's linked set");
    assert.equal(claudeRuns(), 1);
    assert.match(claudeText(), new RegExp(`Linked issues: #${OTHER}\\b`), "revision context names the linked issue");
    assert.ok(!new RegExp(`#${ISSUE}\\b`).test(claudeText()), "the pending issue is in no revision context");
    assert.ok(!readFileSync(F.ghLog, "utf8").split("\n").some((l) => new RegExp(`(issue|api) .*\\b${ISSUE}\\b`).test(l) && /issue (edit|comment)/.test(l)), "nothing is written to the pending issue");
    assert.ok(issueEdits().every((l) => !new RegExp(`\\b${ISSUE}\\b`).test(l)), "the pending issue is advanced by no label edit");
    assert.equal((JSON.parse(readFileSync(F.world, "utf8")).posted ?? []).length, 0);
  });
}

test("one issue set: R5 and R6 still refuse (untrusted linked issue; trusted pending issue does not rescue it)", async () => {
  const config = loadTrusted(["lead-one", "em-bot"]);
  labelIssue(LABELS.pending);
  world({ ...linkedIssue(OTHER), authors: { [ISSUE]: "em-bot", [OTHER]: "em-bot" }, approversBy: { [ISSUE]: ["lead-one"], [OTHER]: ["outsider"] } });
  assert.equal(await pendingPass(config, 1), null);
  assert.equal(claudeRuns(), 0);
});

test("one issue set: a trusted linked issue stays revisable across repeated revision commits", async () => {
  const config = loadTrusted(["lead-one", "em-bot"]);
  labelIssue(LABELS.pending);
  world({ ...linkedIssue(OTHER), authors: { [OTHER]: "em-bot" }, approversBy: { [OTHER]: ["lead-one"] } });
  for (const head of [SHA, "c".repeat(40), "d".repeat(40)]) {
    world({ head });
    const got = await pendingPass(config, 1);
    assert.deepEqual(got?.issueNumbers, [OTHER]);
  }
  assert.equal(claudeRuns(), 3);
});

test("one issue set: no trustedActors keeps today's pending-issue set", async () => {
  const config = load();
  labelIssue(LABELS.pending);
  world({ ...linkedIssue(OTHER) });
  assert.deepEqual((await pendingPass(config, 1))?.issueNumbers, [ISSUE]);
});

// ---- reference parsing: every way a PR names an issue, and the PR's own number is never one ----
const keywords = ["close", "Closes", "FIX", "fixes", "Resolve", "resolves", "related to", "Related To", "ref", "REFS", "see"];
const spellings = (kw, n) => [`${kw}#${n}`, `${kw} #${n}`, `${kw}:#${n}`, `${kw}: #${n}`, `${kw} :#${n}`, `${kw} : #${n}`, `${kw}   #${n}`, `${kw}\t:\t #${n}`];
// where a reference can sit: PR title, PR body, a commit headline, a commit body
const places = {
  title: (text) => ({ prTitle: text, prBody: "none" }),
  body: (text) => ({ prBody: text }),
  "commit headline": (text) => ({ prBody: "none", commits: [{ oid: "a".repeat(40), messageHeadline: text, messageBody: "" }] }),
  "commit body": (text) => ({ prBody: "none", commits: [{ oid: "a".repeat(40), messageHeadline: "work", messageBody: text }] }),
};
const forms = [];
for (const [place, put] of Object.entries(places)) {
  for (const kw of keywords) for (const sp of spellings(kw, "N")) forms.push([`${place}: ${sp}`, put, (n) => sp.replace("N", n)]);
}
forms.push(["title: (#N)", places.title, (n) => `Build the thing (#${n})`], ["commit headline: (#N)", places["commit headline"], (n) => `Build the thing (#${n})`]);

for (const [label, put, text] of forms) {
  test(`reference ${label}: the PR's own number is no authorization target, a genuine untrusted issue refuses`, async () => {
    const config = loadTrusted(["lead-one", "em-bot"]);
    labelIssue(LABELS.pending);
    const trusted = { authors: { [ISSUE]: "em-bot", [OTHER]: "em-bot" }, approversBy: { [ISSUE]: ["lead-one"], [OTHER]: ["lead-one"] } };
    // 1. the PR names only itself: nothing established, so silent refusal and its number is never read as an issue
    world({ ...trusted, ...put(text(PR)) });
    assert.equal(await pendingPass(config, 1), null);
    assert.equal(claudeRuns(), 0);
    assert.ok(!new RegExp(`issues/${PR}\\b`).test(readFileSync(F.ghLog, "utf8")), "the PR's own number was never read as an issue");
    assert.equal((JSON.parse(readFileSync(F.world, "utf8")).posted ?? []).length, 0);
    // 2. it names a trusted issue and itself: revises, on the issue alone
    world({ ...put(`${text(OTHER)}\n${text(PR)}`) });
    assert.deepEqual((await pendingPass(config, 2))?.issueNumbers, [OTHER]);
    // 3. it names an untrusted issue: refuses, explained once
    rmSync(F.claudeLog, { force: true });
    world({ authors: { ...trusted.authors, 1800: "outsider" }, approversBy: { ...trusted.approversBy, 1800: ["lead-one"] }, ...put(text(1800)), posted: [] });
    for (const cycle of [3, 4]) assert.equal(await pendingPass(config, cycle), null);
    assert.equal(claudeRuns(), 0);
    assert.equal((JSON.parse(readFileSync(F.world, "utf8")).posted ?? []).length, 1);
    // 4. it names a trusted issue and ANOTHER PR: revises, on the issue alone (the other PR is never authorized)
    rmSync(F.claudeLog, { force: true });
    // a new head: the fake session adds no commit, and a second no-commit round on the same head is the stall guard, not admission
    world({ ...trusted, head: "c".repeat(40), prs: [OTHER_PR], posted: [], ...put(`${text(OTHER)}\n${text(OTHER_PR)}`) });
    assert.deepEqual((await pendingPass(config, 5))?.issueNumbers, [OTHER]);
    assert.equal(claudeRuns(), 1);
    // 5. it names only another PR: nothing to authorize, silent refusal
    rmSync(F.claudeLog, { force: true });
    world({ ...put(text(OTHER_PR)) });
    assert.equal(await pendingPass(config, 6), null);
    assert.equal(claudeRuns(), 0);
    assert.equal((JSON.parse(readFileSync(F.world, "utf8")).posted ?? []).length, 0);
  });
}

test("another PR named: an untrusted actual issue beside it still refuses, and an unreadable kind refuses", async () => {
  const config = loadTrusted(["lead-one", "em-bot"]);
  labelIssue(LABELS.pending);
  world({ prs: [OTHER_PR], authors: { [OTHER]: "outsider" }, approversBy: { [OTHER]: ["lead-one"] }, prBody: `Closes #${OTHER}\nSee #${OTHER_PR}` });
  assert.equal(await pendingPass(config, 1), null);
  world({ authors: { [OTHER]: "em-bot" }, kindDown: true });
  assert.equal(await pendingPass(config, 2), null);
  assert.equal(claudeRuns(), 0);
  world({ kindDown: false });
  assert.deepEqual((await pendingPass(config, 3))?.issueNumbers, [OTHER]);
});
