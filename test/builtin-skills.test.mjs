// `skillPath: "builtin:"` / `revisionSkillPath: "builtin:"` select the generic
// skills shipped in skills/, and an optional overlay file is appended after the
// skill. A repo-local skillPath must keep producing exactly the prompt it did.
//
// Runs the BUILT implement / revise entry points with fake `claude` and `gh`
// first on PATH; the fake claude records the prompt it was given. Nothing
// reaches GitHub or Anthropic.

import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { setCodeHost } from "../dist/plugins/registry.js";
import { githubCodeHost } from "../dist/plugins/github.js";

setCodeHost(githubCodeHost());

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { implementApprovedIssues } = await import(join(root, "dist/phases/implement-workflow.js"));
const { revisePRFeedback } = await import(join(root, "dist/phases/revise-workflow.js"));
const { loadConfig } = await import(join(root, "dist/config.js"));
const { ClaudeTrust } = await import(join(root, "dist/claude-trust.js"));
const trust = new ClaudeTrust();
const { createLogger } = await import(join(root, "dist/logger.js"));
const logger = createLogger({ format: "text", level: "error" });

let tmp, capture, repoDir, savedPath, savedToken;

before(() => {
  tmp = mkdtempSync(join(tmpdir(), "foreman-builtin-skills-"));
  const bin = join(tmp, "bin");
  capture = join(tmp, "prompt.txt");
  mkdirSync(bin);
  // The fakes are CommonJS: pin it, so a stray "type": "module" package.json above the temp dir cannot make them ESM.
  writeFileSync(join(bin, "package.json"), '{"type":"commonjs"}');
  writeFileSync(join(bin, "claude"),
    `#!/usr/bin/env node\nrequire("fs").writeFileSync(${JSON.stringify(capture)}, require("fs").readFileSync(0, "utf8"));\n` +
    `process.stdout.write("done\\n");\n`);
  writeFileSync(join(bin, "gh"), "#!/bin/sh\ncase \"$*\" in *branches/*) printf 0000000000000000000000000000000000000000;; *) echo '[]';; esac\n");
  chmodSync(join(bin, "claude"), 0o755);
  chmodSync(join(bin, "gh"), 0o755);
  savedPath = process.env.PATH;
  savedToken = process.env.FOREMAN_GITHUB_TOKEN;
  process.env.PATH = `${bin}:${savedPath}`;
  process.env.FOREMAN_GITHUB_TOKEN = "test-dummy";
  repoDir = join(tmp, "repo");
  mkdirSync(repoDir);
  writeFileSync(join(repoDir, "overlay.md"), "OVERLAY-RULE: run the extra check\n");
});

after(() => {
  process.env.PATH = savedPath;
  if (savedToken === undefined) delete process.env.FOREMAN_GITHUB_TOKEN;
  else process.env.FOREMAN_GITHUB_TOKEN = savedToken;
  rmSync(tmp, { recursive: true, force: true });
});

const repo = (extra) => {
  const p = join(tmp, `cfg-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(p, JSON.stringify({ confineSessions: false,
    repos: [{ name: "t", repoPath: repoDir, githubRepo: "example/t", featureBranch: "work", baseBranch: "trunk", ...extra }],
  }));
  return loadConfig(p).repos[0];
};

const promptOf = async (fn) => {
  rmSync(capture, { force: true });
  const result = await fn();
  return { result, prompt: existsSync(capture) ? readFileSync(capture, "utf8") : null };
};

const firstLine = (file) =>
  readFileSync(join(root, file), "utf8").split("\n").find((l) => l.startsWith("# "));

test("builtin: inlines the shipped implement skill with the repo's branches", async () => {
  const { prompt } = await promptOf(() => implementApprovedIssues(trust, repo({ skillPath: "builtin:" }), logger));
  assert.ok(prompt, "claude was not launched");
  assert.ok(prompt.includes(firstLine("skills/implement/SKILL.md")), "the built-in skill text is not in the prompt");
  assert.match(prompt, /Branch prefix for Foreman work: foreman\/\. Pull requests target: trunk\./);
  assert.ok(!prompt.includes("Read and follow the skill at builtin:"), "builtin: was passed through as a literal path");
  assert.match(prompt, /FOREMAN_RESULT: skipped issue=/, "the skip protocol must still follow the skill");
});

test("builtin: inlines the shipped revise skill", async () => {
  const { prompt } = await promptOf(() => revisePRFeedback(trust, repo({ revisionSkillPath: "builtin:" }), logger, undefined, 7, [3]));
  assert.ok(prompt.includes(firstLine("skills/revise/SKILL.md")));
  assert.match(prompt, /FOREMAN_REVISION no-commit/, "the no-commit trailer contract must survive");
});

test("an overlay is appended after the skill, before the skip protocol", async () => {
  const { prompt } = await promptOf(() =>
    implementApprovedIssues(trust, repo({ skillPath: "builtin:", skillOverlayPath: "overlay.md" }), logger));
  const skillAt = prompt.indexOf("===== END SKILL =====");
  const overlayAt = prompt.indexOf("OVERLAY-RULE");
  const skipAt = prompt.indexOf("Skip protocol");
  assert.ok(skillAt > -1 && overlayAt > skillAt && skipAt > overlayAt, `skill@${skillAt} overlay@${overlayAt} skip@${skipAt}`);
});

test("a revise overlay is appended too", async () => {
  const { prompt } = await promptOf(() =>
    revisePRFeedback(trust, repo({ revisionSkillPath: "builtin:", revisionSkillOverlayPath: "overlay.md" }), logger, undefined, 7, [3]));
  assert.ok(prompt.indexOf("OVERLAY-RULE") > prompt.indexOf("===== END SKILL ====="));
});

test("a configured overlay that cannot be read stops the run before claude starts", async () => {
  for (const [fn, extra] of [
    [(c) => implementApprovedIssues(trust, c, logger), { skillPath: "builtin:", skillOverlayPath: "missing.md" }],
    [(c) => revisePRFeedback(trust, c, logger, undefined, 7, [3]), { revisionSkillPath: "builtin:", revisionSkillOverlayPath: "missing.md" }],
  ]) {
    const { result, prompt } = await promptOf(() => fn(repo(extra)));
    assert.equal(prompt, null, "claude was launched without the overlay");
    assert.equal(result.success, false);
    assert.match(result.error, /missing\.md/);
  }
});

test("a repo-local skillPath produces the same prompt opening as before", async () => {
  const { prompt } = await promptOf(() =>
    implementApprovedIssues(trust, repo({ skillPath: ".claude/skills/implement-approved-issues/SKILL.md" }), logger));
  assert.ok(prompt.startsWith(
    "Read and follow the skill at .claude/skills/implement-approved-issues/SKILL.md.\n\nImplement all approved issues for this repository."));
  assert.ok(!prompt.includes("===== SKILL ====="));
});

// The work source selects; the session is handed exactly that batch. A
// repo-local skill still runs its own query, so the line must not contradict it.
test("skill mode hands the selected work items to the session", async () => {
  const line = "Implement exactly these work items, and no others: #4, #9.";
  for (const skillPath of [".claude/skills/implement-approved-issues/SKILL.md", "builtin:"]) {
    const { prompt } = await promptOf(() => implementApprovedIssues(trust, repo({ skillPath }), logger, undefined, null, [4, 9]));
    assert.ok(prompt.includes(line), `${skillPath}: the batch is not in the prompt`);
    assert.ok(!prompt.includes("Implement all approved issues"), `${skillPath}: the prompt still widens to every approved issue`);
  }
});

test("the built-in implement skill takes its batch from the prompt, not a query", () => {
  const text = readFileSync(join(root, "skills/implement/SKILL.md"), "utf8");
  assert.ok(!/gh issue list/.test(text), "the built-in skill still selects its own work");
  assert.match(text, /Implement exactly these work items, and no others/);
});

test("the shipped skills name no label and no operator", () => {
  const dir = join(root, "skills");
  const files = readdirSync(dir).map((d) => join(dir, d, "SKILL.md"));
  assert.ok(files.length >= 2);
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    assert.ok(!/--label [^"$]|--label "[^$]/.test(text), `${f} passes a literal label to --label`);
    assert.ok(!/mcp__/.test(text), `${f} names an MCP tool, which only one operator's session has`);
    assert.match(text, /FOREMAN_(TRIGGER_LABEL|LIFECYCLE_LABELS)/, `${f} must read labels from the environment`);
  }
});

// Regression (EM#1718 wave 3b, TL#489): a console-sized review bar makes the builder prompt exceed
// Linux's 128 KB per-argument limit (MAX_ARG_STRLEN); passed in argv the spawn failed with E2BIG.
// The prompt now goes in on stdin, so the session must receive it whole, bar included.
test("a 150 KB review bar reaches the builder complete, in both builder phases", async () => {
  const { setReviewBarReader } = await import(join(root, "dist/review-bar.js"));
  const hash = "bigbar-" + "ab".repeat(30);
  const body = Array.from({ length: 3000 }, (_, i) => `rule ${i}: ` + "x".repeat(40)).join("\n");
  const text = `${body}\nEND-OF-BIG-BAR`;
  assert.ok(text.length >= 150 * 1024, `fixture is only ${text.length} bytes`);
  setReviewBarReader(async () => ({ text, hash, commit: "c".repeat(40) }));
  try {
    for (const [phase, run] of [
      ["implement", () => implementApprovedIssues(trust, repo({ skillPath: "builtin:" }), logger)],
      ["revise", () => revisePRFeedback(trust, repo({ revisionSkillPath: "builtin:" }), logger, undefined, 7, [3])],
    ]) {
      const { prompt } = await promptOf(run);
      assert.ok(prompt, `${phase}: claude was not launched`);
      assert.ok(prompt.length > 150 * 1024, `${phase}: prompt is only ${prompt.length} bytes`);
      assert.ok(prompt.includes(hash), `${phase}: bar hash missing`);
      assert.ok(prompt.includes(text), `${phase}: the bar was truncated`);
      assert.ok(prompt.includes("--- End review bar ---"), `${phase}: end marker missing`);
      assert.match(prompt, /FOREMAN_RESULT|FOREMAN_REVISION/, `${phase}: the trailing contract is missing`);
    }
  } finally {
    setReviewBarReader(async () => ({ text: "TEST REVIEW BAR", hash: "test-hash", commit: "0".repeat(40) }));
  }
});
