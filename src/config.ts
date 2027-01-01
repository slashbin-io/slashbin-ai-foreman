import { z } from "zod";
import { readFileSync, existsSync, statSync } from "node:fs";
import { resolve, isAbsolute } from "node:path";
import { homedir } from "node:os";
import { readSettings, type Settings } from "./settings-file.js";
import { stagesSchema, hasStage, type StageEntry } from "./stages.js";
import { enabledFor } from "./plugins/registry.js";
import {
  paperclipConfigSchema, mergePaperclip, leniencyForDisabled, paperclipProblems, resolvePaperclipConfig, unknownPaperclipRepos, type PaperclipConfig,
} from "./config-schema/paperclip.js";
import { WORK_REQUEST_NEEDS, type WorkRequestNeed } from "./handoff.js";
import { githubConventionsSchema, freezeGithubConventions, type GithubConventions } from "./config-schema/github.js";
import { backoffConfigSchema, mergeBackoff, type BackoffConfig } from "./backoff.js";
import { runnerConfigSchema, type RunnerConfig } from "./refusal.js";
import { skillSyncConfigSchema, mergeSkillSync, resolveSkillSync, skillSyncProblems, type SkillSyncConfig } from "./skill-sync.js";

// --- Schemas ---

// The issue labels that carry a PR through its lifecycle after the trigger label
// starts it. The defaults ARE the names Slashbin's fleet runs on, so a config
// without `lifecycleLabels` behaves exactly as before. These five literals are the
// only place the names are written down: everything else reads them from config,
// and the implement/revise/review sessions receive them as FOREMAN_LIFECYCLE_LABELS.
//
// Global, never per repo. The phases hand work to each other by label — review
// reads what implement wrote, revise reads what review wrote — so two repos with
// different names would be one fleet speaking two protocols. `triggerLabel` stays
// separate for the opposite reason: it selects work, and it does cascade per repo.
/**
 * The production grant label when the config names none (`prodGrantLabel`): an issue carrying it is
 * authorized to ship to production. Deliberately NOT in `lifecycleLabels` (those are stripped as an
 * issue moves; a grant must stay), and the Foreman never acts on it: it only files dependency batches
 * carrying it on a `dependencyPreApproved` repo, for whoever gates the release to read.
 */
export const DEFAULT_PROD_GRANT_LABEL = "approved for prod";

const lifecycleLabelsSchema = z.object({
  // Implement/revise opened or updated a PR; the review phase picks it up.
  prUnderReview: z.string().min(1).default("pr under review"),
  // Reviewed and merged to the base branch; dev verification pending. The
  // verify stage picks it up and moves it to prApproved (EM#440). Only written
  // when `srePath` is configured — without a verify stage nothing would read it.
  prMerged: z.string().min(1).default("pr merged"),
  // Review asked for changes (or CI is red); the revise phase picks it up.
  prPendingActions: z.string().min(1).default("pr pending actions"),
  // Merged and verified in dev; awaiting EM verification. The name stays
  // `pr approved` because the human lanes write it too.
  prApproved: z.string().min(1).default("pr approved"),
  // The EM's release authorization, applied after EM verification — the one
  // lifecycle label the Foreman never applies on its own judgement; it only
  // puts back one a review run removed (restoreEmGate). The promote stage
  // moves it to releasePending once a release PR carries the issue.
  readyForProd: z.string().min(1).default("ready for prod release"),
  // In a release PR the Foreman owns: the release stage has the Tech Lead
  // approve it and the SRE merge, deploy and verify it in production. Replaces
  // readyForProd when the promote stage opens or updates the release PR.
  releasePending: z.string().min(1).default("release pending"),
  // Deployed, but the SRE's prod verification held or failed. The issue stays
  // open (reopened if GitHub's keywords closed it at the merge) and the release
  // stage re-verifies it on the prodVerifyRetry back-off; a pass closes it.
  prodVerifyHeld: z.string().min(1).default("prod verification held"),
  // Promoted; awaiting the close. Read here only to keep such issues out of the
  // actionable set.
  readyToClose: z.string().min(1).default("ready to close"),
});


const repoEntrySchema = z.object({
  // The repo's short name: in logs, state, notifications and `--repo <name>`.
  name: z.string(),
  repoPath: z.string(),
  githubRepo: z.string().optional(),
  triggerLabel: z.string().optional(),
  baseBranch: z.string().optional(),
  productionBranch: z.string().optional(),
  featureBranch: z.string().optional(),
  branchPrefix: z.string().optional(),
  // A repo-relative SKILL.md, or "builtin:" for the generic skill shipped in
  // this package's skills/ directory (see skillInstruction in phases/workflow-prompt.ts).
  skillPath: z.string().optional(),
  revisionSkillPath: z.string().optional(),
  // Optional repo-relative file appended to the implement / revise prompt after
  // the skill — operator rules on top of a built-in skill without forking it.
  skillOverlayPath: z.string().optional(),
  revisionSkillOverlayPath: z.string().optional(),
  prompt: z.string().optional(),
  model: z.string().optional(),
  maxTurns: z.coerce.number().int().positive().optional(),
  maxDurationMs: z.coerce.number().int().positive().optional(),
  // Per-repo opt-out for the review phase (falls back to the global default).
  reviewEnabled: z.boolean().optional(),
  // Per-repo reviewer identity; falls back to the global value.
  reviewerLogin: z.string().optional(),
  // Owner standing authorization for this repo's dependency batch issue. true: file it
  // already carrying the trigger label and the production grant label (`prodGrantLabel`).
  // "develop-only": file it with the trigger label and `dev-only`, so it builds and stays
  // out of production. Opt-in per repo, default OFF: the batch is filed unapproved, and
  // nothing builds until a person approves it.
  dependencyPreApproved: z.union([z.boolean(), z.literal("develop-only")]).optional(),
  // This repo is ours: with `otel.text` on, what its build sessions print may be sent with their step lines
  // (docs/activity.md). Per repo only, with no global default. Unset: nothing it prints is sent.
  activityText: z.boolean().optional(),
  // GitHub logins (case-insensitive) whose `approved` label counts on this repo. Unset or empty: any actor's does.
  trustedActors: z.array(z.string().min(1)).optional(),
  // The skills this repo's copy follows when skillSync is on, in place of
  // skillSync.skills. [] opts the repo out of skill sync.
  skillSyncSkills: z.array(z.string()).optional(),
  // RETIRED and refused: a human-lane repo (registry lane `human`) is not a Foreman repo. The key is
  // read only so a leftover entry fails config load (see the refinement below) instead of being dropped.
  syncOnly: z.unknown().optional(),
}).superRefine((entry, ctx) => {
  if (entry.syncOnly !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["syncOnly"],
      message: `repo "${entry.name}": \`syncOnly\` is no longer supported. Human-lane repos are not Foreman repos: remove this entry from the config.`,
    });
  }
});

export const configSchema = z.object({
  // --- The repo ---
  // Single-repo mode sets these at the top level. With repos[], each entry sets
  // its own; the ones marked "falls back" use the top-level value when an entry
  // leaves them out, the rest apply only to the entry that sets them.

  // Path to the repo's local clone. Single-repo mode only; ignored when repos[] is set.
  repoPath: z.string().default("."),
  // GitHub `owner/repo`. Omitted, it is read from the clone's git remote.
  githubRepo: z.string().optional(),
  // The label that authorizes an issue to be built. Applying it starts the build.
  triggerLabel: z.string().default("approved"),
  // The branch feature PRs target, where review merges.
  baseBranch: z.string().default("develop"),
  // The branch promotion PRs target; branch sync merges it back into baseBranch.
  productionBranch: z.string().default("main"),
  // LEGACY (#208). Nothing is built on this branch any more; a PR whose head equals it is still
  // Foreman-owned so PRs open at the cutover drain. Removed once no repo has an open one.
  featureBranch: z.string().default("features"),
  // Every issue is built on its own branch `<branchPrefix><issue>-<slug>` cut from baseBranch.
  // A PR is Foreman-owned iff its head starts with this (or equals the legacy featureBranch).
  branchPrefix: z.string().default("foreman/"),
  // The implement skill: a repo-relative SKILL.md, or "builtin:" for skills/implement/.
  skillPath: z.string().optional(),
  // The revise skill: a repo-relative SKILL.md, or "builtin:" for skills/revise/.
  revisionSkillPath: z.string().optional(),
  // A repo-relative file appended to the implement prompt after the skill.
  // Configured but unreadable, the session is not started.
  skillOverlayPath: z.string().optional(),
  // The same, for the revise prompt.
  revisionSkillOverlayPath: z.string().optional(),
  // A full custom implement prompt in place of the built-in one, sent as written with no
  // placeholder substitution (docs/skills.md "Prompt template variables"). The overlay, review
  // bar and branch protocols are still appended.
  prompt: z.string().optional(),

  // --- Multi-repo ---

  // One entry per repo: `{ name, repoPath, ... }` plus any key marked per repo.
  // When set, the top-level repoPath is ignored.
  repos: z.array(repoEntrySchema).optional(),

  // --- Global settings ---

  // A second settings file for this one to be joined with: a path (absolute, `~/`, or
  // relative to this file). One block may be split across the two; a list is one setting.
  // A setting in both is refused, and so is a file that is missing. Only the main file,
  // the one the Foreman is started with, may name one. Additive + OSS-safe: unset by default.
  settingsFile: z.string().min(1).optional(),
  // Removed: a deployment's own values (logins, repo names, MCP tool lists) go in
  // this file, which stays out of git. Set, it stops startup (see loadConfig).
  profile: z.unknown().optional(),
  // How often a poll cycle starts.
  pollIntervalMs: z.coerce.number().int().positive().default(300_000),
  // A poll interval of its own for named lanes, in milliseconds, keyed by lane name
  // (`reconcile`, `review`, `verify`, `release`, `build`, `branch-sync`, `dependabot`,
  // `unstick`, or a custom stage's id). A lane not listed polls on
  // `pollIntervalMs`, so an existing config changes nothing. Slow a lane whose work
  // changes rarely (branch sync, dependabot) to spend fewer GitHub calls while idle;
  // the lanes that start sessions keep the short interval. Additive + OSS-safe.
  laneIntervalsMs: z.record(z.string().min(1), z.coerce.number().int().positive()).default({}),
  // Modules that register Foreman plugins at startup (docs/plugins.md): each entry is a
  // path (absolute, `~/`, or relative to the config file) or a package name, dynamically
  // imported once at startup; its default export is a plugin, a list of them, or a
  // function returning either. A module that fails to load is logged and skipped, so the
  // Foreman runs without it. Changing the list takes a restart. Additive + OSS-safe:
  // empty by default.
  plugins: z.array(z.string().min(1)).default([]),
  // How a plugin's change signal (a plugin filling the `changeSignal` role,
  // docs/plugins.md) is used. With no such plugin none of this does anything and the
  // Foreman polls as it always did. Additive + OSS-safe.
  changeSignal: z.object({
    // A repo the signal calls quiet is checked anyway at least this often, so a missed
    // webhook delays work by at most this long.
    forceCheckMs: z.coerce.number().int().positive().default(300_000),
    // Lanes that skip a pass for a quiet repo until its forced check. Only lanes whose
    // work is a function of GitHub's state belong here: `branch-sync` and `dependabot`
    // by default. A lane that acts on the clock (verify and release back-offs, unstick)
    // should not be listed.
    lanes: z.array(z.string().min(1)).default(["branch-sync", "dependabot"]),
  }).prefault({}),
  // RETIRED, ignored. It capped how many repos ran their serial pass at once;
  // concurrency is now one loop per (repo, lane) — see src/lanes.ts — so there is
  // no whole-repo pass left to cap. A config that still sets it loads, with a
  // startup warning naming `maxConcurrentSessions`.
  maxConcurrentRepos: z.coerce.number().int().positive().optional(),
  // Optional fleet-wide ceiling on session stages running at once (review,
  // verify, revise, implement, release, custom). 0 = no ceiling, the default:
  // the lanes already bound the work at one item per repo per lane (see
  // [pipeline.md → Lanes](pipeline.md#lanes-stages-run-side-by-side)). Set it
  // only if the host cannot carry every busy lane's session at once. A stage
  // takes its repo's checkout lock first and a slot second, so a stage queued on
  // a checkout never sits on a slot, and a slot holder never waits on anything —
  // a capped fleet cannot deadlock. Reloaded live.
  maxConcurrentSessions: z.coerce.number().int().nonnegative().default(0),
  // Mark every configured repo checkout, and every directory a session runs in,
  // as trusted in Claude Code's global config ($CLAUDE_CONFIG_DIR/.claude.json,
  // else ~/.claude.json). Without trust a headless session silently ignores the
  // repo's .claude/settings.json and .mcp.json. Listing a repo here is the consent;
  // set false to manage Claude Code trust yourself.
  // Env strings parsed as for reviewLabelReconcile: "false"/"0"/"no"/"off" turn it off.
  trustManagedRepos: z.preprocess(
    (v) => (typeof v === "string" ? !/^(0|false|no|off)$/i.test(v.trim()) : v),
    z.boolean(),
  ).default(true),
  // On by default since 2026-11-28 (EM#3300; production ran fenced from 2026-11-26). Start every builder session
  // (implement, revise, custom stage) inside a bubblewrap fence
  // (src/session/confine.ts). A fenced session sees its checkout, a scratch home of its own and the Claude
  // sign-in (read-only), never the host home's SSH keys, Doppler login or other sessions' transcripts. Git in
  // it pushes over HTTPS with the session's GitHub token: GitHub SSH remotes are rewritten, and the host's
  // user.name and user.email are copied in. On, the daemon also sweeps leftover scratch homes
  // (<state>/session-homes) at start, refuses to start (exit 78) when bubblewrap cannot start a sandbox on the
  // host or github.com does not resolve inside it, and refuses a sessionEnv naming HOME, CLAUDE_CONFIG_DIR or SSH_AUTH_SOCK. The host's Playwright browsers
  // (~/.cache/ms-playwright) are carried in read-only, so e2e and Lighthouse runs find them. A repo MCP server whose
  // files live outside its checkout cannot start in the fence. Not per repo: an unfenced repo keeps the
  // exposure. The bwrap binary comes from AI_AGENT_CONFINE_BWRAP (default `bwrap`).
  // Env strings: "true"/"1"/"yes"/"on" or "false"/"0"/"no"/"off"; anything else stops the start.
  confineSessions: z.preprocess(
    (v) => (typeof v === "string" ? (/^(1|true|yes|on)$/i.test(v.trim()) ? true : /^(0|false|no|off)$/i.test(v.trim()) ? false : v) : v),
    z.boolean(),
  ).default(true),
  // Onboard a repo before its first piece of work: on start-up and on every
  // repo a config reload adds, create the labels the Foreman runs on that the
  // repo is missing (the trigger label, every lifecycleLabels value and
  // github.blockedLabel — the set `npm run labels:install` creates). Read, then
  // create only; an existing label is never edited or deleted. No lane runs on
  // the repo until it succeeds; a failure is retried on the next pass. Set false
  // to manage the labels yourself.
  // Env strings parsed as for reviewLabelReconcile: "false"/"0"/"no"/"off" turn it off.
  onboarding: z.preprocess(
    (v) => (typeof v === "string" ? !/^(0|false|no|off)$/i.test(v.trim()) : v),
    z.boolean(),
  ).default(true),
  // How many approved issues one build claims. The Foreman picks them before
  // the session — priority tier (github.priorityLabels), then oldest — hands the
  // session only those, and claims only those; the rest stay queued (todo, on
  // the Foreman). Default 1: per repo, one issue is built at a time, as one is
  // reviewed and one deployed at a time. Raise it to let one session choose
  // among several and build one of them.
  buildBatchSize: z.coerce.number().int().positive().default(1),
  // Hold a repo's next build until its last merge has passed dev verification,
  // not just merged. One issue is in flight per repo, from build to verified on
  // dev, so a fix the verification calls for lands before the next issue is
  // built on top. A merge whose verification waits on a person (attempts spent),
  // on a named time, or on a tooling hold past toolingHoldLimitMs frees the
  // repo. No effect without an SRE (srePath).
  // Env strings parsed as for reviewLabelReconcile: "false"/"0"/"no"/"off" turn it off.
  buildWaitsForDevVerify: z.preprocess(
    (v) => (typeof v === "string" ? !/^(0|false|no|off)$/i.test(v.trim()) : v),
    z.boolean(),
  ).default(true),
  // How long a merge's dev verification may stay on a tooling hold (the
  // verifier or its checker could not run: a TOOLING_HOLDS slug, deferred and
  // never charged) before it stops holding the repo. Measured from the first
  // such hold on the PR, which is recorded, so a restart keeps the age. Past
  // it the issue is blocked once with the slug, PR and age; it no longer holds
  // the next build, other merges are verified before it, and it is still
  // re-asked, uncharged, until the verifier returns a verdict.
  toolingHoldLimitMs: z.coerce.number().int().positive().default(7_200_000),
  // Every wait before the Foreman tries something again — declined issues,
  // failed verifications, an unavailable reviewer, failing repos, upstream
  // limits, gh retries — each exponential and tunable. See src/backoff.ts and
  // docs/configuration.md. The old top-level `skipBackoffMs`,
  // `upstreamBackoffBaseMs` and `upstreamBackoffCapMs` are still read into it.
  backoff: backoffConfigSchema,
  // The agent CLI builder sessions run on, and how it says it has refused work
  // (a usage, token or rate limit) rather than failed: `name`,
  // `refusalPatterns`, `refusalExitCodes`, `resetPattern`. A refusal is never
  // charged to a retry and pauses that runner daemon-wide until the limit
  // lifts; the EM's unstick calls are read the same way. Claude's by default.
  // See src/refusal.ts.
  runner: runnerConfigSchema,
  // How long a repo's open-issue snapshot stays warm. The discovery phases each
  // used to run their own `gh issue list` against the same repo — six GraphQL
  // requests per repo per cycle, which at 20 repos on a 60s poll blew GitHub's
  // 5,000/hour GraphQL ceiling and left the token permanently exhausted. One
  // snapshot per repo per cycle serves all six. Must stay BELOW pollIntervalMs
  // so each cycle sees fresh data; the default is half the shipped 60s floor.
  // Set to 0 to disable caching and restore one live query per lookup.
  // Additive + OSS-safe: an existing .ai-agent.json needs no new key.
  issueCacheTtlMs: z.coerce.number().int().nonnegative().default(30_000),
  // Page cap for that snapshot. It must exceed a repo's OPEN issue count, which
  // is larger than any single label slice the old per-label queries fetched —
  // hence 500 rather than the previous 100. Truncation is logged, never silent.
  issueSnapshotLimit: z.coerce.number().int().positive().default(500),
  // Most turns an implement or revise session may take. Per repo too.
  maxTurns: z.coerce.number().int().positive().default(30),
  // Longest an implement or revise session may run before it is stopped. Per repo too.
  maxDurationMs: z.coerce.number().int().positive().default(3_600_000),
  // Model for the implement/revise phases, cascading to every repo that does not
  // set its own. Omit to let the Claude CLI pick its default. Global because the
  // model is a spend/quality dial for the whole fleet, not a per-repo trait —
  // without the cascade the only way to move the fleet is to edit all 20 entries.
  model: z.string().optional(),
  // The tools an implement or revise session may use.
  allowedTools: z.array(z.string()).default(["Read", "Write", "Edit", "Bash", "Glob", "Grep"]),
  // MCP client config handed to implement/revise sessions (`--mcp-config`), so a
  // builder can check its assumptions against real data before it builds instead
  // of learning them at review. Every server in it is added to the builder's
  // allowed tools — so put READ-ONLY servers in it and nothing else. Optional and
  // inert when unset or when the file does not exist. Additive + OSS-safe.
  builderMcpConfig: z.string().optional(),
  // Env var names a Claude session inherits from the daemon, on top of the
  // essentials every session gets (SESSION_ENV_ESSENTIALS in session/env.ts). Nothing
  // else from the daemon's env reaches a session: the production daemon runs
  // under `doppler run`, and on 2026-10-01 a session that listed its env printed
  // FOREMAN_GITHUB_TOKEN into its transcript. Allowlist, not denylist — a suffix
  // denylist misses names like SYSTEM_SUDO_PW and WORKER_POSTGRES_URL. One list
  // for the fleet, never per repo. May not name a GitHub token (see loadConfig).
  sessionEnv: z.array(z.string()).default([]),
  // Daemon log format.
  logFormat: z.enum(["json", "text"]).default("text"),
  // Daemon log level.
  logLevel: z.enum(["debug", "info", "warn", "error"]).default("info"),

  // --- Review phase ---
  // Additive + OSS-safe: reviewEnabled defaults to false, so a vanilla
  // .ai-agent.json keeps the original reconcile/revise/implement/sync/promote
  // behavior with no review step. We opt in via our own .ai-agent.json.
  //
  // The review phase hands each PR to the Tech Lead (techLeadPath), which runs
  // under TECHLEAD_GITHUB_KEY (reviewer attribution).

  // The EM checkout. The unstick stage runs `bin/em.mjs unstick` here (cwd) for
  // stuck work, whether or not Paperclip is on; unset, that stage does nothing.
  // The handoff-contract reader (bin/read-handoff-contract.mjs) and the SRE's
  // spec mirror also read from it. Review no longer does: it runs through the
  // Tech Lead, never a Claude session in this directory.
  emRepoPath: z.string().optional(),
  // GitHub login @-mentioned when the EM cannot be reached for a stuck hold (foreman#105).
  // Unset = no one is mentioned: the hold stays at its failed cap and the log says so.
  unstickEscalationOwner: z.string().min(1).optional(),
  // The name issue bodies give the epic tracker in `<label> #N` references (the
  // `## References` convention). When an issue closes in production, each epic it
  // names raises `epic-ready-to-close` to the EM. Unset = no epic is read or raised. With `epicRepo` also set, an approved epic there with no child raises `epic-decompose` (docs/em-coordination.md §3).
  epicRefLabel: z.string().min(1).optional(),
  // The repo the epics `epicRefLabel` names live in (`owner/name`). An epic closed there is never asked about:
  // the epic-close ask goes only for an epic still open. Unset = open or closed is not checked.
  epicRepo: z.string().min(1).optional(),
  // The label that grants an issue a production release (a dependency batch on a
  // `dependencyPreApproved` repo is filed carrying it). Fleet-wide.
  prodGrantLabel: z.string().min(1).default(DEFAULT_PROD_GRANT_LABEL),
  // The Tech Lead (slashbin_ai_tech_lead, EM#427): when set, each
  // review runs through it — Codex judges, its code posts and merges.
  // It exits 3 when it cannot take the review and nothing was written; the PR
  // waits and the review retries after a backoff wait. Unset = no review runs.
  techLeadPath: z.string().optional(),
  // The SRE (slashbin_ai_sre, EM#440/#441): when set, review ends at
  // the merge (issue → lifecycleLabels.prMerged) and the `verify` stage runs
  // `bin/sre.mjs verify` for each merged PR, moving its issues to prApproved.
  // Unset = no verify stage: the review run verifies and labels as before.
  srePath: z.string().optional(),
  // The QA agent (slashbin_ai_qa): when set, a PR the SRE's dev verify
  // passes in a `qaRepos` repo is also checked once by `bin/qa.mjs check`, and the
  // result is posted on the PR as "## QA Report (report-only)". It never gates:
  // the card moves to prApproved first and nothing waits on QA. Unset = no QA.
  // Needs `emRepoPath` and `qaSecretsRunner` (which supplies DEV_SESSION_MINT_KEY and the registry
  // bearer, `qaBearerKey`).
  qaPath: z.string().optional(),
  // GitHub repos (owner/name) QA applies to. Default none. Override: covered even when QA says no.
  // Any other repo is covered when `bin/qa.mjs covers --repo R` exits 0 (EM#794).
  qaRepos: z.array(z.string()).default([]),
  // The script in the EM checkout (relative to emRepoPath) that runs QA's dev check
  // with its secrets, DEV_SESSION_MINT_KEY and the registry bearer (`qaBearerKey`), handed to
  // that child alone. The local check and the `covers`
  // question get the bearer only. Unset = the dev and local checks report `errored` instead of running.
  qaSecretsRunner: z.string().min(1).optional(),
  // The registry bearer's key for the runner's --keys, as `NAME` or `NAME@project` (a pin lists
  // that one Doppler project instead of every one). It lives only in `prd`.
  qaBearerKey: z.string().min(1).default("EM_SLASHBIN_MCP_ROUTER_BEARER"),
  // Whether QA gates delivery. false (default) = report-only: the card advances on the
  // SRE's pass and QA is posted after. true = QA runs BEFORE the advance: PASS advances,
  // FAIL (a regression) takes the visual-QA rework path, HELD or a crash holds the card
  // like an SRE hold. Needs `qaPath`. A config flip, reversible.
  qaGate: z.boolean().default(false),
  // QA before the merge (EM#923: development, code review, then QA; the SRE never sees what QA
  // fails). true = for a `qaRepos` repo the Tech Lead approves WITHOUT merging, QA runs
  // `bin/qa.mjs check --local` on the approved head (it boots the PR itself; only the registry bearer), and only
  // a PASS has the Tech Lead merge; the SRE's dev verify follows. A FAIL goes back to the builder.
  // Supersedes `qaGate`/the report-only run for those repos. false (default) = unchanged.
  // Needs `qaPath` and `techLeadPath`. A config flip, reversible.
  qaBeforeMerge: z.boolean().default(false),
  // The release stage's ceiling on one `sre.mjs deploy`: a pre-deploy Codex
  // run and a prod-verification Codex run of up to 40 min each, plus the merge
  // and the deploy wait. The Foreman kills the deploy only past this; a deploy
  // killed after its merge is finished on the next pass from the saved state.
  // Default 2 h.
  sreDeployMaxDurationMs: z.coerce.number().int().positive().default(7_200_000),
  // Run the review stage. Off by default; per repo too, where it wins.
  reviewEnabled: z.boolean().default(false),
  // Model for review sessions, independent of `model`. Omit for the CLI default.
  reviewModel: z.string().optional(),
  // Where the review session finds the service repo's code.
  //
  // The session's cwd is the EM repo, so it does NOT have the code it is
  // reviewing, and nothing ever told it where to get it. Left to improvise,
  // every run `git clone`d into /tmp under a name it invented (sbc1006, js520,
  // shipping_rev, cli-review-2 …) and never removed it. /tmp here is a
  // tmpfs with a HARD CAP of 1,048,576 inodes; a review clone plus its
  // node_modules is 40k-95k of them, and 140 such clones exhausted the cap on
  // 2026-09-12 — at 84% of BYTES, so every `df -h` looked healthy. Once inodes
  // are gone no agent can run at all, because Claude Code creates an output
  // file before each command; two Foreman runs failed that morning purely
  // because their sessions could not write.
  //
  // So: one managed checkout per repo, on the root filesystem (66M inodes)
  // rather than the tmpfs, at a path the Foreman owns and can therefore also
  // delete. Reused across cycles — the expensive part is node_modules, not the
  // clone — and removed when the repo's queue empties (see releaseReviewCheckout).
  reviewCheckoutRoot: z.string().default("~/.foreman/review-checkouts"),
  // The review skill is long-running (it polls Railway deploys during dev verify),
  // so it gets a much larger turn/duration budget than implement/revise.
  reviewMaxTurns: z.coerce.number().int().positive().default(200),
  // Longest a review session may run before it is stopped.
  reviewMaxDurationMs: z.coerce.number().int().positive().default(3_600_000),
  // After a review run, set the issue's outcome label from the run's own
  // FOREMAN_REVIEW trailer when the skill merged the PR but left the issue at
  // `pr under review`. Defaults to true.
  //
  // Default-on is safe for existing deployments because the reconciler is a
  // REPAIR, not a policy: it only writes when the expected label is absent, only
  // for an issue a merged PR provably closed, and only to the label the run
  // itself reported. A skill that labels correctly never reaches the write — the
  // behavior of a healthy pipeline is bit-for-bit unchanged. Set false to keep
  // the label a strictly agent-owned act.
  //
  // NOT z.coerce.boolean(): env vars arrive as strings and Boolean("false") is
  // true, so coercion would silently ignore the one value anyone disabling this
  // would actually type.
  reviewLabelReconcile: z.preprocess(
    (v) => (typeof v === "string" ? !/^(0|false|no|off)$/i.test(v.trim()) : v),
    z.boolean(),
  ).default(true),
  // The review session's tools: file and shell tools, plus any MCP servers
  // (`mcp__<server>__*`) your fleet's review needs. Default the file and shell tools only.
  reviewAllowedTools: z.array(z.string()).default(["Read", "Write", "Edit", "Bash", "Glob", "Grep", "WebFetch"]),
  // GitHub login the review runs as — used by the freshness guard to detect a
  // review already posted for the current PR head (avoids re-review loops).
  // No default. Unset, the guard counts a verdict by ANY reviewer as current,
  // so a missing login can suppress a review but never loop one. Per-repo
  // override supported.
  reviewerLogin: z.string().optional(),
  // Fleet default for the per-repo `trustedActors`; a repo's own list replaces it. Unset or empty: any actor's counts.
  trustedActors: z.array(z.string().min(1)).optional(),

  // --- Pipeline ---

  // The names of the labels that carry a PR through its lifecycle (the block
  // below). Set any subset; the rest keep their defaults. (prefault, not
  // default: zod 4 returns a `default` value without parsing it, so an omitted
  // block would arrive as {} with none of the names filled in.)
  lifecycleLabels: lifecycleLabelsSchema.prefault({}),

  // The stages the Foreman runs (see src/stages.ts), grouped into lanes
  // (src/lanes.ts): revise+implement form the `build` lane, promote+release the
  // `release` lane, every other built-in a lane of its own, and each (repo, lane)
  // pair polls on its own loop. Order matters only inside a lane. Omitted, it is
  // the ten built-ins in order; `release` runs only when both srePath and
  // techLeadPath are set and is skipped with a startup warning otherwise. Listing
  // `release` explicitly without both is refused at startup. A custom stage is
  // `{ id, skillPath }`: one Claude session on that skill, in the lane of the
  // built-in listed after it (its own lane when last); a blocked verdict holds the
  // rest of that lane only. Global, never per repo — the stages hand work to each
  // other by label, one pipeline for the fleet.
  stages: stagesSchema,

  // The other GitHub names the Foreman reads and writes: the blocked label, the
  // priority labels, the dependency-PR branch prefixes, and the titles and
  // signature of the PRs and issues it files. Set any subset; each default is
  // what the Foreman always used. Global, like lifecycleLabels. See
  // [GitHub conventions](#github-conventions-github).
  github: githubConventionsSchema,

  // Where the Foreman's work comes from: the id of the work-source plugin that
  // selects issues and records their moves. `github` (default) is GitHub issues,
  // the only one today; any other value turns GitHub off, and the Foreman refuses
  // to start until a plugin of that id is installed.
  workSource: z.string().min(1).default("github"),

  // Where the Foreman's PRs, branches, merges, comments and labels live: the id
  // of the code-host plugin. `github` (default) is the only one today; any other
  // value turns GitHub's code host off, and the Foreman refuses to start until a
  // plugin of that id is installed.
  codeHost: z.string().min(1).default("github"),

  // The optional Paperclip board mirror, off unless `enabled` (docs/paperclip.md).
  // Global, never per repo: one Foreman is one Paperclip agent. prefault for
  // the same reason as above.
  paperclip: paperclipConfigSchema.prefault({}),

  // Keep each repo's skill copies on a golden source, one approved issue at a
  // time, off unless `enabled` (docs/skill-sync.md). prefault for the same
  // reason as above.
  skillSync: skillSyncConfigSchema.prefault({}),

  // --- Dependabot ---
  // The Dependabot stage's selection. Global, like `github`. `securityOnly` (default
  // true) batches and lands only security updates: a Dependabot PR is one iff a
  // package it bumps has an OPEN Dependabot alert on the repo. Other version-update
  // PRs are left alone (not batched, merged or closed). It also puts open critical
  // and high alerts that have a published fix into the same issue
  // (docs/pipeline.md, stage 9). When the alerts API cannot be read (404 with alerts
  // disabled, a network error) the cycle batches nothing. Set
  // `{ "securityOnly": false }` to batch every Dependabot PR.
  dependabot: z.object({
    // Batch and land only security updates: a Dependabot PR is one iff a package it
    // bumps has an OPEN Dependabot alert on the repo. Other version-update PRs are
    // left alone (not batched, merged or closed). When the alerts API cannot be read
    // (404 with alerts disabled, a network error) the cycle batches nothing. Set false
    // to batch every Dependabot PR, as before.
    securityOnly: z.boolean().default(true),
  }).prefault({}),

  // --- Metrics ---
  // The metrics observer plugin (docs/metrics.md): a log of each work item's lifecycle
  // stage advances in a local SQLite file, read back with `npm run metrics:report`.
  // Global. Off unless `enabled`.
  metrics: z.object({
    // Record lifecycle events. Off by default.
    enabled: z.boolean().default(false),
    // The SQLite file. Omitted: `foreman-metrics.db` in the Foreman's state directory.
    // A leading `~` is expanded.
    path: z.string().min(1).optional(),
    // Days of events kept; older rows are deleted at start and at most hourly after.
    retentionDays: z.number().int().min(1).default(90),
  }).prefault({}),

  // --- OpenTelemetry ---
  // The otel observer plugin (docs/otel.md): one trace per agent session over OTLP/HTTP.
  // Global. Off unless `enabled`. The destination and credentials are the standard
  // OTEL_EXPORTER_OTLP_* environment variables, never this file.
  otel: z.object({
    // Export session traces. Off by default.
    enabled: z.boolean().default(false),
    // The `service.name` on every span.
    serviceName: z.string().min(1).default("foreman"),
    // Also send one line per step of every session, through a local queue (docs/activity.md). Needs `enabled`. Off by default.
    activity: z.boolean().default(false),
    // Also send what commands print, with secrets removed, for fenced sessions in repos marked `activityText`.
    // Needs `activity`. Off by default.
    text: z.boolean().default(false),
    // Also send the Foreman's own log, as the wording in its source with the variable parts left out.
    // Needs `activity`. Off by default.
    serviceLog: z.boolean().default(false),
  }).prefault({}),

  // --- Work board ---
  // The work-board observer plugin (docs/work-board.md): the Foreman's live state, sent as signed messages.
  // Global. Off unless `enabled`. The destination and signing key are environment variables, never this file.
  workBoard: z.object({
    // Send snapshots, changes and heartbeats. Off by default.
    enabled: z.boolean().default(false),
  }).prefault({}),

  // --- Work requests ---
  // The work-requests observer plugin (docs/work-requests.md): asks an agent for the action a card needs.
  // Global. Off unless `enabled`. The service's address and key are environment variables, never this file.
  workRequests: z.object({
    // Ask and close requests. Off by default.
    enabled: z.boolean().default(false),
    // The agent to ask, by its name in the service, for each stage it must act at. A stage left out asks nobody;
    // `deployFailed` (a failed dev deploy) left out asks the `blocked` agent.
    to: z.partialRecord(z.enum(WORK_REQUEST_NEEDS), z.string().trim().min(1)).default({}),
  }).prefault({}),
});

// --- Types ---

export interface DependabotConfig { readonly securityOnly: boolean }

/** The metrics observer's settings (`metrics` block). */
export interface MetricsConfig { readonly enabled: boolean; readonly path?: string; readonly retentionDays: number }

/** The OpenTelemetry observer's settings (`otel` block). */
export interface OtelConfig { readonly enabled: boolean; readonly serviceName: string; readonly activity: boolean; readonly text: boolean; readonly serviceLog: boolean }

/** The work-board observer's settings (`workBoard` block). */
export interface WorkBoardConfig { readonly enabled: boolean }

/** The work-requests observer's settings (`workRequests` block). */
export interface WorkRequestsConfig { readonly enabled: boolean; readonly to: Readonly<Partial<Record<WorkRequestNeed, string>>> }


/** Configured names of the lifecycle labels. See `lifecycleLabelsSchema`. */
export type LifecycleLabels = Readonly<z.infer<typeof lifecycleLabelsSchema>>;


/**
 * The lifecycle labels a config that omits `lifecycleLabels` resolves to. Built
 * from the schema, so it cannot drift from the defaults `loadConfig` applies.
 */
export function defaultLifecycleLabels(): LifecycleLabels {
  return Object.freeze(lifecycleLabelsSchema.parse({}));
}

/** The label that keeps an issue's work out of production, whatever grant it also carries. */
export const DEV_ONLY_LABEL = "dev-only";

/** What a repo's dependency batches are authorized to do: build and release, build only, or neither. */
export type DependencyPreApproval = boolean | "develop-only";

/**
 * Fully resolved per-repo config. Contains both repo-specific settings and
 * global settings, so downstream functions only need this one type.
 * This is also the unit of work — one daemon per repo just uses one RepoConfig.
 */
export interface RepoConfig {
  name: string;
  repoPath: string;
  githubRepo: string;
  triggerLabel: string;
  baseBranch: string;
  /** Branch promotion PRs target; sync PRs merge it back into baseBranch. */
  productionBranch: string;
  /** LEGACY (#208): a head equal to it is still Foreman-owned; nothing new is pushed to it. */
  featureBranch: string;
  /** Prefix of every Foreman-owned per-issue branch (`<branchPrefix><issue>-<slug>`). */
  branchPrefix: string;
  /** Repo-relative skill path, or "builtin:" for the skill shipped in skills/. */
  skillPath?: string;
  revisionSkillPath?: string;
  /** Repo-relative file appended to the implement prompt after the skill. */
  skillOverlayPath?: string;
  /** Repo-relative file appended to the revise prompt after the skill. */
  revisionSkillOverlayPath?: string;
  prompt?: string;
  model?: string;
  maxTurns: number;
  maxDurationMs: number;
  allowedTools: string[];
  /** Absolute path of the builder MCP config, when one is configured. */
  builderMcpConfig?: string;
  /** Daemon env names a session inherits on top of the essentials — the global value. */
  sessionEnv: string[];
  /** Start builder sessions inside the bubblewrap fence: the global `confineSessions`, never per repo. */
  confineSessions: boolean;
  // Whether the review phase runs for this repo (resolved from per-repo override
  // or the global reviewEnabled default).
  reviewEnabled: boolean;
  /** Reviewer login for the freshness guard (per-repo, else global). */
  reviewerLogin?: string;
  // File the dependency batch issue pre-approved. Per-repo opt-in, default false.
  dependencyPreApproved: DependencyPreApproval;
  /** What this repo's build sessions print may be sent with their step lines (`otel.text`). Only a `repos` entry can set it. */
  activityText?: boolean;
  /** Logins whose `approved` label counts here (case-insensitive); undefined or empty: any actor's. */
  trustedActors?: readonly string[];
  /** The fleet-wide Dependabot selection — the global value. */
  dependabot: DependabotConfig;
  /** The metrics observer's settings — the global value. */
  metrics: MetricsConfig;
  /** The OpenTelemetry observer's settings — the global value. */
  otel: OtelConfig;
  /** The work-board observer's settings — the global value. */
  workBoard: WorkBoardConfig;
  /** The work-requests observer's settings — the global value. */
  workRequests: WorkRequestsConfig;
  /** This repo's own skill-sync list; undefined follows skillSync.skills, [] opts out. */
  skillSyncSkills?: readonly string[];
  /** The fleet-wide lifecycle labels — the global value, never a per-repo one. */
  lifecycleLabels: LifecycleLabels;
  /** The fleet-wide GitHub conventions (`github` block) — the global value. */
  github: GithubConventions;
  /** The epic label in `<label> #N` issue references — the global value; undefined = no epic parsing. */
  epicRefLabel?: string;
  epicRepo?: string;
  /** The production grant label — the global value. */
  prodGrantLabel: string;
}

/**
 * Top-level daemon config. Contains resolved repos and daemon-level settings.
 * Use `config.repos[i]` to get the RepoConfig for each repo.
 */
export interface AgentConfig {
  repos: readonly RepoConfig[];
  /**
   * Every configured repo, even when `--repo` narrowed `repos` to one. Set only
   * by the CLI's narrowing; absent means `repos` is the whole list. A hold on
   * another repo's issue is recorded under that repo's state, which needs its name.
   */
  allRepos?: readonly RepoConfig[];
  pollIntervalMs: number;
  /** Per-lane poll interval overrides; a lane not listed uses `pollIntervalMs`. Optional: a hand-built test config means none. */
  laneIntervalsMs?: Readonly<Record<string, number>>;
  /** Module specifiers of external plugins, imported at startup (docs/plugins.md). Optional: a hand-built config means none. */
  plugins?: readonly string[];
  /** Change-signal settings; used only when a plugin fills the role. Optional: a hand-built config means the defaults. */
  changeSignal?: Readonly<{ forceCheckMs: number; lanes: readonly string[] }>;
  /** Retired (lanes replaced it); kept only so the startup warning can name it. */
  maxConcurrentRepos?: number;
  /** Fleet-wide ceiling on concurrent session stages; 0 = none (default). */
  maxConcurrentSessions: number;
  /** Trust each managed checkout in Claude Code's global config (default true). */
  trustManagedRepos: boolean;
  /** Fence every builder session in bubblewrap (src/session/confine.ts; default false). */
  confineSessions: boolean;
  /** Create a repo's missing labels before its first lane pass (onboarding.ts). */
  onboarding: boolean;
  /** Most approved issues one build claims and hands its session (default 1). */
  buildBatchSize: number;
  /** Hold a repo's next build until its last merge passes dev verification (default true). */
  buildWaitsForDevVerify: boolean;
  /** How long a dev verification may stay on a tooling hold before it stops holding the repo (default 2 h; slashbin-ai-foreman#350). */
  toolingHoldLimitMs: number;
  /** Every back-off and retry limit (see src/backoff.ts). */
  backoff: BackoffConfig;
  /** The agent runner's name and how it signals a refusal (see src/refusal.ts). */
  runner: RunnerConfig;
  /** How long a repo's open-issue snapshot stays warm (default 30s; 0 disables). */
  issueCacheTtlMs: number;
  /** Page cap for the open-issue snapshot (default 500). */
  issueSnapshotLimit: number;
  logFormat: "json" | "text";
  logLevel: "debug" | "info" | "warn" | "error";
  /** Daemon env names a session inherits on top of the essentials (see configSchema). */
  sessionEnv: string[];

  // --- Review phase settings (shared across repos) ---
  // emRepoPath is the absolute path to the EM checkout (unstick stage's cwd).
  emRepoPath?: string;
  /** Login @-mentioned when the unstick stage gives up on a hold; undefined = the give-up is only logged. */
  unstickEscalationOwner?: string;
  /** The epic label in `<label> #N` issue references; undefined = no epic parsing. */
  epicRefLabel?: string;
  epicRepo?: string;
  /** The label that grants an issue a production release. */
  prodGrantLabel: string;
  /** Absolute path to the Tech Lead checkout; undefined = Claude review only. */
  techLeadPath?: string;
  srePath?: string;
  /** Absolute path to the QA checkout; undefined = no QA report. */
  qaPath?: string;
  /** Repos QA applies to. */
  qaRepos: string[];
  /** EM-checkout-relative script that runs QA's dev check with its secret; undefined = the dev check errors. */
  qaSecretsRunner?: string;
  /** The registry bearer's runner key, `NAME` or `NAME@project` (see configSchema). */
  qaBearerKey: string;
  /** QA gates the advance to prApproved (see configSchema). */
  qaGate: boolean;
  /** QA runs on the PR head before the Tech Lead merges it (see configSchema). */
  qaBeforeMerge: boolean;
  /** Ceiling on one SRE deploy run (the release stage). */
  sreDeployMaxDurationMs: number;
  reviewModel?: string;
  reviewCheckoutRoot: string;
  reviewMaxTurns: number;
  reviewMaxDurationMs: number;
  reviewAllowedTools: string[];
  /** Global reviewer login; repos read their resolved `RepoConfig.reviewerLogin`. */
  reviewerLogin?: string;
  reviewLabelReconcile: boolean;
  lifecycleLabels: LifecycleLabels;
  github: GithubConventions;
  /** The stages each repo pass runs, in order. Defaults to the ten built-ins. */
  stages: readonly StageEntry[];
  /** The work-source plugin's id (default `github`). Optional so a hand-built test config means the default. */
  workSource?: string;
  /** The code-host plugin's id (default `github`). Optional so a hand-built test config means the default. */
  codeHost?: string;
  /** Paperclip mirror settings. Always present; `enabled` is false unless opted in. */
  paperclip: PaperclipConfig;
  /** Skill sync settings. Always present; `enabled` is false unless opted in. */
  skillSync: SkillSyncConfig;
  /** The Dependabot stage's selection (`dependabot` block). */
  dependabot: DependabotConfig;
  /** The metrics observer's settings (`metrics` block). */
  metrics: MetricsConfig;
  /** The OpenTelemetry observer's settings (`otel` block). */
  otel: OtelConfig;
  /** The work-board observer's settings (`workBoard` block). */
  workBoard: WorkBoardConfig;
  /** The work-requests observer's settings (`workRequests` block). */
  workRequests: WorkRequestsConfig;
}

// --- Helpers ---

/**
 * Names `sessionEnv` may not carry: the four `gh` reads a token from, and the
 * Foreman's, EM's, Tech Lead's and SRE's own, the work-request key included. A session's token is assigned, never inherited.
 */
const SESSION_ENV_FORBIDDEN: readonly string[] = [
  "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN",
  "FOREMAN_GITHUB_TOKEN", "EM_GITHUB_TOKEN", "TECHLEAD_GITHUB_KEY", "SRE_GITHUB_KEY", "FOREMAN_WORK_REQUESTS_KEY",
];

/** Names `sessionEnv` may not carry while `confineSessions` is on: each reaches the host past the fence. */
const SESSION_ENV_CONFINED: readonly string[] = ["HOME", "CLAUDE_CONFIG_DIR", "SSH_AUTH_SOCK"];

/**
 * The `origin` URL of a checkout, read from its git config files rather than by running `git remote
 * get-url` (config loading is synchronous, and a subprocess here would hold the event loop on every
 * reload; slashbin-ai-foreman#253). A linked worktree's `.git` is a file naming its gitdir, whose
 * `commondir` points at the config. Undefined when there is none.
 */
function originUrlOf(repoPath: string): string | undefined {
  const root = resolve(repoPath);
  let gitDir = resolve(root, ".git");
  if (statSync(gitDir).isFile()) {
    const m = readFileSync(gitDir, "utf-8").match(/^gitdir:\s*(.+)$/m);
    if (!m) return undefined;
    gitDir = resolve(root, m[1].trim());
  }
  const commonFile = resolve(gitDir, "commondir");
  const common = existsSync(commonFile) ? readFileSync(commonFile, "utf-8").trim() : "";
  const configDir = common ? (isAbsolute(common) ? common : resolve(gitDir, common)) : gitDir;
  let inOrigin = false;
  for (const raw of readFileSync(resolve(configDir, "config"), "utf-8").split("\n")) {
    const line = raw.trim();
    const section = line.match(/^\[\s*(\S+)(?:\s+"([^"]*)")?\s*\]/);
    if (section) { inOrigin = section[1].toLowerCase() === "remote" && section[2] === "origin"; continue; }
    const kv = inOrigin ? line.match(/^url\s*=\s*(.+)$/i) : null;
    if (kv) return kv[1].trim();
  }
  return undefined;
}

function inferGithubRepo(repoPath: string): string | undefined {
  try {
    const remote = originUrlOf(repoPath);
    if (!remote) return undefined;
    const match = remote.match(/github\.com[:/](.+?)(?:\.git)?$/);
    return match?.[1];
  } catch {
    return undefined;
  }
}

/** True when the release stage can run: it needs both the Tech Lead and the SRE. */
/**
 * The labels a repo must carry: its trigger, every lifecycle label, the blocked
 * label. The one selection rule — onboarding, `npm run labels:install` and
 * `npm run doctor` all read it from here.
 */
export function requiredLabels(repo: Pick<RepoConfig, "triggerLabel" | "lifecycleLabels" | "github" | "prodGrantLabel"> & { dependencyPreApproved?: DependencyPreApproval }): string[] {
  // The production grant label is not a lifecycle label (lifecycle labels get stripped as an issue moves);
  // a pre-approved repo files its dependency batches carrying it, and gh refuses a label that does not exist.
  // A develop-only repo files them carrying the hold label instead.
  const batch = repo.dependencyPreApproved === true ? [repo.prodGrantLabel]
    : repo.dependencyPreApproved === "develop-only" ? [DEV_ONLY_LABEL] : [];
  return [...new Set([repo.triggerLabel, ...Object.values(repo.lifecycleLabels), repo.github.blockedLabel, ...batch])];
}

/** True when the unstick stage can run: an enabled unstick plugin (the EM: `emRepoPath`). Independent of `paperclip.enabled`. */
export function unstickStageReady(config: AgentConfig): boolean {
  return enabledFor("unstick", config);
}

/** True when the release stage can run: it needs an enabled reviewer (approval) and deployer (deploy). */
export function releaseStageReady(config: AgentConfig): boolean {
  return enabledFor("deployer", config) && enabledFor("reviewer", config);
}

/**
 * The startup warning when the release stage is in the pipeline (the default
 * list carries it) but cannot run, so it is skipped every pass; null when it
 * runs or is not configured. An explicit `release` in `stages` without both
 * paths never gets here: loadConfig refuses it.
 */
export function releaseStageWarning(config: AgentConfig): string | null {
  if (!hasStage(config.stages, "release") || releaseStageReady(config)) return null;
  // Named by the key that turns each built-in agent plugin on: the reviewer (Tech Lead), the deployer (SRE).
  const missing = [!enabledFor("reviewer", config) && "techLeadPath", !enabledFor("deployer", config) && "srePath"].filter(Boolean).join(" and ");
  return `release stage skipped: ${missing} not set. Promote keeps its pre-release behaviour: it strips the ` +
    `authorization label when it lists an issue, and the release PR waits for a person to merge it and close its issues.`;
}

/** A config still setting the retired `maxConcurrentRepos` gets one startup line saying it does nothing now. */
export function concurrencyWarning(config: Pick<AgentConfig, "maxConcurrentRepos">): string | null {
  if (config.maxConcurrentRepos === undefined) return null;
  return `maxConcurrentRepos (${config.maxConcurrentRepos}) is ignored: every stage lane now runs one item per repo, ` +
    `all repos at once. Remove it; set maxConcurrentSessions to cap concurrent sessions instead.`;
}


/**
 * The config file `loadConfig` reads: `configPath` when given, else
 * `.ai-agent.json`, else `ai-agent.config.json`, in the working directory.
 * Undefined when none exists — `loadConfig` then runs on env and defaults alone.
 */
/** How long a lane sleeps between passes: its own interval when `laneIntervalsMs` names it, else `pollIntervalMs`. */
export function laneIntervalMs(config: Pick<AgentConfig, "pollIntervalMs" | "laneIntervalsMs">, lane: string): number {
  return config.laneIntervalsMs?.[lane] ?? config.pollIntervalMs;
}

export function findConfigFile(configPath?: string): string | undefined {
  const paths = configPath
    ? [resolve(configPath)]
    : [resolve(".ai-agent.json"), resolve("ai-agent.config.json")];
  return paths.find((p) => existsSync(p));
}

/** The settings `loadConfig` reads, as text: joined when the config file names a second one. Null with no config file. */
export function settingsText(configPath?: string): string | null {
  const p = findConfigFile(configPath);
  return p ? readSettings(p).text : null;
}


// --- Config Loading ---

/** The settings with the AI_AGENT_* overrides in `env` applied: what the schema parses. */
function withEnv(fileConfig: Settings, env: NodeJS.ProcessEnv): Settings {
  const merged = overlayEnv(fileConfig, env);
  const paperclip = leniencyForDisabled(merged.paperclip);
  const { paperclip: _raw, ...rest } = merged;
  return paperclip === undefined ? rest : { ...rest, paperclip };
}

/** Which value comes from `env` and which from the file, setting by setting. */
function overlayEnv(fileConfig: Settings, env: NodeJS.ProcessEnv): Settings {
  const merged = {
    settingsFile: fileConfig.settingsFile,
    repoPath: env.AI_AGENT_REPO_PATH ?? fileConfig.repoPath,
    githubRepo: env.AI_AGENT_GITHUB_REPO ?? fileConfig.githubRepo,
    triggerLabel: env.AI_AGENT_TRIGGER_LABEL ?? fileConfig.triggerLabel,
    pollIntervalMs: env.AI_AGENT_POLL_INTERVAL_MS ?? fileConfig.pollIntervalMs,
    laneIntervalsMs: fileConfig.laneIntervalsMs,
    plugins: fileConfig.plugins,
    changeSignal: fileConfig.changeSignal,
    maxConcurrentRepos: env.AI_AGENT_MAX_CONCURRENT_REPOS ?? fileConfig.maxConcurrentRepos,
    maxConcurrentSessions: env.AI_AGENT_MAX_CONCURRENT_SESSIONS ?? fileConfig.maxConcurrentSessions,
    trustManagedRepos: env.AI_AGENT_TRUST_MANAGED_REPOS ?? fileConfig.trustManagedRepos,
    confineSessions: env.AI_AGENT_CONFINE_SESSIONS ?? fileConfig.confineSessions,
    onboarding: env.AI_AGENT_ONBOARDING ?? fileConfig.onboarding,
    buildBatchSize: env.AI_AGENT_BUILD_BATCH_SIZE ?? fileConfig.buildBatchSize,
    buildWaitsForDevVerify: env.AI_AGENT_BUILD_WAITS_FOR_DEV_VERIFY ?? fileConfig.buildWaitsForDevVerify,
    toolingHoldLimitMs: env.AI_AGENT_TOOLING_HOLD_LIMIT_MS ?? fileConfig.toolingHoldLimitMs,
    backoff: mergeBackoff(fileConfig.backoff, {
      skipBackoffMs: fileConfig.skipBackoffMs,
      upstreamBackoffBaseMs: fileConfig.upstreamBackoffBaseMs,
      upstreamBackoffCapMs: fileConfig.upstreamBackoffCapMs,
    }, {
      skipBackoffMs: env.AI_AGENT_SKIP_BACKOFF_MS,
      upstreamBackoffBaseMs: env.AI_AGENT_UPSTREAM_BACKOFF_BASE_MS,
      upstreamBackoffCapMs: env.AI_AGENT_UPSTREAM_BACKOFF_CAP_MS,
    }, env),
    issueCacheTtlMs: env.AI_AGENT_ISSUE_CACHE_TTL_MS ?? fileConfig.issueCacheTtlMs,
    issueSnapshotLimit: env.AI_AGENT_ISSUE_SNAPSHOT_LIMIT ?? fileConfig.issueSnapshotLimit,
    skillPath: env.AI_AGENT_SKILL_PATH ?? fileConfig.skillPath,
    revisionSkillPath: fileConfig.revisionSkillPath,
    skillOverlayPath: fileConfig.skillOverlayPath,
    revisionSkillOverlayPath: fileConfig.revisionSkillOverlayPath,
    prompt: env.AI_AGENT_PROMPT ?? fileConfig.prompt,
    baseBranch: env.AI_AGENT_BASE_BRANCH ?? fileConfig.baseBranch,
    productionBranch: env.AI_AGENT_PRODUCTION_BRANCH ?? fileConfig.productionBranch,
    featureBranch: env.AI_AGENT_FEATURE_BRANCH ?? fileConfig.featureBranch,
    branchPrefix: env.AI_AGENT_BRANCH_PREFIX ?? fileConfig.branchPrefix,
    maxTurns: env.AI_AGENT_MAX_TURNS ?? fileConfig.maxTurns,
    maxDurationMs: env.AI_AGENT_MAX_DURATION_MS ?? fileConfig.maxDurationMs,
    model: env.AI_AGENT_MODEL ?? fileConfig.model,
    allowedTools: fileConfig.allowedTools,
    builderMcpConfig: env.AI_AGENT_BUILDER_MCP_CONFIG ?? fileConfig.builderMcpConfig,
    sessionEnv: fileConfig.sessionEnv,
    runner: fileConfig.runner,
    logFormat: env.AI_AGENT_LOG_FORMAT ?? fileConfig.logFormat,
    logLevel: env.AI_AGENT_LOG_LEVEL ?? fileConfig.logLevel,
    repos: fileConfig.repos,
    // Review phase
    emRepoPath: env.AI_AGENT_EM_REPO_PATH ?? fileConfig.emRepoPath,
    unstickEscalationOwner: env.AI_AGENT_UNSTICK_ESCALATION_OWNER ?? fileConfig.unstickEscalationOwner,
    epicRefLabel: fileConfig.epicRefLabel,
    epicRepo: fileConfig.epicRepo,
    prodGrantLabel: fileConfig.prodGrantLabel,
    techLeadPath: env.AI_AGENT_TECH_LEAD_PATH ?? fileConfig.techLeadPath,
    srePath: env.AI_AGENT_SRE_PATH ?? fileConfig.srePath,
    qaPath: env.AI_AGENT_QA_PATH ?? fileConfig.qaPath,
    qaRepos: fileConfig.qaRepos,
    qaSecretsRunner: fileConfig.qaSecretsRunner,
    qaBearerKey: fileConfig.qaBearerKey,
    qaGate: fileConfig.qaGate,
    qaBeforeMerge: fileConfig.qaBeforeMerge,
    sreDeployMaxDurationMs: env.AI_AGENT_SRE_DEPLOY_MAX_DURATION_MS ?? fileConfig.sreDeployMaxDurationMs,
    reviewEnabled: fileConfig.reviewEnabled,
    reviewModel: fileConfig.reviewModel,
    reviewCheckoutRoot: env.AI_AGENT_REVIEW_CHECKOUT_ROOT ?? fileConfig.reviewCheckoutRoot,
    reviewMaxTurns: env.AI_AGENT_REVIEW_MAX_TURNS ?? fileConfig.reviewMaxTurns,
    reviewMaxDurationMs: env.AI_AGENT_REVIEW_MAX_DURATION_MS ?? fileConfig.reviewMaxDurationMs,
    reviewAllowedTools: fileConfig.reviewAllowedTools,
    reviewerLogin: fileConfig.reviewerLogin,
    trustedActors: fileConfig.trustedActors,
    reviewLabelReconcile: env.AI_AGENT_REVIEW_LABEL_RECONCILE ?? fileConfig.reviewLabelReconcile,
    lifecycleLabels: fileConfig.lifecycleLabels,
    stages: fileConfig.stages,
    github: fileConfig.github,
    workSource: fileConfig.workSource,
    codeHost: fileConfig.codeHost,
    paperclip: mergePaperclip(fileConfig.paperclip, env),
    skillSync: mergeSkillSync(fileConfig.skillSync, env),
    dependabot: fileConfig.dependabot,
    metrics: fileConfig.metrics,
    otel: fileConfig.otel,
    workBoard: fileConfig.workBoard,
    workRequests: fileConfig.workRequests,
  };

  // Remove undefined keys so Zod defaults apply
  return Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== undefined));
}

/** The dotted paths the overrides in `env` supply, e.g. `paperclip.url`. */
export function environmentSettings(env: NodeJS.ProcessEnv): string[] {
  // Each variable that is set carries a marker instead of its value, and no file is given: wherever a
  // marker comes out of the overlay, the environment supplied that setting.
  const mark = "\0env";
  const marked = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined).map(([k]) => [k, mark]));
  const paths = (value: unknown, path: string): string[] => {
    if (value === mark) return [path];
    if (typeof value !== "object" || value === null) return [];
    return Object.entries(value).flatMap(([key, v]) => paths(v, path ? `${path}.${key}` : key));
  };
  return paths(overlayEnv({}, marked), "");
}

/** What the schema makes of settings already overlaid, without the pointer to a second file. */
function parsedSettings(parsed: Parsed): Settings {
  const { settingsFile: _named, ...settings } = parsed;
  return structuredClone(settings) as Settings;
}

/**
 * `settings` with every default filled in, as the Foreman would hold them on a computer with no
 * AI_AGENT_* overrides. Reads no environment and no file; applying it twice changes nothing. Throws
 * on a setting the schema refuses.
 */
export function fillDefaults(settings: Settings): Settings {
  return parsedSettings(configSchema.parse(withEnv(settings, {})));
}

// Built-in profiles are gone: the code is public, so a deployment's names live only in its
// own .ai-agent.json. Fail loud rather than silently dropping the values a profile supplied.
const PROFILE_REMOVED = "Config key \"profile\" was removed: set its keys (unstickEscalationOwner, qaRepos, reviewAllowedTools, ...) directly in .ai-agent.json. See docs/upgrading.md.";

type Parsed = z.infer<typeof configSchema>;
/** One rule: the settings it reads, and a message for each way they break it. `listedStages` is `stages` as written. */
interface Rule { readonly reads: ReadonlyArray<keyof Parsed>; readonly broken: (s: Parsed, listedStages: unknown) => string[] }
/** The rule sees only the settings it says it reads, so `reads` cannot fall behind the code. */
const rule = <K extends keyof Parsed>(reads: readonly K[], broken: (s: Pick<Parsed, K>, listedStages: unknown) => string[]): Rule => ({ reads, broken });

/** The settings that say which repos there are; one repo's own are at the top level when `repos` is unset. */
const REPOS = ["repos", "repoPath", "githubRepo"] as const;
const PER_REPO = [...REPOS, "triggerLabel", "reviewEnabled"] as const;
const perRepo = (s: Pick<Parsed, (typeof PER_REPO)[number]>) =>
  (s.repos?.length ? s.repos : [{ ...s, name: s.githubRepo?.split("/").pop() ?? s.repoPath }]).map((r) => ({
    name: r.name,
    triggerLabel: r.triggerLabel ?? s.triggerLabel,
    reviewEnabled: r.reviewEnabled ?? s.reviewEnabled,
  }));

/** The rules the schema cannot state, in the order `loadConfig` reports them. */
const RULES: readonly Rule[] = [
  // A session gets exactly one GitHub token, as GH_TOKEN, chosen by phase. A
  // token name in sessionEnv would hand it a second one (or, for the names `gh`
  // reads, outrank the one assigned), which is the leak this list exists to stop.
  rule(["sessionEnv"], ({ sessionEnv }) => sessionEnv.filter((name) => SESSION_ENV_FORBIDDEN.includes(name))
    .map((name) => `sessionEnv must not name a GitHub token: "${name}"`)),

  // A fenced session's home is its scratch home and its Claude config lives there; a name that hands it the
  // host's home, config dir or SSH agent reopens what the fence closes.
  rule(["confineSessions", "sessionEnv"], ({ confineSessions, sessionEnv }) => (confineSessions ? sessionEnv : [])
    .filter((name) => SESSION_ENV_CONFINED.includes(name))
    .map((name) => `sessionEnv must not name "${name}" while confineSessions is on: it reaches past the session's fence`)),

  // Review enabled with no reviewer to run it. Review runs only through the Tech
  // Lead (techLeadPath); without one every review would wait forever. Only when the
  // review stage is configured at all — without it `reviewEnabled` selects nothing.
  rule(["stages", "techLeadPath", ...PER_REPO], (s) => {
    const unreviewed = hasStage(s.stages, "review") && !s.techLeadPath ? perRepo(s).filter((r) => r.reviewEnabled) : [];
    return unreviewed.length === 0 ? [] : [
      `reviewEnabled is true for repo(s) ${unreviewed.map((r) => `"${r.name}"`).join(", ")} but techLeadPath is not set. ` +
      "Review runs through the Tech Lead: set techLeadPath, or turn reviewEnabled off.",
    ];
  }),

  // The same for the release stage (EM#578): it is one Tech Lead approval and
  // one SRE deploy, so it needs both. Listed explicitly in `stages` without
  // them is a refusal; the default list just skips it (releaseStageWarning).
  rule(["stages", "techLeadPath", "srePath"], ({ techLeadPath, srePath }, listedStages) => {
    const listsRelease = Array.isArray(listedStages)
      && (listedStages as unknown[]).some((s) => (s as { type?: unknown } | null)?.type === "release");
    return !listsRelease || (srePath && techLeadPath) ? [] : [
      `stages lists "release" but ${[!techLeadPath && "techLeadPath", !srePath && "srePath"].filter(Boolean).join(" and ")} ` +
      "is not set. The release stage has the Tech Lead approve the release PR and the SRE deploy it: set both, or drop \"release\" from stages.",
    ];
  }),

  // A label that means two things. The phases tell work apart by label alone, so
  // two lifecycle states sharing a name are one state, and a trigger label that is
  // also a lifecycle label excludes every issue it selects.
  rule(["lifecycleLabels"], ({ lifecycleLabels }) => {
    const names = Object.values(lifecycleLabels);
    return new Set(names).size === names.length ? [] : [`lifecycleLabels must be distinct names; got ${JSON.stringify(lifecycleLabels)}`];
  }),
  rule(["lifecycleLabels", "github"], ({ lifecycleLabels, github: { blockedLabel } }) =>
    Object.values<string>(lifecycleLabels).includes(blockedLabel)
      ? [`github.blockedLabel "${blockedLabel}" is also a lifecycle label — every issue at that stage would read as blocked.`] : []),
  rule(["github", ...PER_REPO], (s) => perRepo(s).filter((r) => r.triggerLabel === s.github.blockedLabel)
    .map((r) => `triggerLabel "${r.triggerLabel}" for repo "${r.name}" is also github.blockedLabel — every issue it selects would be held back.`)),
  rule(["lifecycleLabels", ...PER_REPO], (s) => perRepo(s).filter((r) => Object.values<string>(s.lifecycleLabels).includes(r.triggerLabel))
    .map((r) => `triggerLabel "${r.triggerLabel}" for repo "${r.name}" is also a lifecycle label — ` +
      "an issue carrying it would be selected and excluded at once, so nothing would ever build.")),

  rule(["paperclip"], ({ paperclip }) => paperclipProblems(paperclip)),
  // A repo that leaves `githubRepo` to its clone's remote has no name here, so the
  // comparison is then left to loadConfig, which reads the clone.
  rule(["paperclip", ...REPOS], (s) => {
    const named = (s.repos?.length ? s.repos : [s]).map((r) => r.githubRepo);
    return named.every((r) => r !== undefined) ? unknownPaperclipRepos(s.paperclip, named) : [];
  }),
  rule(["skillSync"], ({ skillSync }) => skillSyncProblems(skillSync)),
];

/** A message for each rule broken, skipping a rule that reads a setting in `refused`: its answer would be a guess. */
function brokenRules(parsed: Parsed, listedStages: unknown, refused: ReadonlySet<PropertyKey> = new Set()): string[] {
  return RULES.filter((r) => !r.reads.some((key) => refused.has(key))).flatMap((r) => r.broken(parsed, listedStages));
}

/**
 * Every reason the Foreman would refuse these settings; empty when it would take them. These are the
 * rules `loadConfig` applies, and checking reads no file and starts nothing, so any program may ask
 * before it saves or installs a change. A setting the schema refuses hides no other problem, except a
 * rule that reads that same setting. `env` is the environment whose AI_AGENT_* overrides count: none
 * unless given; pass `process.env` on the machine the Foreman runs on. It takes whole settings: for one
 * file's share, `joinSettings` it with the other's, or with stand-ins for what the other supplies. What
 * needs the disk is left to `loadConfig`: the file `settingsFile` names, and a repo whose `githubRepo`
 * must be read from its clone.
 */
export function checkSettings(settings: unknown, env: NodeJS.ProcessEnv = {}): string[] {
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) return ["the settings must be a JSON object"];
  const given = settings as Settings;
  const removed = given.profile !== undefined ? [PROFILE_REMOVED] : [];
  const merged = withEnv(given, env);
  const whole = configSchema.safeParse(merged);
  if (whole.success) return [...removed, ...brokenRules(whole.data, given.stages)];

  // Judge the rest without the refused settings. No top-level key is required, so the rest parses.
  const refused = new Set<PropertyKey>(whole.error.issues.map((i) => i.path[0]));
  const rest = configSchema.parse(Object.fromEntries(Object.entries(merged).filter(([key]) => !refused.has(key))));
  return [
    ...removed,
    ...whole.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`),
    ...brokenRules(rest, given.stages, refused),
  ];
}

export function loadConfig(configPath?: string): AgentConfig {
  return loadWithSettings(configPath).config;
}

/** `loadConfig`, with the settings it was built from: overrides applied and defaults filled, from the same read. */
export function loadWithSettings(configPath?: string): { config: AgentConfig; settings: Settings } {
  const file = findConfigFile(configPath);
  const fileConfig: Settings = file ? readSettings(file).settings : {};
  if (fileConfig.profile !== undefined) throw new Error(PROFILE_REMOVED);

  const parsed = configSchema.parse(withEnv(fileConfig, process.env));
  const [broken] = brokenRules(parsed, fileConfig.stages);
  if (broken !== undefined) throw new Error(broken);
  const settings = parsedSettings(parsed);

  // Global settings shared by all repos (used as fallback when a per-repo entry
  // doesn't specify its own value)
  const lifecycleLabels: LifecycleLabels = Object.freeze({ ...parsed.lifecycleLabels });
  const github = freezeGithubConventions(parsed.github);
  const globals = {
    allowedTools: [...parsed.allowedTools],
    builderMcpConfig: parsed.builderMcpConfig ? resolve(parsed.builderMcpConfig) : undefined,
    sessionEnv: [...parsed.sessionEnv],
    confineSessions: parsed.confineSessions,
    lifecycleLabels,
    github,
    dependabot: Object.freeze({ securityOnly: parsed.dependabot.securityOnly }),
    metrics: Object.freeze({ enabled: parsed.metrics.enabled, path: parsed.metrics.path, retentionDays: parsed.metrics.retentionDays }),
    otel: Object.freeze({ enabled: parsed.otel.enabled, serviceName: parsed.otel.serviceName, activity: parsed.otel.activity, text: parsed.otel.text, serviceLog: parsed.otel.serviceLog }),
    workBoard: Object.freeze({ enabled: parsed.workBoard.enabled }),
    workRequests: Object.freeze({ enabled: parsed.workRequests.enabled, to: Object.freeze({ ...parsed.workRequests.to }) }),
    epicRefLabel: parsed.epicRefLabel,
    epicRepo: parsed.epicRepo,
    prodGrantLabel: parsed.prodGrantLabel,
  };

  let repos: RepoConfig[];

  if (parsed.repos && parsed.repos.length > 0) {
    // Multi-repo mode
    repos = parsed.repos.map((entry) => {
      const repoPath = resolve(entry.repoPath);
      let githubRepo = entry.githubRepo;
      if (!githubRepo) {
        githubRepo = inferGithubRepo(repoPath);
        if (!githubRepo) {
          throw new Error(
            `githubRepo could not be inferred for repo "${entry.name}". Set it explicitly.`
          );
        }
      }
      return {
        name: entry.name,
        repoPath,
        githubRepo,
        triggerLabel: entry.triggerLabel ?? parsed.triggerLabel,
        baseBranch: entry.baseBranch ?? parsed.baseBranch,
        productionBranch: entry.productionBranch ?? parsed.productionBranch,
        featureBranch: entry.featureBranch ?? parsed.featureBranch,
        branchPrefix: entry.branchPrefix ?? parsed.branchPrefix,
        skillPath: entry.skillPath,
        revisionSkillPath: entry.revisionSkillPath,
        skillOverlayPath: entry.skillOverlayPath,
        revisionSkillOverlayPath: entry.revisionSkillOverlayPath,
        prompt: entry.prompt,
        model: entry.model ?? parsed.model,
        maxTurns: entry.maxTurns ?? parsed.maxTurns,
        maxDurationMs: entry.maxDurationMs ?? parsed.maxDurationMs,
        reviewEnabled: entry.reviewEnabled ?? parsed.reviewEnabled,
        reviewerLogin: entry.reviewerLogin ?? parsed.reviewerLogin,
        dependencyPreApproved: entry.dependencyPreApproved ?? false,
        activityText: entry.activityText ?? false,
        ...((entry.trustedActors ?? parsed.trustedActors)?.length ? { trustedActors: Object.freeze([...(entry.trustedActors ?? parsed.trustedActors)!]) } : {}),
        ...(entry.skillSyncSkills ? { skillSyncSkills: Object.freeze([...entry.skillSyncSkills]) } : {}),
        ...globals,
      };
    });
  } else {
    // Single-repo mode (backward compat)
    const repoPath = resolve(parsed.repoPath);
    let githubRepo = parsed.githubRepo;
    if (!githubRepo) {
      githubRepo = inferGithubRepo(repoPath);
      if (!githubRepo) {
        throw new Error(
          "githubRepo could not be inferred from git remote. Set AI_AGENT_GITHUB_REPO or githubRepo in config."
        );
      }
    }
    repos = [{
      name: githubRepo.split("/").pop()!,
      repoPath,
      githubRepo,
      triggerLabel: parsed.triggerLabel,
      baseBranch: parsed.baseBranch,
      productionBranch: parsed.productionBranch,
      featureBranch: parsed.featureBranch,
      branchPrefix: parsed.branchPrefix,
      skillPath: parsed.skillPath,
      revisionSkillPath: parsed.revisionSkillPath,
      skillOverlayPath: parsed.skillOverlayPath,
      revisionSkillOverlayPath: parsed.revisionSkillOverlayPath,
      prompt: parsed.prompt,
      model: parsed.model,
      maxTurns: parsed.maxTurns,
      maxDurationMs: parsed.maxDurationMs,
      reviewEnabled: parsed.reviewEnabled,
      reviewerLogin: parsed.reviewerLogin,
      ...(parsed.trustedActors?.length ? { trustedActors: Object.freeze([...parsed.trustedActors]) } : {}),
      dependencyPreApproved: false,
      ...globals,
    }];
  }

  // Resolve emRepoPath to absolute once (used by the review phase as the spawn cwd).
  const emRepoPath = parsed.emRepoPath ? resolve(parsed.emRepoPath) : undefined;

  const stages: readonly StageEntry[] = Object.freeze(parsed.stages.map((s) => Object.freeze({ ...s })));

  const paperclip = resolvePaperclipConfig(parsed.paperclip, repos.map((r) => r.githubRepo));

  const config: AgentConfig = Object.freeze({
    repos: Object.freeze(repos),
    pollIntervalMs: parsed.pollIntervalMs,
    laneIntervalsMs: Object.freeze({ ...parsed.laneIntervalsMs }),
    plugins: Object.freeze([...parsed.plugins]),
    changeSignal: Object.freeze({ forceCheckMs: parsed.changeSignal.forceCheckMs, lanes: Object.freeze([...parsed.changeSignal.lanes]) }),
    ...(parsed.maxConcurrentRepos !== undefined ? { maxConcurrentRepos: parsed.maxConcurrentRepos } : {}),
    maxConcurrentSessions: parsed.maxConcurrentSessions,
    trustManagedRepos: parsed.trustManagedRepos,
    confineSessions: parsed.confineSessions,
    onboarding: parsed.onboarding,
    buildBatchSize: parsed.buildBatchSize,
    buildWaitsForDevVerify: parsed.buildWaitsForDevVerify,
    toolingHoldLimitMs: parsed.toolingHoldLimitMs,
    backoff: Object.freeze(Object.fromEntries(Object.entries(parsed.backoff).map(([k, v]) =>
      [k, typeof v === "object" ? Object.freeze({ ...v }) : v]))) as BackoffConfig,
    runner: Object.freeze({
      ...parsed.runner,
      refusalPatterns: Object.freeze([...parsed.runner.refusalPatterns]),
      policyBlockPatterns: Object.freeze([...parsed.runner.policyBlockPatterns]),
      refusalExitCodes: Object.freeze([...parsed.runner.refusalExitCodes]),
    }) as RunnerConfig,
    issueCacheTtlMs: parsed.issueCacheTtlMs,
    issueSnapshotLimit: parsed.issueSnapshotLimit,
    logFormat: parsed.logFormat,
    logLevel: parsed.logLevel,
    sessionEnv: [...parsed.sessionEnv],
    emRepoPath,
    unstickEscalationOwner: parsed.unstickEscalationOwner,
    epicRefLabel: parsed.epicRefLabel,
    epicRepo: parsed.epicRepo,
    prodGrantLabel: parsed.prodGrantLabel,
    techLeadPath: parsed.techLeadPath ? resolve(parsed.techLeadPath.replace(/^~(?=$|\/)/, homedir())) : undefined,
    srePath: parsed.srePath ? resolve(parsed.srePath.replace(/^~(?=$|\/)/, homedir())) : undefined,
    qaPath: parsed.qaPath ? resolve(parsed.qaPath.replace(/^~(?=$|\/)/, homedir())) : undefined,
    qaRepos: [...parsed.qaRepos],
    qaSecretsRunner: parsed.qaSecretsRunner,
    qaBearerKey: parsed.qaBearerKey,
    qaGate: parsed.qaGate,
    qaBeforeMerge: parsed.qaBeforeMerge,
    sreDeployMaxDurationMs: parsed.sreDeployMaxDurationMs,
    reviewModel: parsed.reviewModel,
    reviewCheckoutRoot: parsed.reviewCheckoutRoot.replace(/^~(?=$|\/)/, homedir()),
    reviewMaxTurns: parsed.reviewMaxTurns,
    reviewMaxDurationMs: parsed.reviewMaxDurationMs,
    reviewAllowedTools: [...parsed.reviewAllowedTools],
    reviewerLogin: parsed.reviewerLogin,
    reviewLabelReconcile: parsed.reviewLabelReconcile,
    lifecycleLabels,
    github,
    stages,
    workSource: parsed.workSource,
    codeHost: parsed.codeHost,
    paperclip,
    skillSync: resolveSkillSync(parsed.skillSync),
    dependabot: globals.dependabot,
    metrics: globals.metrics,
    otel: globals.otel,
    workBoard: globals.workBoard,
    workRequests: globals.workRequests,
  });
  return { config, settings };
}
