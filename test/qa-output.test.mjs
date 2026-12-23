// QA screenshots expire after a week; manifests and anything else in the folder never do.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { qaOutputDir, sweepQaScreenshots } from "../dist/qa-output.js";

const DAY = 86_400_000;
const NOW = Date.parse("2026-12-22T12:00:00Z");
const fresh = () => mkdtempSync(join(tmpdir(), "foreman-qaout-"));
const file = (root, rel, ageDays, base = NOW) => {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "x");
  const at = new Date(base - ageDays * DAY);
  utimesSync(path, at, at);
  return path;
};

test("a PNG over a week old goes at any depth; a newer one, and every manifest, stay", async () => {
  const root = fresh();
  const gone = [file(root, "o__r/1/home.png", 8), file(root, "preflight/o__r/2/0/shots/home.png", 8)];
  const kept = [file(root, "o__r/3/home.png", 6), file(root, "o__r/1/manifest.json", 400), file(root, "o__r/1/notes.txt", 400)];
  assert.equal(await sweepQaScreenshots(root, { now: NOW }), 2);
  for (const p of gone) assert.equal(existsSync(p), false, p);
  for (const p of kept) assert.ok(existsSync(p), p);
});

test("a symlink is neither followed nor removed; a missing folder is quiet, an unreadable root is said and not thrown", async () => {
  const root = fresh(), elsewhere = fresh();
  const outside = file(elsewhere, "a.png", 400);
  symlinkSync(elsewhere, join(root, "linked"));
  symlinkSync(outside, join(root, "b.png"));
  const said = [];
  const warn = (m) => said.push(m);
  assert.equal(await sweepQaScreenshots(root, { now: NOW, warn }), 0);
  assert.ok(existsSync(outside));
  assert.equal(await sweepQaScreenshots(join(root, "absent"), { warn }), 0);
  assert.deepEqual(said, []);
  assert.equal(await sweepQaScreenshots(outside, { warn }), 0); // a file where a folder is expected
  assert.equal(said.length, 1);
});

test("qaOutputDir makes the run's folder under FOREMAN_QA_DIR and starts the sweep", async () => {
  const root = fresh(), before = process.env.FOREMAN_QA_DIR;
  process.env.FOREMAN_QA_DIR = root;
  try {
    const old = file(root, "o__r/1/home.png", 8, Date.now());
    const out = qaOutputDir("o__r", "2");
    assert.equal(out, join(root, "o__r", "2"));
    assert.ok(existsSync(out));
    for (let i = 0; i < 200 && existsSync(old); i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(existsSync(old), false);
  } finally {
    if (before === undefined) delete process.env.FOREMAN_QA_DIR; else process.env.FOREMAN_QA_DIR = before;
  }
});

test("both QA callers take their folder from qaOutputDir, so nothing writes where the sweep does not look", () => {
  for (const f of ["qa-report.ts", "phases/preflight-gate.ts"]) {
    const src = readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
    assert.match(src, /qaOutputDir\(/, f);
    assert.doesNotMatch(src, /homedir\(/, f);
  }
});
