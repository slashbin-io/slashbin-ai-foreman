import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HUMAN_LANE_LABEL, type WorkEvent, type WorkObserver } from "../adapters.js";
import { CardFollower, parseNotes, type Sourced } from "../card-follower.js";
import type { AgentConfig } from "../config.js";
import { handoffComment, handoffDone, HANDOFF_VARIANTS, STAGE_HANDOFF, type HandoffFacts, type HandoffLabels, type HandoffVariant, type WorkRequestNeed } from "../handoff.js";
import { STAGE_MEANING, type Stage, type StageOrDone } from "../lifecycle.js";
import type { Logger } from "../logger.js";
import { redactText } from "../redact.js";
import { secretValues } from "../session/env.js";
import { stateDir } from "../state-dir.js";
import { callTool, KEY_ENV, URL_ENV, workRequestsProblems, type ToolAnswer } from "../work-requests-client.js";
import type { ForemanPlugin, PluginContext, PluginCatalogEntry } from "./contract.js";

// The work-requests observer (docs/work-requests.md): when a card reaches a stage someone else must act at, it asks the
// agent configured for that stage, and closes the request when the card moves on. What is owed is kept on disk and sent
// apart from the events, so nothing here decides or delays any work.

const TICK_MS = 30_000;
/** How long a refused request, or a refused key, is left before it is tried again. */
const REFUSED_MS = 5 * 60_000;
/** How long an agent that accepted has to return its result once the card has moved on: the move is often its own work. */
const RETURN_MS = 10 * 60_000;
const MAX_TEXT = 4000;

interface Args { to: string; work: string; doneMeans: string; requestKey: string }
/** What a card needs of an agent now. `ident` is the need itself; `reason` may change while the need stands. */
interface Need { subject: string; ident: string; reason: string; args: Args }
/** One request: what was asked, and what is owed on it. */
interface Entry extends Need {
  repo: string;
  /** Its own file, so saving one request costs the same however many are owed. Names sort in the order asked. */
  file: string;
  /** A send was tried, so the service may hold it even with no answer. */
  tried?: boolean;
  id?: string;
  /** The need is over: close the request, giving this reason. */
  end?: { reason: string; at: number };
  /** The need was raised anew: ask again if this request has been answered. */
  next?: Need;
  retryAt?: number;
}

const dir = (): string => join(stateDir(), "work-requests");
const readState = (file: string): string => { try { return readFileSync(join(dir(), file), "utf8"); } catch { return ""; } };
const REQUEST_FILE = /^request-(\d{12})\.json$/;
const requestFiles = (): string[] => { try { return readdirSync(dir()).filter((f) => REQUEST_FILE.test(f)).sort(); } catch { return []; } };
/** An unreadable file is passed over: its card asks again at the next snapshot. */
const readEntry = (file: string): Entry[] => { try { const e = JSON.parse(readState(file)) as Entry; return e?.args ? [{ ...e, file }] : []; } catch { return []; } };
/** A reason without its counts and times, so "attempt 2" is not a new reason. An issue number stays. */
const gist = (reason: string): string => reason.replace(/(?<![#\d])\d+/g, "");
const OPEN = new Set(["requested", "accepted", "needs_input"]);

class WorkRequestsObserver extends CardFollower implements WorkObserver {
  private readonly entries: Set<Entry>;
  /** Changed since they were last on disk. */
  private readonly unsaved = new Set<Entry>();
  private lastFile: number;
  private diskFailed = false;
  private failing = false;
  /** Nothing is sent before this: the service refused the key. */
  private pausedUntil = 0;
  private stopped = false;
  private readonly told = new Map<string, string>();
  private sending: Promise<void> | null = null;
  private readonly timer = setInterval(() => void this.pump(), TICK_MS).unref();

  constructor(private config: AgentConfig, private readonly logger: Logger) {
    super(parseNotes(readState("notes.json")));
    const files = requestFiles();
    this.entries = new Set(files.flatMap(readEntry));
    this.lastFile = Number(REQUEST_FILE.exec(files.at(-1) ?? "")?.[1] ?? 0);
    this.configure(config);
    void this.pump();
  }

  /** A repo the Foreman no longer watches sends no more events, so what is owed on it ends here. */
  configure(config: AgentConfig): void {
    this.config = config;
    const watched = new Set(config.repos.map((r) => r.githubRepo));
    for (const e of this.entries) if (!watched.has(e.repo)) this.end(e, `The Foreman no longer watches ${e.repo}.`);
  }

  wantsCards(): boolean { return true; }
  wantsSnapshot(): boolean { return true; }
  flush(): Promise<void> { return this.pump(); }
  stop(): void { this.stopped = true; clearInterval(this.timer); }

  async onEvent(event: WorkEvent): Promise<void> {
    this.record(event);
    // Only a snapshot shows where every card came to rest; the events before it may pass through a stage in seconds.
    if (event.kind === "snapshot" && event.cards) this.reconcile(event.repo);
    if (this.notesDirty) this.notesDirty = !this.write("notes.json", JSON.stringify([...this.notes]));
    this.saveAll();
    void this.pump();
  }

  protected change(): void { /* history is the work board's */ }
  protected publish(): void { /* read at the snapshot */ }
  protected text(value: string | null | undefined): string | null {
    const clean = redactText(value ?? "", secretValues(this.config.sessionEnv)).replaceAll("\0", "").trim();
    return clean.slice(0, MAX_TEXT).replace(/[\uD800-\uDBFF]$/, "") || null;
  }

  /** Brings what is owed on a repo in line with what its cards need. */
  private reconcile(repo: string): void {
    const needs = new Map<string, Need>();
    const busy = new Set<string>();
    const stages = new Map<string, StageOrDone>();
    const cards = [...(this.source.get(repo)?.values() ?? [])];
    // A release the Foreman opened also lists issues it has not labelled, which read as `awaitingRelease`. Its sign-off
    // request names them. Every card of a release carries the same list, so each release's is read once.
    const inSignoff = new Map<string, number>();
    const releases = new Set<number>();
    for (const { signoff } of this.config.workRequests.to.awaitingSignoff ? cards : []) {
      if (!signoff || releases.has(signoff.pr)) continue;
      releases.add(signoff.pr);
      for (const n of signoff.unsigned) inSignoff.set(`${repo}#${n}`, signoff.pr);
    }
    for (const card of cards) {
      const { stage, agent } = this.standing(repo, card);
      const subject = `${repo}#${card.number}`;
      if (!agent && stage === "awaitingRelease" && inSignoff.has(subject)) continue;
      stages.set(subject, stage as Stage);
      if (agent) busy.add(subject); // a session is on it: where the card goes is known when that ends
      else {
        // Known before anything is written out: a release's text names every issue it waits on, and each of them leads here.
        const asked = this.subjectOf(repo, card, stage);
        const need = needs.has(asked) ? null : this.needOf(repo, card, asked);
        if (need) needs.set(asked, need);
      }
    }
    for (const e of this.entries) {
      if (e.repo !== repo) continue;
      const need = needs.get(e.subject);
      if (need?.ident === e.ident) {
        needs.delete(e.subject);
        const again = e.end !== undefined;
        delete e.end;
        if (again || gist(need.reason) !== gist(e.reason)) { e.next = need; delete e.retryAt; this.unsaved.add(e); }
      } else if (need || !busy.has(e.subject)) {
        const stage = stages.get(e.subject);
        const pr = inSignoff.get(e.subject);
        this.end(e, stage ? `${e.subject} moved on: ${STAGE_MEANING[stage]}` : pr ? `The sign-off of release PR #${pr} covers ${e.subject}.` : `${e.subject} is closed, or no longer waits on this.`);
      }
    }
    for (const need of needs.values()) this.add({ repo, file: this.newFile(), ...need });
  }

  private newFile(): string { return `request-${String(++this.lastFile).padStart(12, "0")}.json`; }

  private add(e: Entry): void {
    this.entries.add(e);
    this.unsaved.add(e);
  }

  private end(e: Entry, reason: string): void {
    if (e.end) return;
    e.end = { reason: this.text(reason) ?? "No longer needed.", at: Date.now() };
    delete e.next;
    delete e.retryAt;
    this.unsaved.add(e);
  }

  /** What a card's request is about: a release waits on one sign-off however many of its issues show it, so it is asked for once. */
  private subjectOf(repo: string, card: Sourced, stage: string): string {
    return stage === "awaitingSignoff" && card.signoff ? `${repo} release PR #${card.signoff.pr}` : `${repo}#${card.number}`;
  }

  /** What the card needs of an agent, or null: the Foreman drives the stage, nobody is configured for it, or a person holds the card. */
  private needOf(repo: string, card: Sourced, subject: string): Need | null {
    if (card.labels.some((l) => l.toLowerCase() === HUMAN_LANE_LABEL)) return null;
    const { stage: at, hold } = this.standing(repo, card);
    const stage = at as Stage;
    const github = this.config.github;
    const note = this.notes.get(`${repo}#${card.number}`);
    const variant: HandoffVariant | undefined = stage === "blocked" && note?.hold?.owner === "sre" ? "deployFailed"
      : stage === "pendingVerification" && github && card.labels.includes(github.shippedDarkLabel) ? "shippedDark" : undefined;
    if (!(variant ? HANDOFF_VARIANTS[variant] : STAGE_HANDOFF[stage])?.act) return null;
    const asked = this.config.workRequests.to;
    const to = (variant === "deployFailed" ? asked.deployFailed : undefined) ?? asked[stage as WorkRequestNeed];
    if (!to) return null;

    const signoff = stage === "awaitingSignoff" ? card.signoff : null;
    const pr = signoff ? { number: signoff.pr, url: signoff.url } : note?.pr ? { number: note.pr } : undefined;
    const facts: HandoffFacts = {
      repo, issueNumber: card.number, seat: to, ...(pr ? { pr } : {}), ...(signoff ? { unsigned: signoff.unsigned } : {}),
      ...(hold?.commentUrl ? { evidence: { text: "", url: hold.commentUrl } } : {}),
    };
    const labels: HandoffLabels = { ...this.config.lifecycleLabels, ...(github ? { shippedDark: github.shippedDarkLabel } : {}) } as HandoffLabels;
    const reason = this.text(hold?.action);
    return {
      subject, ident: [to, stage, variant ?? "", signoff?.pr ?? ""].join("|"),
      reason: signoff ? signoff.unsigned.map((n) => `#${n}`).join(" ") : reason ?? "",
      args: {
        to,
        work: [
          `${repo}#${card.number}: ${card.title}`,
          ...(reason ? [`Reason: ${reason}`] : []),
          handoffComment(stage, facts, labels, variant),
          "The Foreman sent this and cannot answer questions here: ask on the issue. It closes this request itself once the card moves on.",
        ].join("\n\n"),
        doneMeans: handoffDone(stage, facts, labels, variant),
        requestKey: `foreman:${subject}:${stage}:${randomUUID()}`,
      },
    };
  }

  private pump(): Promise<void> {
    return (this.sending ??= this.send().finally(() => { this.sending = null; }));
  }

  /** Does what is owed, one request at a time; the timer tries the rest again. */
  private async send(): Promise<void> {
    for (const e of [...this.entries]) {
      if (this.stopped || Date.now() < this.pausedUntil) return;
      if ((e.retryAt ?? 0) > Date.now()) continue;
      if (!(await this.settle(e))) return;
    }
  }

  /** Brings one request to where it should be. False: the service cannot be used now. */
  private async settle(e: Entry): Promise<boolean> {
    if (!e.id) {
      if (e.end && !e.tried) return this.drop(e);
      if (!e.tried && e.next) { Object.assign(e, e.next); delete e.next; }
      e.tried = true; // on disk before the send: the same key and words again give the same request
      if (!this.save(e)) return false;
      const asked = await this.call(e, "request_work", { ...e.args });
      if (!asked.ok) { if (asked.refused) { delete e.tried; this.save(e); } return asked.goOn; }
      if (typeof asked.value.id !== "string") return this.fail("the answer names no request");
      e.id = asked.value.id;
      this.save(e);
    }
    if (!e.end && !e.next) return true;

    const found = await this.call(e, "get_request", { requestId: e.id });
    if (!found.ok) return found.goOn;
    const state = String(found.value.state);
    const { end, next } = e; // the card may have moved while the service answered
    if (!end && !next) return true;
    if (OPEN.has(state)) {
      if (!end) { e.reason = next!.reason; delete e.next; this.save(e); return true; }
      if (state === "accepted" && Date.now() < end.at + RETURN_MS) return true;
      const cancelled = await this.call(e, "close_request", { requestId: e.id, outcome: "cancel", reason: end.reason });
      if (!cancelled.ok) return cancelled.goOn;
    } else if (state === "returned") {
      const closed = await this.call(e, "close_request", { requestId: e.id, outcome: "done" });
      if (!closed.ok) return closed.goOn;
    }
    // The need may have come back while the old request was closing: the new request takes the old one's file, in one write.
    const again = e.end ? undefined : e.next;
    if (!again) return this.drop(e);
    this.forget(e);
    const fresh: Entry = { repo: e.repo, file: e.file, ...again };
    this.add(fresh);
    this.save(fresh);
    return true;
  }

  private forget(e: Entry): void {
    this.entries.delete(e);
    this.unsaved.delete(e);
    this.told.delete(e.args.requestKey);
  }

  /** A file that cannot be removed is only read again at the next start, and settled then. */
  private drop(e: Entry): true {
    this.forget(e);
    this.disk(() => rmSync(join(dir(), e.file), { force: true }));
    return true;
  }

  private async call(e: Entry, tool: string, args: Record<string, unknown>): Promise<Extract<ToolAnswer, { ok: true }> | { ok: false; refused: boolean; goOn: boolean }> {
    const answer = await callTool(tool, args);
    if (answer.ok || answer.kind === "refused") {
      if (this.failing) this.logger.warn("work-requests: sending recovered");
      this.failing = false;
    }
    if (answer.ok) return answer;
    if (answer.kind === "refused") {
      e.retryAt = Date.now() + REFUSED_MS;
      this.unsaved.add(e);
      const why = this.text(answer.error) ?? "no reason given";
      if (this.told.get(e.args.requestKey) !== why) this.logger.warn(`work-requests: ${e.subject}: ${tool} was refused: ${why}`);
      this.told.set(e.args.requestKey, why);
      return { ok: false, refused: true, goOn: true };
    }
    if (answer.kind === "denied") this.pausedUntil = Date.now() + REFUSED_MS;
    return { ok: false, refused: false, goOn: this.fail(answer.error) };
  }

  private fail(error: string): false {
    if (!this.failing) this.logger.warn(`work-requests: send failed: ${error}; what is owed is kept on disk and sent again`);
    this.failing = true;
    return false;
  }

  private save(e: Entry): boolean {
    const saved = this.write(e.file, JSON.stringify(e));
    if (saved) this.unsaved.delete(e);
    else this.unsaved.add(e);
    return saved;
  }

  /** Saves what changed, stopping at the first write the disk refuses. */
  private saveAll(): void {
    for (const e of this.unsaved) if (!this.save(e)) return;
  }

  private write(file: string, text: string): boolean {
    return this.disk(() => {
      mkdirSync(dir(), { recursive: true });
      writeFileSync(join(dir(), `${file}.tmp`), text);
      renameSync(join(dir(), `${file}.tmp`), join(dir(), file));
    });
  }

  private disk(change: () => void): boolean {
    if (this.stopped) return false; // the files may already belong to the next observer
    try {
      change();
      this.diskFailed = false;
      return true;
    } catch (err) {
      if (!this.diskFailed) this.logger.warn(`work-requests: could not save what is owed, so nothing new is asked: ${(err as NodeJS.ErrnoException).code ?? "write failed"}`);
      this.diskFailed = true;
      return false;
    }
  }
}

/** Asks an agent for each action a card needs of it, through a work-request service. Off unless `workRequests.enabled`. */
export class WorkRequestsPlugin implements ForemanPlugin {
  readonly id = "work-requests";
  readonly roles = ["observer"] as const;
  readonly catalog: PluginCatalogEntry = {
    name: "Work requests",
    purpose: "Asks the agent you name for the action a card needs, through a work-request service you run, and closes the request when the card moves on.",
    onWhen: "`workRequests.enabled`",
    requires: { config: ["workRequests.enabled", "workRequests.to"], env: [URL_ENV, KEY_ENV] },
    whenOff: "Nobody is asked; the lifecycle is unchanged.",
  };
  private obs: WorkRequestsObserver | null = null;

  get observer(): WorkObserver | undefined { return this.obs ?? undefined; }

  enabled(config: AgentConfig): boolean { return config.workRequests?.enabled === true; }

  start(config: AgentConfig, ctx: PluginContext): void {
    const problems = workRequestsProblems(config.workRequests);
    if (problems.length) ctx.logger.warn(`work-requests: enabled but ${problems.join(" and ")}; nobody is asked`);
    else this.obs = new WorkRequestsObserver(config, ctx.logger);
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
