// EM#1718 wave 3b: the builder receives the review bar; no bar, no session.
import test from "node:test";
import assert from "node:assert/strict";
import { fetchReviewBar } from "../dist/github/review-bar.js";
import { reviewBarForSession as gate, setReviewBarReader } from "../dist/review-bar.js";

const reviewBarForSession = (repo, phase, logger, read) => gate(repo, phase, logger, (r) => fetchReviewBar(r, read));

const SHA = "a".repeat(40);
const quiet = { warn() {}, info() {}, debug() {}, error() {}, child() { return quiet; } };
const index = {
  byRepo: { "slashbin-io/special": { file: "special.json" } },
  byName: { widget: { file: "widget.json" } },
  default: { file: "default.json" },
};
const files = {
  "index.json": JSON.stringify(index),
  "default.json": JSON.stringify({ text: "DEFAULT BAR", hash: "h-default", sources: [] }),
  "widget.json": JSON.stringify({ text: "WIDGET BAR", hash: "h-widget", sources: [] }),
  "special.json": JSON.stringify({ text: "SPECIAL BAR", hash: "h-special", sources: [] }),
};
function reader(over = {}) {
  const calls = [];
  const fn = async (args) => {
    calls.push(args);
    const url = args.find((a) => a.startsWith("repos/"));
    if (url.endsWith("/commits/develop")) return `${SHA}\n`;
    const m = url.match(/bar\/published\/([^?]+)\?ref=(.*)$/);
    assert.equal(m[2], SHA, "every file is read at the one commit");
    const f = { ...files, ...over }[m[1]];
    if (f === undefined) throw new Error("HTTP 404");
    return f;
  };
  fn.calls = calls;
  return fn;
}

test("lookup: byRepo, then byName, then default, lowercase", async () => {
  assert.equal((await fetchReviewBar("slashbin-io/Special", reader())).text, "SPECIAL BAR");
  assert.equal((await fetchReviewBar("slashbin-io/Widget", reader())).text, "WIDGET BAR");
  assert.equal((await fetchReviewBar("slashbin-io/other", reader())).text, "DEFAULT BAR");
});

test("success inlines text, hash and commit into the session block", async () => {
  const r = await reviewBarForSession("slashbin-io/widget", "implement", quiet, reader());
  assert.equal(r.ok, true);
  assert.match(r.text, /WIDGET BAR/);
  assert.match(r.text, /hash h-widget/);
  assert.match(r.text, new RegExp(SHA));
});

for (const [name, read, why] of [
  ["gh fails", async () => { throw new Error("HTTP 502"); }, /HTTP 502/],
  ["index missing", reader({ "index.json": undefined }), /index\.json/],
  ["index not JSON", reader({ "index.json": "{nope" }), /unreadable/],
  ["entry missing", reader({ "default.json": undefined }), /404/],
  ["no hash", reader({ "default.json": JSON.stringify({ text: "x" }) }), /no hash/],
  ["empty text", reader({ "default.json": JSON.stringify({ text: " ", hash: "h" }) }), /empty/],
  ["path escape", reader({ "index.json": JSON.stringify({ default: { file: "../x" } }) }), /no entry/],
]) {
  test(`failure blocks the session: ${name}`, async () => {
    const r = await reviewBarForSession("slashbin-io/other", "revise", quiet, read);
    assert.equal(r.ok, false);
    assert.match(r.error, /review bar unavailable/);
    assert.match(r.error, why);
    assert.match(r.error, /revise not started/);
  });
}

test("the default reader is the one the session uses, and a throw from it blocks too", async () => {
  setReviewBarReader(async () => { throw new Error("HTTP 401"); });
  const r = await gate("slashbin-io/x", "implement", quiet);
  assert.equal(r.ok, false);
  assert.match(r.error, /HTTP 401/);
  setReviewBarReader(null);
});
