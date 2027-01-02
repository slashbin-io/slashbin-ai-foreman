import type { LogLevel } from "../logger.js";

/**
 * The one definition of an activity line (docs/activity.md): what an agent prints, what the Foreman queues, and the
 * only fields that may leave the machine. Every reader rebuilds a line from these fields, so text that is not one of
 * them cannot pass, whoever wrote it.
 */

/** The start of an activity line an agent prints on its own stdout or stderr. */
export const ACTIVITY_PREFIX = "AGENT_ACTIVITY ";
/** The most text a line carries, in characters: the end of what was printed, where a failure is. */
export const MAX_TEXT = 16 * 1024;
/** The longest activity line read. A longer one is counted as unreadable. */
export const MAX_LINE = 2048;

/** The tools a line may name. Anything else is `other`; an MCP tool is `mcp`, since its name can carry a private one. */
const KNOWN_TOOLS: ReadonlySet<string> = new Set([
  "Bash", "BashOutput", "KillShell", "Read", "Edit", "MultiEdit", "Write", "NotebookEdit", "Glob", "Grep", "LS", "Task", "Agent", "TodoWrite",
  "WebFetch", "WebSearch", "Skill", "ToolSearch", "shell", "apply_patch", "web_search",
  "command_execution", "file_change", "mcp_tool_call", "todo_list", "mcp", "other",
]);

export const knownTool = (name: unknown): string =>
  typeof name !== "string" ? "other" : KNOWN_TOOLS.has(name) ? name : name.startsWith("mcp__") ? "mcp" : "other";

export type StepState = "started" | "finished";

/** Why a line carries no text. */
export const WITHHELD = [
  "off", "not-a-build-session", "not-fenced", "repo-not-marked", "secrets-unknown", "secret-shape", "too-large", "daily-limit",
  "not-command-output", "no-output-yet", "unknown-wording",
] as const;
export type Withheld = (typeof WITHHELD)[number];
/** What a step printed, after src/activity/secrets.ts let it go (`cut` = characters left off its start), or why it is not here. */
export type TextFields = { readonly text: string; readonly cut?: number } | { readonly withheld: Withheld };

/** What a step line says. `at` is when it started. */
export interface StepFields {
  readonly step: number;
  readonly state: StepState;
  readonly tool: string;
  readonly at?: string;
  readonly ms?: number;
  readonly exit?: number;
  readonly ok?: boolean;
  readonly bytes?: number;
}

/** Whose line it is. `seq` counts a session's lines from 1, so a missing line shows as a gap. */
export interface LineOwner {
  readonly instance: string;
  readonly session: string;
  readonly seq: number;
  readonly time: string;
  readonly phase: string;
  readonly repo: string;
  readonly cards: readonly number[];
  readonly pr?: number;
}

export type LostReason = "queue-full" | "write-failed";

interface LineText { readonly text?: string; readonly cut?: number; readonly withheld?: Withheld }

/** A line in the local queue. */
export type ActivityRecord =
  | ({ readonly kind: "start" } & LineOwner & LineText)
  | ({ readonly kind: "step" } & LineOwner & StepFields & LineText)
  | ({ readonly kind: "end" } & LineOwner & LineText & {
      readonly steps: number; readonly covered: boolean; readonly missed: number; readonly ms: number;
      readonly exit?: number; readonly timedOut?: boolean;
    })
  | ({ readonly kind: "log"; readonly instance: string; readonly time: string; readonly level: LogLevel; readonly cards: readonly number[] } & LineText & {
      readonly repo?: string; readonly phase?: string; readonly lane?: string;
    })
  | { readonly kind: "lost"; readonly instance: string; readonly time: string; readonly lines: number; readonly reason: LostReason };

type Raw = Record<string, unknown>;
const count = (v: unknown): number | undefined => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : undefined);
const code = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) && Math.abs(v) <= 0xffffffff ? v : undefined);
const bool = (v: unknown): boolean | undefined => (typeof v === "boolean" ? v : undefined);
const time = (v: unknown): string | undefined =>
  typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,9})?Z$/.test(v) && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : undefined;
const match = (v: unknown, re: RegExp): string | undefined => (typeof v === "string" && re.test(v) ? v : undefined);
const LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];
const PHASE = /^[\w:.-]{1,64}$/, REPO = /^[\w.-]{1,64}\/[\w.-]{1,100}$/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Drops the undefined fields, so an unknown value is absent and never a null. */
function defined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

function parseObject(text: string): Raw | undefined {
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Raw) : undefined;
  } catch {
    return undefined;
  }
}

function stepFields(o: Raw): StepFields | undefined {
  const step = count(o.step);
  if (!step || (o.state !== "started" && o.state !== "finished")) return undefined;
  return defined<StepFields>({
    step, state: o.state, tool: knownTool(o.tool), at: time(o.at), ms: count(o.ms), exit: code(o.exit), ok: bool(o.ok), bytes: count(o.bytes),
  });
}

/** The text of a queue line. Never read from a line an agent prints: only the Foreman's own check can let text go. */
function textFields(o: Raw): LineText {
  if (typeof o.text === "string" && o.text.length <= MAX_TEXT) return defined({ text: o.text, cut: count(o.cut) });
  return { withheld: WITHHELD.find((w) => w === o.withheld) ?? "off" };
}

/** The same line without its text. The service log's wording is not session text, so turning that off keeps it. */
export function withoutText<T extends ActivityRecord>(r: T, why: Withheld): T {
  if (!("text" in r) || r.text === undefined || (r.kind === "log" && why === "off")) return r;
  return { ...defined({ ...r, text: undefined, cut: undefined }), withheld: why };
}

/** An agent's `AGENT_ACTIVITY {json}` line. Undefined when it is not version 1 or not readable. */
export function parseActivityLine(line: string): StepFields | undefined {
  if (line.length > MAX_LINE || !line.startsWith(ACTIVITY_PREFIX)) return undefined;
  const o = parseObject(line.slice(ACTIVITY_PREFIX.length));
  return o?.v === 1 ? stepFields(o) : undefined;
}

/** A queue line, rebuilt from the known fields only. Undefined when a field it must have is missing or malformed. */
export function readRecord(line: string): ActivityRecord | undefined {
  const o = parseObject(line);
  const at = time(o?.time);
  const instance = match(o?.instance, UUID);
  if (!o || !at || !instance) return undefined;
  if (o.kind === "lost") {
    const lines = count(o.lines);
    return lines !== undefined && (o.reason === "queue-full" || o.reason === "write-failed") ? { kind: "lost", instance, time: at, lines, reason: o.reason } : undefined;
  }
  const session = match(o.session, UUID), seq = count(o.seq), phase = match(o.phase, PHASE), repo = match(o.repo, REPO);
  const cards = Array.isArray(o.cards) ? o.cards.map(count) : undefined;
  if (!cards || cards.length > 200 || cards.includes(undefined)) return undefined;
  const text = textFields(o);
  if (o.kind === "log") {
    const level = LEVELS.find((l) => l === o.level);
    return level && defined({ kind: "log" as const, instance, time: at, level, cards: cards as number[], repo, phase, lane: match(o.lane, PHASE), ...text });
  }
  if (!session || !seq || !phase || !repo) return undefined;
  const owner: LineOwner = defined({ instance, session, seq, time: at, phase, repo, cards: cards as number[], pr: count(o.pr) });
  if (o.kind === "start") return { kind: "start", ...owner, ...text };
  if (o.kind === "step") {
    const s = stepFields(o);
    return s && { kind: "step", ...owner, ...s, ...text };
  }
  const steps = count(o.steps), missed = count(o.missed), ms = count(o.ms), covered = bool(o.covered);
  if (o.kind !== "end" || steps === undefined || missed === undefined || ms === undefined || covered === undefined) return undefined;
  return defined({ kind: "end" as const, ...owner, ...text, steps, covered, missed, ms, exit: code(o.exit), timedOut: bool(o.timedOut) });
}

/**
 * Takes the activity lines out of an agent's output as it streams: hands each to `onLine` and returns the rest
 * unchanged. Only a partial line that could still become an activity line is held back.
 */
export class ActivityLineFilter {
  private held = "";
  private lineStart = true;
  constructor(private readonly onLine: (line: string) => void) {}

  push(text: string): string {
    const parts = (this.held + text).split(/(?<=\n)/);
    this.held = "";
    let out = "";
    for (const part of parts) {
      const whole = part.endsWith("\n");
      if (this.lineStart && whole && part.startsWith(ACTIVITY_PREFIX)) { this.onLine(part.trimEnd()); continue; }
      if (this.lineStart && !whole && part && (part.startsWith(ACTIVITY_PREFIX) || ACTIVITY_PREFIX.startsWith(part))) { this.held = part; break; }
      out += part;
      if (part) this.lineStart = whole;
    }
    return out;
  }

  /** The end of the output: a held activity line without its newline is still one. */
  flush(): string {
    const rest = this.held;
    this.held = "";
    if (!rest.startsWith(ACTIVITY_PREFIX)) return rest;
    this.onLine(rest);
    return "";
  }
}
