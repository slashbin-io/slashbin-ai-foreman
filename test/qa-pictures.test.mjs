// The QA report shows what QA saw: pictures picked, published to a dated ref, and shown on the PR.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { mkTmp } from "./tmp-dir.mjs";
import { pickPictures, picturesSection, QA_PICTURE_CAP } from "../dist/qa-pictures.js";
import { expiredPictureRefs, publishQaPictures } from "../dist/github/qa-pictures.js";
import { applyQaGate, isVoidQaPass, qaFailLines, qaGateBody, qaVerdictMarker, realQaDeps, reportAlreadyPosted, runQaBeforeMerge } from "../dist/qa-report.js";

const warns = [];
const logger = { info() {}, warn(m) { warns.push(m); }, error() {}, debug() {}, child() { return this; } };
const REPO = "acme/console";
const SHA = "a".repeat(40);
const shot = (route, viewport, review = {}) => ({ route, file: `${route.slice(1) || "root"}--${viewport}.png`, viewport: { name: viewport }, review });
const all = (route, review) => ["phone", "ipad", "laptop", "desktop"].map((v) => shot(route, v, review));
const manifest = (extra = {}) => ({ verdict: "PASS", reason: "ok", sha: SHA, pages: [{ route: "/a" }], shots: all("/a"), ...extra });
const ran = (m, exitCode = 0) => ({ kind: "manifest", exitCode, manifest: m });
function deps(outcome, over = {}) {
  const d = { posted: [], run: async () => outcome, hasMarker: async () => false, hasReport: async () => false, post: async (_pr, b) => { d.posted.push(b); }, ...over };
  return d;
}
const urls = async ({ files }) => new Map(files.map((f) => [f, `https://img.test/${f}`]));

test("pick: one per page, flagged first, then the PR's own pages, then shared-layout pages; capped", () => {
  const m = { pages: [{ route: "/shell", layout: true }, { route: "/own" }, { route: "/bad", layout: true }],
    shots: [...all("/shell"), ...all("/own"), shot("/bad", "laptop"), shot("/bad", "phone", { regressions: ["clipping_overflow"] })] };
  assert.deepEqual(pickPictures(m).map((s) => s.file), ["bad--phone.png", "own--laptop.png", "shell--laptop.png"]);
  const many = { shots: Array.from({ length: 21 }, (_, i) => all(`/p${i}`)).flat() };
  assert.equal(pickPictures(many).length, QA_PICTURE_CAP);
  assert.deepEqual(pickPictures({ shots: [{ route: "/x", file: "../../secret.png" }, { route: "/y", file: "notes.txt" }, { route: "/z" }] }), []);
});

test("a local run's report shows its pictures; the lines other readers parse are untouched", async () => {
  const d = deps(ran(manifest({ shots: all("/a", { comparison: "Header\nis <b>shorter</b>" }), acceptance: { status: "walked", criteria: [{ text: "t", outcome: "pass" }] } })), { publishPictures: urls });
  assert.equal((await runQaBeforeMerge(REPO, 5, SHA, d, logger)).kind, "pass");
  const [body] = d.posted;
  assert.match(body, /<img width="640" alt="\/a \(laptop\)" src="https:\/\/img\.test\/a--laptop\.png">/);
  assert.match(body, /1 of 4 screenshots/);
  assert.match(body, /Header is &lt;b&gt;shorter&lt;\/b&gt;/);
  assert.match(body, /^Shots: 4$/m);
  assert.ok(body.indexOf("### Pictures") < body.indexOf("### Acceptance walk"));
  assert.equal(body.split("\n")[1], qaVerdictMarker(SHA, "PASS"));
  assert.ok(!isVoidQaPass(4, ["client/a.tsx"]) && reportAlreadyPosted([{ at: "1", body }], qaVerdictMarker(SHA, "PASS"), ["client/a.tsx"]));
});

test("a FAIL's lines for the builder carry no pictures", () => {
  const m = manifest({ verdict: "FAIL", regressions: [{ route: "/a", viewport: "phone", items: [{ criterion: "spacing" }] }] });
  const body = qaGateBody(5, ran(m, 1), undefined, picturesSection(m, pickPictures(m), new Map([["a--laptop.png", "https://img.test/x"]])));
  assert.match(body, /<img/);
  assert.ok(!qaFailLines(body).includes("img"));
});

test("publishing fails: the verdict is still posted and says the pictures are missing", async () => {
  const d = deps(ran(manifest()), { publishPictures: async () => { throw new Error("push refused"); } });
  assert.equal((await runQaBeforeMerge(REPO, 5, SHA, d, logger)).kind, "pass");
  assert.match(d.posted[0], /\*\*Verdict: PASS\*\*/);
  assert.match(d.posted[0], /could not be published/);
  assert.ok(warns.some((w) => w.includes("push refused")));
});

test("nothing is published for a report already on the PR, a run with no shots, or a dev run", async () => {
  let calls = 0;
  const publishPictures = async (a) => { calls++; return urls(a); };
  const sre = { kind: "verdict", pass: true, reason: "", summary: "", by: "SRE" };
  await applyQaGate(sre, REPO, 5, deps(ran(manifest()), { publishPictures, hasMarker: async () => true }), logger);
  const none = deps(ran(manifest({ shots: [], pages: [] })), { publishPictures });
  await applyQaGate(sre, REPO, 5, none, logger);
  assert.equal(calls, 0);
  assert.ok(!none.posted[0].includes("### Pictures"));
  const cfg = { name: "r", githubRepo: REPO, repoPath: "/tmp" };
  assert.equal(realQaDeps(cfg, {}, logger).publishPictures, undefined, "a dev run can show real data: it has no way to publish");
  assert.equal(typeof realQaDeps(cfg, {}, logger, true).publishPictures, "function");
});

test("publish: one commit on a dated ref, URLs pinned to it, old refs removed, branches untouched", async () => {
  const remote = mkTmp("qa-pics-remote-");
  const dir = mkTmp("qa-pics-run-");
  const g = (...a) => execFileSync("git", a, { cwd: remote, encoding: "utf8" }).trim();
  g("init", "--quiet", "--bare");
  writeFileSync(join(dir, "a--laptop.png"), "png-1");
  writeFileSync(join(dir, "b--laptop.png"), "png-2");
  const had = process.env.FOREMAN_GITHUB_TOKEN;
  process.env.FOREMAN_GITHUB_TOKEN = "test-token-not-real";
  try {
    const cfg = { name: "r", githubRepo: REPO, repoPath: "/tmp" };
    const at = (d) => Date.parse(`${d}T12:00:00Z`);
    const publish = (pr, d) => publishQaPictures(cfg, pr, SHA, dir, ["a--laptop.png"], logger, { remote, now: at(d) });
    await publish(1, "2026-01-01");
    await publish(2, "2026-01-20");
    const out = await publish(3, "2026-02-05");
    await publish(3, "2026-02-05");
    assert.deepEqual(g("for-each-ref", "--format=%(refname)").split("\n"), ["refs/qa-evidence/2026-01-20/pr-2-aaaaaaa", "refs/qa-evidence/2026-02-05/pr-3-aaaaaaa"]);
    const commit = /^https:\/\/github\.com\/acme\/console\/blob\/([0-9a-f]{40})\/a--laptop\.png\?raw=true$/.exec(out.get("a--laptop.png"))[1];
    assert.equal(g("ls-tree", "--name-only", commit), "a--laptop.png", "only the picked files");
    assert.equal(g("show", `${commit}:a--laptop.png`), "png-1");
    await assert.rejects(publishQaPictures(cfg, 4, SHA, dir, ["missing.png"], logger, { remote }));
  } finally {
    if (had === undefined) delete process.env.FOREMAN_GITHUB_TOKEN; else process.env.FOREMAN_GITHUB_TOKEN = had;
  }
});

test("expiry reads only dated picture refs", () => {
  const ls = ["x\trefs/qa-evidence/2026-01-01/pr-1-a", "x\trefs/qa-evidence/2026-01-31/pr-2-a", "x\trefs/heads/main", "x\trefs/qa-evidence/odd", ""].join("\n");
  assert.deepEqual(expiredPictureRefs(ls, Date.parse("2026-02-05T00:00:00Z")), ["refs/qa-evidence/2026-01-01/pr-1-a"]);
});
