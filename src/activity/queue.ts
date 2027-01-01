import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { Logger } from "../logger.js";
import { readRecord, type ActivityRecord, type LostReason } from "./line.js";

/**
 * The local queue of activity lines: append-only segment files the Foreman writes and a separate process sends
 * (sender.ts). Writing is the only thing the Foreman does, so a log store that is slow, down or unset cannot slow a run.
 */

export const SENT_FILE = "sent.json";
/** A writer leaves a segment after this long, so one untouched for twice as long is finished, whoever wrote it. */
export const SEGMENT_MAX_AGE_MS = 3_600_000;

export interface QueueLimits { readonly segmentBytes: number; readonly capBytes: number }
export const QUEUE_LIMITS: QueueLimits = Object.freeze({ segmentBytes: 16 * 1024 * 1024, capBytes: 2_000_000_000 });

/** `<when it was opened, ms>-<its writer>-<the writer's count>`: the name sorts by age whoever wrote it, and is never used twice. */
const SEGMENT = /^\d{13}-([0-9a-f]{8})-\d{6}\.jsonl$/;
/** How often one line is tried again in a new segment when another writer removed the one it went to. */
const MOVES = 3;

/** The queue's segment files, oldest first, whichever writer opened them. */
export function segments(dir: string): { name: string; writer: string }[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  return names.sort().flatMap((name) => { const m = SEGMENT.exec(name); return m ? [{ name, writer: m[1]! }] : []; });
}

/** How far each segment has been sent, as the sender last saved it. */
function sentOffset(dir: string, name: string): number {
  try {
    const n = (JSON.parse(readFileSync(join(dir, SENT_FILE), "utf8")) as { offsets?: Record<string, unknown> }).offsets?.[name];
    return typeof n === "number" ? n : 0;
  } catch {
    return 0;
  }
}

/** The lines a chunk of queue stands for: a `lost` line stands for the ones it counts. */
export function linesIn(text: string): number {
  return text.split("\n").filter(Boolean).reduce((n, l) => {
    const r = l.includes('"lost"') ? readRecord(l) : undefined;
    return n + (r?.kind === "lost" ? r.lines : 1);
  }, 0);
}

const lineOf = (record: ActivityRecord): Buffer => Buffer.from(`${JSON.stringify(record)}\n`);
/** The losses a writer reports in the queue itself. */
const OWED = ["write-failed", "queue-full"] as const;

/**
 * One writer of the queue. Writers that share the directory share its cap, so any of them may remove another's segment,
 * the one being written included. A removed segment's name never comes back: its writer sees it gone and opens a new
 * one, so a place saved for the old file is never applied to new lines.
 */
export class ActivityQueue {
  private readonly writer = randomBytes(4).toString("hex");
  private path = "";
  private index = 0;
  private opened = 0;
  private size = 0;
  /** Lines lost and not yet reported in the queue itself: a write that failed, and segments removed at the cap. */
  private readonly owed: Record<(typeof OWED)[number], number> = { "write-failed": 0, "queue-full": 0 };

  constructor(readonly dir: string, private readonly instance: string, private readonly logger: Logger, private readonly limits: QueueLimits = QUEUE_LIMITS) {}

  /** Append one line. Never throws: a line that cannot be written is counted, and said once per outage. */
  write(record: ActivityRecord): void {
    try {
      for (let move = 0; ; move++) {
        this.makeRoom(lineOf(record).length);
        this.ensureOpen();
        if (this.settle() && this.append(record)) break;
        if (move === MOVES) throw Object.assign(new Error("segment removed"), { code: "ENOENT" });
        this.path = "";
      }
    } catch (err) {
      if (!this.owed["write-failed"]) this.logger.warn(`activity: could not write the local queue (${(err as NodeJS.ErrnoException).code ?? "error"}); the lines lost are counted`);
      this.owed["write-failed"] += 1;
      // A failed write may have left half a line: the next one starts a new file.
      this.path = "";
      return;
    }
    // Another process may have written between the measure and the write. Each measures again after its own, so the last one puts it right.
    try {
      while (this.makeRoom(0)) {
        this.ensureOpen();
        if (!this.settle()) this.path = "";
      }
    } catch { this.path = ""; /* what was dropped stays owed, and the next line reports it */ }
  }

  /** The line that reports what is owed for `reason`. */
  private lost(reason: LostReason, lines: number): ActivityRecord {
    return { kind: "lost", instance: this.instance, time: new Date().toISOString(), lines, reason };
  }

  /** Report in the queue what was lost before this line. Owed until that is written. False when the segment was removed. */
  private settle(): boolean {
    for (const reason of OWED) {
      const lines = this.owed[reason];
      if (!lines) continue;
      if (!this.append(this.lost(reason, lines))) return false;
      this.owed[reason] = 0;
      if (reason === "write-failed") this.logger.warn("activity: the local queue can be written again");
    }
    return true;
  }

  /**
   * Append a line to the open segment. False when another writer removed that segment: the line may or may not have
   * been counted as lost there, so the caller writes it again to a new one.
   */
  private append(record: ActivityRecord): boolean {
    const line = lineOf(record);
    let fd: number;
    // Never creates the file: a removed segment must not come back under its old name.
    try { fd = openSync(this.path, constants.O_WRONLY | constants.O_APPEND); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
    try {
      if (writeSync(fd, line) !== line.length) throw Object.assign(new Error("short write"), { code: "ENOSPC" });
    } finally { closeSync(fd); }
    this.size += line.length;
    // Still there after the write: whoever removes it from here on reads this line (see `evict`).
    return existsSync(this.path);
  }

  /**
   * Drop the oldest segments, whoever wrote them, until `bytes` more and the report of what is owed fit under the cap.
   * Every file counts at its size now, other writers' open ones too. Says whether any had to go.
   */
  private makeRoom(bytes: number): boolean {
    const held = segments(this.dir).flatMap(({ name }) => { try { return [{ name, size: statSync(join(this.dir, name)).size }]; } catch { return []; } });
    const needed = (): number => OWED.reduce((n, reason) => n + (this.owed[reason] ? lineOf(this.lost(reason, this.owed[reason])).length : 0), bytes);
    let total = held.reduce((n, s) => n + s.size, 0), dropped = 0, removed = false;
    for (const s of held) {
      if (total + needed() <= this.limits.capBytes) break;
      const path = join(this.dir, s.name), lines = this.evict(s.name);
      // One that cannot be removed still takes its space.
      if (existsSync(path)) continue;
      if (path === this.path) this.path = "";
      this.owed["queue-full"] += lines;
      dropped += lines;
      total -= s.size;
      removed = true;
    }
    if (dropped) this.logger.warn(`activity: the local queue is full; the oldest ${dropped} line(s) were dropped`);
    return removed;
  }

  /** Start a new segment when there is none open, or the open one is full or old. */
  private ensureOpen(): void {
    if (this.path && this.size < this.limits.segmentBytes && Date.now() - this.opened < SEGMENT_MAX_AGE_MS) return;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    // Later than this writer's last one even if the clock stepped back, so its segments stay in order.
    this.opened = Math.max(Date.now(), this.opened + 1);
    this.index += 1;
    const path = join(this.dir, `${String(this.opened).padStart(13, "0")}-${this.writer}-${String(this.index).padStart(6, "0")}.jsonl`);
    closeSync(openSync(path, "wx", 0o600));
    this.path = path;
    this.size = 0;
  }

  /** Remove a segment and say how many of its lines were never sent. Removed first, then read: a line written before the removal is counted. */
  private evict(name: string): number {
    const path = join(this.dir, name);
    let fd: number;
    try { fd = openSync(path, "r"); } catch { return 0; /* already removed */ }
    try {
      const sent = sentOffset(this.dir, name);
      unlinkSync(path);
      return linesIn(readFileSync(fd).subarray(sent).toString());
    } catch { return 0; /* another process removed it first, and counted it */ } finally { closeSync(fd); }
  }
}

/** Process-wide: the one queue the sessions write to; null while activity is off. */
let current: ActivityQueue | null = null;
export function setActivityQueue(q: ActivityQueue | null): void { current = q; }
export function activityQueue(): ActivityQueue | null { return current; }
