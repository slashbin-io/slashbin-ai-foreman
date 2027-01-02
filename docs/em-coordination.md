# EM coordination map

What the Engineering Manager must do, and must not do, at every state the Foreman can put
work in. Read it before acting on any Foreman card, label or hold. It is written from the
source (`src/`), not from the other docs; where they disagree, this file and the code win.

`test/em-coordination-map.test.mjs` fails when the Foreman gains a stage, lifecycle stage,
hold code, unstick kind or deploy stop this file does not name. Adding one means adding its
row here.

## What the EM owes

Only these states wait on the EM. Anything else: none — wait. Details are in §1 and, for a hold's code, §2.

| State | What you do |
|---|---|
| `pendingVerification` | run the release gate (`/deliver-to-prod` 3a), then apply `ready for prod release` |
| `awaitingSignoff` | run the release gate for each unsigned issue and apply `ready for prod release`, or take the issue out of the release |
| `awaitingRelease` | get that release PR merged, or close it |
| `releaseParked` | lift `blocked`; for a repo-wide hold, on the production go, clear `github.prodHold` and its `repo-prod-holds.json` entry |
| `prodVerifyHeld` | read the newest verification comment: wait, file the verifier defect, or file the corrective issue. Never re-verify by hand |
| `awaitingEvidence` | sort the follow-up card, once one is filed |
| `needsRuling` | `/rule-on-scope <repo> <pr>`, and a PR comment opening `**EM scope ruling`; for a skip that spent its attempts, change the issue |
| `blocked` | fix the reason it names, then lift `blocked` on the issue, never on the board |

**The EM's whole input surface is seven things:** `approved` on an issue · a spec that clears
`## Pre-Flight` and `## Acceptance` · `ready for prod release` on each dev-verified issue ·
a PR comment opening `**EM scope ruling` · a PR comment opening `**EM QA re-run` · an issue
edit or a lifted `blocked` label · a new corrective issue. Everything else the Foreman, Tech Lead and SRE do by themselves. If the
action you are about to take is not one of these seven, you are doing someone else's stage.

Dependency-batch issues (Dependabot version and security updates) on a `dependencyPreApproved` repo are **filed by the Foreman
with both `approved` and `deliver-to-prod`** (owner, 2026-11-06: standing production grant for dependency upgrades and security
patches). The release gate therefore finds the grant on the issue itself (check 0 passes); you still run checks 1-6 and sign
`ready for prod release` per issue, and the SRE verifies dev and prod. A batch on a repo set to
`"develop-only"` is filed with `approved` and `dev-only`: it builds, and stays out of production until `dev-only` is removed.
A batch on a repo that is not pre-approved is filed bare.
The Foreman only files with the label; it never decides a release.

`deliver-to-prod` on an epic is **not** an input the Foreman acts on: it never decides a release
from it. The Foreman knows nothing about where a grant lives: at the `release-gate` (§3) it asks the EM
(`em.mjs grant-state`) and carries the answer in the reason, so a grant that landed calls the EM again. The gate itself is the EM's (the deliver-to-prod skill) for applying
`ready for prod release`.

## 1. Lifecycle stages (GitHub labels; the Paperclip card when that plugin is on)

Every stage in `STAGES` (`src/lifecycle.ts`). "Wait" means the Foreman moves it on its own
poll (every 5 minutes); touching it cancels or duplicates a stage.

| Stage | Label | Foreman does by itself | EM input |
|---|---|---|---|
| `approved` | `approved` | builds on its next cycle, once Pre-Flight readiness, `## Acceptance` and every blocked-by issue is merged to the base branch or closed (a blocker at `pr merged`, `pr approved`, `ready for prod release`, `release pending`, `prod verification held` or `ready to close` counts; open and unmerged does not); an `approved` issue that an already-open Foreman PR links, with a current CHANGES_REQUESTED review on its head, is not skipped as covered: implement advances it to `pr pending actions` (keeping `approved`) and revise takes it next cycle (an open PR with no verdict, or a merged PR, is left as it was); one feature PR in flight per repo, and with `buildWaitsForDevVerify` the next build waits until the last merge is dev-verified | none — wait. To hold a dependent until its blocker is **closed** (not merely merged), put `issue_closed: owner/repo#N` in a ```` ```readiness ```` fence under `## Pre-Flight` (one fence per issue; `src/github/readiness.ts`) — a blocked-by link alone releases it at merge. A spec it refuses gets one comment per reason: fix the body |
| `implementing` | — | implement session opens a PR | none — wait |
| `inReview` | `pr under review` | starts the Tech Lead review | none — wait |
| `reviewing` | `pr under review` | Tech Lead review running | none — wait |
| `changesRequested` | `pr pending actions` | revise session addresses it | none — wait |
| `revising` | `pr pending actions` | pushes a revision, back to review | none — wait |
| `merged` | `pr merged` | starts SRE dev verification | none — wait |
| `verifying` | `pr merged` | SRE dev verification (and visual QA on QA repos) running | none — wait |
| `qaReviewing` | `pr merged` | QA running visual and behaviour checks. `qaBeforeMerge` on: locally on the Tech Lead-approved, unmerged PR (PASS merges it, FAIL goes back to the builder, HELD holds it unmerged). `qaGate` on: on dev after the SRE passed; pass advances, FAIL/HELD holds | none — wait |
| `pendingVerification` | `pr approved` | posts "Waiting on EM verification" hourly if develop is ahead and nothing is authorized; unstick raises `release-gate`; a `**EM QA re-run` comment on its merged PR, newer than every QA Report, moves it back to `pr merged` (move `qaRerun`) | **yours:** run the release gate (`/deliver-to-prod` 3a) and apply `ready for prod release`. Nothing reaches production until you do. Its QA evidence is void or stale → post a PR comment opening `**EM QA re-run` on the merged PR, never run `check` yourself |
| `releaseAuthorized` | `ready for prod release` | puts it in the release PR on the next promote pass, moves it to `release pending` | none — wait |
| `awaitingRelease` | — | nothing: the release PR is not one the release stage owns | **yours:** get that PR merged or close it |
| `releasing` | `release pending` | Tech Lead approves the release PR, SRE merges, deploys, prod-verifies, soaks, closes the issue | none — wait. A failing EM sign-off status moves the card to `awaitingSignoff` |
| `releaseParked` | `release pending` + `blocked` (a stop holds the release), or, in a repo whose `github.prodHold` is set (the repo-wide hold), an issue waiting on your grant (`pr approved` or in a release PR) | nothing: the card leaves the active stages; no max age, never auto-closed, nothing promoted, merged or granted; the Foreman writes nothing to GitHub for it | **yours:** lift `blocked`, or on the production go set `github.prodHold` to null (and delete the entry in `repo-prod-holds.json`); the card returns to where its labels put it and the normal gates and sign-off apply |
| `awaitingSignoff` | `release pending` (card Blocked on the EM) while the release PR's `foreman/em-sign-off` status fails | nothing: the Tech Lead's approval and the SRE's deploy wait for the sign-off; the card returns to `releasing` when the status turns green | **yours:** the card names the unsigned issues of the release (or the release PR when none is listed), run the release gate (`/deliver-to-prod` 3a) for each and apply `ready for prod release`, or take it out of the release |
| `prodVerifyHeld` | `prod verification held` | re-verifies on 10 min → 6 h back-off; re-checks at once when production's head moves. **A hold is a card that shipped and awaits proof in production; it has a maximum age** (`backoff.holdMaxAgeMs`, env `FOREMAN_HOLD_MAX_AGE`, off at 0; production 7 days): past it the Foreman files the follow-up through the EM plugin (`fileVerifyFollowUp`), and only then closes the card as shipped, verification unresolved (move `prodExpired`; never recorded `prodVerified`). A failed filing leaves it open and retried. **Earlier, for an owed EM step:** a hold of reason `acceptance-failed` on a card whose body names an `EM-owned` step files the same follow-up (outcome `failed`) on the first failure and on each re-hold until filed (idempotent per card and hold origin), so a post-deploy step the EM owes is triggered by the failure, never by the EM remembering. A card that has not shipped is *blocked*, not held: it never expires | **sort it:** an expired hold's follow-up card is yours (it carries the hold's reason and evidence). read the newest prod-verification comment. A wait needs nothing. A check that cannot observe the outcome → file the verifier defect. Production broken → file a corrective issue. Never re-verify by hand |
| `awaitingEvidence` | `awaiting evidence` (your label, not a lifecycle stage) | nothing while it waits (a card that also carries a lifecycle or `blocked` label is left to its stage); **it has the same maximum age as a hold** (`backoff.holdMaxAgeMs`, env `FOREMAN_HOLD_MAX_AGE`, no knob of its own), counted from the card's newest timeline event, checked hourly by the reconcile stage. Past it: a card whose one search of merged production promotions finds one that lists it as a `- #N` manifest line (`releaseIssues` confirms each hit; no age window, run only for a card past the maximum age) is commented (shipped, the evidence bar was not met in N days, the `Done when:` text it waited on) and closed; **an unknown ship state never closes a card**: a card in none of them (merged only to the base branch, a search that finds nothing, or a hit the parser rejects) gets the follow-up filed through the EM plugin (`fileVerifyFollowUp`, reason `awaiting evidence`), a comment naming it, and the label removed. A failed search, filing or close leaves the card as it is (label kept, nothing filed) and is retried | **sort it:** a follow-up card is yours. Do not park a card here on a bar that cannot be built: a new bar is rehearsed at filing (EM#2129) |
| `needsRuling` | — | paused; the card stays Blocked on the EM, through a later "changes requested" update and a restart, until the ruling's revise starts | **yours:** `/rule-on-scope <repo> <pr>` and a PR comment opening `**EM scope ruling`; or, for a skip that spent its attempts, change the issue |
| `blocked` | `blocked` | paused: no build, and no review, QA-before-merge or revise of its open PR (foreman#167); the unstick stage calls the EM plugin (§3). The card's block (reason, holder, stage) survives a restart; a block a person or a seat's escalation put on the card is never undone while the issue stays at that stage | read the reason, fix what it names, then lift `blocked` or edit the issue — **on the issue, never the board** |

**QA before the merge (`qaBeforeMerge`, default off, EM#923).** For a `qaRepos` repo with the flag on, the order is review, QA, then SRE: the Tech Lead approves without merging (trailer `merged=no hold=qa-pending`, not a failure), QA runs `check --local` on that head (it boots the PR itself; it gets only the registry bearer; its report on the PR shows up to 8 screenshots, kept 30 days), and only a PASS has the Tech Lead merge before the SRE's dev verify. The merge is `review-pr --merge-approved <the full sha QA passed>`: merge only, never a new judgment. Trailer `hold=head-moved` (the PR head changed after QA) means no merge, nothing charged, and the card goes back to review for the new head; `hold=not-approved` is a charged hold. Only a consistent result is remembered (PASS with exit 0, FAIL with exit 1, marker keyed by the full head sha); an inconsistent one posts `verdict=INCONSISTENT`, holds on every retry, and is not a review round. The card stays `inReview` and shows `qaReviewing` while QA runs. A QA FAIL moves it to `changesRequested`, counts as a review round toward the review-rounds alert (a FAIL that stands on an unmoved head posts a `foreman-qa-fail-stands` comment, so each send-back is a round), and the revise session is handed QA's failing lines **only from a FAIL on the current head** (a FAIL on an older head is stale and is not handed over, and a later re-run PASS on the same head replaces its FAIL; `qaFailLinesForHead`); the SRE never sees it. **A FAIL that was QA's own defect (a QA fix has since merged) is cleared by a PR comment opening `**EM QA re-run` on the open PR:** when it is newer than the latest QA Report for that head, the next QA pass voids the reused verdict for that sha and runs `check --local` again instead of reusing the marker. It is spent by the fresh report it produces (so it runs once per comment; a later FAIL on the same sha stands again until you post another), and it is not a review round. **It works from `pr pending actions` too** (where the FAIL left the card, owned by the revise phase): before any revise gate or session, the revise phase sees the comment (newer than every QA Report for the current head), sends the card back to review (move `qaRerunRevise`, `changesRequested` → `inReview`), clears the no-commit streak and launches nothing; the next review/QA pass then runs `check --local`. Without it, an unmoved head keeps posting `foreman-qa-fail-stands` every round. The same comment on a merged PR is the post-merge re-run (`pendingVerification` → `qaRerun`). Holds `qa-held-qa-local-boot-failed` and `qa-held-qa-local-seed-missing` (owner QA / Console), `qa-held-worker-data-unavailable`, `qa-held-attribution-unavailable` and `qa-errored` are tooling holds: deferred, nothing charged, nothing merged. Flag off or repo QA does not cover: unchanged.

**Builder preflight (on for every QA-covered repo).** After a build or revise session pushes, and before the card's label moves to review, the Foreman runs `qa.mjs preflight --local --repo R --ref <the pushed head sha>` (same secrets runner and registry bearer as the local QA run; 20-minute cap). It boots the branch, captures the pages the PR touches at every registry viewport and checks, with no model call, page-level horizontal overflow, elements clipped by `overflow:hidden`, and a pixel diff against QA's local baseline (information only). Exit 1 (findings): a fix session runs on the same branch with QA's finding lines, then preflight runs again, at most 2 fix rounds; a fix that pushes nothing ends the loop. Exit 3 (could not run), a timeout, an unreadable head or a repo QA does not cover never blocks: a could-not-run, or a finding that survives the rounds, is a PR comment opening `## Builder preflight`, and the PR goes to review. QA's own `--local` gate stays the independent check and is unchanged; a clean preflight does not skip it. Nothing for the EM to do unless the comment keeps appearing with the same could-not-run reason, which is a QA tooling defect to file on QA.

**QA coverage (EM#794 C, slashbin-ai-foreman#242).** A repo is covered when it is in `qaRepos` (the override: covered even when QA says no, no spawn) or when `bin/qa.mjs covers --repo R` exits 0, run through `qaSecretsRunner` with the registry bearer (`EM_SLASHBIN_MCP_ROUTER_BEARER`, else `SLASHBIN_MCP_ROUTER_BEARER`). Exit 1, an unset runner or a QA without `covers` is not covered. QA output `registry-unavailable`, or a timeout, is unknown: review of that repo waits, and a verify pass holds as `qa-coverage-unknown`, a tooling hold that charges nothing. Answers are cached per repo for `pollIntervalMs`.

**A void PASS is not a verdict (slashbin-ai-foreman#158).** A QA PASS with `Shots: 0` on a PR that changed `client/` code or a whole-app build input (`vite.config.*`, `package.json`, a lockfile, `tsconfig*.json`, `index.html`, …; the QA agent's `BUILD_INPUT` set) checked nothing. Before the merge it holds as `qa-held-page-unplaced` (charged), and a reused PASS marker of that kind is run again. After the merge, the verify stage runs the QA gate on dev, even with `qaBeforeMerge` on, whenever the PR has no real PASS newer than the EM's last `**EM QA re-run` request: a FAIL is `visual-qa-failed` and goes to `rework-decision` like any other.

Variant: **`deployFailed`** (a `blocked` card whose dev deploy failed) is the SRE's, not the
EM's: route it to the SRE, then release the hold.

Variant: **`verifyScheduled`** (a `merged` card whose dev verification the SRE held until a time, or could not run) is a scheduled wait, not a failure: the comment reads "Dev verification scheduled — PR #N resumes <Central time>" and nothing is needed from the card; the Foreman retries then.

Variant: **`shippedDark`** (a `pr approved` card labelled `shipped dark`: its code rode a release with its flag off, SLA-5216) is never "nothing to release". Hold it on its enablement: name the step (the flag on in production, and whatever must hold first) and its owner, then sign it when that step is ready. The promotion-stall note skips it.

**The card follows GitHub on its own (EM#1150 feature 6).** Each pass, the Foreman's mirror
places every card from GitHub: the column and the holder the stage calls for (a hand-off lost
to a Paperclip outage is re-made next pass), a card for any lifecycle issue that has none,
created at its stage, and done or cancelled, with no agent or person on it, for every card whose
issue is closed or released. A closed issue's card is terminal: no late or deferred stage update
moves it or assigns anyone, until GitHub reads the issue open again. A hold a person or a seat
put on the card after the last pass is read live before any stage move, a deferred one included,
so it is kept (a seat escalating during its own run stays Blocked), and a
ruling block a Paperclip outage lost is re-delivered on the next pass. Never fix a card by hand
that the next pass would place: fix the issue.

**Human-lane repos.** The Foreman has no role there: a repo the registry puts on the `human` delivery lane is not a Foreman repo and has no entry in `.ai-agent.json` (a `syncOnly` entry fails config load). EM input: none.

**An `approved-for-human` issue on a Foreman-built repo.** It is a person's, not the Foreman's. Its Paperclip card is held by the one configured `paperclip.humanUserId` (one person today), and the Foreman does not implement it. So one repo can carry both Foreman-built (`approved`) and human-built (`approved-for-human`) issues; the builder lane is per issue, not per repo. EM input: none.

## 2. Holds by code

A dev-verification hold is planned by `verifyHoldPlan` (`src/phases/verify.ts`) into one of
four kinds. **Charged** holds spend one of 3 attempts on `backoff.verifyRetry`: the retries
come at 10 minutes, then 20, then the issue goes `blocked` (verify-exhausted).

| Code | Kind | Foreman does by itself | EM input |
|---|---|---|---|
| `codex-unavailable`, `em-mirror-unavailable`, `registry-unavailable`, `tooling-unavailable`, `evidence-check-failed`, `no-evidence-comment`, `qa-errored`, `qa-coverage-unknown`, `qa-held-qa-local-boot-failed`, `qa-held-qa-local-seed-missing`, `qa-held-worker-data-unavailable`, `qa-held-attribution-unavailable`, `qa-held-dev-unreachable`, `qa-held-sign-in-failed`, `qa-held-review-unavailable`, `qa-held-pr-unreadable`, `qa-held-baseline-unreadable`, `qa-held-registry-unavailable` | defer (tooling) | retries on `backoff.agentUnavailable` (2 → 30 min), no attempt charged, silent. Its age is recorded on the issue (`toolingHeld.firstHeldAt`, kept across a slug change and a restart). Past `toolingHoldLimitMs` (default 2 h) it is **blocked once**, naming the slug, the PR and the age; it stops holding the repo's next build, later merges are verified before it, and it is still re-asked, uncharged. A verdict deletes the row and unblocks the card (slashbin-ai-foreman#350) | none until the `blocked` — then it is a tooling defect: file it on the SRE or Foreman |
| `github-unavailable` (Tech Lead exit 3), or a Tech Lead exit 1 whose stderr is a transient GitHub transport error (TLS handshake timeout, ECONNRESET, ENOTFOUND, `dial tcp`, 502/503/504), or an empty response on its GitHub write (`gh api --method POST` / `-X POST` with `unexpected end of JSON input`: the write is unconfirmed and never claimed landed; re-running is duplicate-safe, and the defer is capped at `repoFailure.maxFailures` waits, then the ordinary failure; a bare parse error does not qualify, foreman#392) | defer (tooling) | the review is retried on `backoff.agentUnavailable`, no failure charged, the card is **not** moved to Blocked, silent (foreman#180). Auth, 404, 422 and rate-limit errors are never treated this way | none — wait. Persisting for hours is a tooling defect: file it on the Foreman |
| `wait-until-YYYYMMDDTHHMMZ` | wait | retries at that time, no charge. A **release's** prod verification that returns it (the SRE's check needs a later time, e.g. a monthly cron) is announced once per release PR and `eligible_at`: a comment on each issue and a card note saying live in production, deploy verified, waiting until that time for the SRE's reason, nothing needed. A changed `eligible_at` says it again. **A check observable only after the next 24 hours is a scheduled Paperclip follow-up, not an open card; the card closes on everything observable now** (owner, 2026-11-15): the Foreman asks the EM to book it (`scripts/routines/deferred-verify.mjs schedule`, one routine per repo and time), then closes the issues naming the routine. The follow-up re-runs `verify --mode prod`; a pass is posted, a fail reopens the issues. If nothing could be booked, the release waits as above | none — wait. A card that looks stalled with this note is not stalled |
| `visual-qa-failed` | decide | **files nothing and builds nothing.** Holds at its cap at once (retrying unchanged code cannot pass) and raises the unstick kind `rework-decision` in the same cycle, with the PR, the files it touched, the verdict and the evidence links (owner, 2026-10-31; console#1538: an automatic rework changed `JourneyBar.tsx` while the cause was in `DashboardLayout.tsx`, and the release queue was held ~24h) | **yours — decide the fix, on the first FAIL.** Read the evidence, find the component that owns the defect (it may lie outside the PR's files), and file the corrective **linked to #N** (below) or edit the spec. The linked follow-up merging into base (`correctionMerged`; any other base commit is `baseAdvanced`) or a spec edit (`specEdited`) releases the hold and re-verifies |
| every other `qa-held-*` (`unsafe-host`, `browser-crashed`, `nothing-captured`, `page-unplaced`), `qa-inconsistent` | charged | 10 min, 20 min, then `blocked` | after exhaustion: read the QA report, fix the spec or file the defect |
| `dev-verify-failed`, `deploy=…` | charged | blocked with owner SRE (`deployFailed`) | route to the SRE |
| `acceptance-not-verified` and every other code | charged | 10 min, 20 min, then `blocked`; the retries keep running, but the first failure also raises `rework-decision` (§3) | **yours — decide the fix, on the first failure; do not wait out the attempts.** Read the evidence and the touched files: edit the spec (`specEdited` releases it at once) or file the fix linked to the held issue (below). The linked fix merging into base after the hold releases it and re-verifies with a fresh attempt count (`correctionMerged`); an unrelated base commit (`baseAdvanced`) does **not** release this one. Deploy failures (`dev-verify-failed`, `deploy=…`) and runs that returned no verdict raise nothing early; they stay with the SRE and `verify-exhausted` |

**A fix for a held verification jumps the queue only when it is linked to the issue it corrects.**
The Foreman knows one relation, *corrects* (`Relation`, `src/adapters.ts`): issue F corrects
issue N. While N's dev verification holds the repo, F builds at once, alone, ahead of the
queue (`correctionsToBuild`, `src/phases/verify.ts`). GitHub records the relation three ways,
read only by the GitHub plugin (`relationsOf`, `src/github/corrections.ts`): mark **N blocked
by F** (the exact link: N's verification does wait on F), make F a **sub-issue of N**, or end
F's title `— follow-up to #N` (optional; kept so everything already filed keeps working). The
core never reads a title. A corrective the EM files for an unmet outcome must carry a link;
without one, the fix queues behind the very verification it is meant to clear.

The Foreman never guesses the link. When nothing corrects N and an approved issue's body
mentions N (`#N`, `repo#N` or `owner/repo#N`, e.g. in `## References`), that issue stays
queued, the Foreman raises the unstick kind `unlinked-fix` once for it and N (§3), and posts
one comment on it: "This looks like the fix for #N; mark #N as blocked by this issue, or make
this a sub-issue of #N, or it queues behind #N." It moves no card and is not a block. Add the
link and the next pass builds the fix first.

**A person's PR with no approved issue** (foreman#533). When an open feature PR names no open `approved` issue and at least one
of its commits is a person's (not the Foreman's login, `trustedActors` or `backoff.skip.agentLogins`; a merge commit or a GitHub App counts like any other; a commit tied to
no account is a person's), the Foreman raises the unstick kind `unlinked-pr` once for that PR, before any review, and holds the
review until you answer. Write the issue from the PR, link it in the PR body with `Related to #N` and end the PR title with `(#N)`; the next pass adopts it when the PR's branch starts `foreman/` (any other branch: next paragraph). Never a closing keyword: where the base is the default branch it closes the card at merge, and the release then reads as work with no issue.
Escalated or declined, the PR is reviewed with no issue, as an agent's is. One that names an open issue without `approved` is raised
too, and stays held until the issue is approved or the PR is closed. With no EM configured, or commit authors that cannot be read,
nothing is raised. An EM that cannot be reached after 3 calls does not hold the PR.

**A person's PR on a branch the Foreman does not own** (foreman#45). A PR that names an approved issue from a branch that does not
start `foreman/` covers the issue, so nothing is built twice, but no stage reviews or merges it. When a person wrote any of its
commits, the build pass raises `unlinked-pr` once for it with a reason that says `SIDE BRANCH`. The EM re-homes it with
`scripts/foreman/rehome-side-branch.mjs` (EM repo): the same head commit on `foreman/<issue>-<slug>`, a PR from there that names the issue
with `Related to #N` and `(#N)` in the title, and the person's PR pointing at it instead of the issue. Never rewrite or push to their branch: with their commits unchanged, their PR shows merged when yours
merges with a merge commit. An agent's own side branch is not raised.

**An orphan feature PR the Tech Lead asked changes of** (foreman#135). A feature PR that names no issue (a commit a person
pushed straight to the base branch, which the reconciler turned into a PR) holds the build queue, and no stage revises it: revise is
issue-driven. While it is under review the Tech Lead decides it and the queued issues wait. Once its current review verdict is
CHANGES_REQUESTED, the Foreman holds each queued issue Blocked (escalated at `approved`, so a lost first write is re-delivered) with the PR, its author and the verdict, once per head, and hands it to
you as the unstick kind `needs-ruling` (no new kind). Fix the PR by hand, close it, or rule on it: closing or merging it, or a new
head, lifts the block and the queue builds.

Blocks the build and release stages raise (`BlockKind`, `src/unblock.ts`; each releases
itself when its check turns true):

| Kind | Cause | Releases itself on | EM input |
|---|---|---|---|
| `skip` | the implementer declined (3 attempts) | `transientCauseGone`, `waitedOnDone`, `issueChanged` | change the issue so it can be built |
| `divergence` | retired (foreman#208): no shared branch to diverge; kept in the list so old records still read | none | none |
| `verify-no-pr` | `pr merged` with no merged PR closing the issue | `mergedPrFound` | link the PR or fix the label history |
| `verify-held` | dev verification failed, waiting out back-off | `specEdited`, `correctionMerged` | none — wait |
| `verify-exhausted` | dev verification spent its attempts | `specEdited`, `correctionMerged` (an issue that corrects it, linked as below, had its PR merged to base after the hold: re-verifies, forcing the SRE to run again), `baseAdvanced`, `holdNoLongerCharged`, and for a deploy failure (`dev-verify-failed`, `deploy=…`) `srePassedSince` (the SRE's newer PASS evidence for the merge: `pr approved` with no new run) and `deployRepaired` (a newer SUCCESS dev deployment on the merge SHA, or any status newer than the hold in the dev deployment's history showing a redeploy began (Railway reuses one GitHub deployment per SHA and can leave a stale `failure` as the newest status, SLA-4625): re-verifies, forcing the SRE, which reads Railway, to decide) | edit the spec, or file the fix linked to the held issue and let it merge; a repaired environment needs nothing |
| `revision-exhausted` | revise failed twice | `prHeadMoved`, `rulingPosted` (an `**EM scope ruling` PR comment newer than the moment the retries ran out: clears the failure count and the stopped/escalated state and buys one more revise on the unchanged head) | rule on scope or file the fix |
| `revision-stalemate` | revise made no commit twice on the same PR head (kept across restarts and idle passes; cleared by a push, the PR closing, or an `**EM scope ruling` PR comment newer than the last no-commit round, which buys one more revise) | `prHeadMoved`, `rulingPosted` | rule on scope |

A hold that stands on one PR (`revision-exhausted`, `revision-stalemate`, and the unstick kind `needs-ruling`) also ends
when that PR is no longer open: merged or closed, the unstick stage releases it (`releaseClosedPrHolds`, `src/phases/unstick.ts`),
moving the card out of Blocked and dropping the question, so the EM is not asked about a PR that already shipped.
With another blocker standing on the issue, only the PR's question is dropped and the card stays Blocked. An unreadable PR keeps the hold.

Release-stage stops (`DEPLOY_STOPS`, `src/phases/release.ts`): **`predeploy-stop`,
`merge-refused-repeatedly`, `merge-blocked-check`** each label the release's issues
`blocked`. Read the SRE's reason and get it fixed. Every other deploy hold is
retried on `backoff.releaseRetry` (5 min → 2 h) — wait.

- **`predeploy-stop` re-checks itself.** The Foreman records the stop on the release PR
  (`predeployStop`: time, issues, head, the SRE's reason). No sooner than
  `backoff.predeployStopRecheckMs` (default 24 h) after the last STOP, or as soon as the SRE checkout moves to new code when the STOP's gap class is `tooling-gap` or `spec-defect` (once per change), it asks the SRE to run the
  pre-deploy check again (read-only; the SRE's deploy returns `owner-hold` without validating while an issue is `blocked`, so the Foreman lifts its own `blocked` first and puts it back on anything but a merge). A **PROMOTE** merges the release, and the Foreman lifts `blocked` from
  those issues itself and goes on as usual. A **repeat STOP** keeps `blocked`, restarts the 24 h clock and posts
  **no** comment when the SRE's diagnosis (verdict text and gap class, never the evidence URL) is the same as the last one; it comments only when the reason changed. You
  lift `blocked` by hand only to release it sooner. The recorded stop is what marks the block as the
  Foreman's: a `blocked` a person applied (an issue the record does not name, or one whose label any
  other account ever applied) is never retried, and neither are `merge-refused-repeatedly` and
  `merge-blocked-check`. A re-check that ends in a Tech Lead refusal, `merge-refused-repeatedly` or `merge-blocked-check` puts `blocked` back and ends the timed retry (the record is deleted: a person decides). An `owner-hold` or a transient failure puts `blocked` back and keeps the record. A `predeploy-stop` raised before this record existed has none: lift it by hand once.

Build-side refusals (no card move; one comment each): an issue filed by, or approved by, an account the repo's `trustedActors` list does not name (hold
`untrusted-actor`; one comment names the actor and the list; no `blocked` label and no block to lift:
waiting for a trusted account is the hold). An unlisted **author** never builds, whoever approves it: file
the request as a new issue to Slashbin's standard. An unlisted **approver** is released by re-approving
(a trusted account re-applying `approved` releases it next cycle). A failed author or approver read builds
nothing and says nothing until it succeeds),
a missing or invalid `## Acceptance`,
an unmet Pre-Flight readiness fence, an unmerged blocked-by link (silent), a dead blocker
(closed with no PR: dependents are blocked and the EM is told). Each needs the spec or the
blocker fixed, then nothing — the next poll picks it up.

## 3. Unstick: when the Foreman calls the EM

The `unstick` stage asks the EM plugin (`src/plugins/em.ts`, which runs `bin/em.mjs unstick`) about each stuck item, by kind (`UNSTICK_KINDS`,
`src/unstick.ts`): `skip`, `divergence`, `verify-held`, `verify-exhausted`, `verify-no-pr`,
`revision-exhausted`, `revision-stalemate`, `needs-ruling`, `dead-zone`, `deploy-failed`,
`release-gate`, `rework-decision`, `unrelated-error`, `epic-ready-to-close`, `dependency-batch-loop`, `unlinked-fix`, `epic-decompose`, `corrective-chain`, `check-defect`, `stalled`, `landed-changes-requested`, `unlinked-pr`. Verify holds become candidates only after their attempts are spent,
except `rework-decision`: the first visual QA FAIL, or the first charged verification failure that returned a
verdict, is called in the same cycle, with the PR, the files it touched, the verdict and the evidence links in
the reason. It is one call per failure (a retry that fails the same way keeps the first evidence); a charged
hold hands over to `verify-exhausted` when its retries run out. The Foreman never decides the fix itself.
`release-gate` fires on any open `pr approved` issue without `ready for prod release`. Its reason carries the issue's labels and the `deliver-to-prod` state of the issue, the epics its `## References` name, its sub-issue parent and its follow-up origin, so a grant that lands on any of them while it waits is a new question and calls the EM again at once (the Foreman does not decide the release; an unreadable place keeps the last reason); never schedule a re-check for a grant.
`unrelated-error` fires when a dev verification, a prod verification or the first prod deploy prints `Not caused by
this release, needs triage:` (the SRE passed the release and excluded the error). The reason carries the signature,
the repo and PR it was first seen on, and the SRE's evidence links. It is repo-level (issue 0), once per distinct signature
(numbers and long hex folded), never again for that signature from any PR, and it never holds the release.
The EM routes it to the owner: an issue on the owning repo, or an SRE change request for a credential or infra
fault (2026-10-31: an expired dev Stripe key was excluded for 8 days with no owner, SRE#369).
`epic-ready-to-close` fires when the release stage closes an issue after its production verification and that issue
names an epic (`<epicRefLabel> #N` in its body; unset, this kind never fires; or in the body of the issue the issue it corrects names).
It is repo-level (issue 0), once per epic and closed issue, and never holds the release. The EM runs its READY TO
CLOSE check for the epic and closes it only if every child is done: closing is the hand-off to the PO, and nothing
else makes it (foreman#151).
`epic-decompose` fires for an open epic in `epicRepo` that carries `approved`, none of `approved-for-human`, `blocked`
or the operator-hold label (each means a person must act; the EM's `NOT_DUE` list is the source), and no open native blocked-by issue (the EM's test: a prerequisite
releases itself when it closes), and either has no child or is at a feature boundary: every filed child closed while the epic's
numbered `**Decomposition plan` comment still lists unfiled features (the close gate's rule, EM#1074). Both tests are the EM's own (`epic-coverage.mjs`, `scripts/lib/epic-children.mjs`, `scripts/lib/epic-plan.mjs`, `scripts/lib/epic-decompose.mjs`),
never copied here: the Foreman asks `bin/em.mjs decompose-candidates --json` (a board scan, so at most every 30 minutes,
and while a call is open only with the stall clock on) and gets `[{epic, approvedAt, after?, requeue?, stalled?}]` (`after` is the last-filed child at a boundary). A `stalled`
entry is a third trigger: an open card under the epic, in a repo the EM builds, that nobody has touched for 2 business days.
Its `after` is that card and when it was last touched, and the call asks the EM to move that card, not to break the epic
down. Stalled entries are asked after all the others, each group oldest approval first. An epic whose Paperclip card is `blocked` is left out of that list (the EM reads the card, `scripts/paperclip/blocked-epic-cards.mjs`; the Foreman cannot, its card index is per configured repo), so a blocked card is never dispatched and nothing retries it. An EM escalation or timeout leaves the epic's card blocked on its owner; the card leaving `blocked` is the only re-queue, shown as `requeue: n` (the EM's count of its own escalation markers) which makes a new question, not a timer or attempt counter. It raises the first one that has
no question yet, one at a time, repo-level (issue 0) on the first repo that runs stages; `dedupeKey` is the epic, the time of its
last `labeled approved` event and, at a boundary, the last-filed child, so a re-approval or the next boundary is a new question and a standing one is never asked twice. One call is open across all epics (`decomposeInFlight`, read from the repo record, so a restart never starts a second); the next starts only after the EM's verdict is recorded. The EM runs
`/decompose-epic <N>` under its one-feature-at-a-time rule and answers on the epic: acted only if a child exists afterwards (at a boundary: a child newer than `after`),
else escalated. It replaces the Paperclip decompose-stage assignment (EM#2124 chat bridge looped todo/blocked; 12 epics overdue on 2026-11-17).
`unlinked-fix` fires when a held dev verification #N holds the repo's queue, nothing corrects #N, and an approved
issue's body mentions #N (§2) while not itself blocked by #N (then it builds on #N and is never its fix). Its subject is that issue, once per issue and #N (`dedupeKey` #N), standing until the
issue closes. The EM confirms it is the fix and adds the link (#N blocked by it, or it a sub-issue of #N), or rules it
is not and writes nothing.
`corrective-chain` fires when a held dev verification #N (the issue the build-first check would build fixes for)
has a third corrective: a same-repo issue #N is blocked by, filed after #N's PR merged (`correctivesOf`,
`src/github/corrections.ts`; `correctiveChainBroken`, `src/phases/corrective-chain.ts`). Its subject is #N, once
(`dedupeKey` `chain`). From then the Foreman builds no corrective for #N; they queue behind it. The EM switches #N
off (a `Dark flag`, so it stops holding the release) or redesigns the remaining work as one issue (#353:
nine correctives in 24 hours held its release).
`landed-changes-requested` fires when commits reach a lane repo's base branch without an approved PR and the Tech Lead's
range review asks for changes (on by default since EM#4646; `FOREMAN_LANDED_REVIEW=0` turns it off, and off it reads, calls
and writes nothing; slashbin-ai-foreman#393). The reconcile stage, last, compares `origin/<baseBranch>` after its fetch with the repo record's
`landedHead`. With none it records the head and asks nothing (no backfill). When they differ it runs the Tech Lead's
`review-landed --repo --base --from <landedHead> --to <head>` once per range; the Tech Lead owns the provenance rule. COVERED or
APPROVE records the head. REQUEST_CHANGES raises one notice (subject 0, `dedupeKey` `<from>..<to>`), then records the head, then
posts one warn event. Any other outcome (exit 1/2/3, the 20-minute timeout, a trailer for another range) leaves the record and asks
again next pass. The base branch is never blocked; the EM files the corrective.

**A release held by `blocked` is read for fix-forward first (EM#4646).** The release stage reads each held issue's GitHub
"blocked by" links (`src/phases/fix-forward.ts`). A held issue with none: the hold reads as before, and past the stall clock's
bound the EM is told to `revert`. Fix cards linked and one still unmerged: nobody is asked; the stall resolves and the log
names the cards it waits on. Every fix card merged, on the Foreman's own Tech Lead refusal (not a person's `blocked`): the
Foreman runs `review-landed --from <production head> --to <release head>` once per release head; APPROVE or COVERED lifts
its `blocked` with a comment, and the next pass asks for the promotion approval again. A refusal, a person's `blocked` or
another stop is reported to the EM as `re-review`. **To fix forward, the EM links each fix card as "blocked by" on the held
release card;** an unlinked fix card is invisible to this read.
`check-defect` fires when one verifier check defers dev verification on two different PRs (dark behind `FOREMAN_CHECK_DEFECT`,
off unless set: off, it writes and raises nothing; slashbin-ai-foreman#366). Failed verdicts never count: they are findings about the
change. Its subject is the lowest affected issue, `dedupeKey` the check id (`<owner/repo>:<slug>`) plus the sorted affected list, so a newly
affected issue is a new question. The reason is JSON (`checkId`, `canonicalRepo`, `check`, `affected`, `firstFailure`), no timestamps.
The EM looks for an open issue on that repo whose body carries `checkId: <checkId>`: found, it adds blocked-by links from each affected
issue, idempotently; absent, it files one defect and links them. The Foreman files and links nothing: a later verify pass reads the
defect back (a blocker of an affected issue whose body names the check id). While the check is `filed`, an issue it lists and is held on no
longer holds the repo's next build; its defect blocks it. Closing the defect records `closedAt`, and the existing verify pass re-asks any
issue still held. A defer is never turned into a pass.
`dependency-batch-loop` fires when the dependency sweep has filed the same batch (the same Dependabot PRs at the same head
commits) 3 times in 24 hours. The sweep then **holds that batch**: it files nothing more for those PRs and raises this kind once,
repo-level (issue 0). Each of those issues ended with no PR of its own (`landed`), so a Dependabot PR is almost certainly open
after its version reached the base branch and the Foreman's close of it failed (foreman#230: mcp-services #627, 397
sessions). The EM finds out why, closes or fixes the PR(s); a new Dependabot push is a new batch and is filed once. Never
file the batch by hand. A `landed` batch issue closes its Dependabot PRs itself (a comment naming why) and records the batch
as `landed`, after which the sweep never files that batch again.
`dead-zone` is an issue in a state reconcile cannot recover; a reviewer-declared hold is
never auto-recovered and goes to the EM as a message.

**How alerts reach the EM.** Every sender (release, verify, promote, the dependency sweep) hands the
outbox one typed `Alert` (`kind`, `subject`, `dedupeKey`, `reason`) through `EmHandoffs.raise`
(`src/unstick.ts`); there is no per-kind write path. The unstick stage delivers it. One rule re-arms
every kind in `nextStep`: a `failed` entry whose 3 attempts are spent is called again after an hour
(`SPENT_QUESTION_REARM_MS`) one call each time, the wait doubling (1 h, 2 h, 4 h, up to 24 h; `SPENT_QUESTION_REARM`), never a fresh burst of 3; the first burst running out gives one give-up notice. Delivered entries (`invoked`, `escalated`,
`declined`) are never re-armed this way.

**One pass is bounded.** An unstick pass starts no new EM session after 30 minutes (`UNSTICK_PASS_BUDGET_MS`, `src/phases/unstick.ts`); the questions not asked wait for the next pass, which asks the least recently asked first, fresh ones before retries.

**Kind contract.** At startup the Foreman runs `bin/em.mjs kinds --json` and compares it with
`UNSTICK_KINDS`; a kind the EM does not publish is logged as an error. If the EM rejects a kind
(`unknown kind '<kind>'; nothing written`, exit 3), the entry is recorded `failed`, not `declined`,
so it is retried once the EM is fixed. Any other exit 3 stays `declined`.

After 3 failed calls (`UNSTICK_MAX_ATTEMPTS`) the Foreman posts a give-up comment
@-mentioning `unstickEscalationOwner` (unset, the give-up is only
logged). **That comment means the EM failed its stage** — a give-up is never the first the owner hears
of a stuck card.

**An `invoked` answer on an issue is a handoff, not a resolution** (a repo-level alert, issue 0, has no issue to watch: once the EM took it, it is delivered and never recalled; for the three notice kinds, `unrelated-error`, `epic-ready-to-close` and `landed-changes-requested`, that delivery also leaves a receipt on the repo record (`receipts`, key to time) and deletes the entry, and `raiseAll` skips a receipted key. An `epic-decompose` question the EM answered (invoked, declined or escalated) is reduced to a receipt the same way, and its epic is not asked again for that tag. A receipt is kept 90 days (`RECEIPT_KEEP_MS`); a question still standing after that is asked once more. Each kind's lifecycle, `notice`, `handoff` or `blocker`, is declared in `UNSTICK_LIFECYCLES` in `src/unstick.ts`). If the question still stands, the Foreman
calls `unstick` again after `backoff.handoff` (10 min, 30 min, 90 min), then posts a second kind of
give-up — "the EM took this hold but nothing moved" — @ the same owner, about 7 h after the first
call. So on a re-call, check whether the seat you handed to is still alive before handing again: a
seat that ran out of tokens leaves a blocked card and nothing else (SLA-3693, 2026-11-05).

**A refusal is not a failure.** When `em.mjs unstick`'s output ends in the runner's limit message
(out of tokens, rate-limited; the patterns are the Foreman's `runner` config), the outcome is
`refused`: no attempt is spent, the pass stops calling, and the call is made again once the stated
reset (or the upstream back-off window) has passed. A run that fails on GitHub's API rate limit for the EM's account (not exit 0, 2 or 3) is `refused` the same way, the pause lasting to the account's reset or 15 minutes when it cannot be read (`src/plugins/em.ts`).

## 4. Release: how work reaches production

- **No timer.** Promote opens or updates the release PR on every poll when an issue is
  `ready for prod release` (or carried) and the base branch differs from production.
- **A release ships all of develop.** Every merged issue on develop that production lacks is
  carried into the release PR as *listed, not signed*.
- **The EM signs each listed issue.** While any listed issue lacks `ready for prod release`,
  the PR shows a failing EM sign-off status and the Tech Lead and SRE do nothing. The
  release waits on the EM, silently, until every carried issue is labelled.
- **A dark issue never holds it.** An issue whose `## Pre-Flight` names `Dark flag: <ENV_NAME>`
  (capitals, an env flag that is off unless set) ships switched off, so an unsigned one does not
  fail the EM sign-off status (`darkIssues`, `src/github/dark-flag.ts`; `withoutDark`,
  `src/phases/release.ts`). It is not `release pending`, so the release neither verifies nor
  closes it; once signed, a later release carries it. Turning the flag on in production is a
  separate, signed step. A Pre-Flight that cannot be read is not dark.
- Then the Tech Lead approves, the SRE merges and deploys. **The Foreman never merges.**
- Prod verification follows; a pass closes the issue and schedules a soak re-verify 30
  minutes later. A hold is `prodVerifyHeld` (§1).
  A hold the soak raised (`soak:<slug>`) is re-verified by a fresh soak (`--mode soak --recheck`),
  never by prod verification: only a soak pass closes it. A soak NOT VERIFIED for a `tooling-gap`
  with no regression passes, the gap named in the close comment.
  A held release waits out its back-off, but a follow-up (a release whose issues correct the held
  one's) that passes its soak re-arms it: re-verified 10 minutes later, attempts reset. The
  head-moved probe waits one soak window (30 minutes) with attempts reset. A re-verify that holds
  for the same slug comments `Re-verified, still held`.

## 5. Self-healing limits (when "wait" stops being the answer)

| Loop | Limit, then |
|---|---|
| visual-QA FAIL | no loop: held at once, the EM decides (`rework-decision`) |
| dev-verify retries | 10 min, 20 min, then `blocked` |
| revise | 2 failures → `revision-exhausted`; 3 review rounds → `needsRuling` |
| skip hold | 3 attempts → `blocked` |
| tooling defer / prod-verify / release retries | uncapped back-offs |
| QA run | 90 minutes, then `qa-errored` (free retry) |
| unstick calls | 3, then the give-up comment to the owner |

A card past its limit is the EM's. A card inside its limit is not: wait for the loop.

## Stalls (`FOREMAN_STALL_CLOCK`, on in production)

`src/stall-clock.ts` records when a stall began: one `IssueRecord.stalls[cause]` entry per issue and cause, with a
`startedAt` written once (a retry, restart or relabel never resets it). The unstick scan calls `sweep` each pass; an
`open` stall at or past 5_400_000 ms (the two-hour target minus the 30-minute board scan) is raised once as the
`stalled` kind (`dedupeKey` = cause) and becomes `escalated`. A raise that cannot be saved leaves it `open` with
`undeliveredSince` set. With `FOREMAN_STALL_CLOCK` unset nothing is written or raised. `node dist/cli.js stalls --json`
reads the unresolved stalls: each escalation delay, the count open past the bound, the count undelivered.

The unstick pass reports two causes. `handoff-gave-up` opens when a handoff gives up (the spent-question path or the
handoff watch), started at the question's `since`, and resolves when no question stands on the issue. `epic-unanswered`
opens for each epic the EM lists as due (`afterClosedAt`, else `approvedAt`) on the host repo's record under the epic's
number, and resolves when the epic is no longer in a scan's list. An epic whose current breakdown question was never
asked is queued, not stalled: it opens none, and one it already holds is resolved. A `stalled` entry (§3) opens one only once the
EM's call for it has spent its attempts and the card is still listed (queued behind the breakdowns is not stalled). The repo record's `epicStalls` index names the epics
with an open stall, so a restart resolves them without remembering the previous scan. A scan also runs while an
`epic-decompose` call is open, so the epic just asked gets its stall while the call is pending, refused or retrying.

It also reports stage stalls (`src/stage-stalls.ts`) for a card that waits where no phase fails, read from the work
source's snapshot, owned per the process map: `stage-approved` and `stage-prod-verify-held` (resolver `Foreman`: it
builds and re-verifies those itself, so a stall there is a Foreman fault and the `stalled` raise takes it to the EM
seat), and `stage-pending-verification`, `stage-awaiting-release`, `stage-releasing` and `stage-awaiting-signoff`
(resolver `unstickEscalationOwner`: the outcome gate and the release are the EM's). Each starts on the first pass that
sees the card at the stage and resolves on the first that sees it elsewhere or closed; the repo record's `stageStalls`
index finds a closed card's stall. An `approved` card queued behind the repo's one build opens none: a card being built
or reviewed, a build session in flight, an open feature PR, or a merge awaiting dev verification. None opens on a card another unresolved stall already covers (its own record, or
named in a release stall's `affected`), nor on a `releasing` card whose merged release waits on a time the SRE named that
is still ahead (`wait-until-…`: it is live and re-verified then; past that time it stalls as before), nor on a card at
the outcome gate whose `release-gate` question the EM answered `escalated` or `declined`, or took while `grant-state`
reports the repo held out of production (`repoHold`) and the card ungranted, or took with `dev-only` on the ungranted card (it never ships), or took with the shipped-dark label already on the card (it waits on what that answer
named, and a label or grant change asks the gate again). The same answers count inside an open release PR: `release-sign-off`
names only the unsigned cards whose gate is unanswered and resolves when none is left, and neither an answered card at
`awaitingRelease` nor a signed card waiting only on answered ones opens a stage stall. The release itself stays held: no
approval and no deploy until every card is signed. A pass that cannot read the open issues or the stages opens and resolves
none of them; a stall already open keeps aging, and the sweep still raises it past the bound, since its card was last
seen waiting. Resolving a stall drops its `stalled` question, and the pass re-reads that card before it delivers anything.

Two phases report to it, and the old tooling-hold clock (`toolingHeld`) is gone. A deferred verifier check (`src/phases/verify.ts`) opens
`verify-deferred`; an `escalated` one frees the repo for the next issue (the PR is still re-asked, uncharged), and a pass, a charged
verdict or a filed `check-defect` resolves it. So does the card leaving `pr merged`: the verify stage never picks it again, and a PR
passed less than 5 minutes ago is not verified again (the issue read can lag the label move). A stopped corrective chain (`src/phases/corrective-chain.ts`) opens
`corrective-chain-stopped` beside its unchanged raise; the holder's `Dark flag` resolves it. The flag must be on wherever the daemon
runs: with it unset nothing escalates, so a held repo would wait with no bound.
