/**
 * The sender process (docs/activity.md). The Foreman starts it and holds its stdin; when that closes the Foreman is
 * gone or has turned activity off, so it sends what it can for a moment and exits; with text on it exits at once (process.ts says why). What it says goes to stdout, one
 * line each, and the Foreman logs it. Its address and headers come from the environment, never the command line.
 */
import { mkdirSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { logsEndpoint, logsHeaders } from "./otlp.js";
import { ActivitySender, SENDER_LIMITS, takeLock, type SenderLimits } from "./sender.js";

const FLUSH_MS = 5_000;
const { dir, serviceName, instance, text, limits: overrides } = JSON.parse(process.argv[2] ?? "{}") as { dir: string; serviceName: string; instance: string; text?: boolean; limits?: Partial<SenderLimits> };
const limits: SenderLimits = { ...SENDER_LIMITS, ...overrides };
const url = logsEndpoint();
if (!url) process.exit(0);

const stopping = new AbortController();
process.stdout.on("error", () => undefined);
process.stdin.on("error", () => undefined).on("close", () => {
  const end = () => { lock?.release(); process.exit(0); };
  if (text) end();
  setTimeout(end, FLUSH_MS).unref();
  stopping.abort();
}).resume();
const pause = () => sleep(limits.idleMs, undefined, { signal: stopping.signal }).catch(() => undefined);

mkdirSync(dir, { recursive: true, mode: 0o700 });
let lock = takeLock(dir);
while (!lock && !stopping.signal.aborted) { await pause(); lock = takeLock(dir); }
if (lock) {
  const held = lock;
  setInterval(() => held.refresh(), Math.min(10_000, limits.lockStaleMs / 3)).unref();
  const sender = new ActivitySender({ dir, url, headers: logsHeaders(), serviceName, instance, text: text === true }, (m) => process.stdout.write(`${m}\n`), limits);
  for (;;) {
    const idle = await sender.turn();
    if (idle && stopping.signal.aborted) break;
    if (idle) await pause();
  }
  lock.release();
}
process.exit(0);
