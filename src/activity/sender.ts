import { closeSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { backoffDelay } from "../backoff.js";
import { readRecord, withoutText, type ActivityRecord, type Withheld } from "./line.js";
import { logsRequest, type SenderReport } from "./otlp.js";
import { SEGMENT_MAX_AGE_MS, SENT_FILE, segments } from "./queue.js";

/** The sender's limits and waits. Tests shorten them. */
export const SENDER_LIMITS = Object.freeze({
  batchBytes: 256 * 1024, dailyBytes: 1_500_000_000, textDailyBytes: 1_000_000_000, requestMs: 10_000, idleMs: 1_000, reportMs: 60_000,
  retry: Object.freeze({ baseMs: 2_000, capMs: 60_000, factor: 2 }), lockStaleMs: 60_000,
});
export type SenderLimits = { readonly [K in keyof typeof SENDER_LIMITS]: (typeof SENDER_LIMITS)[K] extends number ? number : (typeof SENDER_LIMITS)[K] };

export interface SenderTarget { readonly dir: string; readonly url: string; readonly headers: Record<string, string>; readonly serviceName: string; readonly instance: string; /** Whether text may go out. Off, what is queued goes without it. */ readonly text: boolean }

/** What is already sent, saved after each batch so a restart carries on from it. */
interface Sent { day: string; bytes: number; offsets: Record<string, number>; dropped: Record<string, number> }

/** A request's fate: taken, refused for good (sending it again cannot help), or not now. */
type Outcome = { kind: "taken"; rejected: number } | { kind: "refused"; why: string } | { kind: "unavailable"; why: string };

const LOCK = "sender.lock";
/** The share of the day's limit that lines may use; the rest is for the minute reports, which go on past it. */
const LINES_SHARE = 0.995;

/**
 * Sends the local queue to an OTLP/HTTP logs endpoint, oldest first, in its own process (send-main.ts). A batch counts
 * as sent only when the store took it, so an outage or a restart loses nothing; a batch whose answer was lost is sent
 * again, and its lines carry the same session and `seq`. Once a minute it reports how far behind it is and what it dropped.
 */
export class ActivitySender {
  private sent: Sent;
  private failures = 0;
  private retryAt = 0;
  private reportAt = 0;
  private limitSaid = false;
  private textLimitSaid = false;

  constructor(private readonly target: SenderTarget, private readonly say: (message: string) => void, private readonly limits: SenderLimits = SENDER_LIMITS) {
    this.sent = this.load();
  }

  /** One turn: send what there is, then report if a minute has passed. True when nothing more can be sent now. */
  async turn(): Promise<boolean> {
    let idle = true;
    if (Date.now() >= this.retryAt) idle = !(await this.sendNext());
    if (Date.now() >= this.reportAt) { this.reportAt = Date.now() + this.limits.reportMs; await this.report(); }
    return idle;
  }

  /** Send the next batch. False when there is none, the day's limit is reached, or the store did not take it. */
  private async sendNext(): Promise<boolean> {
    this.today();
    const next = this.nextBatch();
    if (!next) return false;
    const body = next.records.length ? this.bodyOf(next.records) : undefined;
    if (body) {
      if (this.limitReached(Buffer.byteLength(body))) return false;
      const r = await this.post(body);
      if (r.kind === "unavailable") {
        this.failures += 1;
        this.retryAt = Date.now() + backoffDelay(this.failures, this.limits.retry);
        if (this.failures === 1) this.say(`activity: the log store is not taking lines (${r.why}); they wait in the local queue`);
        return false;
      }
      if (this.failures) { this.failures = 0; this.say("activity: the log store is taking lines again"); }
      if (r.kind === "refused") { this.drop("refused", next.records.length); this.say(`activity: the log store refused ${next.records.length} line(s) (${r.why}); they are dropped`); }
      else if (r.kind === "taken" && r.rejected) this.drop("refused", r.rejected);
    }
    if (next.unreadable) this.drop("unreadable", next.unreadable);
    for (const x of next.records) if (x.kind === "lost") this.drop(x.reason, x.lines);
    this.sent.offsets[next.name] = next.end;
    this.save();
    return true;
  }

  /** The request for these lines: without their text when that is off, or when it would pass the day's share for text. */
  private bodyOf(records: readonly ActivityRecord[]): string {
    const request = (why?: Withheld) => logsRequest(this.target.serviceName, why ? records.map((r) => withoutText(r, why)) : records);
    if (!this.target.text) return request("off");
    const body = request();
    if (this.sent.bytes + Buffer.byteLength(body) <= this.limits.textDailyBytes) return body;
    if (!this.textLimitSaid) this.say("activity: the day's limit for text is reached; steps go on without it until tomorrow (UTC)");
    this.textLimitSaid = true;
    return request("daily-limit");
  }

  /** The next whole lines not yet sent. Removes each segment that is sent and that nobody writes to any more. */
  private nextBatch(): { name: string; end: number; records: ActivityRecord[]; unreadable: number } | undefined {
    const all = segments(this.target.dir);
    const names = new Set(all.map((s) => s.name));
    for (const k of Object.keys(this.sent.offsets)) if (!names.has(k)) delete this.sent.offsets[k];
    for (const [i, s] of all.entries()) {
      const path = join(this.target.dir, s.name), start = this.sent.offsets[s.name] ?? 0;
      let buf: Buffer, closed: boolean;
      try {
        closed = all.slice(i + 1).some((l) => l.writer === s.writer) || Date.now() - statSync(path).mtimeMs > 2 * SEGMENT_MAX_AGE_MS;
        buf = read(path, start, this.limits.batchBytes);
      } catch { continue; }
      if (!buf.length) {
        if (closed) try { unlinkSync(path); } catch { /* already gone */ }
        continue;
      }
      const last = buf.lastIndexOf(10);
      // No whole line: still being written, unless the file is finished (a torn end) or the line is longer than any real one.
      if (last < 0) {
        if (closed || buf.length >= this.limits.batchBytes) return { name: s.name, end: start + buf.length, records: [], unreadable: 1 };
        continue;
      }
      const lines = buf.subarray(0, last).toString().split("\n").map(readRecord);
      const records = lines.filter((r): r is ActivityRecord => r !== undefined);
      return { name: s.name, end: start + last + 1, records, unreadable: lines.length - records.length };
    }
    return undefined;
  }

  private async report(): Promise<void> {
    this.today();
    let behindBytes = 0, oldest: number | undefined;
    for (const s of segments(this.target.dir)) {
      try {
        const start = this.sent.offsets[s.name] ?? 0, path = join(this.target.dir, s.name), left = statSync(path).size - start;
        if (left <= 0) continue;
        behindBytes += left;
        oldest ??= Date.parse(readRecord(read(path, start, this.limits.batchBytes).toString().split("\n")[0]!)?.time ?? "") || undefined;
      } catch { /* dropped meanwhile */ }
    }
    const r: SenderReport = {
      kind: "report", instance: this.target.instance, time: new Date().toISOString(), behindBytes, behindSeconds: oldest ? Math.max(0, Math.round((Date.now() - oldest) / 1000)) : 0,
      sentTodayBytes: this.sent.bytes, limitReached: this.limitSaid, textLimitReached: this.textLimitSaid, dropped: this.sent.dropped,
    };
    await this.post(logsRequest(this.target.serviceName, [r]));
    this.save();
  }

  private async post(body: string): Promise<Outcome> {
    try {
      const res = await fetch(this.target.url, {
        method: "POST", headers: { ...this.target.headers, "content-type": "application/json" }, body, redirect: "error",
        signal: AbortSignal.timeout(this.limits.requestMs),
      });
      const text = await res.text();
      if (res.ok) { this.sent.bytes += Buffer.byteLength(body); return { kind: "taken", rejected: rejectedIn(text) }; }
      return { kind: [400, 413, 422].includes(res.status) ? "refused" : "unavailable", why: `HTTP ${res.status}` };
    } catch (err) {
      const e = err as { name?: string; cause?: { code?: unknown } };
      // An answer that never came may still have been taken: it counts towards the day.
      if (e.name === "TimeoutError") this.sent.bytes += Buffer.byteLength(body);
      return { kind: "unavailable", why: e.name === "TimeoutError" ? "no answer in time" : typeof e.cause?.code === "string" ? e.cause.code : "no connection" };
    }
  }

  private limitReached(bytes: number): boolean {
    if (this.sent.bytes + bytes <= this.limits.dailyBytes * LINES_SHARE) return false;
    if (!this.limitSaid) this.say("activity: the day's sending limit is reached; lines wait in the local queue until tomorrow (UTC)");
    this.limitSaid = true;
    return true;
  }

  private today(): void {
    const day = new Date().toISOString().slice(0, 10);
    if (this.sent.day === day) return;
    this.sent.day = day; this.sent.bytes = 0; this.limitSaid = false; this.textLimitSaid = false;
  }

  private drop(reason: string, lines: number): void { this.sent.dropped[reason] = (this.sent.dropped[reason] ?? 0) + lines; }

  private load(): Sent {
    const fresh: Sent = { day: "", bytes: 0, offsets: {}, dropped: {} };
    let text: string;
    try { text = readFileSync(join(this.target.dir, SENT_FILE), "utf8"); } catch { return fresh; }
    try {
      const s = JSON.parse(text) as Partial<Sent>;
      const numbers = (o: unknown) => Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => Number.isSafeInteger(v) && (v as number) >= 0)) as Record<string, number>;
      return { day: String(s.day ?? ""), bytes: Number.isSafeInteger(s.bytes) ? s.bytes! : 0, offsets: numbers(s.offsets), dropped: numbers(s.dropped) };
    } catch {
      this.say("activity: the record of what was sent is unreadable; the whole local queue is sent again");
      return fresh;
    }
  }

  private save(): void {
    const path = join(this.target.dir, SENT_FILE);
    try {
      writeFileSync(`${path}.tmp`, JSON.stringify(this.sent), { mode: 0o600 });
      renameSync(`${path}.tmp`, path);
    } catch (err) {
      this.say(`activity: could not save what was sent (${(err as NodeJS.ErrnoException).code ?? "error"}); a restart sends it again`);
    }
  }
}

function read(path: string, start: number, max: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(max);
    return buf.subarray(0, readSync(fd, buf, 0, max, start));
  } finally { closeSync(fd); }
}

/** How many lines the store said it did not keep, in a success answer. */
function rejectedIn(text: string): number {
  try {
    const n = Number((JSON.parse(text) as { partialSuccess?: { rejectedLogRecords?: unknown } }).partialSuccess?.rejectedLogRecords ?? 0);
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  } catch { return 0; }
}

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };

/** Take the queue's one-sender lock, or say no. The holder refreshes it; one left by a dead or silent process is taken over. */
export function takeLock(dir: string, staleMs: number = SENDER_LIMITS.lockStaleMs): { refresh(): void; release(): void } | undefined {
  const path = join(dir, LOCK);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, String(process.pid), { flag: "wx", mode: 0o600 });
      return {
        refresh: () => { const now = new Date(); try { utimesSync(path, now, now); } catch { /* retaken or removed */ } },
        release: () => { try { if (readFileSync(path, "utf8") === String(process.pid)) unlinkSync(path); } catch { /* gone */ } },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
      try {
        const pid = Number(readFileSync(path, "utf8"));
        if (pid > 0 && alive(pid) && Date.now() - statSync(path).mtimeMs < staleMs) return undefined;
        unlinkSync(path);
      } catch { /* released meanwhile: try again */ }
    }
  }
  return undefined;
}
