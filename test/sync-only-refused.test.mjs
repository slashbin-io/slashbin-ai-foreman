// A human-lane repo is not a Foreman repo. A config entry that still carries the retired `syncOnly`
// key fails config load with a message that says to remove the entry, so a hand edit cannot bring
// the old behaviour back silently.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../dist/config.js";

const dir = mkdtempSync(join(tmpdir(), "sync-only-refused-"));
const entry = (name, extra = {}) => ({ name, repoPath: dir, githubRepo: `o/${name}`, ...extra });
const load = (repos) => {
  const f = join(dir, "c.json");
  writeFileSync(f, JSON.stringify({ repos }));
  return loadConfig(f);
};

test("a repo entry with a syncOnly key refuses to load, naming the repo and the fix", () => {
  for (const value of [true, false]) {
    assert.throws(
      () => load([entry("foreman"), entry("human", { syncOnly: value })]),
      (e) => /human/.test(e.message) && /syncOnly/.test(e.message) && /not Foreman repos/.test(e.message) && /remove this entry/.test(e.message),
    );
  }
});

test("a config without syncOnly loads", () => {
  assert.equal(load([entry("foreman")]).repos.length, 1);
});
