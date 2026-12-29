import type { GhResource } from "./gh-usage.js";
import type { Logger } from "./logger.js";
import { emitProcessEvent } from "./work-source.js";
import { backoffDelay, backoffSettings } from "./backoff.js";

/**
 * Daemon-wide back-off for upstreams that refuse work: the GitHub API rate limit
 * (primary or secondary) and the agent runner's usage limit. The runner is
 * whatever CLI the config names (`runner.name`, src/refusal.ts; Claude by
 * default): this module keys its state by that name and knows nothing about it.
 *
 * A limit is a property of the ACCOUNT, not of one call. Once one `gh` call is
 * refused, every call on that token is refused until the reset; once one Claude
 * launch is refused, so is every other. The code used to model both as a
 * per-call failure, so every repo loop kept polling into the wall.
 *
 * 2026-10-01: 4,526 `RATE LIMIT EXHAUSTED` lines and 393 Claude session-limit
 * refusals in under four hours, every refusal charged to a per-repo retry
 * counter. docs-site PR #411 exhausted its revision retries on refusals
 * alone and deadlocked that repo until a manual restart.
 *
 * This module is the ONLY owner of that state — one entry per upstream, shared
 * by every repo loop. Nothing else stores a limit, a window or a probe result.
 *
 *  - github: `runGhAsync` refuses to spawn while blocked; at each window end the
 *    module itself probes the bucket that tripped, with the token that tripped
 *    it, and either clears or extends. A GraphQL trip is probed on the GraphQL
 *    endpoint itself: `/rate_limit` reports a different bucket (2026-10-02:
 *    2 used there vs 3,614 on the endpoint, same token, same second).
 *  - a runner: there is no free probe, so the next real launch IS the probe. At
 *    window end the state goes half-open and `tryAcquire` admits exactly one
 *    caller; its result clears or extends.
 *
 * In memory, on purpose: a restart during a runner limit costs exactly the one
 * launch the half-open probe would spend anyway, and a refusal is never charged
 * to a retry counter, so nothing is lost. Persisting it would put the limit
 * tracker behind GitHub, itself an upstream that can be the one limited.
 *
 * 2026-12-09: a launch was refused with a spend limit stating a 9 pm reset; the limit was lifted within the hour,
 * but the back-off waited on the stated reset with no earlier probe and every build and revise lane sat idle
 * for hours until a manual restart. A stated reset is only the runner's claim, and a refused launch spends no
 * tokens and is never charged to a retry counter, so a runner back-off waits on a stated reset at most
 * `backoff.upstream.statedResetCapMs` (30 min) from when it was entered or extended, then goes half-open and
 * lets one launch probe. The probe still clears or extends as above; an extend honors the same cap.
 *
 * One Discord message per transition per upstream (enter, extend, clear) —
 * never per repo or per refused call. Work observers (EM#417) get the two real
 * transitions only: pause on enter, resume on clear. An extend is the same
 * episode continuing, and half-open is not yet clear.
 */

/** `"github"`, or a runner's configured name. */
export type Upstream = string;

/** The EM's own runner as an upstream. */
export const EM_UPSTREAM: Upstream = "EM";

/** Thrown by `runGhAsync` while GitHub is backing off — no `gh` process was spawned. */
export class UpstreamBackoffError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpstreamBackoffError";
  }
}

type Level = "info" | "warn" | "error";

interface UpstreamState {
  state: "clear" | "blocked" | "half-open";
  /** Consecutive windows in the current (or most recent) episode. */
  consecutive: number;
  /** When the current window ends (ms epoch). */
  until: number;
  lastClearedAt: number;
  lastWindowMs: number;
  /** A stated reset (a runner's "resets 12:10pm (...)") not yet reached. */
  resetAtMs?: number;
  /** runners only: when this block was entered or last extended; the stated-reset cap counts from here. */
  blockedAt: number;
  /** runners only: the single half-open launch has been handed out. */
  probeOut: boolean;
  /** github only: the token and bucket of the call that tripped this episode. */
  trippedToken?: string;
  trippedResource?: GhResource;
  timer: ReturnType<typeof setTimeout> | null;
  waiters: (() => void)[];
}

const nameOf = (u: Upstream): string => (u === "github" ? "GitHub" : u);

/** Process-wide: the daemon's notifier for back-off windows. */
let notifyFn: ((text: string, level: Level) => void) | undefined;

/** Fallback until the daemon supplies its own; observer errors land here at info. */
const consoleLogger: Logger = {
  debug: () => {},
  info: (msg) => console.info(`[upstream] ${msg}`),
  warn: (msg) => console.warn(`[upstream] ${msg}`),
  error: (msg) => console.error(`[upstream] ${msg}`),
  child: () => consoleLogger,
};
/** Process-wide: where back-off observer errors are logged. */
let observerLogger: Logger = consoleLogger;

/** Process-wide: GitHub and each runner are limited per process (one token, one login), not per runtime. */
const states = new Map<Upstream, UpstreamState>();

function stateOf(u: Upstream): UpstreamState {
  let s = states.get(u);
  if (!s) states.set(u, (s = freshState()));
  return s;
}

function freshState(): UpstreamState {
  return {
    state: "clear", consecutive: 0, until: 0, lastClearedAt: 0, lastWindowMs: 0,
    probeOut: false, blockedAt: 0, timer: null, waiters: [],
  };
}

/**
 * Apply daemon-level settings. Called once at startup; log-only stands if it is
 * never called. The windows are `backoff.upstream` (src/backoff.ts), read live
 * so a config reload applies to the next window.
 */
export function configureUpstreamBackoff(opts: {
  notify?: (text: string, level: Level) => void;
  /** Passed to work observers on pause / resume. */
  logger?: Logger;
}): void {
  notifyFn = opts.notify;
  observerLogger = opts.logger ?? consoleLogger;
}

function notify(text: string, level: Level): void {
  // With no notifier the transition still reaches the log — a back-off must
  // never be silent just because the Discord bridge is off.
  if (notifyFn) {
    try {
      notifyFn(text, level);
    } catch {
      // a broken notifier must not wedge the state machine
    }
  } else {
    console.warn(`[upstream] ${text}`);
  }
}

/** `min(base * factor^(n-1), cap)` — the one back-off formula (src/backoff.ts). */
function windowFor(consecutive: number): number {
  return backoffDelay(consecutive, backoffSettings().upstream);
}

/** The longest a runner back-off waits on a stated reset before one launch probes (`backoff.upstream.statedResetCapMs`). */
const statedResetCap = (): number => backoffSettings().upstream.statedResetCapMs;

function formatDuration(ms: number): string {
  const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  if (ms < 60_000) return plural(Math.max(1, Math.round(ms / 1000)), "second");
  if (ms < 3_600_000) return plural(Math.round(ms / 60_000), "minute");
  return plural(Math.round((ms / 3_600_000) * 10) / 10, "hour");
}

/** Local wall-clock HH:MM of an epoch-ms instant. */
function formatClock(ms: number): string {
  return new Date(ms).toTimeString().slice(0, 5);
}

function schedule(u: Upstream, windowMs: number): void {
  const s = stateOf(u);
  if (s.timer) clearTimeout(s.timer);
  s.until = Date.now() + windowMs;
  s.lastWindowMs = windowMs;
  s.timer = setTimeout(() => {
    s.timer = null;
    onWindowEnd(u);
  }, windowMs);
  // The back-off must not hold a finished process (`--once`, tests) open; the
  // daemon's own loops keep it alive while it runs.
  s.timer.unref?.();
}

/**
 * GitHub's search bucket refills every minute (docs.github.com/en/rest/search/search#rate-limit), so a search trip
 * waits one minute and a bit, then probes resources.search; the hour-scale upstream window is for core and GraphQL.
 * 2026-11-18: search trips took the hour window and stopped every lane each hour after a restart.
 */
/** A search-bucket trip waits on the `search` group, never `upstream`'s. */
const searchWindow = (consecutive: number): number => backoffDelay(consecutive, backoffSettings().search);
const searchTrip = (u: Upstream): boolean => u === "github" && stateOf(u).trippedResource === "search";

function enter(u: Upstream, reason: string, resetAtMs?: number): void {
  const s = stateOf(u);
  const now = Date.now();
  // A re-entry soon after a clear (a secondary limit the probe cannot see)
  // continues the doubling; a later one starts again at the base.
  s.consecutive = s.lastClearedAt > 0 && now - s.lastClearedAt < s.lastWindowMs ? s.consecutive + 1 : 1;
  s.state = "blocked";
  s.probeOut = false;
  s.blockedAt = now;
  s.resetAtMs = resetAtMs !== undefined && resetAtMs > now ? resetAtMs : undefined;
  let windowMs = searchTrip(u) ? searchWindow(s.consecutive) : windowFor(s.consecutive);
  // A runner's stated reset is a claim: even the first wait is capped (2026-12-09).
  if (u !== "github" && s.resetAtMs !== undefined) windowMs = Math.min(windowMs, statedResetCap());
  schedule(u, windowMs);
  notify(`Foreman backing off ${nameOf(u)} for ${formatDuration(windowMs)} — ${reason}`, "warn");
  // Not awaited: the state machine is synchronous and must not wait on an
  // observer. The fan-out awaits each observer under its own timeout and never
  // rejects.
  void emitProcessEvent({ kind: "backoff", upstream: u, paused: true, reason }, observerLogger);
}

function extend(u: Upstream, resetAtMs?: number): void {
  const s = stateOf(u);
  const now = Date.now();
  s.consecutive++;
  s.state = "blocked";
  s.probeOut = false;
  s.blockedAt = now;
  const stated = resetAtMs !== undefined && resetAtMs > now ? resetAtMs : undefined;
  s.resetAtMs = u !== "github" ? stated : undefined;
  const base = searchTrip(u) ? searchWindow(s.consecutive) : windowFor(s.consecutive);
  let windowMs = Math.max(base, stated !== undefined ? stated - now : 0);
  // A runner's stated reset is a claim, not a probe: the re-block waits at most the cap on it.
  if (u !== "github" && stated !== undefined) windowMs = Math.min(windowMs, statedResetCap());
  schedule(u, windowMs);
  notify(
    `Foreman still limited by ${nameOf(u)} — backing off ${formatDuration(windowMs)} (until ${formatClock(now + windowMs)})`,
    "warn",
  );
}

function clear(u: Upstream): void {
  const s = stateOf(u);
  if (s.timer) clearTimeout(s.timer);
  s.timer = null;
  s.state = "clear";
  s.probeOut = false;
  s.resetAtMs = undefined;
  s.trippedToken = undefined;
  s.trippedResource = undefined;
  s.lastClearedAt = Date.now();
  notify(`Foreman ${nameOf(u)} back-off cleared — resuming`, "info");
  void emitProcessEvent({ kind: "backoff", upstream: u, paused: false }, observerLogger);
  releaseWaiters(u);
}

function releaseWaiters(u: Upstream): void {
  const waiters = stateOf(u).waiters.splice(0);
  for (const w of waiters) w();
}

function onWindowEnd(u: Upstream): void {
  if (u === "github") {
    // Awaited off the timer: the probe spawns gh, and a GitHub that does not
    // answer must not stall the event loop while it waits. The state stays
    // "blocked" until the probe settles, so no call slips through meanwhile.
    const s = stateOf("github");
    const settle = (probe: UpstreamProbeResult) => {
      // A reset (tests) or a new window scheduled while the probe ran wins.
      if (stateOf("github") !== s || s.state !== "blocked" || s.timer) return;
      if (probe.clear) clear("github");
      else extend("github", probe.resetAtMs);
    };
    void probeGitHub().then(settle, () => settle({ clear: false }));
    return;
  }
  const s = stateOf(u);
  const now = Date.now();
  // The runner said when it resets, but only that: probe at the reset or at the cap on waiting for it, whichever
  // is first (2026-12-09). A refused probe spends no tokens.
  const probeAt = s.resetAtMs !== undefined && s.resetAtMs > now ? Math.min(s.resetAtMs, s.blockedAt + statedResetCap()) : 0;
  // A timer can fire a millisecond before its time by Date.now(): a window that already ran to `probeAt` is over,
  // and must not be rescheduled (and announced again) for the remainder.
  if (probeAt > now && probeAt > s.until) {
    schedule(u, probeAt - now);
    notify(`Foreman still limited by ${nameOf(u)} — backing off until ${formatClock(probeAt)}`, "warn");
    return;
  }
  s.state = "half-open";
  s.probeOut = false;
  releaseWaiters(u);
}

/** What a GitHub probe answers: clear, or still limited (until `resetAtMs` when known). */
export interface UpstreamProbeResult {
  clear: boolean;
  resetAtMs?: number;
}

/** The code host's own probe of the bucket that tripped, with the token that tripped it. */
export type GitHubProbe = (trip: { token?: string; resource?: GhResource }) => Promise<UpstreamProbeResult> | UpstreamProbeResult;

/** Process-wide: the code host's probe of the bucket that tripped. */
let githubProbe: GitHubProbe | undefined;

/**
 * Register how the end of a GitHub window is probed. The GitHub module registers
 * it where it loads (github/gh.ts), so the core spawns no `gh` itself. With none
 * registered, the probe counts as failed: the window extends, it never clears blind.
 */
export function setUpstreamProbe(u: "github", probe: GitHubProbe | undefined): void {
  if (u === "github") githubProbe = probe;
}

async function probeGitHub(): Promise<UpstreamProbeResult> {
  const s = stateOf("github");
  if (!githubProbe) return { clear: false };
  return githubProbe({ token: s.trippedToken, resource: s.trippedResource });
}

/**
 * Record that an upstream refused work. Enters the back-off when clear; while
 * already backing off it is a no-op (no second message).
 */
export function signalUpstreamLimit(
  u: Upstream,
  reason: string,
  opts?: number | { resetAtMs?: number; token?: string; resource?: GhResource },
): void {
  const s = stateOf(u);
  if (s.state !== "clear") return;
  const o = typeof opts === "number" ? { resetAtMs: opts } : (opts ?? {});
  s.trippedToken = o.token;
  s.trippedResource = o.resource;
  enter(u, reason, o.resetAtMs);
}

/** True while blocked, and for a runner also while the half-open probe is out. */
export function isUpstreamBlocked(u: Upstream): boolean {
  const s = stateOf(u);
  if (s.state === "blocked") return true;
  return s.state === "half-open" && s.probeOut;
}

/** Resolves immediately when clear; otherwise when the back-off ends. */
export function whenUpstreamClear(u: Upstream): Promise<void> {
  if (!isUpstreamBlocked(u)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    stateOf(u).waiters.push(resolve);
  });
}

/**
 * Permission to launch a session on runner `u`. False while blocked or while the
 * half-open probe is out; true exactly once when half-open (that launch is the
 * probe, and its `reportRunResult` decides clear vs extend).
 */
export function tryAcquire(u: Upstream): boolean {
  const s = stateOf(u);
  if (s.state === "clear") return true;
  if (s.state === "half-open" && !s.probeOut) {
    s.probeOut = true;
    return true;
  }
  return false;
}

/**
 * Report a finished launch on runner `u`. `limited` = the runner refused it
 * (src/refusal.ts). Concurrent sessions refused in the same window produce one
 * message and one window; only the half-open probe's result can clear or extend.
 */
export function reportRunResult(u: Upstream, limited: boolean, reason?: string, resetAtMs?: number): void {
  const s = stateOf(u);
  if (s.state === "clear") {
    if (limited) enter(u, reason ?? `${nameOf(u)} usage limit`, resetAtMs);
    return;
  }
  if (s.state === "blocked") {
    if (limited && resetAtMs !== undefined && resetAtMs > Date.now() && resetAtMs > (s.resetAtMs ?? 0)) {
      s.resetAtMs = resetAtMs;
    }
    return;
  }
  // half-open
  if (limited) extend(u, resetAtMs);
  else clear(u);
}

/** Epoch ms of each recent policy block, per runner, across cards: the burst counter. */
const policyBlocks = new Map<Upstream, number[]>();

/** Test hook: forget every counted policy block. */
export function resetPolicyBlocks(): void { policyBlocks.clear(); }

/**
 * Report a finished launch on runner `u` with what `detectRefusal` found (or nothing). An account limit is
 * `reportRunResult(limited)`. A policy block is NOT a runner limit: it never pauses the runner by itself (the caller
 * holds the one card), but `backoff.policyBlock.threshold` of them within `windowMs` escalate to the shared back-off,
 * because a burst of blocks is the pattern that got a customer's model rate-limited. Returns true when that burst tripped.
 */
export function reportRefusal(u: Upstream, refusal: { kind?: "policy_block"; reason: string; resetAtMs?: number } | undefined, now = Date.now()): boolean {
  if (refusal?.kind !== "policy_block") {
    reportRunResult(u, !!refusal, refusal?.reason, refusal?.resetAtMs);
    return false;
  }
  const { windowMs, threshold } = backoffSettings().policyBlock;
  const recent = [...(policyBlocks.get(u) ?? []).filter((t) => now - t < windowMs), now];
  const tripped = recent.length >= threshold;
  policyBlocks.set(u, tripped ? [] : recent);
  if (tripped) reportRunResult(u, true, `${nameOf(u)} policy blocks: ${recent.length} within ${Math.round(windowMs / 60_000)} min`);
  else reportRunResult(u, false);
  return tripped;
}

/**
 * A hard hold on `u` until `atMs` (epoch ms): no admission whatever the half-open probe says. For a limit that is
 * keyed to an account rather than a runner window (the EM's GitHub account: its reset is known, a probe before it fails).
 */
const holds = new Map<Upstream, number>();

/** Hold `u` until `atMs`; a later deadline replaces an earlier one, an earlier one never shortens it. */
export function holdUpstreamUntil(u: Upstream, atMs: number): void {
  holds.set(u, Math.max(atMs, holds.get(u) ?? 0));
}

/** The hold deadline on `u` (epoch ms) while it is in force, otherwise null. */
export function upstreamHeldUntil(u: Upstream): number | null {
  const at = holds.get(u) ?? 0;
  return at > Date.now() ? at : null;
}

/** Drop the hold on `u` (tests). */
export function clearUpstreamHold(u: Upstream): void { holds.delete(u); }
