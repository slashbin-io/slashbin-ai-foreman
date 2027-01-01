// A second settings file (`settingsFile`): joined with the main one setting by setting, an overlap
// refused, a missing one refused; and `checkSettings`, the loader's rules for a program that writes one.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { homedir, tmpdir } from "node:os";
import { loadConfig, settingsText } from "../dist/config.js";
import { joinSettings, readSettings } from "../dist/settings-file.js";
import { checkSettings } from "../dist/index.js";

let tmp;
let repos;
const savedEnv = {};
before(() => {
  tmp = mkdtempSync(join(tmpdir(), "foreman-settings-file-"));
  repos = [{ name: "app", repoPath: tmp, githubRepo: "acme/app" }];
  for (const k of Object.keys(process.env)) {
    if (k.startsWith("AI_AGENT_")) { savedEnv[k] = process.env[k]; delete process.env[k]; }
  }
});
after(() => {
  Object.assign(process.env, savedEnv);
  rmSync(tmp, { recursive: true, force: true });
});

let n = 0;
/** A main file naming `shared/second.json`; `second` is that file's value, or its raw text, or absent. */
function files(main, second) {
  const dir = join(tmp, `case-${n++}`);
  mkdirSync(join(dir, "shared"), { recursive: true });
  const path = join(dir, "main.json");
  const secondPath = join(dir, "shared", "second.json");
  writeFileSync(path, JSON.stringify({ settingsFile: "shared/second.json", ...main }));
  if (second !== undefined) writeFileSync(secondPath, typeof second === "string" ? second : JSON.stringify(second));
  return { path, secondPath };
}
const stages = [{ type: "implement" }];

test("the two files are one configuration, and a block may be split between them", () => {
  const { path } = files(
    { repos, stages, skillSync: { repoPath: tmp } },
    { pollIntervalMs: 41_000, skillSync: { enabled: true, source: "git", dirs: ["skills"] } },
  );
  const c = loadConfig(path);
  assert.equal(c.repos[0].name, "app");
  assert.equal(c.pollIntervalMs, 41_000);
  assert.deepEqual([c.skillSync.repoPath, c.skillSync.enabled, c.skillSync.dirs], [tmp, true, ["skills"]]);
});

test("every setting in both files is named, by its full name, even when the values agree", () => {
  assert.throws(
    () => joinSettings({ model: "m", a: { b: { c: 1, d: 2 } }, only: 1 }, { model: "m", a: { b: { c: 1, e: 3 } } }),
    { message: "set in both settings files: model, a.b.c. Each setting goes in one of them." },
  );
});

test("a list, and a block against a plain value, are one setting each", () => {
  assert.throws(() => joinSettings({ repos: [1] }, { repos: [2] }), /both settings files: repos\./);
  assert.throws(() => joinSettings({ a: { b: 1 } }, { a: 1 }), /both settings files: a\./);
});

test("joining changes neither input, and a key named __proto__ is only a key", () => {
  const main = { a: { x: 1 } };
  const second = JSON.parse('{"a":{"y":2},"__proto__":{"polluted":true}}');
  const joined = joinSettings(main, second);
  assert.deepEqual(joined.a, { x: 1, y: 2 });
  assert.deepEqual(main, { a: { x: 1 } });
  assert.equal(joined.polluted, undefined);
  assert.equal({}.polluted, undefined);
});

test("a missing second file is refused, naming both files", () => {
  const { path, secondPath } = files({ repos, stages });
  assert.throws(() => loadConfig(path), { message: `settingsFile ${secondPath} not found; ${path} names it.` });
});

test("a second file that is not a JSON object is refused without quoting it", () => {
  const broken = files({ repos }, '{ "apiKey": "hunter2" oops');
  assert.throws(() => loadConfig(broken.path), (err) => err.message === `settingsFile ${broken.secondPath} is not valid JSON.`);
  for (const value of [[1], "null", "3"]) {
    const { path, secondPath } = files({ repos }, value);
    assert.throws(() => loadConfig(path), { message: `settingsFile ${secondPath} must hold a JSON object.` });
  }
});

test("settingsFile must be a path, and a second file may not name a third", () => {
  for (const settingsFile of ["", 3, null]) {
    assert.throws(() => loadConfig(files({ repos, settingsFile }, {}).path), /settingsFile in .* must be the path of a JSON file/);
  }
  assert.throws(() => loadConfig(files({ repos }, { settingsFile: "third.json" }).path), /both settings files: settingsFile\./);
});

test("the path may be absolute or start with ~/", () => {
  const { secondPath } = files({}, { pollIntervalMs: 41_000 });
  assert.equal(loadConfig(files({ repos, stages, settingsFile: secondPath }).path).pollIntervalMs, 41_000);
  const name = `no-such-folder-${process.pid}/second.json`;
  assert.throws(() => loadConfig(files({ repos, settingsFile: `~/${name}` }).path), (err) => err.message.includes(`${join(homedir(), name)} not found`));
});

test("an environment variable beats the second file, and the next load reads its change", () => {
  const { path, secondPath } = files({ repos, stages }, { pollIntervalMs: 41_000 });
  process.env.AI_AGENT_POLL_INTERVAL_MS = "52000";
  try { assert.equal(loadConfig(path).pollIntervalMs, 52_000); } finally { delete process.env.AI_AGENT_POLL_INTERVAL_MS; }
  assert.equal(loadConfig(path).pollIntervalMs, 41_000);
  writeFileSync(secondPath, JSON.stringify({ pollIntervalMs: 43_000 }));
  assert.equal(loadConfig(path).pollIntervalMs, 43_000);
});

test("the settings text is the file's own with one file, and the joined settings with two", () => {
  const alone = join(tmp, "alone.json");
  const raw = '{\n   "pollIntervalMs":41000 }\n\n';
  writeFileSync(alone, raw);
  assert.equal(settingsText(alone), raw);
  const { path } = files({ metrics: { path: "m.db" } }, { metrics: { retentionDays: 5 } });
  assert.deepEqual(JSON.parse(settingsText(path)), { metrics: { path: "m.db", retentionDays: 5 } });
  assert.deepEqual(readSettings(path).settings, JSON.parse(settingsText(path)));
});

// --- checkSettings ---

test("the check and the loader refuse the same settings in the same words", () => {
  const cases = {
    "a token in sessionEnv": { sessionEnv: ["GH_TOKEN"] },
    "a fenced session's home": { confineSessions: true, sessionEnv: ["HOME"] },
    "review with no reviewer": { stages: undefined, reviewEnabled: true },
    "a repo's own review with no reviewer": { stages: [{ type: "review" }], repos: [{ ...repos[0], reviewEnabled: true }] },
    "a listed release stage with no SRE": { stages: [{ type: "release" }] },
    "two states with one label": { lifecycleLabels: { prMerged: "x", prApproved: "x" } },
    "a blocked label that is a lifecycle label": { lifecycleLabels: { prMerged: "x" }, github: { blockedLabel: "x" } },
    "a trigger that is the blocked label": { triggerLabel: "x", github: { blockedLabel: "x" } },
    "a trigger that is a lifecycle label": { triggerLabel: "x", lifecycleLabels: { prMerged: "x" } },
    "a mirror with no company": { paperclip: { enabled: true } },
    "a mirror limited to an unknown repo": { paperclip: { enabled: true, companyId: "c", repos: ["acme/other"] } },
    "a git skill source with no folder": { skillSync: { enabled: true, source: "git", dirs: ["s"] } },
    "the removed profile key": { profile: "x" },
  };
  for (const [what, extra] of Object.entries(cases)) {
    const settings = { repos, stages, ...extra };
    const problems = checkSettings(settings);
    assert.ok(problems.length > 0, `${what}: the check took it`);
    const path = join(tmp, `check-${n++}.json`);
    writeFileSync(path, JSON.stringify(settings));
    assert.throws(() => loadConfig(path), (err) => problems.includes(err.message), what);
  }
});

test("the check names the key of a wrong type, and lists every problem", () => {
  assert.deepEqual(checkSettings({ repos, stages }), []);
  assert.match(checkSettings({ repos, pollIntervalMs: "soon" })[0], /^pollIntervalMs: /);
  assert.match(checkSettings({ repos: [{ name: "app" }] })[0], /^repos\.0\.repoPath: /);
  assert.equal(checkSettings({ repos, stages, sessionEnv: ["GH_TOKEN"], lifecycleLabels: { prMerged: "x", prApproved: "x" } }).length, 2);
});

test("the check judges settingsFile as the loader does, and reads nothing", () => {
  for (const settingsFile of [undefined, "/no/such/file.json", "~/no-such.json", "shared/no-such.json"]) {
    assert.deepEqual(checkSettings({ repos, stages, settingsFile }), [], String(settingsFile));
  }
  for (const settingsFile of ["", null, true, false, 0, 3, [], ["a.json"], {}, { path: "a.json" }]) {
    const what = JSON.stringify(settingsFile);
    const problems = checkSettings({ repos, stages, settingsFile });
    assert.ok(problems.length > 0, `${what}: the check took it`);
    assert.ok(problems.every((p) => p.startsWith("settingsFile: ")), `${what}: ${problems.join(" | ")}`);
    assert.throws(() => loadConfig(files({ repos, stages, settingsFile }, {}).path), /settingsFile in .* must be the path/, what);
  }
});

test("a setting of the wrong type hides no other problem", () => {
  const wrong = { pollIntervalMs: "soon" };
  const cases = {
    "a token in sessionEnv": [{ sessionEnv: ["GH_TOKEN"] }, /^sessionEnv must not name a GitHub token/],
    "a fenced session's home": [{ confineSessions: true, sessionEnv: ["HOME"] }, /while confineSessions is on/],
    "review with no reviewer": [{ stages: undefined, reviewEnabled: true }, /^reviewEnabled is true for repo/],
    "a listed release stage with no SRE": [{ stages: [{ type: "release" }] }, /^stages lists "release"/],
    "two states with one label": [{ lifecycleLabels: { prMerged: "x", prApproved: "x" } }, /^lifecycleLabels must be distinct/],
    "a blocked label that is a lifecycle label": [{ lifecycleLabels: { prMerged: "x" }, github: { blockedLabel: "x" } }, /^github\.blockedLabel/],
    "a trigger that is the blocked label": [{ triggerLabel: "x", github: { blockedLabel: "x" } }, /is also github\.blockedLabel/],
    "a trigger that is a lifecycle label": [{ triggerLabel: "x", lifecycleLabels: { prMerged: "x" } }, /is also a lifecycle label/],
    "a mirror with no company": [{ paperclip: { enabled: true } }, /no paperclip\.companyId/],
    "a mirror limited to an unknown repo": [{ paperclip: { enabled: true, companyId: "c", repos: ["acme/other"] } }, /is not a configured githubRepo/],
    "a git skill source with no folder": [{ skillSync: { enabled: true, source: "git", dirs: ["s"] } }, /skillSync\.repoPath is not set/],
  };
  for (const [what, [extra, message]] of Object.entries(cases)) {
    const problems = checkSettings({ repos, stages, ...wrong, ...extra });
    assert.equal(problems.length, 2, `${what}: ${problems.join(" | ")}`);
    assert.match(problems[0], /^pollIntervalMs: /, what);
    assert.match(problems[1], message, what);
  }
});

test("a rule is not guessed at when a setting it reads is itself refused", () => {
  const problems = checkSettings({ repos, reviewEnabled: true, techLeadPath: 3, sessionEnv: ["GH_TOKEN"] });
  assert.equal(problems.length, 2, problems.join(" | "));
  assert.match(problems[0], /^techLeadPath: /);
  assert.match(problems[1], /^sessionEnv must not name/);
});

test("one block's problems are all listed, and a block that is off has none", () => {
  for (const extra of [{}, { repoPath: "", dirs: [] }]) {
    const git = { enabled: true, source: "git", ...extra };
    const problems = checkSettings({ repos, stages, skillSync: git });
    assert.equal(problems.length, 2, problems.join(" | "));
    assert.match(problems[0], /skillSync\.repoPath is not set/);
    assert.match(problems[1], /skillSync\.dirs is empty/);
    assert.deepEqual(checkSettings({ repos, stages, skillSync: { ...git, enabled: false } }), []);
  }
  const paperclip = { enabled: true, repos: ["acme/other"], agentReportsTo: "nobody" };
  assert.equal(checkSettings({ repos, stages, paperclip }).length, 3);
  assert.deepEqual(checkSettings({ repos, stages, paperclip: { ...paperclip, enabled: false } }), []);
});

test("the check answers for a value that is not settings", () => {
  for (const v of [null, undefined, [], "x", 3]) assert.deepEqual(checkSettings(v), ["the settings must be a JSON object"]);
});

test("the check counts only the environment it is handed", () => {
  const settings = { repos, reviewEnabled: true };
  process.env.AI_AGENT_TECH_LEAD_PATH = tmp;
  try {
    assert.equal(checkSettings(settings).length, 1);
    assert.deepEqual(checkSettings(settings, process.env), []);
  } finally { delete process.env.AI_AGENT_TECH_LEAD_PATH; }
});

test("a repo with no githubRepo is not guessed at: the check leaves it to the loader", () => {
  const settings = { repos: [{ name: "app", repoPath: tmp }], stages, paperclip: { enabled: true, companyId: "c", repos: ["acme/app"] } };
  assert.deepEqual(checkSettings(settings), []);
});
