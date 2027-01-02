import type { SessionEvent, SnapshotCard, SnapshotItem, WorkEvent, WorkItem } from "./adapters.js";
import { SESSION_STAGE, type SessionStagePhase, type Stage } from "./lifecycle.js";
import { prNumberFromUrl } from "./pr-url.js";
import { REVIEW_MILESTONES, type ReviewMilestone } from "./review-progress.js";

// Where each open card stands and what holds it, followed from the Foreman's events. Shared by the plug-ins that tell
// something outside about it: the work board (plugins/work-board.ts) and work requests (plugins/work-requests.ts).

const MAX_NOTES = 5000;

export const SEAT: Record<SessionEvent["phase"], string> = {
  implement: "Foreman", revise: "Foreman", review: "Tech Lead", verify: "SRE", prodVerify: "SRE", qa: "QA", qaReport: "QA", em: "EM",
};

export interface Agent { seat: string; phase: string; startedAt: string }
export interface Card {
  number: number; title: string; url: string; stage: string; labels: string[];
  /** The logins it is assigned to, in a fixed order; empty when none. */
  assignees: string[];
  hold: { action: string; commentUrl: string | null } | null;
  waitReason: string | null;
  signoff: { pr: number; url: string; unsigned: readonly number[] } | null;
  pr: number | null;
  agent: Agent | null;
}
export type ChangeType = "stage" | "session" | "hold" | "unhold" | "pr" | "merged" | "promoted" | "release";
export interface ChangeFields { stage?: string; agent?: string; detail?: string | null; url?: string | null; at?: string }
/** A card as the source gave it, with why its dev verification is held when only the record says so. */
export type Sourced = Card & { heldReason?: string };
/** Why a card is not moving though nobody announced a hold: the picker's judgement, the repo's `waiting` set, or a
 *  waiting dev verification. `at` is the stage it waits at; `said` that its start is in the history. */
export interface Wait { text: string; from: "pick" | "set" | "verify"; stage?: Stage; at?: string; said?: boolean }
/** What is remembered per card across a restart, so nothing is lost or said twice. */
export interface Note {
  pr?: number;
  /** The last repeatable line said, by group. */
  said?: Record<string, string>;
  /** The source's last stage, and the last stage in the history. */
  src?: string; stage?: string;
  /** A hold the Foreman announced, and the source stage it was announced at: a blocked card that has moved on is not
   *  held. A ruling is owed until the Foreman says otherwise or works the card again. */
  hold?: { action: string; stage: Stage; at?: string; owner?: "sre" };
  wait?: Wait;
  /** The last review's milestones already in the history, as `milestone@time`. */
  milestones?: string[];
}

export const keyOf = (item: WorkItem): string => `${item.repo}#${item.issueNumber}`;
export const itemOf = (key: string): WorkItem => ({ repo: key.slice(0, key.lastIndexOf("#")), issueNumber: Number(key.slice(key.lastIndexOf("#") + 1)) });
const SESSION_STAGES = new Set<string>(Object.values(SESSION_STAGE));
const sessionStage = (phase: string): Stage | undefined => SESSION_STAGE[phase as SessionStagePhase];
const now = (): string => new Date().toISOString();

/** The notes a follower saved, or none when the text is absent or unreadable. */
export function parseNotes(text: string): Map<string, Note> {
  try {
    const notes = JSON.parse(text) as Array<[string, Note]>;
    return new Map(Array.isArray(notes) ? notes : []);
  } catch { return new Map(); }
}

export abstract class CardFollower {
  protected readonly source = new Map<string, Map<number, Sourced>>();
  protected readonly runs = new Map<string, { repo: string; stage: Stage | undefined; items: Set<number>; agent: Agent }>();
  protected notesDirty = false;

  constructor(protected readonly notes: Map<string, Note>) {}

  /** One line of a card's history. With `group`, a line equal to the last in that group says nothing new. */
  protected abstract change(item: WorkItem, type: ChangeType, fields: ChangeFields, group?: string): void;
  /** The repo's cards may stand differently now. */
  protected abstract publish(repo: string): void;
  /** Text safe to keep and send; null when empty. */
  protected abstract text(value: string | null | undefined): string | null;

  protected record(event: WorkEvent): void {
    switch (event.kind) {
      case "snapshot":
        if (event.cards) this.onSource(event.repo, event.cards, event.items);
        return;
      case "session": return this.onSession(event.session);
      case "transition": {
        const { item, from, to, stage } = event;
        const cards = this.source.get(item.repo);
        const card = cards?.get(item.issueNumber);
        if (stage === "done") cards?.delete(item.issueNumber);
        else if (card) card.stage = stage;
        if (this.notes.get(keyOf(item))?.stage !== stage) this.change(item, "stage", { stage, detail: `${from} → ${to}` });
        this.note(item, (n) => { n.stage = stage; if (!SESSION_STAGES.has(stage)) n.src = stage; });
        if (stage === "done") this.closed(item);
        else this.movedOn(item, stage);
        return this.publish(item.repo);
      }
      case "blocked": return this.onHold(event.item, "blocked", event.reason, event.owner);
      case "escalated": return this.onHold(event.item, "needsRuling", event.reason);
      case "unblocked":
        this.note(event.item, (n) => { delete n.hold; });
        this.change(event.item, "unhold", { detail: event.reason }, "hold");
        return this.publish(event.item.repo);
      case "waiting": {
        // The repo's whole set: a card that is no longer in it has stopped waiting.
        const waiting = new Set(event.items.map((w) => keyOf(w.item)));
        for (const w of event.items) this.wait(w.item, { text: w.reason, from: "set", stage: w.skipped ? "blocked" : undefined });
        for (const [key, note] of [...this.notes]) {
          if (note.wait?.from === "set" && key.startsWith(`${event.repo}#`) && !waiting.has(key)) this.wait(itemOf(key), null);
        }
        return this.publish(event.repo);
      }
      case "reviewProgress":
        for (const item of event.items) this.reached(item, event.milestones);
        return;
      case "verifyWaiting": {
        const text = `Dev verification is waiting: ${event.reason}`;
        this.change(event.item, "session", { agent: SEAT.verify, detail: text }, "waiting");
        this.wait(event.item, { text, from: "verify" });
        return this.publish(event.item.repo);
      }
      case "prLink":
        this.setPr(event.item, prNumberFromUrl(event.prUrl) ?? null);
        this.change(event.item, "pr", { url: event.prUrl }, "pr");
        return this.publish(event.item.repo);
      case "merged": case "promoted": return this.change(event.item, event.kind, {});
      case "release": {
        const { state, waitReason, url, issues } = event.release;
        for (const item of issues) this.change(item, "release", { detail: [`Release ${state}`, waitReason].filter(Boolean).join(": "), url }, "release");
        return;
      }
      default: return;
    }
  }

  protected onSource(repo: string, cards: readonly SnapshotCard[], items: readonly SnapshotItem[]): void {
    const byNumber = new Map(items.map((i) => [i.item.issueNumber, i]));
    const next = new Map<number, Sourced>();
    for (const c of cards) {
      const number = c.item.issueNumber;
      const item = byNumber.get(number);
      const stage = item?.stage ?? c.stage;
      if (c.state !== "open" || !stage || stage === "done") {
        if (c.state !== "open" || stage === "done") this.closed(c.item);
        continue;
      }
      this.moved(c.item, stage);
      if (c.pr) this.setPr(c.item, c.pr);
      if (stage === "approved" && c.pickup) {
        if (c.pickup.reason) this.wait(c.item, { text: c.pickup.reason, from: "pick" });
        else if (this.notes.get(keyOf(c.item))?.wait?.from === "pick") this.wait(c.item, null);
      }
      // The Foreman's own records say it is no longer held; a ruling is owed until it is given.
      if (item?.foremanHeld === false && this.notes.get(keyOf(c.item))?.hold?.stage === "blocked") this.release(c.item);
      const signoff = c.signoff ?? item?.signoff;
      next.set(number, {
        number, title: this.text(c.title) ?? `#${number}`, url: c.url, stage, labels: (c.labels ?? []).filter(Boolean),
        assignees: [...(c.assignees ?? [])].sort(),
        hold: c.hold ? { action: this.text(c.hold.action) ?? "Held", commentUrl: c.hold.commentUrl || null } : null,
        waitReason: item?.waitReason ?? null,
        signoff: signoff ? { pr: signoff.pr, url: signoff.url, unsigned: signoff.unsigned } : null,
        pr: null, agent: null,
        ...(item?.verifyHeld && stage === "merged" ? { heldReason: this.text(item.heldReason) ?? "Dev verification is held" } : {}),
      });
    }
    this.source.set(repo, next);
    this.publish(repo);
  }

  /** The source shows the card at `stage`: a move nobody announced is written once; the first sight of a card is not a move. */
  private moved(item: WorkItem, stage: string): void {
    const { src, stage: said } = this.notes.get(keyOf(item)) ?? {};
    if (src !== stage) {
      if (src !== undefined && said !== stage) this.change(item, "stage", { stage, detail: `${src} → ${stage}` });
      // A list read just before the close may still show the card: its end is not written twice.
      this.note(item, (n) => { n.src = stage; if (src !== undefined || said !== "done") n.stage = stage; });
    }
    this.movedOn(item, stage);
  }

  /** What was said of a card at one stage does not hold at the next. A ruling is owed wherever the card goes. */
  private movedOn(item: WorkItem, stage: string): void {
    const { hold, wait } = this.notes.get(keyOf(item)) ?? {};
    if (hold && hold.stage !== "needsRuling") {
      if (!hold.at) this.note(item, () => { hold.at = stage; });
      else if (hold.at !== stage && hold.stage !== stage) this.release(item);
    }
    if (!wait || stage === "blocked") return;
    if (!wait.at) this.note(item, () => { wait.at = stage; });
    else if (wait.at !== stage) this.wait(item, null);
  }

  private closed(item: WorkItem): void {
    const note = this.notes.get(keyOf(item));
    if (!note || (note.src === undefined && !note.hold && !note.wait)) return;
    if (note.src !== undefined && note.stage !== "done") this.change(item, "stage", { stage: "done", detail: `${note.src} → done` });
    this.note(item, (n) => { delete n.src; delete n.hold; delete n.wait; n.stage = "done"; });
  }

  private onHold(item: WorkItem, stage: Stage, reason: string, owner?: "sre"): void {
    const at = this.source.get(item.repo)?.get(item.issueNumber)?.stage;
    this.note(item, (n) => { n.hold = { action: this.text(reason) ?? "Held", stage, at, ...(owner ? { owner } : {}) }; n.stage = stage; });
    this.change(item, "hold", { stage, detail: reason }, "hold");
    this.publish(item.repo);
  }

  /** The announced hold is over, by what the source or a session shows rather than by an event. */
  private release(item: WorkItem): void {
    const hold = this.notes.get(keyOf(item))?.hold;
    if (!hold) return;
    this.note(item, (n) => { delete n.hold; });
    this.change(item, "unhold", { detail: `No longer held: ${hold.action}` }, "hold");
  }

  /** Sets or ends a card's wait. The start and the end are one history line each, however many passes repeat it. */
  private wait(item: WorkItem, next: Wait | null): void {
    const note = this.notes.get(keyOf(item));
    const last = note?.wait;
    if (!next) {
      if (!last) return;
      this.note(item, (n) => { delete n.wait; });
      if (last.said) this.change(item, "unhold", { detail: `No longer waiting: ${last.text}` });
      return;
    }
    if (next.from === "pick" && last?.from === "set") return; // the later and fuller answer
    const text = this.text(next.text) ?? "Waiting";
    if (last?.text === text && last.from === next.from && last.stage === next.stage) return;
    // A dev verification's wait has its session line, and an announced hold has its own.
    const say = next.from !== "verify" && last?.text !== text && !note?.hold?.action.startsWith(text);
    const at = this.source.get(item.repo)?.get(item.issueNumber)?.stage;
    this.note(item, (n) => { n.wait = { ...next, text, at: at === "blocked" ? undefined : at, said: say || (last?.text === text && last.said) }; });
    if (say) this.change(item, "hold", { ...(next.stage ? { stage: next.stage } : {}), detail: text });
  }

  /** One history line per review milestone, at the time it was reached. Each report repeats the earlier ones. */
  private reached(item: WorkItem, milestones: readonly ReviewMilestone[]): void {
    const id = (m: ReviewMilestone): string => `${m.milestone}@${m.at}`;
    const said = new Set(this.notes.get(keyOf(item))?.milestones);
    const fresh = milestones.filter((m) => !said.has(id(m)));
    if (!fresh.length) return;
    for (const m of fresh) {
      const detail = [REVIEW_MILESTONES[m.milestone], m.detail].filter(Boolean).join(": ");
      this.change(item, "session", { agent: SEAT.review, detail, at: new Date(m.at).toISOString() });
    }
    this.note(item, (n) => { n.milestones = milestones.map(id); });
  }

  private onSession(s: SessionEvent): void {
    const live = s.status === "started" || s.status === "handoff";
    const stage = sessionStage(s.phase);
    const placed = s.items.filter((i) => !s.cardHeld?.includes(i.issueNumber));
    const at = s.at ?? now();
    if (live) {
      const startedAt = this.runs.get(s.runId)?.agent.startedAt ?? at;
      this.runs.set(s.runId, { repo: s.repo, stage, items: new Set(placed.map((i) => i.issueNumber)), agent: { seat: SEAT[s.phase], phase: s.phase, startedAt } });
    } else this.runs.delete(s.runId);
    for (const item of s.items) {
      if (s.status === "started" && placed.includes(item)) {
        this.release(item);
        this.wait(item, null);
        this.note(item, (n) => { delete n.said?.hold; delete n.said?.waiting; });
      }
      if (stage && s.pr) this.setPr(item, s.pr);
      this.reached(item, s.report?.milestones ?? []); // those reached after the last progress report
      const untouched = !live && s.workedItems && !s.workedItems.some((w) => w.issueNumber === item.issueNumber);
      const detail = [`${s.phase} ${s.status}${s.reviewer ? ` (${s.reviewer})` : ""}`, untouched ? "not worked in this run" : s.detail ?? s.waitReason].filter(Boolean).join(": ");
      this.change(item, "session", { ...(stage ? { stage } : {}), agent: SEAT[s.phase], detail, at });
    }
    this.publish(s.repo);
  }

  /** Where a card stands and what holds it: a running session first, then an announced hold, then a wait, then the source. */
  protected standing(repo: string, card: Sourced): { stage: string; hold: Card["hold"]; agent: Agent | null } {
    const { hold: held, wait } = this.notes.get(`${repo}#${card.number}`) ?? {};
    const run = [...this.runs.values()].filter((r) => r.repo === repo && r.items.has(card.number)).at(-1);
    const unannounced = run || held || wait ? undefined : card.heldReason;
    const action = held?.action ?? wait?.text ?? unannounced;
    return {
      stage: run?.stage ?? held?.stage ?? wait?.stage ?? (unannounced ? "blocked" : card.stage),
      hold: card.hold ?? (action ? { action, commentUrl: null } : null), agent: run?.agent ?? null,
    };
  }

  protected setPr(item: WorkItem, pr: number | null): void {
    if (pr && this.notes.get(keyOf(item))?.pr !== pr) this.note(item, (n) => { n.pr = pr; });
  }

  protected note(item: WorkItem, edit: (note: Note) => void): void {
    const key = keyOf(item);
    const note = this.notes.get(key) ?? {};
    edit(note);
    this.notes.delete(key); // re-inserted last, so the oldest is the one dropped
    this.notes.set(key, note);
    if (this.notes.size > MAX_NOTES) this.notes.delete(this.notes.keys().next().value!);
    this.notesDirty = true;
  }
}
