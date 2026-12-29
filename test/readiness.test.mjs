// An approved issue waits for the prerequisites its own Pre-Flight declares
// (slashbin-ai-foreman#91; origin orders_service#185, 2026-10-16): a structured
// `readiness` block, read before a session is spent. Parser and evaluator are
// pure and take a stubbed gh; the eligibility and comment tests drive the built
// connector with a fake `gh` on PATH. Nothing reaches GitHub.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parseReadiness, unmetReadiness, readinessCheck } from "../dist/github/readiness.js";
import { loadConfig } from "../dist/config.js";
import { configureIssueCache } from "../dist/github.js";
import { createLogger } from "../dist/logger.js";

const logger = createLogger({ format: "text", level: "error" });
const block = (...lines) => ["## Pre-Flight", "```readiness", ...lines, "```", "", "## Acceptance", "- **Script:** `scripts/x/x-acceptance.mjs`"].join("\n");

// ---- parser ----

test("each valid predicate form parses", () => {
  const r = parseReadiness(block(
    "file_at_ref: o/marketing rick-bot/context/playbooks/voicemail.md main",
    "issue_closed: o/svc#12",
    "pr_merged: o/svc#34 base=main",
  ));
  assert.deepEqual(r.invalid, []);
  assert.deepEqual(r.predicates, [
    { kind: "file_at_ref", repo: "o/marketing", path: "rick-bot/context/playbooks/voicemail.md", ref: "main" },
    { kind: "issue_closed", repo: "o/svc", number: 12 },
    { kind: "pr_merged", repo: "o/svc", number: 34, base: "main" },
  ]);
});

test("each invalid form is named, and holds", () => {
  for (const line of [
    "pr_merged: o/svc#34",                    // no base=
    "pr_merged: o/svc#34 base=",              // empty base
    "file_at_ref: o/marketing path.md",       // no ref
    "file_at_ref: marketing path.md main",    // no owner
    "issue_closed: #12",                      // no repo
    "issue_closed: o/svc#x",
    "branch_exists: o/svc main",              // unknown predicate
    "just some prose",
  ]) {
    const r = parseReadiness(block("issue_closed: o/svc#1", line));
    assert.deepEqual(r.invalid, [`invalid readiness line: ${line}`], line);
    assert.equal(r.predicates.length, 1, "the valid line still parses");
  }
});

test("no block, and informational Pre-Flight text, declare nothing", () => {
  assert.deepEqual(parseReadiness(""), { predicates: [], invalid: [] });
  assert.deepEqual(parseReadiness("## Problem\nx"), { predicates: [], invalid: [] });
  const prose = "## Pre-Flight\n- None external.\n- Needs `voicemail.md` on marketing main (file_at_ref: o/m a.md main)\n\n## Acceptance\n- x";
  assert.deepEqual(parseReadiness(prose), { predicates: [], invalid: [] });
});

test("a readiness block outside Pre-Flight, or with another info string, is not read", () => {
  assert.deepEqual(parseReadiness("## Solution\n```readiness\nbogus\n```"), { predicates: [], invalid: [] });
  assert.deepEqual(parseReadiness("## Pre-Flight\n```text\nbogus\n```"), { predicates: [], invalid: [] });
});

test("two blocks are invalid", () => {
  const body = "## Pre-Flight\n```readiness\nissue_closed: o/a#1\n```\n```readiness\nissue_closed: o/a#2\n```";
  const r = parseReadiness(body);
  assert.equal(r.invalid.length, 1);
  assert.match(r.invalid[0], /2 readiness blocks/);
  assert.deepEqual(r.predicates, []);
});

// ---- evaluator ----

const err = (stderr) => Object.assign(new Error("Command failed"), { stderr });
const P = (line) => parseReadiness(block(line));

test("file_at_ref: 200 is met, 404 is unmet, any other error is unreadable and holds", async () => {
  const line = "file_at_ref: o/m a/b.md main";
  assert.deepEqual(await unmetReadiness(P(line), () => "abc123"), []);
  const missing = await unmetReadiness(P(line), () => { throw err("gh: Not Found (HTTP 404)"); });
  assert.deepEqual(missing, [line]);
  const down = await unmetReadiness(P(line), () => { throw err("gh: Server Error (HTTP 500)"); });
  assert.equal(down.length, 1);
  assert.match(down[0], /unreadable/);
  assert.ok(down[0].startsWith(line));
});

test("file_at_ref reads the path at the ref", async () => {
  const calls = [];
  await unmetReadiness(P("file_at_ref: o/m dir/a+b.md release/1"), (a) => { calls.push(a[1]); return "x"; });
  assert.deepEqual(calls, ["repos/o/m/contents/dir/a%2Bb.md?ref=release%2F1"]);
});

test("pr_merged needs merged AND the named base", async () => {
  const line = "pr_merged: o/s#5 base=main";
  const pr = (merged, base) => () => JSON.stringify({ merged, base });
  assert.deepEqual(await unmetReadiness(P(line), pr(true, "main")), []);
  assert.deepEqual(await unmetReadiness(P(line), pr(true, "develop")), [line], "merged to develop is not merged to main");
  assert.deepEqual(await unmetReadiness(P(line), pr(false, "main")), [line]);
});

test("issue_closed needs a closed issue; a closed issue does not satisfy a file_at_ref", async () => {
  const closed = () => "closed";
  assert.deepEqual(await unmetReadiness(P("issue_closed: o/s#5"), closed), []);
  assert.deepEqual(await unmetReadiness(P("issue_closed: o/s#5"), () => "open"), ["issue_closed: o/s#5"]);
  const line = "file_at_ref: o/m a.md main";
  const asIssue = (a) => { if (a[1].includes("/contents/")) throw err("gh: Not Found (HTTP 404)"); return "closed"; };
  assert.deepEqual(await unmetReadiness(P(line), asIssue), [line]);
});

test("every unmet predicate and every invalid line is named", async () => {
  const r = parseReadiness(block("issue_closed: o/s#1", "issue_closed: o/s#2", "oops"));
  assert.deepEqual(await unmetReadiness(r, () => "open"), ["invalid readiness line: oops", "issue_closed: o/s#1", "issue_closed: o/s#2"]);
});

// ---- eligibility and the hold comment, through the built connector ----

let tmp, state, saved;
const stateFile = () => join(tmp, "state.json");
const setState = (patch) => { state = { ...(existsSync(stateFile()) ? fileState() : {}), ...patch }; writeFileSync(stateFile(), JSON.stringify(state)); };
const fileState = () => JSON.parse(readFileSync(stateFile(), "utf8"));
const posted = () => fileState().comments.filter((c) => c.posted);

before(() => {
  tmp = mkdtempSync(join(tmpdir(), "foreman-readiness-test-"));
  const bin = join(tmp, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "package.json"), '{"type":"commonjs"}');
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env node
const fs = require("node:fs");
const S = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile())}, "utf8"));
const a = process.argv.slice(2);
const out = (x) => process.stdout.write(typeof x === "string" ? x : JSON.stringify(x));
const fail = (m) => { process.stderr.write(m); process.exit(1); };
if (a[0] === "issue" && a[1] === "list") out(S.board);
else if (a[0] === "issue" && a[1] === "comment") {
  S.comments.push({ body: a[a.indexOf("--body") + 1], author: { login: "foreman-bot" }, posted: true });
  fs.writeFileSync(${JSON.stringify(stateFile())}, JSON.stringify(S));
}
else if (a[0] === "api" && a[1] === "user") out("foreman-bot");
else if (a[0] === "api" && a[1] === "graphql") {
  const q = a[a.indexOf("-f") + 1];
  const field = q.includes("timelineItems") ? "timelineItems" : "comments";
  const all = field === "comments" ? S.comments : S.labeled;
  const ci = a.findIndex((x) => /^c=/.test(x));
  const end = ci < 0 ? all.length : Number(a[ci].slice(2));
  const start = Math.max(0, end - 100);
  S.calls = (S.calls || 0) + 1;
  fs.writeFileSync(${JSON.stringify(stateFile())}, JSON.stringify(S));
  out({ data: { repository: { issue: { [field]: {
    pageInfo: { hasPreviousPage: start > 0, startCursor: String(start) },
    nodes: all.slice(start, end) } } } } });
}
else if (a[0] === "api" && /\\/dependencies\\/blocked_by$/.test(a[1])) { if (S.blockersError) fail("gh: Forbidden (HTTP 403)"); out(S.blockers || []); }
else if (a[0] === "pr" && a[1] === "list") { if (S.prsError) fail("gh: Forbidden (HTTP 403)"); out(S.prs || []); }
else if (a[0] === "api" && /^repos\\/example\\/repo\\/issues\\/\\d+$/.test(a[1])) {
  if ((a[a.indexOf("--jq") + 1] || "").includes(".user.login")) { if (S.authorError) fail("gh: Server Error (HTTP 500)"); out(S.author === undefined ? "em-bot" : S.author); }
  else out(S.body);
}
else if (a[0] === "api" && a[1].startsWith("repos/o/m/contents/")) {
  if (S.fileError) fail("gh: Server Error (HTTP 500)");
  if (S.fileOnMain) out("sha"); else fail("gh: Not Found (HTTP 404)");
}
else out("[]");
`);
  chmodSync(join(bin, "gh"), 0o755);
  saved = { PATH: process.env.PATH, token: process.env.FOREMAN_GITHUB_TOKEN };
  process.env.PATH = `${bin}:${saved.PATH}`;
  process.env.FOREMAN_GITHUB_TOKEN = "test-fake";
  for (const k of Object.keys(process.env)) if (k.startsWith("AI_AGENT_")) delete process.env[k];
  configureIssueCache({ ttlMs: 0 });
  state = {};
});

after(() => {
  process.env.PATH = saved.PATH;
  if (saved.token === undefined) delete process.env.FOREMAN_GITHUB_TOKEN;
  else process.env.FOREMAN_GITHUB_TOKEN = saved.token;
  rmSync(tmp, { recursive: true, force: true });
});

let trustedActors;
function config() {
  const p = join(tmp, "cfg.json");
  writeFileSync(p, JSON.stringify({ stages: [{ type: "implement" }], repos: [{ name: "ws", repoPath: tmp, githubRepo: "example/repo", ...(trustedActors ? { trustedActors } : {}) }] }));
  return loadConfig(p);
}

/** A fresh module instance: what a daemon restart gives (the in-memory hold maps start empty). */
async function connector(restart = "") {
  const { GitHubIssueConnector } = await import(`../dist/github-work-source.js?restart=${restart}`);
  return new GitHubIssueConnector();
}

const eligible = async (c) => {
  const cfg = config();
  return (await c.selectEligible(cfg.repos[0], logger)).map((w) => w.issueNumber);
};

const HELD_BODY = block("file_at_ref: o/m rick-bot/voicemail.md main");

function reset(labels = ["approved"], body = HELD_BODY) {
  state = {};
  setState({
    board: [{ number: 7, title: "seven", labels: labels.map((name) => ({ name })) }],
    body, comments: [], fileOnMain: false,
    labeled: [{ label: { name: "approved" }, actor: { login: "alice" } }],
  });
}

test("a held issue is excluded, and eligible on the cycle after its predicates turn true", async () => {
  reset();
  const c = await connector("a");
  assert.deepEqual(await eligible(c), []);
  assert.deepEqual(await eligible(c), []);
  setState({ fileOnMain: true });
  assert.deepEqual(await eligible(c), [7]);
});

test("an unreadable predicate holds", async () => {
  reset();
  setState({ fileError: true });
  assert.deepEqual(await eligible(await connector("b")), []);
});

test("an invalid line holds the issue and the comment names it", async () => {
  reset(["approved"], block("pr_merged: o/s#3"));
  assert.deepEqual(await eligible(await connector("c")), []);
  assert.match(posted()[0].body, /invalid readiness line: pr_merged: o\/s#3/);
});

test("no block, or informational Pre-Flight text, leaves the issue eligible, with no comment", async () => {
  reset(["approved"], "## Pre-Flight\n- None external.\n\n## Acceptance\n- **Script:** `scripts/x/x-acceptance.mjs`\n");
  assert.deepEqual(await eligible(await connector("d")), [7]);
  assert.equal(posted().length, 0);
});

test("a blocked issue with satisfied predicates stays excluded; so does a lifecycle one", async () => {
  reset(["approved", "blocked"]);
  setState({ fileOnMain: true });
  assert.deepEqual(await eligible(await connector("e")), []);
  reset(["approved", "pr under review"]);
  setState({ fileOnMain: true });
  assert.deepEqual(await eligible(await connector("f")), []);
});

test("the exclusions run before any readiness read: no comment on a blocked issue", async () => {
  reset(["approved", "blocked"]);
  await eligible(await connector("g"));
  assert.equal(posted().length, 0);
});

test("one hold comment for a reason: none on the second cycle, none after a restart", async () => {
  reset();
  const c = await connector("h");
  await eligible(c);
  assert.equal(posted().length, 1);
  const body = posted()[0].body;
  assert.match(body, /<!-- foreman:readiness-hold \S+ -->/, "hidden marker");
  assert.match(body, /file_at_ref: o\/m rick-bot\/voicemail\.md main/, "names the unmet predicate");
  assert.match(body, /@alice/, "names the approver from the labeled event");
  assert.match(body, /starts automatically/);
  await eligible(c);
  assert.equal(posted().length, 1, "second cycle");
  await eligible(await connector("h-restarted"));
  assert.equal(posted().length, 1, "after a simulated restart: dedupe is on the issue, not memory");
});

test("a changed reason gets a new comment", async () => {
  reset();
  await eligible(await connector("i"));
  setState({ body: block("file_at_ref: o/m rick-bot/voicemail.md main", "issue_closed: o/s#1") });
  await eligible(await connector("i-restarted"));
  assert.equal(posted().length, 2);
});

test("the approved label is never touched", async () => {
  reset();
  await eligible(await connector("j"));
  assert.deepEqual(fileState().board[0].labels, [{ name: "approved" }]);
});

test("R1: 30+ human comments after the hold marker, then a restart: no repeat", async () => {
  reset();
  await eligible(await connector("k"));
  assert.equal(posted().length, 1);
  const humans = Array.from({ length: 130 }, (_, i) => ({ body: `chat ${i}`, author: { login: "alice" } }));
  setState({ comments: [...fileState().comments, ...humans] });
  await eligible(await connector("k-restarted"));
  assert.equal(posted().length, 1, "marker found across pages");
});

test("R2/R4: 50+ label events after the approval: the announcement names the approver", async () => {
  reset();
  const noise = Array.from({ length: 230 }, (_, i) => ({ label: { name: `l${i}` }, actor: { login: "someone" } }));
  setState({ labeled: [{ label: { name: "approved" }, actor: { login: "alice" } }, ...noise] });
  await eligible(await connector("l"));
  assert.equal(posted().length, 1);
  assert.match(posted()[0].body, /@alice/);
  assert.doesNotMatch(posted()[0].body, /@unknown/);
});

test("a failed history read posts nothing", async () => {
  reset();
  setState({ comments: [{ body: "x", author: { login: "alice" } }], labeled: null });
  await eligible(await connector("m"));
  assert.equal(posted().length, 0);
});

// Tech Lead review of PR 445, R1/R2: a hold that is only failed reads must not pass for a judged precondition, so the
// stage stall stays visible while GitHub keeps failing.
test("readinessCheck: a hold made only of failed reads is unreadable; a judged unmet predicate is not", async () => {
  const down = () => { throw err("gh: Server Error (HTTP 500)"); };
  const onlyFailed = await readinessCheck(P("issue_closed: o/s#5"), down);
  assert.equal(onlyFailed.unmet.length, 1);
  assert.equal(onlyFailed.unreadable, true, "sole issue_closed read failing is a failed read");
  const prDown = await readinessCheck(P("pr_merged: o/s#7 base=main"), down);
  assert.equal(prDown.unreadable, true, "sole pr_merged read failing is a failed read");
  assert.deepEqual(await readinessCheck(P("issue_closed: o/s#5"), () => "open"), { unmet: ["issue_closed: o/s#5"], unreadable: false });
  assert.deepEqual(await readinessCheck(P("issue_closed: o/s#5"), () => "closed"), { unmet: [], unreadable: false });
  const mixed = parseReadiness(block("issue_closed: o/s#5", "issue_closed: o/s#6"));
  const r = await readinessCheck(mixed, (a) => { if (a[1].endsWith("/5")) throw err("gh: Server Error (HTTP 500)"); return "open"; });
  assert.equal(r.unmet.length, 2);
  assert.equal(r.unreadable, false, "one judged unmet predicate makes it a real hold");
});

// ---- the per-repo trustedActors list: whose `approved` label counts ----

const authoredBy = (author) => setState({ author });
const OK_BODY = "## Pre-Flight\n- None external.\n\n## Acceptance\n- **Script:** `scripts/x/x-acceptance.mjs`\n";
const labelBy = (...logins) => logins.map((login) => ({ label: { name: "approved" }, actor: { login } }));
const withTrusted = (list) => { trustedActors = list; };

test("trustedActors unset or empty: any actor's approved label builds, as before", async () => {
  reset(["approved"], OK_BODY);
  setState({ labeled: labelBy("stranger") });
  withTrusted(undefined);
  assert.deepEqual(await eligible(await connector("ap1")), [7]);
  withTrusted([]);
  assert.deepEqual(await eligible(await connector("ap2")), [7]);
  assert.equal(posted().length, 0);
  withTrusted(undefined);
});

test("trustedActors set: an allowed actor builds, case-insensitively, with no comment", async () => {
  reset(["approved"], OK_BODY);
  setState({ labeled: labelBy("Lead-One") });
  withTrusted(["lead-one", "em-bot"]);
  assert.deepEqual(await eligible(await connector("ap3")), [7]);
  assert.equal(posted().length, 0);
  withTrusted(undefined);
});

test("trustedActors set: a disallowed actor does not build; one comment across two cycles and a restart; no blocked label", async () => {
  reset(["approved"], OK_BODY);
  setState({ labeled: labelBy("outsider"), author: "em-bot" });
  withTrusted(["trusted-one", "em-bot"]);
  const c = await connector("ap4");
  assert.deepEqual(await eligible(c), []);
  assert.deepEqual(await eligible(c), []);
  assert.equal(posted().length, 1);
  const body = posted()[0].body;
  assert.match(body, /<!-- foreman:readiness-hold trust:\S+ -->/);
  assert.match(body, /approved by @outsider/);
  assert.match(body, /only @trusted-one, @em-bot can approve/);
  assert.match(body, /Slashbin EM will review the request and re-approve/);
  assert.deepEqual(await eligible(await connector("ap4-restarted")), []);
  assert.equal(posted().length, 1, "dedupe is on the issue, not memory");
  assert.deepEqual(fileState().board[0].labels, [{ name: "approved" }], "no blocked label");
  withTrusted(undefined);
});

test("trustedActors set: the latest approved label wins (disallowed, then allowed, builds; and the reverse holds)", async () => {
  reset(["approved"], OK_BODY);
  setState({ labeled: labelBy("outsider") });
  withTrusted(["trusted-one", "em-bot"]);
  const c = await connector("ap5");
  assert.deepEqual(await eligible(c), []);
  setState({ labeled: labelBy("outsider", "trusted-one") });
  assert.deepEqual(await eligible(c), [7], "an allowed re-apply releases it next cycle");
  setState({ labeled: labelBy("trusted-one", "outsider") });
  assert.deepEqual(await eligible(c), []);
  withTrusted(undefined);
});

test("trustedActors set: the Foreman's own login (dependency batches) always builds", async () => {
  reset(["approved"], OK_BODY);
  setState({ labeled: labelBy("Foreman-Bot") });
  withTrusted(["trusted-one", "em-bot"]);
  assert.deepEqual(await eligible(await connector("ap8")), [7]);
  assert.equal(posted().length, 0);
  withTrusted(undefined);
});

test("a top-level trustedActors is the default; a repo's own list overrides it", () => {
  const p = join(tmp, "cfg2.json");
  const write = (repo) => { writeFileSync(p, JSON.stringify({ stages: [{ type: "implement" }], trustedActors: ["a"], repos: [{ name: "ws", repoPath: tmp, githubRepo: "example/repo", ...repo }, { name: "w2", repoPath: tmp, githubRepo: "example/two", ...repo, ...(repo.trustedActors ? {} : {}) }] })); return loadConfig(p).repos; };
  assert.deepEqual([...write({})[0].trustedActors], ["a"]);
  assert.deepEqual([...write({ trustedActors: ["b"] })[0].trustedActors], ["b"]);
  assert.equal(write({ trustedActors: [] })[0].trustedActors, undefined, "an empty repo list opts the repo out");
});

test("trustedActors set: an unreadable actor builds nothing and says nothing", async () => {
  reset(["approved"], OK_BODY);
  setState({ labeled: null });
  withTrusted(["trusted-one", "em-bot"]);
  assert.deepEqual(await eligible(await connector("ap6")), []);
  assert.equal(posted().length, 0);
  setState({ labeled: [] });
  assert.deepEqual(await eligible(await connector("ap7")), [], "no label event at all: unknown actor");
  assert.equal(posted().length, 0);
  withTrusted(undefined);
});

test("trustedActors set: an unlisted author approved by a trusted account does not build; one comment says the EM will file it anew", async () => {
  reset(["approved"], OK_BODY);
  setState({ labeled: labelBy("trusted-one") });
  authoredBy("outsider");
  withTrusted(["trusted-one", "em-bot"]);
  assert.deepEqual(await eligible(await connector("au1")), []);
  assert.deepEqual(await eligible(await connector("au1")), [], "second cycle");
  assert.deepEqual(await eligible(await connector("au2")), [], "after a restart");
  assert.equal(posted().length, 1, "exactly one comment");
  assert.match(posted()[0].body, /filed by @outsider/);
  assert.match(posted()[0].body, /file it to Slashbin's standard as a new issue/);
  assert.doesNotMatch(posted()[0].body, /re-approve/);
  assert.deepEqual(fileState().board[0].labels, [{ name: "approved" }], "no blocked label");
  authoredBy("TRUSTED-ONE");
  assert.deepEqual(await eligible(await connector("au3")), [7], "a listed author with a listed approver builds");
  withTrusted(undefined);
});

test("trustedActors set: an unreadable author builds nothing and says nothing", async () => {
  reset(["approved"], OK_BODY);
  setState({ labeled: labelBy("trusted-one"), authorError: true });
  withTrusted(["trusted-one"]);
  assert.deepEqual(await eligible(await connector("au4")), []);
  assert.deepEqual(await eligible(await connector("au4")), []);
  assert.equal(posted().length, 0);
  setState({ authorError: false });
  authoredBy("trusted-one");
  assert.deepEqual(await eligible(await connector("au5")), [7], "retried next cycle");
  withTrusted(undefined);
});

// ---- the picker's judgement travels on the card, so a board can say why nothing is being built ----

const fresh = (body) => { rmSync(stateFile(), { force: true }); reset(["approved"], body); };
const pickupOf = async (c, cfg = config().repos[0]) => {
  await c.selectUncovered(cfg, logger);
  return (await c.cards(cfg, logger)).find((k) => k.item.issueNumber === 7);
};

test("the card carries the picker's own answer: held and why, or nothing holds it", async () => {
  trustedActors = undefined;
  fresh(block("issue_closed: o/m#12"));
  const c = await connector("pickup");
  assert.equal("pickup" in (await c.cards(config().repos[0], logger)).find((k) => k.item.issueNumber === 7), false, "not judged yet is not 'nothing holds it'");
  assert.match((await pickupOf(c)).pickup.reason, /o\/m#12/);
  setState({ body: block() });
  assert.deepEqual((await pickupOf(c)).pickup, { reason: null });
  setState({ body: "no acceptance" });
  assert.match((await pickupOf(c)).pickup.reason, /## Acceptance/);
  setState({ body: block(), blockers: [{ number: 9, state: "open", labels: [{ name: "approved" }], repository_url: "https://api.github.com/repos/example/repo" }] });
  assert.match((await pickupOf(c)).pickup.reason, /#9/);
});

test("a read that failed is said, never shown as nothing holding the card", async () => {
  for (const [patch, want] of [
    [{ blockersError: true }, /blockers could not be read/],
    [{ prsError: true }, /linked PRs could not be read/],
    [{ body: HELD_BODY, fileError: true }, /unreadable|could not be read/],
  ]) {
    fresh(block());
    setState(patch);
    assert.match((await pickupOf(await connector(`unread-${Object.keys(patch)}`))).pickup.reason, want);
  }
});

test("a card with an open PR names it, and an approved one says the PR already covers it", async () => {
  fresh(block());
  setState({ prs: [{ number: 31, title: "Seven", body: "Closes #7", headRefName: "foreman/7", baseRefName: config().repos[0].baseBranch, url: "https://github.com/example/repo/pull/31" }] });
  const card = await pickupOf(await connector("covered"));
  assert.equal(card.pr, 31);
  assert.match(card.pickup.reason, /PR #31/);
});
