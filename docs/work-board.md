# Work board

The optional `work-board` observer sends what the Foreman is doing to a board you host: every open card with
its stage, hold and running agent, each card's history, and the lifecycle's own columns. It is off by default,
never decides anything, and never delays the Foreman.

## Enable it

```json
{ "workBoard": { "enabled": true } }
```

The destination and signing key come only from environment variables, never this file:

| Variable | Use |
|---|---|
| The receiver base URL (`BASE_URL_ENV` in `src/signed-post.ts`, shared with [metrics shipping](metrics.md)) | Messages are posted to `<base>/slashbin/foreman-board/events`. |
| `SLASHBIN_EVENTS_SIGNING_KEY__FOREMAN_BOARD` | Signs each body: `x-slashbin-signature: sha256=<HMAC-SHA256>`. |

Enabled with either unset, the Foreman logs one warning and sends nothing; `npm run doctor` reports which. To
undo, set `enabled` to `false`.

## What is sent

Every message is JSON with `v: 1`, `kind`, `eventId` (also the `x-slashbin-job-id` header) and `at`. Only a
`202` answer counts as received.

| `kind` | When | Carries |
|---|---|---|
| `snapshot` | A repo's cards changed | `repo` and `cards`: the full set of its open cards in a lifecycle stage, at most 1000 |
| `change` | Something happened to a card | `repo`, `number`, `type`, and when known `stage`, `agent`, `detail`, `url` |
| `heartbeat` | At start, then every 5 minutes | `repos`, and `stages`: `id`, `name`, `meaning`, `owner`, in lifecycle order |

A card always has every key: `number`, `title`, `url`, `stage`, `labels`, `assignees` (GitHub logins, `[]` when none), `hold` (`action`, `commentUrl`),
`waitReason`, `signoff` (`pr`, `url`, `unsigned`), `pr`, and `agent` (`seat`, `phase`, `startedAt`); one that
does not apply is `null`. Its stage is the running session's, else an announced hold's, else the one its labels say.

An approved card that is not being built says why in `hold.action`, in the picker's own words: the readiness line,
blocker, trust or acceptance hold it waits on, or the build or open PR it is queued behind. A check that could not
be read says so. When the reason names a card on this board, its current column follows in brackets, so a wait that
is met in practice shows. The card's stage stays `approved`.

A change's `type` is `stage`, `session`, `hold`, `unhold`, `pr`, `merged`, `promoted` or `release`. A hold,
release or wait the Foreman repeats every cycle is sent once, until it changes; the start and the end of one are one change each, also across a restart.

A running review's milestones (reading, depth check, final check) are `session` changes by the Tech Lead, one each, at
the time each was reached. Those reached after the last progress report follow when the review ends.

A stage's `owner` is the seat that moves a card out of it, or `null` when that depends on the card.

## What is never sent

Session reports, prompts and issue bodies. Titles, hold reasons and details have known secrets and
token-shaped strings redacted, then are cut to 500 characters.

## Failure

- **Changes** wait in `work-board/changes.jsonl` in the state directory and are sent again in order, across a
  restart. One sent twice keeps its `eventId`, so the receiver can drop the copy.
- **Snapshots** are not queued: only the newest per repo is sent once the receiver is back.
- A failed send is retried on the next event, or within 30 seconds. The first failure logs
  `work-board: send failed: ...` once per outage; recovery logs `work-board: sending recovered`.
