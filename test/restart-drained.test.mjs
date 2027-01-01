import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "restart-drained.sh");

/** A checkout level with its origin and built from its own commit, with a fake systemd that only takes notes. */
function checkout({ settings = {}, preRestart } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "restart-drained-"));
  const at = (...p) => join(dir, ...p);
  const put = (p, text) => { mkdirSync(dirname(at(p)), { recursive: true }); writeFileSync(at(p), text); };
  const git = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: at("repo"), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  put("repo/scripts/.keep", ""); copyFileSync(SCRIPT, at("repo/scripts/restart-drained.sh"));
  put("repo/.gitignore", "dist\n.ai-agent.json\n");
  execFileSync("git", ["init", "-q", "--bare", at("origin.git")]);
  git("init", "-q", "-b", "features"); git("add", "."); git("commit", "-qm", "x");
  git("remote", "add", "origin", at("origin.git")); git("push", "-q", "origin", "features");
  const head = git("rev-parse", "HEAD");
  put("repo/dist/build-info.json", JSON.stringify({ commit: head })); put("repo/dist/config.js", "");
  put("repo/.ai-agent.json", typeof settings === "string" ? settings : JSON.stringify(settings));
  if (preRestart) put("em/scripts/foreman/pre-restart.mjs", preRestart);
  for (const [name, text] of [["npx", "exit 0"], ["systemctl", `echo "$@" >> ${at("restarts")}`], ["journalctl", "echo Daemon starting"]]) {
    put(`bin/${name}`, `#!/bin/sh\n${text}\n`); chmodSync(at("bin", name), 0o755);
  }
  const r = spawnSync("bash", [at("repo/scripts/restart-drained.sh")], { encoding: "utf8", env: { ...process.env, PATH: `${at("bin")}:${process.env.PATH}` } });
  const restarted = existsSync(at("restarts")) && readFileSync(at("restarts"), "utf8").includes("restart");
  rmSync(dir, { recursive: true, force: true });
  return { ...r, restarted, head };
}

test("restart: no EM checkout, or one with no pre-restart check, restarts as before", () => {
  for (const settings of [{}, { emRepoPath: "../em" }]) {
    const r = checkout({ settings });
    assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(r.restarted, true);
  }
});

test("restart: the EM's check is given the commit, and its refusal stops the restart before the drain", () => {
  const settings = { emRepoPath: "../em" };
  const no = checkout({ settings, preRestart: 'console.log("not yet: " + process.argv.slice(2).join(" ")); process.exit(1);' });
  assert.equal(no.status, 1); assert.equal(no.restarted, false);
  assert.match(no.stdout, new RegExp(`^refused: not yet: --commit ${no.head}$`, "m"));
  const yes = checkout({ settings, preRestart: "process.exit(0);" });
  assert.equal(yes.status, 0, yes.stdout + yes.stderr); assert.equal(yes.restarted, true);
});

test("restart: a settings file that cannot be read is a refusal, never 'no check'", () => {
  const r = checkout({ settings: "{" });
  assert.equal(r.status, 1); assert.equal(r.restarted, false); assert.match(r.stdout, /not valid JSON/);
});
