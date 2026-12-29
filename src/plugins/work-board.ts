import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SessionEvent, SnapshotCard, SnapshotItem, WorkEvent, WorkItem, WorkObserver } from "../adapters.js";
import type { AgentConfig } from "../config.js";
import { SESSION_STAGE, STAGE_MEANING, STAGES, type SessionStagePhase, type Stage } from "../lifecycle.js";
import type { Logger } from "../logger.js";
import { prNumberFromUrl } from "../pr-url.js";
import { redactText } from "../redact.js";
import { secretValues } from "../session/env.js";
import { BASE_URL_ENV, keyEnv, post } from "../signed-post.js";
import { stateDir } from "../state-dir.js";
import type { ForemanPlugin, PluginContext, PluginCatalogEntry } from "./contract.js";

// The work-board observer (docs/work-board.md): what the Foreman is doing, as three signed messages. A `snapshot` is
// one repo's open cards, sent when they changed; a `change` is one line of a card's history, kept on disk until it is
// accepted; a `heartbeat` lists the repos and the lifecycle stages. Nothing here decides or delays any work.

const SLUG = "foreman-board";
const KEY_ENV = keyEnv(SLUG);
const TICK_MS = 30_000;
const HEARTBEAT_MS = 5 * 60_000;
const MAX_TEXT = 500;
const MAX_CARDS = 1000;
const MAX_NOTES = 5000;
const COMPACT_AT = 1000;

/** Each stage's column name, and the seat that moves a card out of it (null: it depends on the block). */
const COLUMNS = {
  approved: ["Approved", "Foreman"],
  implementing: ["Building", "Foreman"],
  inReview: ["In review", "Tech Lead"],
  reviewing: ["In code review", "Tech Lead"],
  changesRequested: ["Changes requested", "Foreman"],
  revising: ["Revising", "Foreman"],
  merged: ["Merged", "SRE"],
  verifying: ["Dev verification", "SRE"],
  qaReviewing: ["QA review", "QA"],
  pendingVerification: ["Awaiting EM verification", "EM"],
  releaseAuthorized: ["Release authorized", "Foreman"],
  awaitingRelease: ["Awaiting release", "EM"],
  releasing: ["Releasing", "SRE"],
  awaitingSignoff: ["Awaiting EM sign-off", "EM"],
  releaseParked: ["Release parked", "EM"],
  prodVerifyHeld: ["Prod verification held", "SRE"],
  needsRuling: ["Needs EM ruling", "EM"],
  blocked: ["Blocked", null],
} as const satisfies Record<Stage, readonly [string, string | null]>;

const SEAT: Record<SessionEvent["phase"], string> = {
  implement: "Foreman", revise: "Foreman", review: "Tech Lead", verify: "SRE", prodVerify: "SRE", qa: "QA", qaReport: "QA", em: "EM",
};

interface Agent { seat: string; phase: string; startedAt: string }
interface Card {
  number: number; title: string; url: string; stage: string; labels: string[];
  hold: { action: string; commentUrl: string | null } | null;
  waitReason: string | null;
  signoff: { pr: number; url: string; unsigned: number[] } | null;
  pr: number | null;
  agent: Agent | null;
}
type ChangeType = "stage" | "session" | "hold" | "unhold" | "pr" | "merged" | "promoted" | "release";
interface ChangeFields { stage?: string; agent?: string; detail?: string | null; url?: string | null; at?: string }
interface Message { eventId: string; [field: string]: unknown }
/** A card as the source gave it, with why its dev verification is held when only the record says so. */
type Sourced = Card & { heldReason?: string };
/** Why a card is not moving though nobody announced a hold: the picker's judgement, the repo's `waiting` set, or a
 *  waiting dev verification. `at` is the stage it waits at; `said` that its start is in the history. */
interface Wait { text: string; from: "pick" | "set" | "verify"; stage?: Stage; at?: string; said?: boolean }
/** What is remembered per card across a restart, so nothing is lost or said twice. */
interface Note {
  pr?: number;
  /** The last repeatable line said, by group. */
  said?: Record<string, string>;
  /** The source's last stage, and the last stage in the history. */
  src?: string; stage?: string;
  /** A hold the Foreman announced, and the source stage it was announced at: a blocked card that has moved on is not
   *  held. A ruling is owed until the Foreman says otherwise or works the card again. */
  hold?: { action: string; stage: Stage; at?: string };
  wait?: Wait;
}

/** The environment variables the plugin needs that are not set. */
export function workBoardMissingEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return [BASE_URL_ENV, KEY_ENV].filter((name) => !env[name]?.trim());
}

const now = (): string => new Date().toISOString();
const keyOf = (item: WorkItem): string => `${item.repo}#${item.issueNumber}`;
const itemOf = (key: string): WorkItem => ({ repo: key.slice(0, key.lastIndexOf("#")), issueNumber: Number(key.slice(key.lastIndexOf("#") + 1)) });
const message = (kind: string, fields: object, at = now()): Message => ({ v: 1, kind, eventId: `work-board-${randomUUID()}`, at, ...fields });
const columnName = (stage: string): string => COLUMNS[stage as Stage]?.[0] ?? stage;
const SESSION_STAGES = new Set<string>(Object.values(SESSION_STAGE));
const sessionStage = (phase: string): Stage | undefined => SESSION_STAGE[phase as SessionStagePhase];

class WorkBoardObserver implements WorkObserver {
  private readonly dir = join(stateDir(), "work-board");
  private readonly source = new Map<string, Map<number, Sourced>>();
  private readonly runs = new Map<string, { repo: string; stage: Stage | undefined; items: Set<number>; agent: Agent }>();
  private readonly snapshots = new Map<string, { hash: string; msg: Message }>();
  private readonly accepted = new Map<string, string>();
  private readonly notes: Map<string, Note>;
  private notesDirty = false;
  private changes: Message[];
  /** How many of `changes` are accepted: they are dropped in bulk, so a long backlog drains in linear time. */
  private head = 0;
  private heartbeatDue = 0;
  private failing = false;
  private diskFailed = false;
  private stopped = false;
  private sending: Promise<void> | null = null;
  private readonly timer = setInterval(() => void this.pump(), TICK_MS).unref();

  constructor(private config: AgentConfig, private readonly logger: Logger) {
    // A line torn by a crash is dropped; the rest is sent again, and the receiver drops an event id it already has.
    this.changes = this.read("changes.jsonl").split("\n").flatMap((line) => { try { return [JSON.parse(line) as Message]; } catch { return []; } });
    let notes: Array<[string, Note]> = [];
    try { notes = JSON.parse(this.read("notes.json")) as typeof notes; } catch { /* first run, or unreadable: start empty */ }
    this.notes = new Map(Array.isArray(notes) ? notes : []);
    this.saveChanges();
    void this.pump();
  }

  configure(config: AgentConfig): void { this.config = config; }
  wantsCards(): boolean { return true; }
  wantsSnapshot(): boolean { return true; }
  flush(): Promise<void> { return this.pump(); }
  stop(): void { this.stopped = true; clearInterval(this.timer); }

  /** Records the event and returns; sending happens on its own, so a slow receiver never holds the event queue. */
  async onEvent(event: WorkEvent): Promise<void> {
    this.record(event);
    if (this.notesDirty) this.notesDirty = !this.write("notes.json", JSON.stringify([...this.notes]));
    void this.pump();
  }

  private record(event: WorkEvent): void {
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
      case "blocked": return this.onHold(event.item, "blocked", event.reason);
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

  private onSource(repo: string, cards: readonly SnapshotCard[], items: readonly SnapshotItem[]): void {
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
        hold: c.hold ? { action: this.text(c.hold.action) ?? "Held", commentUrl: c.hold.commentUrl || null } : null,
        waitReason: item?.waitReason ?? null,
        signoff: signoff ? { pr: signoff.pr, url: signoff.url, unsigned: [...signoff.unsigned] } : null,
        pr: null, agent: null,
        ...(item?.verifyHeld && stage === "merged" ? { heldReason: this.text(item.heldReason) ?? "Dev verification is held" } : {}),
      });
    }
    if (next.size > MAX_CARDS) this.logger.warn(`work-board: ${repo} has ${next.size} open cards; only the first ${MAX_CARDS} are sent`);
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

  private onHold(item: WorkItem, stage: Stage, reason: string): void {
    const at = this.source.get(item.repo)?.get(item.issueNumber)?.stage;
    this.note(item, (n) => { n.hold = { action: this.text(reason) ?? "Held", stage, at }; n.stage = stage; });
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
      const untouched = !live && s.workedItems && !s.workedItems.some((w) => w.issueNumber === item.issueNumber);
      const detail = [`${s.phase} ${s.status}${s.reviewer ? ` (${s.reviewer})` : ""}`, untouched ? "not worked in this run" : s.detail ?? s.waitReason].filter(Boolean).join(": ");
      this.change(item, "session", { ...(stage ? { stage } : {}), agent: SEAT[s.phase], detail, at });
    }
    this.publish(s.repo);
  }

  /** Where a card stands and what holds it: a running session first, then an announced hold, then a wait, then the source. */
  private standing(repo: string, card: Sourced): { stage: string; hold: Card["hold"]; agent: Agent | null } {
    const { hold: held, wait } = this.notes.get(`${repo}#${card.number}`) ?? {};
    const run = [...this.runs.values()].filter((r) => r.repo === repo && r.items.has(card.number)).at(-1);
    const unannounced = run || held || wait ? undefined : card.heldReason;
    const action = held?.action ?? wait?.text ?? unannounced;
    return {
      stage: run?.stage ?? held?.stage ?? wait?.stage ?? (unannounced ? "blocked" : card.stage),
      hold: card.hold ?? (action ? { action, commentUrl: null } : null), agent: run?.agent ?? null,
    };
  }

  /** A wait's text, with where each issue it names stands now, so a wait that is met in practice shows. */
  private withStandings(repo: string, number: number, text: string): string {
    const refs = new Map<string, string>();
    for (const [, other = repo, n] of text.matchAll(/([\w.-]+\/[\w.-]+)?#(\d+)/g)) {
      const card = this.source.get(other)?.get(Number(n));
      if (card && !(other === repo && card.number === number)) refs.set(`${other}#${n}`, columnName(this.standing(other, card).stage));
    }
    const now = [...refs].slice(0, 3).map(([ref, column]) => `${ref} is now at ${column}`).join("; ");
    return now ? `${this.text(text, MAX_TEXT - now.length - 3)} (${now})` : text;
  }

  /** The repo's cards as they stand, and those of any repo with a wait that names one of them. */
  private publish(repo: string): void {
    this.publishOne(repo);
    const naming = new Set([...this.notes].filter(([, n]) => n.wait?.text.includes(`${repo}#`)).map(([key]) => itemOf(key).repo));
    for (const other of naming) if (other !== repo) this.publishOne(other);
  }

  private publishOne(repo: string): void {
    const source = this.source.get(repo);
    if (!source) return;
    const cards = [...source.values()].slice(0, MAX_CARDS).map((sourced): Card => {
      const { heldReason: _, ...card } = sourced;
      const note = this.notes.get(`${repo}#${card.number}`);
      const { stage, hold, agent } = this.standing(repo, sourced);
      const waits = hold && hold.action === note?.wait?.text;
      return { ...card, stage, hold: waits ? { ...hold, action: this.withStandings(repo, card.number, hold.action) } : hold, pr: note?.pr ?? null, agent };
    }).sort((a, b) => a.number - b.number);
    const hash = createHash("sha256").update(JSON.stringify(cards)).digest("hex");
    const last = this.snapshots.get(repo);
    if (last?.hash === hash) return;
    // The receiver keeps the newest by `at`, so two in one millisecond must still differ.
    const at = new Date(Math.max(Date.now(), last ? Date.parse(String(last.msg.at)) + 1 : 0)).toISOString();
    this.snapshots.set(repo, { hash, msg: message("snapshot", { repo, cards }, at) });
  }

  /** Queues one history line. With `group`, a line equal to the last in that group is dropped: some events repeat every pass. */
  private change(item: WorkItem, type: ChangeType, { at, ...fields }: ChangeFields, group?: string): void {
    const body = { type, ...fields, detail: this.text(fields.detail), url: fields.url || null };
    if (group) {
      const said = createHash("sha256").update(JSON.stringify(body)).digest("base64");
      if (this.notes.get(keyOf(item))?.said?.[group] === said) return;
      this.note(item, (n) => { n.said = { ...n.said, [group]: said }; });
    }
    const msg = message("change", { repo: item.repo, number: item.issueNumber, ...body }, at);
    this.changes.push(msg);
    if (this.diskFailed) this.saveChanges(); // the file misses a line: write it whole
    else this.disk(() => appendFileSync(join(this.dir, "changes.jsonl"), `${JSON.stringify(msg)}\n`));
  }

  private setPr(item: WorkItem, pr: number | null): void {
    if (pr && this.notes.get(keyOf(item))?.pr !== pr) this.note(item, (n) => { n.pr = pr; });
  }

  private note(item: WorkItem, edit: (note: Note) => void): void {
    const key = keyOf(item);
    const note = this.notes.get(key) ?? {};
    edit(note);
    this.notes.delete(key); // re-inserted last, so the oldest is the one dropped
    this.notes.set(key, note);
    if (this.notes.size > MAX_NOTES) this.notes.delete(this.notes.keys().next().value!);
    this.notesDirty = true;
  }

  /** Text safe to send: secrets out, then cut to the limit without splitting a character; null when empty. */
  private text(value: string | null | undefined, max = MAX_TEXT): string | null {
    const clean = redactText(value ?? "", secretValues(this.config.sessionEnv)).replaceAll("\0", "").trim();
    return clean.slice(0, max).replace(/[\uD800-\uDBFF]$/, "") || null;
  }

  private pump(): Promise<void> {
    return (this.sending ??= this.send().finally(() => { this.sending = null; }));
  }

  /** Sends what is due, one at a time and in order, until nothing is left or a send fails; the timer tries again. */
  private async send(): Promise<void> {
    for (let next = this.next(); next && !this.stopped; next = this.next()) {
      const result = await post(process.env[BASE_URL_ENV] ?? "", SLUG, process.env[KEY_ENV] ?? "", next.msg.eventId, Buffer.from(JSON.stringify(next.msg)));
      if (this.stopped) return; // the queue on disk may already belong to the next observer
      if (!result.ok) {
        if (!this.failing) this.logger.warn(`work-board: send failed: ${result.error}; history is kept on disk and sent again`);
        this.failing = true;
        return;
      }
      if (this.failing) this.logger.warn("work-board: sending recovered");
      this.failing = false;
      next.done();
    }
  }

  private next(): { msg: Message; done: () => void } | null {
    for (const [repo, { hash, msg }] of this.snapshots) {
      if (this.accepted.get(repo) === hash) continue;
      this.accepted.delete(repo); // a send that times out may still have landed, so the earlier hash no longer holds
      return { msg, done: () => { this.accepted.set(repo, hash); } };
    }
    const change = this.changes[this.head];
    if (change) return { msg: change, done: () => this.taken() };
    if (Date.now() < this.heartbeatDue) return null;
    const stages = STAGES.map((id) => ({ id, name: COLUMNS[id][0], meaning: STAGE_MEANING[id], owner: COLUMNS[id][1] }));
    return {
      msg: message("heartbeat", { repos: this.config.repos.map((r) => r.githubRepo), stages }),
      done: () => { this.heartbeatDue = Date.now() + HEARTBEAT_MS; },
    };
  }

  /** The first waiting change is accepted. The file is rewritten when it is empty or at least half accepted. */
  private taken(): void {
    this.head++;
    if (this.head < this.changes.length && (this.head < COMPACT_AT || this.head * 2 < this.changes.length)) return;
    this.saveChanges();
  }

  private saveChanges(): void {
    if (this.head) this.changes = this.changes.slice(this.head);
    this.head = 0;
    if (this.write("changes.jsonl", this.changes.map((c) => `${JSON.stringify(c)}\n`).join(""))) this.diskFailed = false;
  }

  private read(file: string): string {
    try { return readFileSync(join(this.dir, file), "utf8"); } catch { return ""; }
  }

  private write(file: string, text: string): boolean {
    return this.disk(() => {
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(join(this.dir, `${file}.tmp`), text);
      renameSync(join(this.dir, `${file}.tmp`), join(this.dir, file));
    });
  }

  /** A disk that refuses a write costs only what a restart would have resent: it is said once, and sending goes on. */
  private disk(write: () => void): boolean {
    try { write(); return true; } catch (err) {
      if (!this.diskFailed) this.logger.warn(`work-board: could not save its queue: ${(err as NodeJS.ErrnoException).code ?? "write failed"}`);
      this.diskFailed = true;
      return false;
    }
  }
}

/** Sends the Foreman's cards, their history and a heartbeat to the board's receiver. Off unless `workBoard.enabled`. */
export class WorkBoardPlugin implements ForemanPlugin {
  readonly id = "work-board";
  readonly roles = ["observer"] as const;
  // The base-URL variable is not listed: the catalog is printed into a public document (see signed-post.ts).
  readonly catalog: PluginCatalogEntry = {
    name: "Work board",
    purpose: "Sends every open card, its history and the lifecycle's columns to a board you host.",
    onWhen: "`workBoard.enabled`",
    requires: { config: ["workBoard.enabled"], env: [KEY_ENV] },
    whenOff: "Nothing is sent or queued; the lifecycle is unchanged.",
  };
  private obs: WorkBoardObserver | null = null;

  get observer(): WorkObserver | undefined { return this.obs ?? undefined; }

  enabled(config: AgentConfig): boolean { return config.workBoard?.enabled === true; }

  start(config: AgentConfig, ctx: PluginContext): void {
    const missing = workBoardMissingEnv();
    if (missing.length) ctx.logger.warn(`work-board: enabled but ${missing.join(" and ")} is not set; nothing is sent`);
    else this.obs = new WorkBoardObserver(config, ctx.logger);
  }

  reconfigure(config: AgentConfig, ctx: PluginContext): void {
    if (this.obs) this.obs.configure(config);
    else this.start(config, ctx);
  }

  stop(): void {
    this.obs?.stop();
    this.obs = null;
  }
}
