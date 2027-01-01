# Session activity

With `otel.activity` on, the Foreman sends one line for each step an agent session takes, while the session
runs: which tool, when it started, how long it took, how it ended, and the size of what it returned. A
stuck session then looks different from a slow one. It is off by default.

```json
{ "otel": { "enabled": true, "activity": true } }
```

| Variable | Use |
|---|---|
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | Full logs URL (used as given). |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Base URL; `/v1/logs` is appended. |
| `OTEL_EXPORTER_OTLP_LOGS_HEADERS`, else `OTEL_EXPORTER_OTLP_HEADERS` | `key=value,...` request headers. |

Any store that takes OTLP/HTTP logs as JSON works. With no usable address the Foreman logs one warning,
writes no queue and contacts nothing.

## The line an agent prints

The Foreman reads its own build sessions directly. Any other agent reports its steps by printing this on a
line of its own, on stdout or stderr, at most 2048 characters:

```text
AGENT_ACTIVITY {"v":1,"step":3,"state":"started","tool":"Bash","at":"2026-01-01T12:00:00Z"}
AGENT_ACTIVITY {"v":1,"step":3,"state":"finished","tool":"Bash","at":"2026-01-01T12:00:00Z","ms":1200,"exit":0,"ok":true,"bytes":512}
```

| Field | Meaning |
|---|---|
| `v` | `1` |
| `step` | 1, 2, 3 … for each process. Both lines of a step carry the same number. |
| `state` | `started`, then `finished`. Print both: a step that hangs is one that started and never finished. |
| `tool` | The tool's name: a Claude Code tool (`Bash`, `Read`, `Edit` …) or a Codex item type (`command_execution`, `file_change`, `mcp_tool_call`, `web_search`). One that is not on the list in `src/activity/line.ts` is sent as `other`, and a Claude Code MCP tool as `mcp`. |
| `at` | When it started, ISO 8601 UTC |
| `ms`, `exit`, `ok`, `bytes` | On `finished`, each optional: duration, exit code, success, and the size of the output |

Never put the output, a command or a path in it: the Foreman drops every other field. The Foreman adds the
session, repo, issues, pull request and phase itself. The lines stay in the transcript and are taken out of
the output the Foreman reads results from.

## What is sent

Each line is one log record with a fixed body and these attributes. Nothing else is sent: no prompt, command,
path, output or message text.

| Attribute | On | Meaning |
|---|---|---|
| `foreman.activity` | all | `start`, `step`, `end`, `lost`, `report` |
| `foreman.instance` | all | One run of the Foreman; it changes on a restart. On a `report`, the run whose sender wrote it |
| `foreman.session`, `foreman.seq` | `start`, `step`, `end` | The session, and the line's number in it. A missing number is a missing line; a repeated one is a duplicate |
| `foreman.phase`, `foreman.repo`, `foreman.items`, `foreman.pr` | `start`, `step`, `end` | What the session is about. On `implement`, the items are the candidates it was given, and there is no PR yet |
| `foreman.step`, `foreman.step.state`, `foreman.tool`, `foreman.step.start` | `step` | The step |
| `foreman.duration_ms`, `foreman.exit_code`, `foreman.ok`, `foreman.output_bytes` | finished `step` | How it went (`end` carries the session's own duration and exit code) |
| `foreman.steps`, `foreman.steps.missed`, `foreman.timed_out` | `end` | Steps seen, agent lines that were unreadable or skipped, and whether the session ran out of time |
| `foreman.text` | `start`, `step`, `end` | Always `withheld`: what the session printed, errors included, is not sent |
| `foreman.covered` | `start`, `step`, `end` | `false` while the session has shown no step, so nobody can say what it is doing. A running session whose latest line says `false` is not reporting its steps |
| `foreman.lost.lines`, `foreman.lost.reason` | `lost` | Lines dropped from the queue: `queue-full` or `write-failed` |

A session with a `start` and no `end` was cut off, for example by a restart.

The phases are `implement`, `revise`, `review`, `verify`, `qa`, `qaReport`, `preflight`, `preflightFix`, `em`, a custom
workflow's own, and for a release `prerequisitePreview`, `releaseApproval`, `deploy`, `prodVerify` and `landedReview` (also
run when the base branch moves). Short questions the Foreman asks a command, such as where a production go stands, do no
agent work and are not sessions.

Once a minute the sender reports on itself: `foreman.sender.behind_seconds`, `foreman.sender.behind_bytes`,
`foreman.sender.sent_today_bytes`, `foreman.sender.limit_reached`, and `foreman.sender.dropped.<reason>`, the
lines dropped since the queue was created (`queue-full`, `write-failed`, `refused`, `unreadable`). No report
for a few minutes means the sender or the Foreman is down.

## How it is sent

The Foreman only appends to files in `activity/` under its state directory, readable by its own user. A separate
process sends them, oldest first, so a slow or dead store never holds up a session. Foremen that share a state
directory share the queue, its limit included, and one of their senders, holding a lock, sends for all of them. Files go
out and are dropped by age, whichever Foreman wrote them.

- **Outage or restart:** the sender saves its place after each batch the store takes, and carries on from there.
  A batch whose answer was lost is sent again.
- **Refused batch** (HTTP 400, 413 or 422): dropped and counted, since sending it again cannot help. Any other
  failure waits and is retried.
- **Queue limit:** 2 GB, measured at every write over every file in the queue. Past it the oldest files are dropped and their lines counted. A line caught in the middle of that may be counted and still sent.
- **Daily limit:** 1.5 GB a day (UTC), measured as sent. Past it only the minute report goes out and the lines wait.

Look for `activity:` in the daemon log: it says when the store stops and starts taking lines, and when lines are dropped.
