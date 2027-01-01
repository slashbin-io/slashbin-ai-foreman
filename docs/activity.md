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

Never put the output, a command or a path in it: the Foreman drops every other field, text included. The Foreman adds the
session, repo, issues, pull request and phase itself. The lines stay in the transcript and are taken out of
the output the Foreman reads results from.

## What is sent

Each line is one log record with a fixed body and these attributes. Nothing else is sent: no prompt, command,
path, output or message text, unless you turn on [text](#text). The Foreman's own log is a [separate switch](#service-log).

| Attribute | On | Meaning |
|---|---|---|
| `foreman.activity` | all | `start`, `step`, `end`, `lost`, `report`, and `log` with the [service log](#service-log) on |
| `foreman.instance` | all | One run of the Foreman; it changes on a restart. On a `report`, the run whose sender wrote it |
| `foreman.session`, `foreman.seq` | `start`, `step`, `end` | The session, and the line's number in it. A missing number is a missing line; a repeated one is a duplicate |
| `foreman.phase`, `foreman.repo`, `foreman.items`, `foreman.pr` | `start`, `step`, `end` | What the session is about. On `implement`, the items are the candidates it was given, and there is no PR yet |
| `foreman.step`, `foreman.step.state`, `foreman.tool`, `foreman.step.start` | `step` | The step |
| `foreman.duration_ms`, `foreman.exit_code`, `foreman.ok`, `foreman.output_bytes` | finished `step` | How it went (`end` carries the session's own duration and exit code) |
| `foreman.steps`, `foreman.steps.missed`, `foreman.timed_out` | `end` | Steps seen, agent lines that were unreadable or skipped, and whether the session ran out of time |
| `foreman.text` | `start`, `step`, `end` | `sent`: the record's body is what the step printed. `withheld`: it is not, and the body is fixed wording |
| `foreman.text.withheld` | `start`, `step`, `end` | Why it was withheld: see [Text](#text) |
| `foreman.text.cut` | `step`, `end` | Characters left off the start of a text longer than 16,384 |
| `foreman.covered` | `start`, `step`, `end` | `false` while the session has shown no step, so nobody can say what it is doing. A running session whose latest line says `false` is not reporting its steps |
| `foreman.lost.lines`, `foreman.lost.reason` | `lost` | Lines dropped from the queue: `queue-full` or `write-failed` |

A session with a `start` and no `end` was cut off, for example by a restart.

The phases are `implement`, `revise`, `review`, `verify`, `qa`, `qaReport`, `preflight`, `preflightFix`, `em`, a custom
workflow's own, and for a release `prerequisitePreview`, `releaseApproval`, `deploy`, `prodVerify` and `landedReview` (also
run when the base branch moves). Short questions the Foreman asks a command, such as where a production go stands, do no
agent work and are not sessions.

Once a minute the sender reports on itself: `foreman.sender.behind_seconds`, `foreman.sender.behind_bytes`,
`foreman.sender.sent_today_bytes`, `foreman.sender.limit_reached`, `foreman.sender.text_limit_reached`, and `foreman.sender.dropped.<reason>`, the
lines dropped since the queue was created (`queue-full`, `write-failed`, `refused`, `unreadable`). No report
for a few minutes means the sender or the Foreman is down.

## Text

Off by default. With `otel.text` on, a finished step's line also carries what its command printed, or why its tool
failed, and a failed session's `end` line carries what the session printed.

```json
{ "otel": { "enabled": true, "activity": true, "text": true },
  "repos": [{ "name": "app", "repoPath": "/srv/app", "activityText": true }] }
```

Text goes only when all of this holds. Otherwise the line says why in `foreman.text.withheld`, and the step is sent without it.

| Reason | The text was not sent because |
|---|---|
| `off` | `otel.text` is off, or was off when the session began |
| `not-a-build-session` | Only build, revision and custom-stage sessions send text. Any other agent's never do |
| `not-fenced` | The session did not run inside the fence (`confineSessions`), so the Foreman cannot tell what it could read |
| `repo-not-marked` | The repo's entry in `repos` does not say `activityText: true`. There is no setting for every repo at once, and none in single-repo mode |
| `secrets-unknown` | A file whose secrets must be removed could not be read or fully understood, or a folder link in the checkout leads back to itself |
| `secret-shape` | After the known secrets were removed, something still looked like one |
| `too-large` | It is over 65,536 characters |
| `daily-limit` | 1 GB has been sent today (UTC). Steps go on without text |
| `not-command-output` | It is a file's content, an outside tool server's answer, or nothing was printed |
| `no-output-yet` | The step or session has only started |

**Known secrets** are replaced with `[***]`: the session's GitHub token, the variables it is given (`sessionEnv`), the
model sign-in (read again as it is renewed), every string in the tool-server settings, both those the Foreman passes and
the checkout's own, the variables in the checkout's `.claude/settings.json` and `.claude/settings.local.json`, the values
in its `.env`-style files (three folders deep), and the Foreman's own keys. A file that is not there is skipped; one that
cannot be read or parsed stops all text (`secrets-unknown`). Programs read `.env`-style files differently (Node, a
shell, npm and Docker each have their own rules for escapes and quotes), so a file is read only when every line is one they
all take alike: a name and a one-line value, bare or in one pair of quotes, or `$NAME` alone, which is a secret as it
stands. So is the value of a line turned off by a `#`. A file with anything else in it (a backslash, a `$` inside other
text, a value over several lines, Windows line ends, or in `.envrc` a command) stops all text for that session.
Folder links are followed; one that leads back to a folder it is in, or a settings link that leads nowhere, stops all text.
Each secret is removed as it is, and as base64, hex, percent-encoded or JSON-escaped text.

A value is a secret even when it names a file or folder that is here. The one thing left out is where the checkout is: of a
tool server's `args`, the folders an argument shares with the checkout at its start are not secret, and the rest of it is.
A path to the checkout in a variable or a header makes most of that repo's output withheld, so give it as an argument.

**Everything else that looks like a secret** withholds the whole text, not just the match: any 12 letters and digits in a
row of a known secret or of an encoded form of it, in capitals or not, whatever stands between them (spaces, line
breaks, punctuation), a known vendor's token, a private key, a `password=` line, a hex dump, or a long run of mixed
letters and digits. A known secret that has such a look itself withholds the text too, rather than being replaced.
Ordinary output that happens to look like that, such as a lock file, is withheld too.

**What this cannot catch:** a secret the Foreman was not told of that looks like ordinary words, a known one shorter than
4 visible characters, one of under 8 letters (or digits) alone that is both split and joined to other letters, a piece
of one with fewer than 12 letters and digits, and one a session changed on purpose (reversed, compressed, encoded in some
other way). Mark only repos whose output you would let everyone who can read the log store see.

**Turning text off** (`otel.text` or `otel.activity`, by a reload or a restart) ends the sender at once, so no request
begun after it carries text. Steps already queued go out without theirs, and the batch under way may be sent twice.

## Service log

Off by default. With `otel.serviceLog` on, each line the Foreman prints to its own log is sent too, as the wording in its
source code:

```json
{ "otel": { "enabled": true, "activity": true, "serviceLog": true } }
```

`could not read /srv/app/x.json` goes out as `could not read …`. The build lists every wording in the source, and a line is
sent as the one it matches. Each part that varied becomes `…`, unless it is a number of up to seven digits or the name of a
repo in `repos`. So nothing a line quotes, such as an error, a path, a branch or a title, can be in it. It does not need
`otel.text`. Turned off by a reload, no later line is queued; those already queued still go out.

| Attribute | Meaning |
|---|---|
| `foreman.activity` | `log` |
| `foreman.level` | `debug`, `info`, `warn` or `error`; also the record's severity. What `logLevel` leaves out of the log is not sent |
| `foreman.repo`, `foreman.phase`, `foreman.lane`, `foreman.items` | What the line is about, when it says |
| `foreman.text`, `foreman.text.withheld` | `sent`, or `withheld` with `unknown-wording`: the line matched no wording, for example one a command printed. The full line is in the daemon log |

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
