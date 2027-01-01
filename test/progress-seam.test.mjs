// Every issue-progress change goes through one event, `progress`, which the work source alone writes (foreman#570), and a
// repo whose card status another system owns keeps its notes while the mirror moves nothing.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { startGitHubWorkSource } from "./agent-plugins.mjs";
import { CardIndex } from "../dist/paperclip/card-index.js";
import { activeWorkSource } from "../dist/plugins/registry.js";
import { addObserver, drainObservers, emit, writeProgress } from "../dist/work-source.js";

const repo = { name: "r", githubRepo: "o/r", repoPath: tmpdir(), github: { blockedLabel: "blocked" } };
const item = { repo: "o/r", issueNumber: 7 };
const warned = [];
const logger = { debug() {}, info() {}, error() {}, warn: (m) => warned.push(String(m)), child: () => logger };
let tmp, calls, refuse, savedPath, savedToken;

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), "foreman-progress-"));
  calls = join(tmp, "calls.jsonl");
  refuse = join(tmp, "refuse");
  mkdirSync(join(tmp, "bin"));
  writeFileSync(join(tmp, "bin", "package.json"), '{"type":"commonjs"}');
  writeFileSync(join(tmp, "bin", "gh"), `#!/usr/bin/env node
const fs = require("node:fs"), a = process.argv.slice(2).join(" ");
if (a.includes(fs.readFileSync(${JSON.stringify(refuse)}, "utf8"))) { process.stderr.write("HTTP 422: refused"); process.exit(1); }
fs.appendFileSync(${JSON.stringify(calls)}, a + "\\n");
`);
  chmodSync(join(tmp, "bin", "gh"), 0o755);
  savedPath = process.env.PATH;
  savedToken = process.env.FOREMAN_GITHUB_TOKEN;
  process.env.PATH = `${join(tmp, "bin")}:${savedPath}`;
  process.env.FOREMAN_GITHUB_TOKEN = "test-placeholder";
  await startGitHubWorkSource();
});
after(() => {
  process.env.PATH = savedPath;
  if (savedToken === undefined) delete process.env.FOREMAN_GITHUB_TOKEN; else process.env.FOREMAN_GITHUB_TOKEN = savedToken;
  rmSync(tmp, { recursive: true, force: true });
});

const ADD = "issue edit 7 --repo o/r --add-label a,b";
const CLOSE = "issue close 7 --repo o/r --reason not planned";
const REMOVE = "issue edit 7 --repo o/r --remove-label c";
async function write(change, refused = "nothing is refused") {
  writeFileSync(calls, "");
  writeFileSync(refuse, refused);
  warned.length = 0;
  let error = null;
  await writeProgress(repo, item, change, "why", logger).catch((e) => { error = e; });
  return { sent: readFileSync(calls, "utf8").split("\n").filter(Boolean), error };
}

test("one change is written in order: additions, the close, removals", async () => {
  assert.deepEqual(await write({ remove: ["c"], close: "not_planned", add: ["a", "b"] }), { sent: [ADD, CLOSE, REMOVE], error: null });
  assert.deepEqual((await write({ reopen: true })).sent, ["issue reopen 7 --repo o/r"]);
});

test("a refused step stops the rest, throws to the caller, and logs GitHub's own error", async () => {
  const { sent, error } = await write({ add: ["a", "b"], close: "not_planned", remove: ["c"] }, "issue close");
  assert.deepEqual(sent, [ADD], "the label stays, so the next pass finishes the change");
  assert.match(error.message, /o\/r#7.*did not record/);
  assert.ok(warned.some((m) => m.includes("o/r#7") && m.includes("HTTP 422: refused")), warned.join("\n"));
});

test("emit gives progress to the work source and to no observer", async () => {
  writeFileSync(calls, "");
  writeFileSync(refuse, "nothing is refused");
  const observed = [];
  addObserver({ onEvent: (e) => { observed.push(e.kind); } });
  const progress = { kind: "progress", item, add: ["a", "b"], remove: [], close: null, reopen: false, reason: "why" };
  assert.equal(await emit({}, progress, repo, logger), true);
  await emit({}, { kind: "promoted", item }, repo, logger);
  await drainObservers();
  assert.deepEqual(observed, ["promoted"]);
  assert.equal(readFileSync(calls, "utf8"), `${ADD}\n`);
});

test("writeProgress goes through emit, which records a progress event once, without a runtime", async () => {
  const source = activeWorkSource(), { record } = source, heard = [], observed = [];
  addObserver({ onEvent: (e) => { observed.push(e.kind); } });
  source.record = async (e) => { heard.push(e); return true; };
  try {
    await writeProgress(repo, item, { add: ["a"] }, "why", logger);
    await drainObservers();
  } finally { source.record = record; }
  assert.deepEqual(heard, [{ kind: "progress", item, add: ["a"], remove: [], close: null, reopen: false, reason: "why" }]);
  assert.deepEqual(observed, []);
  const body = readFileSync(new URL("../src/work-source.ts", import.meta.url), "utf8").split("export async function writeProgress")[1].split("\n}")[0];
  assert.match(body, /await emit\(/);
  assert.doesNotMatch(body, /\.record\(/);
});

function index(statusOwnedElsewhere, row = { status: "blocked" }) {
  const lines = [];
  const env = {
    cfg: { statusOwnedElsewhere }, log: (_l, m) => lines.push(m),
    client: { getIssue: async () => row }, safeCall: async (_w, fn) => ({ ok: true, value: await fn() }),
  };
  const cards = new CardIndex(env, async () => []);
  cards.rowRepo.set("card-1", "o/r");
  return { cards, lines };
}

test("the card of a repo another system owns is sent everything but its status and holder", async () => {
  const body = { status: "todo", assigneeAgentId: "x", assigneeUserId: null, unblockDescriptor: null, title: "t" };
  const { cards, lines } = index(["o/r"]);
  assert.deepEqual(await cards.ownPart("card-1", body), { title: "t" });
  assert.equal(await cards.ownPart("card-1", { status: "todo" }), true, "nothing left to send");
  assert.deepEqual(await cards.ownPart("card-1", { status: "todo", comment: "note" }), { comment: "note", status: "blocked" }, "a note moves nothing");
  assert.equal(lines.length, 1, "said once per card");
  assert.equal(await index(["o/r"], null).cards.ownPart("card-1", { comment: "note" }), false, "an unreadable status sends nothing");
});

test("a repo not listed is sent the whole update", async () => {
  const body = { status: "todo", assigneeAgentId: "x" };
  assert.equal(await index([]).cards.ownPart("card-1", body), body);
  assert.equal(await index(["o/other"]).cards.ownPart("card-1", body), body);
});
