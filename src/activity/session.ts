import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import type { SessionEvent } from "../adapters.js";
import { knownTool, parseActivityLine, type ActivityRecord, type LineOwner, type StepFields, type TextFields } from "./line.js";
import { activityQueue } from "./queue.js";
import { textIsOn } from "./text.js";

/** What a session is about: the parts of its event an activity line carries. */
export type ActivityContext = Pick<SessionEvent, "repo" | "items"> & { readonly phase: string; readonly runId?: string; readonly pr?: number };

/** Process-wide: identifies this run of the Foreman, so a restart shows. */
export const INSTANCE = randomUUID();

/** One program's steps inside a session. Each program counts its own; the session numbers them all in one sequence. */
export class StepSource {
  private readonly open = new Map<string, { step: number; tool: string; at: number }>();
  private highest = 0;
  constructor(private readonly session: ActivitySession) {}

  started(key: string, tool: unknown, at: number = Date.now()): void {
    if (this.open.has(key)) return;
    const s = { step: this.session.nextStep(), tool: knownTool(tool), at };
    this.open.set(key, s);
    this.session.step({ step: s.step, state: "started", tool: s.tool, at: new Date(at).toISOString() });
  }

  finished(key: string, end: Pick<StepFields, "ms" | "exit" | "ok" | "bytes">, text?: TextFields, tool?: unknown, at?: number): void {
    const s = this.open.get(key) ?? { step: this.session.nextStep(), tool: knownTool(tool), at };
    this.open.delete(key);
    this.session.step({
      step: s.step, state: "finished", tool: s.tool, ...end,
      ...(s.at !== undefined ? { at: new Date(s.at).toISOString(), ms: end.ms ?? Math.max(0, Date.now() - s.at) } : {}),
    }, text);
  }

  toolOf(key: string): string | undefined { return this.open.get(key)?.tool; }

  /** One `AGENT_ACTIVITY` line. An unreadable one, and a step number the agent skipped, count as missed. */
  line(text: string): void {
    const f = parseActivityLine(text);
    if (!f) { this.session.missed += 1; return; }
    if (f.step > this.highest) { this.session.missed += f.step - this.highest - 1; this.highest = f.step; }
    const key = String(f.step);
    const at = f.at === undefined ? undefined : Date.parse(f.at);
    if (f.state === "started") this.started(key, f.tool, at);
    else this.finished(key, { ms: f.ms, exit: f.exit, ok: f.ok, bytes: f.bytes }, undefined, f.tool, at);
  }
}

export class ActivitySession {
  missed = 0;
  private seq = 0;
  private steps = 0;
  private readonly began = Date.now();
  private exit: { exit?: number; timedOut?: boolean } & Partial<TextFields> = {};
  private readonly owner: Omit<LineOwner, "seq" | "time">;

  constructor(ctx: ActivityContext) {
    this.owner = {
      instance: INSTANCE, session: ctx.runId ?? randomUUID(), phase: ctx.phase, repo: ctx.repo,
      cards: ctx.items.map((i) => i.issueNumber), ...(ctx.pr !== undefined ? { pr: ctx.pr } : {}),
    };
    this.write({ kind: "start" });
  }

  nextStep(): number { return ++this.steps; }
  step(f: StepFields, text?: TextFields): void { this.write({ kind: "step", ...f, ...text }); }
  source(): StepSource { return new StepSource(this); }

  /** How a program the session ran ended, and what it printed if it failed; the last one is the session's. */
  exited(code: number | null, timedOut: boolean, text?: TextFields): void { this.exit = { ...(code !== null ? { exit: code } : {}), timedOut, ...text }; }

  /** The session is over. One that showed no step is not covered: nobody can say what it did. */
  end(): void {
    this.write({ kind: "end", steps: this.steps, covered: this.steps > 0, missed: this.missed, ms: Date.now() - this.began, ...this.exit });
  }

  private write(fields: Record<string, unknown>): void {
    // A line that says nothing about its text says why there is none.
    const withheld = !textIsOn() ? "off" : fields.kind === "start" || fields.state === "started" ? "no-output-yet" : "not-a-build-session";
    activityQueue()?.write({ ...("text" in fields ? {} : { withheld }), ...fields, ...this.owner, seq: ++this.seq, time: new Date().toISOString() } as unknown as ActivityRecord);
  }
}

/** Process-wide: which session the running code belongs to. */
const running = new AsyncLocalStorage<ActivitySession>();

/** The session this code runs in. Undefined when activity is off. */
export const currentActivity = (): ActivitySession | undefined => running.getStore();

/** Run `fn` as the session `ctx`: its start, its steps and its end are queued. With activity off, just runs it. */
export async function withActivity<T>(ctx: ActivityContext, fn: () => Promise<T>): Promise<T> {
  if (!activityQueue()) return fn();
  const session = new ActivitySession(ctx);
  try {
    return await running.run(session, fn);
  } finally {
    session.end();
  }
}
