# External plugins and the change signal

[Documentation index](README.md)

Foreman loads plugins that are not part of this repo, and offers a `changeSignal` role that lets a
plugin cut idle GitHub polling.

## Contents

- [Loading an external plugin](#loading-an-external-plugin)
- [What a plugin is handed](#what-a-plugin-is-handed)
- [Holding and stopping runs](#holding-and-stopping-runs)
- [The change signal](#the-change-signal)
- [Per-lane poll intervals](#per-lane-poll-intervals)
- [Deploy step for a config](#deploy-step-for-a-config)

## Loading an external plugin

List module paths under `plugins` in `.ai-agent.json`:

```json
{ "plugins": ["~/code/my-plugins/change-signal.mjs"] }
```

A path starting with `~/`, `/`, `./` or `../` is imported as a file (relative paths resolve against
the config file's directory); anything else is a package name. The module's `default` (or `plugin`)
export is a `ForemanPlugin`, an array of them, or a factory `({ config, logger }) => plugin`. Each one
is registered through the same registry as the built-ins, after them and before startup. A module
that is missing, throws, or exports the wrong shape is logged and skipped; Foreman runs without it.

## What a plugin is handed

`start` and `reconfigure` receive the config and a context: `logger`, `configText()` and these two.

`settingsInUse()` answers from what the Foreman last loaded, never by reading the file again:

```ts
{
  settings: Record<string, unknown>;  // overrides applied, defaults filled, no `settingsFile`
  fromEnvironment: string[];          // dotted paths the environment supplied, e.g. "paperclip.url"
  startupOnly: string[];              // dotted paths read only at start; `settings` holds their startup values
  loadedAt: string;                   // ISO time of that load
  refused: { at: string; reason: string } | null;  // newer settings were refused, since `at`
}
```

It is a copy: changing it changes nothing. A refusal repeated keeps its `at`; a different reason starts a
new one, and the next good load clears it. The package exports `fillDefaults(settings)`, which gives saved
settings the same shape (it reads no environment and no file), so the two can be compared value by value.

`settings` holds real values, secrets included (`paperclip.apiKey`, for one). A plugin that sends any of it
elsewhere removes those first.

`redact(text)` replaces the secrets the Foreman knows (its tokens, the `sessionEnv` values, both Paperclip
keys) and anything shaped like a secret.

## Holding and stopping runs

A plugin that fills the `workSource` role may add two methods (`WorkSourceAdapter`, `src/adapters.ts`). Without
them every stage runs as it does for the GitHub plugin.

```ts
runHold?(run, repoConfig, logger): Promise<string | null>;
runStarted?(run, repoConfig, stop: (reason: string) => void, logger): (worked?: readonly number[]) => void;
// run: { phase: string; items: readonly number[]; pr?: number }
```

`runHold` is asked before a run starts; a reason holds it, `null` lets it start. Nothing is charged, launched or
blocked for a held run, and it is asked about again on the next pass. An error holds the run too.

| `phase` | Asked about | While held |
| --- | --- | --- |
| `implement` | each issue alone | the issue leaves the batch and the next one takes its place |
| `review`, `qa`, `revise`, a custom stage's id | the PR's issues | the PR waits |
| `verify` | each merged PR's issues | another PR is verified |
| `release` | every issue the release carries, before the approval and again before the deploy | neither happens |

`runStarted` is told of each run that starts, and returns what to call when it ends, with the issues a build
worked when that is known. `stop(reason)` ends that run alone: its session is aborted, no failure is charged and
no card is blocked. QA before the merge is not cut short: a stop keeps it from merging, and a FAIL it gives stands.
A release is one run, from the approval to the end of the deploy: a stop during the approval deploys nothing, and
a deploy that has begun is never stopped.

## The change signal

A plugin that fills the `changeSignal` role implements:

```ts
changeSignal: {
  changedSince(cursor: string | null, repos: readonly string[]): Promise<{ changed: readonly string[] | "all"; cursor: string; moved?: { repo: string; branch: string }[] }>;
}
```

`moved` is optional: the branches that received a push since the cursor, per repo (bare names such as
`main`). The branch-drift compare re-reads only when the production or base branch moved, not on every
event in the repo. Without `moved`, every repo in `changed` counts as every branch moved. Branch `*` means
every branch of that repo moved: a plugin that cannot see a repo's pushes reports it that way.

`cursor` is `null` on the first call and otherwise the cursor the last report returned. `changed`
names the repos (`owner/name`) with news since the cursor, or `"all"` when the plugin cannot say
(always the right answer for the first call, and for a repo it has no feed for). Foreman asks about
every watched repo at once and at most every 5 seconds.

With a signal installed, a repo that has not changed skips its fleet-state refresh and the lane
passes listed in `changeSignal.lanes` (default `branch-sync`, `dependabot`). Every repo is still
checked in full at least every `changeSignal.forceCheckMs` (default 300000, 5 minutes), so a missed
event costs minutes, never correctness. A signal that throws, rejects, or does not answer within 10 seconds makes every repo due until it answers
again. Foreman's own writes still invalidate the fleet state immediately. With no signal installed
the behaviour is identical to before.

## Per-lane poll intervals

`laneIntervalsMs` maps a lane name (`reconcile`, `review`, `verify`, `release`, `build`,
`branch-sync`, `dependabot`, `unstick`, or the id of the first of a run of trailing custom stages: a custom stage before a built-in joins that built-in's lane, `src/lanes.ts`) to its own sleep between passes. A lane not
listed uses `pollIntervalMs`.

## Deploy step for a config

`.ai-agent.json` is not tracked, so this is applied by hand, with a backup, then a restart:

```
cp .ai-agent.json .ai-agent.json.bak-$(date +%Y%m%d-%H%M)
```

then add:

```json
"laneIntervalsMs": { "branch-sync": 300000, "dependabot": 300000, "unstick": 300000 },
"plugins": ["<path to the change-signal module>"]
```
