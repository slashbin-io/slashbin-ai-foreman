# Work requests

The optional `work-requests` observer asks an agent for the action a card needs, through a work-request service you
run, and closes the request when the card moves on. It is off by default, never decides anything, and never delays
the Foreman.

## Enable it

```json
{ "workRequests": { "enabled": true, "to": { "needsRuling": "EM", "blocked": "EM", "deployFailed": "SRE" } } }
```

`to` names the agent to ask, as the service knows it, for each stage. A stage left out asks nobody. List only the
stages whose agent the Foreman does not already start itself.

| Key | The agent is asked to |
|---|---|
| `pendingVerification` | run the release gate, or hold a shipped-dark issue on its enablement |
| `awaitingRelease` | get a release PR the Foreman does not own merged or closed; an issue the `awaitingSignoff` request already names is not asked about |
| `awaitingSignoff` | sign off the issues that hold a release (one request per release) |
| `prodVerifyHeld` | sort a held production verification |
| `needsRuling` | rule on scope |
| `blocked` | clear a hold |
| `deployFailed` | get a failed dev deploy through; left out, the `blocked` agent is asked |

The service's address and the Foreman's key come only from environment variables, never this file:

| Variable | Use |
|---|---|
| `FOREMAN_WORK_REQUESTS_URL` | The service's MCP address. `https`, or `http` on this machine. |
| `FOREMAN_WORK_REQUESTS_KEY` | Sent as `Authorization: Bearer <key>`. Kept out of agent sessions, and redacted from what they print. |

With either unset, or no agent named, the Foreman logs one warning and asks nobody; `npm run doctor` says which. To
undo, set `enabled` to `false`; requests already open stay open, for their holders to finish or an admin to stop.

## What happens

- **Asked** once the card rests at the stage, at the end of a pass. The request carries the issue, the reason for a
  hold, what to do, the links, and what ends it. It is asked once, however many passes repeat it.
- **Kept** while the card stays there, also when the agent has returned or declined it. A new reason for the hold asks
  again if the last request was answered. A session the Foreman runs on the card changes nothing until it ends.
- **Closed** when the card moves on or closes. A returned request is accepted. One nobody took is withdrawn, saying
  where the card went. An agent that accepted has ten minutes to return its result first.

A card a person holds (`approved-for-human`) asks nobody. The Foreman does not answer questions on a request: the text
says to ask on the issue. It takes no work from the service; it builds what its work source gives it.

## What the service must offer

MCP over HTTP, with no session, answering a `tools/call` POST as JSON. The result's first text item is a JSON object.

| Tool | Arguments | Answer |
|---|---|---|
| `request_work` | `to`, `work`, `doneMeans`, `requestKey` | The request, with its `id`. The same key and words again must give the same request |
| `get_request` | `requestId` | The request, with its `state`: `requested`, `accepted`, `needs_input` and `returned` are open; any other is final |
| `close_request` | `requestId`, `outcome` (`done` or `cancel`), `reason` | Any object |

A refusal is a result with `isError: true` and the reason as text.

## Failure

- What is owed is in `work-requests/` in the state directory, one `request-<number>.json` per request, saved before it is sent. After an outage or
  a restart it is sent again with the same key, so nothing is asked twice. If it cannot be saved, nothing new is asked.
- A failed send is tried again on the next event, or within 30 seconds. The first failure logs
  `work-requests: send failed: ...` once per outage; recovery logs `work-requests: sending recovered`.
- A refused request is logged once and tried again after five minutes; the others go on. A refused key pauses
  everything for five minutes.
