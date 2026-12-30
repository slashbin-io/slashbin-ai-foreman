import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { WorkEvent, WorkItem, WorkObserver } from "../adapters.js";
import { CardFollower, itemOf, keyOf, parseNotes, type Card, type ChangeFields, type ChangeType } from "../card-follower.js";
import type { AgentConfig } from "../config.js";
import { STAGE_MEANING, STAGES, type Stage } from "../lifecycle.js";
import type { Logger } from "../logger.js";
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

interface Message { eventId: string; [field: string]: unknown }
/** The environment variables the plugin needs that are not set. */
export function workBoardMissingEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return [BASE_URL_ENV, KEY_ENV].filter((name) => !env[name]?.trim());
}

const now = (): string => new Date().toISOString();
const message = (kind: string, fields: object, at = now()): Message => ({ v: 1, kind, eventId: `work-board-${randomUUID()}`, at, ...fields });
const columnName = (stage: string): string => COLUMNS[stage as Stage]?.[0] ?? stage;

const readState = (file: string): string => { try { return readFileSync(join(stateDir(), "work-board", file), "utf8"); } catch { return ""; } };

class WorkBoardObserver extends CardFollower implements WorkObserver {
  private readonly dir = join(stateDir(), "work-board");
  private readonly snapshots = new Map<string, { hash: string; msg: Message }>();
  private readonly accepted = new Map<string, string>();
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
    super(parseNotes(readState("notes.json")));
    // A line torn by a crash is dropped; the rest is sent again, and the receiver drops an event id it already has.
    this.changes = readState("changes.jsonl").split("\n").flatMap((line) => { try { return [JSON.parse(line) as Message]; } catch { return []; } });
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
  protected publish(repo: string): void {
    this.publishOne(repo);
    const naming = new Set([...this.notes].filter(([, n]) => n.wait?.text.includes(`${repo}#`)).map(([key]) => itemOf(key).repo));
    for (const other of naming) if (other !== repo) this.publishOne(other);
  }

  private publishOne(repo: string): void {
    const source = this.source.get(repo);
    if (!source) return;
    if (source.size > MAX_CARDS) this.logger.warn(`work-board: ${repo} has ${source.size} open cards; only the first ${MAX_CARDS} are sent`);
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
  protected change(item: WorkItem, type: ChangeType, { at, ...fields }: ChangeFields, group?: string): void {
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

  /** Text safe to send: secrets out, then cut to the limit without splitting a character; null when empty. */
  protected text(value: string | null | undefined, max = MAX_TEXT): string | null {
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
