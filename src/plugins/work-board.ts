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
const MAX_NOTES = 2000;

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
/** What is remembered per card across a restart: its PR, and the last repeatable line said about it, by group. */
interface Note { pr?: number; said?: Record<string, string> }

/** The environment variables the plugin needs that are not set. */
export function workBoardMissingEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return [BASE_URL_ENV, KEY_ENV].filter((name) => !env[name]?.trim());
}

const now = (): string => new Date().toISOString();
const keyOf = (item: WorkItem): string => `${item.repo}#${item.issueNumber}`;
const message = (kind: string, fields: object, at = now()): Message => ({ v: 1, kind, eventId: `work-board-${randomUUID()}`, at, ...fields });
const sessionStage = (phase: string): Stage | undefined => SESSION_STAGE[phase as SessionStagePhase];

class WorkBoardObserver implements WorkObserver {
  private readonly dir = join(stateDir(), "work-board");
  private readonly source = new Map<string, Map<number, Card>>();
  private readonly runs = new Map<string, { repo: string; stage: Stage | undefined; items: Set<number>; agent: Agent }>();
  /** A hold the Foreman announced, and the source stage it was announced at: a blocked card that has moved on is not
   *  held. A ruling is owed until the Foreman says otherwise or works the card again. */
  private readonly holds = new Map<string, { action: string; stage: Stage; at: string | undefined }>();
  private readonly snapshots = new Map<string, { hash: string; msg: Message }>();
  private readonly accepted = new Map<string, string>();
  private readonly notes: Map<string, Note>;
  private changes: Message[];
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
        this.change(item, "stage", { stage, detail: `${from} → ${to}` });
        return this.publish(item.repo);
      }
      case "blocked": return this.onHold(event.item, "blocked", event.reason);
      case "escalated": return this.onHold(event.item, "needsRuling", event.reason);
      case "unblocked":
        this.holds.delete(keyOf(event.item));
        this.change(event.item, "unhold", { detail: event.reason }, "hold");
        return this.publish(event.item.repo);
      case "verifyWaiting":
        return this.change(event.item, "session", { agent: SEAT.verify, detail: `Dev verification is waiting: ${event.reason}` }, "waiting");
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
    const next = new Map<number, Card>();
    for (const c of cards) {
      const number = c.item.issueNumber;
      const item = byNumber.get(number);
      const stage = item?.stage ?? c.stage;
      if (c.state !== "open" || !stage || stage === "done") continue;
      const signoff = c.signoff ?? item?.signoff;
      next.set(number, {
        number, title: this.text(c.title) ?? `#${number}`, url: c.url, stage, labels: (c.labels ?? []).filter(Boolean),
        hold: c.hold ? { action: this.text(c.hold.action) ?? "Held", commentUrl: c.hold.commentUrl || null } : null,
        waitReason: item?.waitReason ?? null,
        signoff: signoff ? { pr: signoff.pr, url: signoff.url, unsigned: [...signoff.unsigned] } : null,
        pr: null, agent: null,
      });
    }
    if (next.size > MAX_CARDS) this.logger.warn(`work-board: ${repo} has ${next.size} open cards; only the first ${MAX_CARDS} are sent`);
    this.source.set(repo, next);
    this.publish(repo);
  }

  private onHold(item: WorkItem, stage: Stage, reason: string): void {
    this.holds.set(keyOf(item), { action: this.text(reason) ?? "Held", stage, at: this.source.get(item.repo)?.get(item.issueNumber)?.stage });
    this.change(item, "hold", { stage, detail: reason }, "hold");
    this.publish(item.repo);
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
        this.holds.delete(keyOf(item));
        this.note(item, (n) => { delete n.said?.hold; delete n.said?.waiting; });
      }
      if (stage && s.pr) this.setPr(item, s.pr);
      const untouched = !live && s.workedItems && !s.workedItems.some((w) => w.issueNumber === item.issueNumber);
      const detail = [`${s.phase} ${s.status}${s.reviewer ? ` (${s.reviewer})` : ""}`, untouched ? "not worked in this run" : s.detail ?? s.waitReason].filter(Boolean).join(": ");
      this.change(item, "session", { ...(stage ? { stage } : {}), agent: SEAT[s.phase], detail, at });
    }
    this.publish(s.repo);
  }

  /** The repo's cards as they stand: a running session places its card, then an announced hold, then the source. */
  private publish(repo: string): void {
    const source = this.source.get(repo);
    if (!source) return;
    const cards = [...source.values()].slice(0, MAX_CARDS).map((card): Card => {
      const key = `${repo}#${card.number}`;
      const hold = this.holds.get(key);
      if (hold) hold.at ??= card.stage;
      const held = hold && (hold.stage === "needsRuling" || hold.at === card.stage || hold.stage === card.stage) ? hold : undefined;
      if (hold && !held) this.holds.delete(key);
      const run = [...this.runs.values()].filter((r) => r.repo === repo && r.items.has(card.number)).at(-1);
      return {
        ...card, stage: run?.stage ?? held?.stage ?? card.stage,
        hold: card.hold ?? (held ? { action: held.action, commentUrl: null } : null),
        pr: this.notes.get(key)?.pr ?? null, agent: run?.agent ?? null,
      };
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
    this.write("notes.json", JSON.stringify([...this.notes]));
  }

  /** Text safe to send: secrets out, then cut to the limit without splitting a character; null when empty. */
  private text(value: string | null | undefined): string | null {
    const clean = redactText(value ?? "", secretValues(this.config.sessionEnv)).replaceAll("\0", "").trim();
    return clean.slice(0, MAX_TEXT).replace(/[\uD800-\uDBFF]$/, "") || null;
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
    const change = this.changes[0];
    if (change) return { msg: change, done: () => { this.changes.shift(); if (!this.changes.length) this.saveChanges(); } };
    if (Date.now() < this.heartbeatDue) return null;
    const stages = STAGES.map((id) => ({ id, name: COLUMNS[id][0], meaning: STAGE_MEANING[id], owner: COLUMNS[id][1] }));
    return {
      msg: message("heartbeat", { repos: this.config.repos.map((r) => r.githubRepo), stages }),
      done: () => { this.heartbeatDue = Date.now() + HEARTBEAT_MS; },
    };
  }

  private saveChanges(): void {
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
