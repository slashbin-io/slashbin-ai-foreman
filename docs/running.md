# Running the daemon

[Project README](../README.md) · [All documentation](README.md)

## Contents

- [Daemon management](#daemon-management)
- [Refusals to start](#refusals-to-start)
- [Other commands](#other-commands)
- [Back-offs](#back-offs)
- [GitHub API budget](#github-api-budget)

Starting, stopping and watching the Foreman, how long it waits before retrying
something, and what it spends of GitHub's API budget.

## Daemon management

```bash
npm start          # Start daemon in background
npm stop           # Graceful stop (waits for in-progress work)
npm restart        # Stop + start
npm run status     # Show running state, uptime, recent logs
npm run logs       # Show last 30 lines of agent.log
npm run logs -- 100 # Show last 100 lines

# One repo only: npm run start:repo / stop:repo / status:repo / logs:repo -- <name>

# Foreground / debugging
npm run start:fg   # Run in foreground (ctrl+c to stop)
npm run once       # Run one poll cycle and exit
npm run dev        # Watch mode (auto-reload on source changes)
```

The CLI itself: `node dist/cli.js [--config <path>] [--repo <name>] [--once]`, and
`--help`. To run it as a service that survives reboots, see
`deploy/slashbin-foreman.service.example`. Under that unit, `npm start`, `stop` and
`restart` go through `systemctl --user` (unit name `slashbin-foreman.service`, or
`FOREMAN_SYSTEMD_UNIT`), and `scripts/restart-drained.sh` restarts it through the drain
and exits 0 only once the new process logs `Daemon starting` (it waits up to 70 minutes,
and refuses first if `origin/features` cannot be fetched or the checkout is not at it,
`dist/build-info.json` names a commit other than the checked-out commit, `node_modules` is a
symlink, `dist/config.js` cannot load, or `tsc --noEmit` fails). When `emRepoPath` is set and that
checkout has `scripts/foreman/pre-restart.mjs`, it runs it with `--commit <checked-out commit>` and
refuses with its output if it exits non-zero. It defaults the user bus
variables, so it also works from a plain shell, and warns if the drain window elapses
before the new daemon starts.

The daemon writes `.agent[-<repo>].pid` itself at startup, before it does any
work — not just when launched via `npm start`. A daemon started any other way
(`doppler run -- node dist/cli.js`, a detached shell, a supervisor) is therefore
still visible to `status`, `stop` and `restart`.

It also refuses to start when that PID file names a live process, so a second
daemon cannot end up reviewing and merging the same PRs as the first. A stale
file left by a killed daemon is taken over automatically.

**Config reloads live.** The daemon re-reads `.ai-agent.json` every cycle, so most
edits — including a repo added to `repos` — apply without a restart. A repo added this
way is onboarded before its first piece of work ([onboarding.md](onboarding.md)).

**Graceful stop.** On stop the daemon drains every lane of every repo before exiting,
for up to the longest run any watched repo is budgeted (the largest `maxDurationMs`, or
`reviewMaxDurationMs` if longer; 60 minutes by default), so a restart does not kill a
build mid-flight. Set `AI_AGENT_SHUTDOWN_DRAIN_MS` (milliseconds) when you deliberately
want a different window, for example a fast, work-destroying stop.

**State.** What the Foreman has done and is waiting on is kept on GitHub, in the work
source's records: one comment per issue or PR, written by the Foreman's own login, and a
closed bookkeeping issue per repo (created on first save) for repo-level state. A restart,
or a different machine, picks up where it left off. The only local files are
`.github-state.json` (the fleet-state snapshot) and `.github-records.json` (a cache of the
records), both rebuilt if lost, and, on a machine upgraded
from the old release, the legacy `.agent-state.json`, which is imported once and then
deleted ([upgrading.md](upgrading.md#what-happens-to-existing-state-on-first-start)).
Both live in the state directory: the daemon's working directory, or `FOREMAN_STATE_DIR`
when set (`npm test` and `npm run acceptance` set it to a throwaway directory).

## Refusals to start

The daemon exits 78 (`EX_CONFIG`: a restart cannot fix it, and the example unit's
`RestartPreventExitStatus=78` stops instead of looping) when:

- no plugin supplies the work source or the code host (`workSource` and `codeHost` default
  to `github`; any other value is refused), `src/cli.ts`;
- `dist/` was built from an uncommitted tree, or the build stamp is missing
  (`dist/build-info.json`, written by `npm run build`), `src/build-info.ts`;
- the metrics log is enabled (`metrics.enabled`) and the company-record shipper's
  environment is missing (not checked in `--once`), `src/credentials.ts`;
- `confineSessions` (default true) is on and the sandbox cannot start: `bubblewrap` is
  missing, or github.com does not resolve inside it (daemon mode only),
  `src/session/confine.ts`;
- a required GitHub token is unset (`FOREMAN_GITHUB_TOKEN` always, `EM_GITHUB_TOKEN` when
  `emRepoPath` is set), or GitHub answers 401 for it, `src/credentials.ts`. This runs after the
  work-source and code-host check and before the PID file is claimed, in `--once` too. When GitHub cannot be
  reached to check a token, it logs a warning and starts anyway.

It exits 1 when the PID file names a live process, when the config is invalid or a leftover
`profile` key is present, and when `--repo` names a repo not in the config.

## Back-offs

Every wait before the Foreman tries something again lives in one `backoff` block. Each
condition has its own group, and every wait grows the same way: the Nth wait in a row is
`min(baseMs × factor^(N−1), capMs)`. A success resets it, so a blip costs one short wait
and only trouble that lasts gets the long ones.

| Group | When it waits | Default waits |
|---|---|---|
| `skip` | The implement session declined an issue on purpose | Held until the issue changes; `maxAttempts` 3, then a person. `hold: false` is the timed retry, 5 min doubling to 4 h |
| `verifyRetry` | A dev verification failed (`maxAttempts` 3, then a person) | 10 min, then 20 min |
| `agentUnavailable` | The Tech Lead or the SRE could not run at all | 2 min, doubling to 30 min |
| `repoFailure` | A repo's sessions failed `maxFailures` (2) times in a row | 5 min, doubling to 1 h |
| `upstream` | GitHub's rate limit or Claude's session limit refused work | 2 min, doubling to 1 h |
| `search` | GitHub's search bucket (30 requests a minute) refused work | 65 s, doubling to 5 min |
| `gh` | One `gh` call failed on a network error or 5xx (`maxAttempts` 3) | 1 s, then 3 s |

Override only what you need; the rest keep their defaults. Every field also has an env
override, e.g. `AI_AGENT_BACKOFF_SKIP_BASE_MS`.

```json
{
  "backoff": {
    "skip": { "baseMs": 120000, "capMs": 3600000 },
    "verifyRetry": { "maxAttempts": 5 },
    "upstream": { "factor": 3 }
  }
}
```

The older top-level `skipBackoffMs`, `upstreamBackoffBaseMs` and `upstreamBackoffCapMs`
still work. Every group (including `approvedUnmerged`, `releaseRetry`,
`prodVerifyRetry`, `policyBlock`, `handoff`, `paperclip` and `registry`), the standalone
`predeployStopRecheckMs`, `holdMaxAgeMs`, `stuckMergeGraceMs` and `maxCiBounces`, field and env name: [configuration.md](configuration.md#back-offs).

Code: `src/backoff.ts`.

## Other commands

| Command | What it does |
|---|---|
| `npm run doctor` | Checks tokens, labels, branches (base and production), skills and the work source / code host plugins ([setup.md](setup.md)) |
| `npm run metrics:report [-- --repo <r> --issue <n> --since <days> --json]` | Reads the metrics log; default window 30 days ([metrics.md](metrics.md)) |
| `npm run paperclip:doctor [-- --config <path>]` | Read-only Paperclip integration check |
| `npm run acceptance` | Builds, then runs every `scripts/acceptance/*.mjs` with a minimal env, a throwaway state directory and no `gh` login; stops on the first failure |
| `npm test` | Builds, then runs `test/*.test.mjs` with `FOREMAN_STATE_DIR` set to a temp directory |

## GitHub API budget

Discovery is one bulk GraphQL query for the whole fleet, not one per repo. The fleet state
(`src/github-state.ts`) is refreshed in full at startup and every `fullRefreshMs` (15 min),
with cheap delta refreshes between, and a repo a change signal reports quiet is skipped.
GitHub's GraphQL limit is **5,000 points/hour per token**. The daemon logs
`estDiscoveryGraphQlPerHour` on startup, an estimate of the discovery spend; check it
against 5,000 after adding repos or lowering the poll interval. Merges, reviews and
promotions spend more, but only when there is work.

What keeps the spend down:

- **One snapshot per repo per cycle.** The discovery phases share one open-issue snapshot
  instead of a query per label. `issueSnapshotLimit` (default 500) caps the open issues
  fetched; it must exceed a repo's open-issue count, and truncation is logged.
- **A read memo.** The same question asked twice in one pass is answered once.
- **Merged PRs are read without commit authors** (`src/github/merged-prs.ts`). GitHub prices a
  query by the lists it asks for, and `gh pr list --json commits` asks for every commit's
  authors: 30 PRs cost 30 points that way and 1 this way. Never list several PRs with
  `--json commits`; a test refuses it.
- **`laneIntervalsMs`** bounds the lanes that poll REST per repo.
- **The budget guard** (`src/gh-budget.ts`). It reads GitHub's `rate_limit` endpoint once a
  minute (that call is free). When the GraphQL or core quota falls below a 40% reserve, an
  idle lane's nap is stretched, by up to 8 times.
  GitHub can answer one token from more than one GraphQL counter, each with its own reset, and
  `rate_limit` reports only one. So the fleet-state query also reads its own `rateLimit`, and
  the guard goes by the scarcest counter seen that has not reset yet.
- **Keep `issueCacheTtlMs` below `pollIntervalMs`**, or a cycle can be served entirely
  from the previous cycle's snapshot and an externally-applied `approved` label waits an
  extra cycle. The daemon warns at startup if you cross that line.

Rate-limit rejections are logged as `[gh] RATE LIMIT EXHAUSTED` and are deliberately not
retried: the budget is already spent. They pause work on the `upstream` back-off (a search
trip on `search`). A GraphQL back-off is probed six times at once and clears only when every
answer has points left and no counter seen earlier is still spent, because a probe can land on
a counter that is not the spent one. If you see them, raise `pollIntervalMs` or reduce the repo count.

**Where it went.** Once an hour the daemon logs a `gh-usage` line: call counts, a
breakdown per endpoint and per caller, the GraphQL points spent on fleet state against
the bucket's measured use, and the EM unstick counts (`src/gh-usage.ts`). Read it before
guessing which stage is spending.
