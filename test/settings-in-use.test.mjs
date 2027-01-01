import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LoadedSettings } from "../dist/settings-in-use.js";
import { environmentSettings, fillDefaults } from "../dist/config.js";

const repos = [{ name: "home", repoPath: "/tmp", githubRepo: "example/home" }];

/** A holder over a temporary settings file, with no AI_AGENT_* override but `env`. */
function holder(t, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "in-use-"));
  const path = join(dir, "main.json");
  const saved = { ...process.env };
  for (const key of Object.keys(process.env)) if (key.startsWith("AI_AGENT_")) delete process.env[key];
  Object.assign(process.env, env);
  t.after(() => { process.env = saved; rmSync(dir, { recursive: true, force: true }); });
  const write = (v) => writeFileSync(path, typeof v === "string" ? v : JSON.stringify(v));
  return { dir, path, write, loaded: new LoadedSettings(path) };
}

test("fillDefaults reads no environment and changes nothing the second time", (t) => {
  holder(t, { AI_AGENT_MODEL: "from-env" });
  for (const given of [
    {},
    { repos, backoff: { skip: { baseMs: "7000" } } },
    { skipBackoffMs: 9000, trustManagedRepos: "no", github: { dependencyBatchTitlePrefix: "deps: " } },
    { paperclip: { enabled: true, companyId: "c", url: "http://127.0.0.1:9" }, stages: [{ type: "review" }] },
  ]) {
    const once = fillDefaults(given);
    assert.deepEqual(fillDefaults(once), once);
    assert.notEqual(once.model, "from-env");
  }
  assert.equal(fillDefaults({}).github.dependencyBatchTitlePrefix, "chore(deps): validate and land ");
  assert.throws(() => fillDefaults({ github: { dependencyBatchTitlePrefix: "  " } }));
});

test("environmentSettings names what the environment supplies", () => {
  assert.deepEqual(environmentSettings({}), []);
  assert.deepEqual(environmentSettings({
    PATH: "/bin", AI_AGENT_MODEL: "m", AI_AGENT_PAPERCLIP_URL: "u", AI_AGENT_SKIP_BACKOFF_MS: "1",
    AI_AGENT_SKILL_SYNC_ENABLED: "0", FOREMAN_HOLD_MAX_AGE: "5",
  }).sort(), ["backoff.holdMaxAgeMs", "backoff.skip.baseMs", "model", "paperclip.url", "skillSync.enabled"]);
});

test("a good load is held, a refusal keeps its start, and startup-only settings keep their first values", async (t) => {
  const h = holder(t, { AI_AGENT_MODEL: "from-env" });
  assert.throws(() => h.loaded.inUse(), /no settings/);
  const second = join(h.dir, "second.json");
  writeFileSync(second, JSON.stringify({ repos }));
  h.write({ settingsFile: "second.json", logLevel: "warn", model: "from-file" });
  h.loaded.load();
  const first = h.loaded.inUse();
  assert.equal(first.settings.model, "from-env");
  assert.equal(first.settings.settingsFile, undefined);
  assert.deepEqual(first.fromEnvironment, ["model"]);
  assert.equal(first.refused, null);

  h.write({ repos, pollIntervalMs: "soon" });
  assert.throws(() => h.loaded.load());
  const { refused } = h.loaded.inUse();
  assert.match(refused.reason, /pollIntervalMs/);
  await new Promise((r) => setTimeout(r, 5));
  assert.throws(() => h.loaded.load());
  assert.deepEqual(h.loaded.inUse().refused, refused);
  assert.deepEqual(h.loaded.inUse().settings, first.settings);

  h.write('{ "apiKey": planted-secret }');
  assert.throws(() => h.loaded.load(), (err) => err.message === `${h.path} is not valid JSON.`);
  assert.notEqual(h.loaded.inUse().refused.at, refused.at);

  h.write({ repos, logLevel: "error", pollIntervalMs: 1234 });
  assert.equal(h.loaded.load().logLevel, "error");
  const next = h.loaded.inUse();
  assert.equal(next.settings.logLevel, "warn");
  assert.equal(next.settings.pollIntervalMs, 1234);
  assert.equal(next.refused, null);

  next.settings.repos.length = 0;
  assert.equal(h.loaded.inUse().settings.repos.length, 1);
});
