import type { Logger } from "./logger.js";

/**
 * A proactive GitHub quota guard. The reactive back-off (upstream-backoff.ts) acts only after a call is refused,
 * by which point every other seat on the account (EM, Tech Lead, SRE) is already starved. This one acts first:
 * when what remains of the hourly GraphQL or core budget falls below a reserve, an idle lane sleeps longer, so the
 * Foreman stops spending into the share other seats need. Work is never slowed: a pass that did work goes straight
 * round again (daemon.ts); only the idle nap stretches.
 *
 * The reading is GitHub's own `rate_limit` endpoint, which does not count against the limit:
 * https://docs.github.com/en/rest/rate-limit/rate-limit. The GraphQL bucket is reported there too.
 *
 * A leaf module: the code host registers how the reading is taken (`setBudgetReader`), as it does the back-off probe.
 */

export interface BucketReading {
  remaining: number;
  limit: number;
  /** Epoch seconds when the bucket refills. */
  reset?: number;
}

export interface BudgetReading {
  graphql?: BucketReading;
  /** The one counter the point meter follows, when `graphql` may move between counters; else `graphql` is metered. */
  metered?: BucketReading;
  core?: BucketReading;
}

/**
 * GitHub answers one token from more than one GraphQL counter, each with its own hour: on 2026-12-30 two alternated from
 * one second to the next (1,074 and 2,014 used, resets six minutes apart), and `rate_limit` reported only the lower. A
 * call is refused when the counter it lands on is spent, so the budget is the most-used counter seen and not yet reset.
 */
export class GraphqlCounters {
  private seen: Required<BucketReading>[] = [];

  /** Record one reading; a counter is told apart by its reset, give or take clock jitter. */
  note(b: BucketReading | undefined): void {
    if (!b || b.reset === undefined || ![b.remaining, b.limit, b.reset].every(Number.isFinite)) return;
    const reset = b.reset;
    const known = this.seen.find((c) => Math.abs(c.reset - reset) <= 5);
    if (known) known.remaining = Math.min(known.remaining, b.remaining);
    else this.seen.push({ remaining: b.remaining, limit: b.limit, reset });
  }

  /** When the last of the counters known to be spent resets, or undefined when none is. */
  spentUntilMs(nowMs: number = Date.now()): number | undefined {
    const resets = this.seen.filter((c) => c.remaining <= 0 && c.reset * 1000 > nowMs).map((c) => c.reset * 1000);
    return resets.length > 0 ? Math.max(...resets) : undefined;
  }

  /** The counter with the least left among those not yet reset, or undefined when none is known. */
  worst(nowMs: number = Date.now()): BucketReading | undefined {
    this.seen = this.seen.filter((c) => c.reset * 1000 > nowMs);
    return this.seen.reduce<BucketReading | undefined>((w, c) => (w === undefined || c.remaining < w.remaining ? c : w), undefined);
  }
}

/** Process-wide: the Foreman token's GraphQL counters, noted by every query that asks for its own `rateLimit` and by `rate_limit`. */
export const graphqlCounters = new GraphqlCounters();

/** A `rateLimit { remaining limit resetAt }` answer as a reading, or undefined when a field is missing. */
export function readingOf(rl: { remaining?: unknown; limit?: unknown; resetAt?: unknown } | null | undefined): BucketReading | undefined {
  const reset = typeof rl?.resetAt === "string" ? Date.parse(rl.resetAt) / 1000 : NaN;
  return typeof rl?.remaining === "number" && typeof rl.limit === "number" && Number.isFinite(reset)
    ? { remaining: rl.remaining, limit: rl.limit, reset } : undefined;
}

export interface BudgetOptions {
  /** Fraction of each bucket kept for other seats; below it, polling slows. */
  reserveFraction: number;
  /** The most an idle interval is stretched. */
  maxFactor: number;
  /** How long a reading is reused. */
  refreshMs: number;
}

export const DEFAULT_BUDGET: BudgetOptions = { reserveFraction: 0.4, maxFactor: 8, refreshMs: 60_000 };

/**
 * How many times longer an idle lane sleeps for this reading: 1 while both buckets hold at least the reserve,
 * then `reserve / fractionLeft`, so it reaches 2 at half the reserve and `maxFactor` near empty. Pure.
 */
export function pollSlowdown(reading: BudgetReading, opts: BudgetOptions = DEFAULT_BUDGET): number {
  let left = 1;
  for (const b of [reading.graphql, reading.core]) {
    if (!b || !(b.limit > 0) || !Number.isFinite(b.remaining)) continue;
    left = Math.min(left, Math.max(0, b.remaining) / b.limit);
  }
  if (left >= opts.reserveFraction) return 1;
  return Math.min(opts.maxFactor, opts.reserveFraction / Math.max(left, 0.001));
}

export type BudgetReader = () => Promise<BudgetReading>;

let reader: BudgetReader | undefined;

/** Register how the quota is read (github/gh.ts, where gh is spawned). Unset: the guard never slows. */
export function setBudgetReader(r: BudgetReader | undefined): void {
  reader = r;
}

let accountReader: (() => Promise<Record<string, unknown>>) | undefined;

/** Register how every account's quota is read for the hourly usage line (github/gh.ts). */
export function setAccountQuotaReader(r: (() => Promise<Record<string, unknown>>) | undefined): void {
  accountReader = r;
}

/** Every account's quota for the hourly usage line; empty when no reader is registered. */
export async function readAccountQuotas(): Promise<Record<string, unknown>> {
  return accountReader ? accountReader() : {};
}

/** What the GraphQL bucket spent over one usage interval. `graphqlPoints` is null when no reading landed in it. */
export interface GraphqlPointUsage {
  graphqlPoints: number | null;
  graphqlRemaining?: number;
  graphqlLimit?: number;
  graphqlResetAt?: string;
  graphqlSamples: number;
  graphqlWindowRolls: number;
}

/**
 * GraphQL points the token's bucket actually spent, from successive `rate_limit` readings.
 * 2026-11-29: the hourly line counted spawned gh commands (graphql=1870) and the state query's own cost
 * (statePoints=365), so a lockout an hour could not be split between the daemon's callers and everything else on
 * the account. Within one window a reading's drop in `remaining` is what was spent; once the window rolls, the new
 * window's used (`limit - remaining`) is, and what the old window spent after its last reading is not seen
 * (`graphqlWindowRolls` says how often). The bucket is the account's, so it includes sessions on the same token.
 */
export class GraphqlPointMeter {
  private prev: BucketReading | undefined;
  private points = 0;
  private samples = 0;
  private rolls = 0;

  observe(b: BucketReading | undefined): void {
    if (!b || !Number.isFinite(b.remaining) || !Number.isFinite(b.limit)) return;
    const prev = this.prev;
    this.prev = b;
    this.samples++;
    if (!prev) return;
    // A window's reset is fixed; a later one (by more than clock jitter) is a new window.
    const rolled = b.reset !== undefined && prev.reset !== undefined ? b.reset - prev.reset > 60 : b.remaining > prev.remaining;
    if (rolled) {
      this.rolls++;
      this.points += Math.max(0, b.limit - b.remaining);
    } else {
      this.points += Math.max(0, prev.remaining - b.remaining);
    }
  }

  /** The interval's usage, then start the next interval from the last reading. */
  take(): GraphqlPointUsage {
    const last = this.prev;
    const out: GraphqlPointUsage = {
      graphqlPoints: this.samples > 0 && last ? this.points : null,
      ...(last ? { graphqlRemaining: last.remaining, graphqlLimit: last.limit } : {}),
      ...(last?.reset !== undefined ? { graphqlResetAt: new Date(last.reset * 1000).toISOString() } : {}),
      graphqlSamples: this.samples,
      graphqlWindowRolls: this.rolls,
    };
    this.points = 0;
    this.samples = 0;
    this.rolls = 0;
    return out;
  }
}

/** The daemon's one guard: every lane loop asks it, so the quota is read at most once per `refreshMs`. */
export class BudgetGuard {
  private reading: BudgetReading = {};
  private at = -Infinity;
  private inflight: Promise<void> | null = null;
  private last = 1;
  private readonly meter = new GraphqlPointMeter();

  constructor(
    private readonly logger: Logger,
    private readonly opts: BudgetOptions = DEFAULT_BUDGET,
    private readonly now: () => number = Date.now,
  ) {}

  /** The current slowdown factor, reading the quota first when the last reading is stale. Never throws. */
  async factor(): Promise<number> {
    if (!reader) return 1;
    if (this.now() - this.at >= this.opts.refreshMs) await this.read(reader);
    const f = pollSlowdown(this.reading, this.opts);
    if ((f > 1) !== (this.last > 1)) {
      const pct = (b?: BucketReading) => (b && b.limit > 0 ? `${Math.round((100 * b.remaining) / b.limit)}%` : "?");
      if (f > 1) {
        this.logger.warn(`GitHub budget below the ${Math.round(this.opts.reserveFraction * 100)}% reserve (graphql ${pct(this.reading.graphql)}, core ${pct(this.reading.core)} left); idle polls slowed ${f.toFixed(1)}x`);
      } else {
        this.logger.info("GitHub budget back above its reserve; idle polling at its normal interval");
      }
    }
    this.last = f;
    return f;
  }

  /** One reading shared by concurrent callers; every successful one is metered. */
  private read(r: BudgetReader): Promise<void> {
    this.inflight ??= r().then(
      (reading) => { this.reading = reading; this.at = this.now(); this.meter.observe(reading.metered ?? reading.graphql); },
      () => { this.at = this.now(); }, // an unreadable quota keeps the last reading, and is retried next window
    ).finally(() => { this.inflight = null; });
    return this.inflight;
  }

  /**
   * The GraphQL points spent since the last call, for the hourly usage line: a fresh reading first, so the
   * interval ends now. Never throws; with no reader registered nothing is measured.
   */
  async takeGraphqlUsage(): Promise<GraphqlPointUsage> {
    if (reader) await this.read(reader).catch(() => undefined);
    return this.meter.take();
  }

  /**
   * Read the quota every `everyMs` whether or not a lane is idle, so a busy fleet's window roll loses at most that
   * much of the old window's spend. `rate_limit` does not count against the limit. Returns the stop function.
   */
  startSampling(everyMs: number = this.opts.refreshMs): () => void {
    const t = setInterval(() => { void this.factor().catch(() => 1); }, Math.max(1_000, everyMs));
    t.unref?.();
    return () => clearInterval(t);
  }
}
