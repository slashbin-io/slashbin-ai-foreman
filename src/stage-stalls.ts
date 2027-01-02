// Stage stalls: a card that waits in a stage no other stall cause covers still gets an owner.
//
// The other causes start on an event a phase sees (a deferred check, a failed handoff, a held release). A card
// left at one of the stages below raised nothing: no phase fails, it is simply not moved, so it sat past two hours
// with nobody asked. The owners follow the process map (the stage policy's owner of each stage): the Foreman builds
// (`approved`) and re-verifies (`prodVerifyHeld`) these itself, so a stall there is a Foreman fault and the
// `stalled` raise takes it to the EM seat; the outcome gate (`pendingVerification`) and the release
// (`awaitingRelease`, `releasing`, and the sign-off hold `awaitingSignoff`) are the EM's.
//
// A card that already has an unresolved stall of another cause, on its own record or naming it in `affected` (a
// release-level stall is held on its first issue's record), has an owner: no stage stall opens beside it, so one
// wait is never raised twice. The card that opens none is named on the stall that covers it (`own`), so the record
// shows who owns its wait. Only the cards a stall's phase reports as holding it (`held`) suppress by name.
//
// A live release-level stall (`release-sign-off`, `release-blocked-label`) owns the whole release, not only the cards it
// names: those are the ones holding it, and every other card in the release (`releasing`, `awaitingSignoff`) waits on
// the same thing. The repo has one Foreman-owned release PR, so such a card opens no stage stall of its own while that
// stall stands. Before, each signed card held its own stall, and the sign-off status flipping on every new release head
// (pending -> `releasing`, failing -> `awaitingSignoff`) resolved it and opened the next episode: a new reason each
// time, so the EM seat ran a fresh session every ~2 hours per card to say the release was still held (2026-12-07:
// a docs repo's #1127 reached episode 7, #1134 episode 6, behind release PR #1130).
//
// An approved card is queued, not stalled, while another card of the same repo holds the build: it is being built,
// its PR is open under review, or it waits on its revision (`BUILD_STAGES`). The Foreman builds a repo one feature
// PR at a time, so the queue behind it is the stage's meaning ("queued behind an open feature PR"), not a fault.
// The board alone cannot say so (a card being built keeps `approved` until its PR is labelled), so the unstick pass
// also passes the picker's own read: a build session in flight for the repo, its open feature PR, or a merge awaiting
// dev verification.
// The stall opens on the first pass that sees the build free and the card still approved, and a stall already open
// on a card that is now queued resolves (2026-11-28: an S2 card behind ten approved S0 cards while
// a PR was in review, was raised as a Foreman fault).
//
// An approved card the picker holds on a precondition it judged on the card (`held`: an open blocker, unmet
// Pre-Flight readiness, no acceptance) is not stalled:
// it waits on that, not on the Foreman, and a stall already open on it resolves. A failed read is not a hold, so a read
// that keeps failing still stalls (2026-11-28: a service card, held by an `issue_closed:` readiness line, was raised as a Foreman fault).
//
// A releasing card whose release is merged and waits on a time the SRE named (`waiting`: phase `merged`, `retryAt` still
// ahead) is live in production and needs nobody: the release stage re-verifies it at that time. It opens no stall, and
// one already open on it resolves. Once the time has passed it is ruled as before, so a re-verification that never
// runs still stalls (2026-12-22: a card live since 5:14 pm, waiting until 10:22 pm, was raised as "has not reached production").
//
// A card at the outcome gate whose `release-gate` question the EM answered without signing (`gateAnswered`) is not
// stalled: the gate ran, and it waits on what the answer named (a grant, a hold). That question is asked again when the
// card's labels or grant change. A gate never asked, still pending, taken without an answer, or whose call failed is
// not answered, so it still stalls. Three taken answers do count. The first: the EM's grant state says the whole repo is held out of
// production and the card has no grant of its own, so there is nothing to run until that state changes (2026-12-28: a card its owner held until a dev test was raised as "run the outcome gate").
// The second: the question was asked with the shipped-dark label on the card, so its code is in production with its flag off
// and the EM took it to hold on its enablement, which no release gate can run (2026-12-29: a granted card held on its
// switch-on was raised as "run the outcome gate" 95 minutes after the EM posted that hold).
// The third: the question was asked with `dev-only` on an ungranted card. It never ships, so no gate run can move it
// (2026-12-29: such a card was raised as "run the outcome gate" after the EM answered that it does not ship).
//
// Read from the work source's own snapshot, the stage the board shows. A stall starts when the unstick pass
// first sees the card at the stage (the record keeps that start; nothing earlier is known), and resolves on
// the first pass that sees the card anywhere else. Dark behind FOREMAN_STALL_CLOCK like every stall.

import { DEV_ONLY_LABEL } from "./config.js";
import type { StageOrDone } from "./lifecycle.js";
import type { ProdRelease } from "./issue-records.js";
import type { StallCause, StallRecord } from "./stall-clock.js";
import { grantAnswer, reasonLabels, unstickKey, type UnstickEntry } from "./unstick.js";

export interface StageStallRule {
  readonly cause: StallCause;
  /** A role or login; "EM" is replaced by the configured escalation owner. */
  readonly resolver: "Foreman" | "EM";
  readonly nextAction: string;
  readonly resumptionCondition: string;
}

export const STAGE_STALL_RULES: Readonly<Partial<Record<StageOrDone, StageStallRule>>> = {
  approved: {
    cause: "stage-approved", resolver: "Foreman",
    nextAction: "Foreman fault: an approved card was not picked up; find what keeps the Foreman from building it",
    resumptionCondition: "the card leaves approved",
  },
  prodVerifyHeld: {
    cause: "stage-prod-verify-held", resolver: "Foreman",
    nextAction: "Foreman fault: production verification is still held; find why the re-verification does not pass",
    resumptionCondition: "the card leaves prod verification held",
  },
  awaitingRelease: {
    cause: "stage-awaiting-release", resolver: "EM",
    nextAction: "give the release go: the card waits on an open release PR the release stage does not own",
    resumptionCondition: "the card leaves awaiting release",
  },
  releasing: {
    cause: "stage-releasing", resolver: "EM",
    nextAction: "take the release: its PR is open and has not reached production",
    resumptionCondition: "the card leaves releasing",
  },
  awaitingSignoff: {
    cause: "stage-awaiting-signoff", resolver: "EM",
    nextAction: "take the sign-off hold: lift it or name what it waits on",
    resumptionCondition: "the card leaves awaiting sign-off",
  },
  pendingVerification: {
    cause: "stage-pending-verification", resolver: "EM",
    nextAction: "run the outcome gate: the card is verified on develop and waits on the EM",
    resumptionCondition: "the card leaves the outcome gate",
  },
};

/** The stages that hold a repo's one build: an approved card behind any of them is queued. */
export const BUILD_STAGES: ReadonlySet<StageOrDone> = new Set<StageOrDone>(["implementing", "inReview", "reviewing", "changesRequested", "revising"]);

export const STAGE_STALL_CAUSES: ReadonlySet<StallCause> = new Set(Object.values(STAGE_STALL_RULES).map((r) => r!.cause));

/** The release-level stall causes (phases/release.ts `trackHold`): while one stands, the release has an owner. */
export const RELEASE_STALL_CAUSES: ReadonlySet<StallCause> = new Set<StallCause>(["release-sign-off", "release-blocked-label"]);

/** The stages of a card inside the Foreman-owned release PR, which a standing release-level stall covers. */
export const RELEASE_STAGES: ReadonlySet<StageOrDone> = new Set<StageOrDone>(["releasing", "awaitingSignoff"]);

export interface StageStallPlan {
  /** Cards at a ruled stage with no unresolved stall of that stage's cause: report one. */
  report: Array<{ issue: number; rule: StageStallRule }>;
  /** Unresolved stage stalls on a card that is closed or no longer at their stage: resolve them. */
  resolve: Array<{ issue: number; cause: StallCause }>;
  /** The index after the plan: every issue still holding a stage stall, or whose record could not be read. */
  index: number[];
  /**
   * Cards at a ruled stage that a live stall covers without naming, grouped by that stall (`holder`'s `cause`):
   * name each on it (`nameAffected`).
   */
  own: Array<{ holder: number; cause: StallCause; cards: Array<{ issue: number; stage: StageOrDone }> }>;
}

/**
 * The issues whose merged release waits on a time the SRE named that is still ahead of `now`. A `merged` release has a
 * `retryAt` only from such a wait (phases/release.ts `settleWait`). An issue another carried release has not yet
 * brought to production is not one of them. Pure.
 */
export function releaseWaits(releases: readonly ProdRelease[], now: number): Set<number> {
  const waits = (r: ProdRelease) => r.phase === "merged" && r.retryAt !== undefined && Date.parse(r.retryAt) > now;
  const waiting = new Set(releases.filter(waits).flatMap((r) => r.issues));
  for (const r of releases) if (r.phase === "deploying") for (const n of r.issues) waiting.delete(n);
  return waiting;
}

/** True when the EM's grant state, carried in a release-gate reason, holds the card's repo out of production ungranted. */
function repoHeld(reason: string): boolean {
  const grant = grantAnswer(reason);
  return grant?.granted === false && typeof grant.repoHold === "string" && grant.repoHold !== "";
}

/** True when a release-gate reason was asked with `dev-only` on the card and its grant state says it is ungranted. */
function devOnlyUngranted(reason: string): boolean {
  return reasonLabels(reason).includes(DEV_ONLY_LABEL) && grantAnswer(reason)?.granted === false;
}

/**
 * True when the EM answered the card's `release-gate` question without signing it: `escalated`, `declined`, or `invoked`
 * on a card whose repo is held out of production (`repoHeld`), that is `dev-only` and ungranted (`devOnlyUngranted`), or that was asked about already carrying `shippedDarkLabel`
 * (in production, waiting on its enablement). Any other `invoked` is a gate the EM took and may have
 * dropped, and `held`, `refused` and `failed` are calls it never answered. Pure.
 */
export function gateAnswered(issue: number, unstick: Readonly<Record<string, UnstickEntry>> | undefined, shippedDarkLabel: string): boolean {
  const entry = unstick?.[unstickKey(issue, "release-gate")];
  if (!entry) return false;
  return entry.status === "escalated" || entry.status === "declined" || (entry.status === "invoked" && (repoHeld(entry.reason) || devOnlyUngranted(entry.reason) || reasonLabels(entry.reason).includes(shippedDarkLabel)));
}

/**
 * What one pass does. `stages`: the open lifecycle cards' stages. `open`: the readable open cards' stalls. `closed`:
 * the readable stalls of indexed cards no longer open. `unreadable`: indexed cards whose record could not be read,
 * left alone and kept in the index for the next pass. `buildOccupied`: the picker's own read that the repo's build is
 * taken (a build session running, an open feature PR, or a merge awaiting dev verification), which the board cannot show: a building card keeps its
 * `approved` label until its PR is labelled.
 * `held`: approved cards the picker holds on a precondition. `waiting`: cards whose merged release waits on a time still
 * ahead (`releaseWaits`). `answered`: cards whose outcome gate the EM answered (`gateAnswered`); in an open
 * release they stall neither themselves nor the signed cards that wait on them alone. Pure.
 */
export function planStageStalls(
  stages: ReadonlyMap<number, StageOrDone>,
  open: ReadonlyMap<number, Partial<Record<StallCause, StallRecord>> | undefined>,
  closed: ReadonlyMap<number, Partial<Record<StallCause, StallRecord>> | undefined>,
  unreadable: Iterable<number>,
  repo: string,
  buildOccupied = false,
  held: ReadonlySet<number> = new Set(),
  waiting: ReadonlySet<number> = new Set(),
  answered: ReadonlySet<number> = new Set(),
): StageStallPlan {
  const plan: StageStallPlan = { report: [], resolve: [], index: [], own: [] };
  const index = new Set<number>(unreadable);
  const live = (stalls: Partial<Record<StallCause, StallRecord>> | undefined, cause: StallCause) => {
    const s = stalls?.[cause];
    return s !== undefined && s.state !== "resolved";
  };
  const other = (stalls: Partial<Record<StallCause, StallRecord>> | undefined) =>
    Object.values(stalls ?? {}).filter((st): st is StallRecord => st !== undefined && st.state !== "resolved" && !STAGE_STALL_CAUSES.has(st.cause));
  // `named`: cards a stall's phase holds them in. `listed`: every card some stall's `affected` already names.
  const named = new Set<number>();
  const listed = new Set<number>();
  const numbers = (refs: readonly string[], into: Set<number>) => {
    for (const a of refs) {
      const m = /^(.+)#(\d+)$/.exec(a);
      if (m && m[1].toLowerCase() === repo.toLowerCase()) into.add(Number(m[2]));
    }
  };
  // The release-level stall that owns the release stages: the lowest issue holding one, its first release cause.
  let release: { holder: number; cause: StallCause } | undefined;
  for (const [issue, stalls] of open) for (const st of other(stalls)) {
    numbers(st.held ?? st.affected, named);
    numbers(st.affected, listed);
    if (RELEASE_STALL_CAUSES.has(st.cause) && (!release || issue < release.holder)) release = { holder: issue, cause: st.cause };
  }
  const groups = new Map<string, StageStallPlan["own"][number]>();
  const building = buildOccupied || [...stages.values()].some((s) => BUILD_STAGES.has(s));
  // A signed card waits on its release's unsigned ones: when the EM answered every one of those, it waits on that answer too.
  const unsigned = [...stages].filter(([, s]) => s === "awaitingRelease").map(([n]) => n);
  const signoffAnswered = unsigned.length > 0 && unsigned.every((n) => answered.has(n));
  for (const [issue, cardStalls] of open) {
    const stage = stages.get(issue);
    const queued = stage === "approved" && (building || held.has(issue));
    const covered = release !== undefined && stage !== undefined && RELEASE_STAGES.has(stage);
    const timed = stage === "releasing" && waiting.has(issue);
    const ruled = ((stage === "pendingVerification" || stage === "awaitingRelease") && answered.has(issue)) || (stage === "awaitingSignoff" && signoffAnswered);
    const waits = stage && !queued && !timed && !ruled ? STAGE_STALL_RULES[stage] : undefined;
    const rule = covered ? undefined : waits;
    // A waiting card another stall covers is named on it: its own other stall first, else the release stall.
    if (stage && waits && !listed.has(issue)) {
      const mine = other(cardStalls)[0];
      const by = mine ? { holder: issue, cause: mine.cause } : covered ? release : undefined;
      if (by) {
        const key = `${by.holder}:${by.cause}`;
        const group = groups.get(key) ?? { ...by, cards: [] };
        group.cards.push({ issue, stage });
        groups.set(key, group);
      }
    }
    for (const cause of STAGE_STALL_CAUSES) {
      if (rule?.cause === cause && (live(cardStalls, cause) || (other(cardStalls).length === 0 && !named.has(issue)))) {
        index.add(issue);
        if (!live(cardStalls, cause)) plan.report.push({ issue, rule });
      } else if (live(cardStalls, cause)) plan.resolve.push({ issue, cause });
    }
  }
  for (const [issue, cardStalls] of closed) {
    for (const cause of STAGE_STALL_CAUSES) if (live(cardStalls, cause)) plan.resolve.push({ issue, cause });
  }
  plan.own = [...groups.values()];
  plan.index = [...index].sort((a, b) => a - b);
  return plan;
}
