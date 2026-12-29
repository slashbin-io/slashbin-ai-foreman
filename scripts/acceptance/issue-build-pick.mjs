#!/usr/bin/env node
/**
 * Acceptance for foreman#486: the Foreman builds an issue only when it carries `approved` and not
 * `approved-for-human` (the registry resolver refuses both-labels). Drives the BUILT
 * `GitHubIssueConnector.selectWork`, `heldWork` and `cards` (dist/), one child process per scenario,
 * with a fake `gh` first on PATH serving a board. No GitHub call.
 *
 *   A1 approved alone: offered
 *   N1 approved + approved-for-human: not offered; held with both labels in the reason; cards stage not approved
 *   N2 approved-for-human alone: not offered
 *   N3 Approved + Approved-For-Human (case): same as N1
 *   R1 the other issues on the same board are still offered in gh order
 *
 *   npm run build && node scripts/acceptance/issue-build-pick.mjs
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SELF = fileURLToPath(import.meta.url);
const lab = (...n) => n.map((name) => ({ name }));

const SCENARIOS = {
  A1: { board: [{ number: 1, title: "a", labels: lab("approved") }],
    expect: ({ offered }) => JSON.stringify(offered) === "[1]" },
  N1: { board: [{ number: 2, title: "both", labels: lab("approved", "approved-for-human") }],
    expect: ({ offered, held, cards }) => offered.length === 0 && held.length === 1 && held[0].item.issueNumber === 2
      && held[0].reason.includes("approved") && held[0].reason.includes("approved-for-human") && cards[0].stage !== "approved" },
  N2: { board: [{ number: 3, title: "human", labels: lab("approved-for-human") }],
    expect: ({ offered }) => offered.length === 0 },
  N3: { board: [{ number: 4, title: "case", labels: lab("Approved", "Approved-For-Human") }],
    expect: ({ offered, held, cards }) => offered.length === 0 && held.length === 1 && held[0].item.issueNumber === 4
      && /approved-for-human/i.test(held[0].reason) && cards[0].stage !== "approved" },
  R1: { board: [
      { number: 7, title: "x", labels: lab("approved") },
      { number: 6, title: "both", labels: lab("approved", "approved-for-human") },
      { number: 5, title: "y", labels: lab("approved") },
    ], expect: ({ offered }) => JSON.stringify(offered) === "[7,5]" },
};

async function child(id) {
  for (const k of Object.keys(process.env)) if (k.startsWith("AI_AGENT_")) delete process.env[k];
  const imp = (f) => import(pathToFileURL(join(DIR, "dist", f)).href);
  const { loadConfig } = await imp("config.js");
  const { createLogger } = await imp("logger.js");
  const { GitHubIssueConnector } = await imp("github-work-source.js");
  const { configureIssueCache } = await imp("github.js");
  const { GitHubPlugin } = await imp("plugins/github.js");
  const reg = await imp("plugins/registry.js");
  const plugin = new GitHubPlugin();
  reg.setCodeHost(plugin.codeHost);
  reg.setWorkSource(plugin.workSource);
  configureIssueCache({ ttlMs: 0 });
  const tmp = process.env.ACCEPT_TMP;
  const cfgPath = join(tmp, "cfg.json");
  writeFileSync(cfgPath, JSON.stringify({ repos: [{ name: "acc", repoPath: tmp, githubRepo: "example/acc" }] }));
  const config = loadConfig(cfgPath);
  const repo = config.repos[0];
  const logger = createLogger({ format: "text", level: "error" });
  const c = new GitHubIssueConnector();
  const offered = (await c.selectWork(repo, config, logger)).map((w) => w.issueNumber);
  const held = c.heldWork(repo);
  const cards = await c.cards(repo, logger);
  const ok = SCENARIOS[id].expect({ offered, held, cards });
  console.log(`${ok ? "PASS" : "FAIL"}  ${id}  offered=${JSON.stringify(offered)} held=${JSON.stringify(held.map((h) => h.item.issueNumber))} stages=${JSON.stringify(cards.map((x) => x.stage))}`);
  process.exit(ok ? 0 : 1);
}

if (process.argv[2]) await child(process.argv[2]);
else {
  if (!existsSync(join(DIR, "dist", "github-work-source.js"))) {
    console.error(`no build at ${join(DIR, "dist")} — run \`npm run build\``);
    process.exit(2);
  }
  let passed = 0;
  for (const id of Object.keys(SCENARIOS)) {
    const tmp = mkdtempSync(join(tmpdir(), "foreman-486-"));
    try {
      const bin = join(tmp, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "package.json"), '{"type":"commonjs"}');
      writeFileSync(join(bin, "gh"), `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === "issue" && a[1] === "list") process.stdout.write(${JSON.stringify(JSON.stringify(SCENARIOS[id].board))});
else if (a[0] === "api" && /issues\\/\\d+$/.test(a[1] || "")) process.stdout.write("## Acceptance\\n- **Script:** scripts/x/x-acceptance.mjs");
else if (a[0] === "api" && /branches\\//.test(a[1] || "")) process.stdout.write("0".repeat(40));
else process.stdout.write("[]");
`);
      chmodSync(join(bin, "gh"), 0o755);
      const r = spawnSync(process.execPath, [SELF, id], {
        encoding: "utf8",
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ACCEPT_TMP: tmp, FOREMAN_GITHUB_TOKEN: "acceptance-dummy", FOREMAN_STATE_DIR: join(tmp, "state") },
        cwd: tmp,
      });
      process.stdout.write(r.stdout || `FAIL  ${id}  ${r.stderr}\n`);
      if (r.status === 0) passed++;
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  console.log(`\n${passed}/${Object.keys(SCENARIOS).length} scenarios pass`);
  process.exit(passed === Object.keys(SCENARIOS).length ? 0 : 1);
}
