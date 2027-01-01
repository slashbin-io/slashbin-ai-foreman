import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { backoffDelay, type BackoffWindow } from "../backoff.js";
import type { Logger } from "../logger.js";
import type { SenderLimits } from "./sender.js";

/** All the sender may see of the Foreman's environment: where the lines go, and what Node needs to reach it. */
const SENDER_ENV = [
  "PATH", "NODE_EXTRA_CA_CERTS", "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_LOGS_ENDPOINT",
  "OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_LOGS_HEADERS",
];
/** The wait before a sender that died is started again. */
const RESPAWN: BackoffWindow = Object.freeze({ baseMs: 5_000, capMs: 300_000, factor: 2 });

export interface SenderOptions { readonly dir: string; readonly serviceName: string; readonly instance: string; readonly text?: boolean; readonly limits?: Partial<SenderLimits> }

/** Keeps one sender process running, off the Foreman's own event loop, until stopped. */
export class SenderProcess {
  private child: ChildProcess | null = null;
  private timer: NodeJS.Timeout | null = null;
  private deaths = 0;
  private stopped = false;

  constructor(private readonly opts: SenderOptions, private readonly logger: Logger, private readonly respawn: BackoffWindow = RESPAWN) {}

  get pid(): number | undefined { return this.child?.pid; }

  start(): void {
    const env = Object.fromEntries(SENDER_ENV.flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])));
    const child = spawn(process.execPath, [fileURLToPath(new URL("./send-main.js", import.meta.url)), JSON.stringify(this.opts)], { env, stdio: ["pipe", "pipe", "ignore"] });
    this.child = child;
    child.stdin.on("error", () => undefined);
    createInterface({ input: child.stdout }).on("line", (l) => this.logger.warn(l));
    const began = Date.now();
    let over = false;
    const gone = (why: string) => {
      if (over) return;
      over = true;
      if (this.child === child) this.child = null;
      if (this.stopped) return;
      if (Date.now() - began > this.respawn.capMs) this.deaths = 0;
      const wait = backoffDelay(++this.deaths, this.respawn);
      this.logger.warn(`activity: the sender stopped (${why}); lines wait in the local queue and it starts again in ${Math.round(wait / 1000)} s`);
      this.timer = setTimeout(() => this.start(), wait);
      this.timer.unref();
    };
    child.on("error", (e: NodeJS.ErrnoException) => gone(e.code ?? "could not start"));
    child.on("exit", (code, signal) => gone(signal ?? `exit ${code}`));
    // The Foreman never waits for it: closing these on exit is what tells it to finish.
    child.unref();
    for (const s of [child.stdin, child.stdout] as unknown as { unref?(): void }[]) s.unref?.();
  }

  /**
   * Close its stdin: it sends what it can for a few seconds and exits on its own. One that may send text is ended at
   * once instead, since stopping may be how text is turned off: what it had not sent waits for the next, which follows
   * the setting of then.
   */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.opts.text) this.child?.kill("SIGKILL");
    else this.child?.stdin?.end();
  }
}
