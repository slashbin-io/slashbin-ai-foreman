// The gh CLI runner: retries transient failures, signals upstream limits, and
// runs as the Tech Lead identity when a review needs it.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ghResource, recordGhCall, type GhResource } from "../gh-usage.js";
import { isUpstreamBlocked, setUpstreamProbe, signalUpstreamLimit, UpstreamBackoffError, type UpstreamProbeResult } from "../upstream-backoff.js";
import { formatGhError, invalidateSnapshotIfMutating } from "./cache.js";
import { backoffDelay, backoffSettings } from "../backoff.js";
import { graphqlCounters, readingOf, setBudgetReader, setAccountQuotaReader, type BudgetReading } from "../gh-budget.js";



/**
 * A gh failure is *transient* (safe to retry) only when it's network/connectivity
 * or a server-side 5xx/timeout — NOT auth, 404, or 422 validation, which won't
 * improve on retry (those fall through to an immediate throw). Allowlist by design.
 * A host↔GitHub blip ("error connecting to api.github.com") was stalling the whole
 * fleet ("No work across all repos"); retrying absorbs it instead of erroring the cycle.
 */
export function isTransientGhError(err: unknown): boolean {
  const { message, stderr } = formatGhError(err);
  const blob = `${message}\n${stderr}`.toLowerCase();
  return (
    blob.includes("error connecting to api.github.com") ||
    blob.includes("timed out") || blob.includes("timeout") ||
    blob.includes("etimedout") || blob.includes("econnreset") ||
    blob.includes("enotfound") || blob.includes("eai_again") ||
    blob.includes("dial tcp") ||
    blob.includes("bad gateway") || blob.includes("service unavailable") ||
    blob.includes("http 500") || blob.includes("internal server error") ||
    blob.includes("http 502") || blob.includes("http 503") || blob.includes("http 504")
  );
}

/**
 * A rate-limit rejection is NOT transient — retrying it inside the same cycle
 * only spends more of an already-exhausted budget. It gets its own classifier
 * for one reason: so it is *nameable* in the log.
 *
 * 2026-07-30: the daemon emitted 22,466 of these in 24 hours (~1,100/hour,
 * unbroken for 21+ hours) and every one surfaced as a generic
 * "Failed to check for approved issues" — the same line a real outage prints.
 * A quota problem that is indistinguishable from a dead Foreman is a
 * diagnosability defect on top of the quota defect, so we label it explicitly.
 */
export function isRateLimitGhError(err: unknown): boolean {
  const { message, stderr } = formatGhError(err);
  const blob = `${message}\n${stderr}`.toLowerCase();
  return (
    blob.includes("api rate limit already exceeded") ||
    blob.includes("api rate limit exceeded") ||
    blob.includes("secondary rate limit") ||
    blob.includes("was submitted too quickly") ||
    blob.includes("http 429")
  );
}

/**
 * An expected refusal from `runGhAsync` while the GitHub back-off is active — no gh
 * was spawned. Lookups log it at debug: a deliberate pause is not an outage
 * (2026-10-02: 330 ERROR lines in one morning, every one of them this).
 */
export function isBackoffRefusal(err: unknown): err is UpstreamBackoffError {
  return err instanceof UpstreamBackoffError;
}

/**
 * The HTTP status GitHub answered a failed `gh api --include` call with, from the status line gh prints
 * ahead of the body; null when there was no response (a network error) or the call did not use --include.
 */
export function ghHttpStatus(err: unknown): number | null {
  const out = (err as { stdout?: Buffer | string } | null)?.stdout;
  const first = (typeof out === "string" ? out : out?.toString() ?? "").split("\n", 1)[0] ?? "";
  const m = /^HTTP\/\S+ (\d{3})\b/.exec(first);
  return m ? Number(m[1]) : null;
}

/** The most output one gh call may return before it fails: 64 MiB. */
export const GH_MAX_BUFFER = 64 * 1024 * 1024;

const execFileAsync = promisify(execFile);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * `gh` with retry+backoff on transient (network/5xx/timeout) failures, never blocking the
 * event loop: `execFile` and a timer between attempts, so a slow GitHub cannot starve
 * the observer queue. Refuses while GitHub is backing off; a rate limit is signalled
 * and not retried.
 */
export async function runGhAsync(args: string[], cwd: string, token: string): Promise<string> {
  if (isUpstreamBlocked("github")) throw new UpstreamBackoffError("GitHub back-off active");
  let lastErr: unknown;
  const retry = backoffSettings().gh;
  for (let attempt = 1; attempt <= retry.maxAttempts; attempt++) {
    try {
      recordGhCall(args);
      const { stdout } = await execFileAsync("gh", args, {
        cwd, encoding: "utf-8", timeout: 30_000, maxBuffer: GH_MAX_BUFFER, env: { ...process.env, GH_TOKEN: token },
      });
      return stdout.trim();
    } catch (err) {
      lastErr = err;
      if (isRateLimitGhError(err)) {
        console.warn(`[gh] RATE LIMIT EXHAUSTED — GitHub API quota is spent, skipping: gh ${args.slice(0, 3).join(" ")}`);
        const { message, stderr } = formatGhError(err);
        signalUpstreamLimit("github", stderr.split("\n")[0] || message.split("\n")[0], { token, resource: ghResource(args) });
        throw err;
      }
      if (attempt < retry.maxAttempts && isTransientGhError(err)) {
        const wait = backoffDelay(attempt, retry);
        const { message, stderr } = formatGhError(err);
        console.warn(`[gh] transient failure (attempt ${attempt}/${retry.maxAttempts}), retrying in ${wait}ms: ${stderr.split("\n")[0] || message}`);
        await sleep(wait);
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

/** Run gh CLI using the Foreman token (slashbin-foreman account), off the event loop. */
export async function ghAsync(args: string[], cwd: string): Promise<string> {
  const foremanToken = process.env.FOREMAN_GITHUB_TOKEN;
  if (!foremanToken) throw new Error("FOREMAN_GITHUB_TOKEN not set — cannot operate as Foreman");
  // A call the back-off refuses writes nothing, so it must not throw away what the caches hold.
  if (isUpstreamBlocked("github")) throw new UpstreamBackoffError("GitHub back-off active");
  invalidateSnapshotIfMutating(args);
  return runGhAsync(args, cwd, foremanToken);
}

/**
 * Run gh CLI as the Tech Lead (slasbhin-techlead), for exactly two writes on a
 * sync PR the Foreman authored: the approval branch protection needs (the
 * Foreman cannot approve its own PR), and the merge, which must come from an
 * account Railway links to a workspace member or the dev deploy waits for a
 * manual approval. Every approval is the Tech Lead's; the EM coordinates
 * and does not review (owner, 2026-10-10). A sync PR's head is `main`, so the
 * approval vouches for no new code.
 */
export async function ghAsTechLeadAsync(args: string[], cwd: string): Promise<string> {
  const token = process.env.TECHLEAD_GITHUB_KEY;
  if (!token) throw new Error("TECHLEAD_GITHUB_KEY not set — cannot approve or merge a sync PR");
  // A call the back-off refuses writes nothing, so it must not throw away what the caches hold.
  if (isUpstreamBlocked("github")) throw new UpstreamBackoffError("GitHub back-off active");
  invalidateSnapshotIfMutating(args);
  return runGhAsync(args, cwd, token);
}

interface RateResource {
  remaining?: number;
  reset?: number;
}

const PROBE_GRAPHQL = ["api", "graphql", "-f", "query={rateLimit{remaining limit resetAt}}"];

/**
 * How many times a GraphQL trip is probed. One token is answered from more than one counter (`GraphqlCounters`), so a
 * single probe often reads one with points left while the spent one still refuses: on 2026-12-30 the back-off cleared
 * and tripped again within seconds. With two counters, six probes miss the spent one about once in 60; one already seen
 * spent is remembered until it resets (`GraphqlCounters.spentUntilMs`), whatever the probes land on.
 */
const GRAPHQL_PROBES = 6;

/**
 * Probe the bucket that tripped, with the token that tripped it — deliberately
 * NOT via `runGhAsync` (which refuses while blocked) and not counted as usage.
 *  - graphql: `gh api graphql` rateLimit, `GRAPHQL_PROBES` times. Clears only when
 *    every answer has points left and no counter seen earlier is still spent;
 *    otherwise the latest reset of a spent counter bounds the next window. A
 *    refused probe lands in catch.
 *  - search: `gh api rate_limit` resources.search (its own 30-a-minute bucket).
 *  - core (or unknown): `gh api rate_limit` resources.core, as before.
 * No stored token (ambient gh auth): probe with the ambient auth.
 * A probe that itself fails never clears; it extends on the computed window.
 */
export async function probeGitHub(trip: { token?: string; resource?: GhResource }): Promise<UpstreamProbeResult> {
  const env = trip.token ? { ...process.env, GH_TOKEN: trip.token } : { ...process.env };
  // execFile, like every gh call here: a probe against a GitHub that is not answering
  // (2026-11-06, TLS handshake timeouts) must not freeze every lane and observer.
  const opts = { encoding: "utf-8" as const, timeout: 30_000, env };
  const run = async (args: string[]) => (await execFileAsync("gh", args, opts)).stdout;
  try {
    if (trip.resource === "graphql") {
      const answers = await Promise.allSettled(Array.from({ length: GRAPHQL_PROBES }, () => run(PROBE_GRAPHQL)));
      const limits = answers.map((a) => (a.status === "fulfilled" ? JSON.parse(a.value)?.data?.rateLimit : undefined));
      const own = trip.token === process.env.FOREMAN_GITHUB_TOKEN;
      if (own) for (const rl of limits) graphqlCounters.note(readingOf(rl));
      const known = own ? graphqlCounters.spentUntilMs() : undefined;
      const spent = limits.filter((rl) => !(typeof rl?.remaining === "number" && rl.remaining > 0));
      if (spent.length === 0 && known === undefined) return { clear: true };
      const resets = spent.map((rl) => (typeof rl?.resetAt === "string" ? Date.parse(rl.resetAt) : NaN)).filter(Number.isFinite);
      if (known !== undefined) resets.push(known);
      if (resets.length > 0) return { clear: false, resetAtMs: Math.max(...resets) };
      const refused = answers.find((a) => a.status === "rejected");
      if (refused) throw refused.reason;
      return { clear: false };
    }
    // search and core are separate REST buckets; probe the one that tripped (a search trip probed as core cleared blind).
    const bucket = trip.resource === "search" ? "search" : "core";
    const rest = JSON.parse(await run(["api", "rate_limit"]))?.resources?.[bucket] as RateResource | undefined;
    if (typeof rest?.remaining === "number" && rest.remaining > 0) return { clear: true };
    return { clear: false, resetAtMs: typeof rest?.reset === "number" ? rest.reset * 1000 : undefined };
  } catch (err) {
    console.warn(`[upstream] GitHub rate_limit probe failed: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
    return { clear: false };
  }
}

// Every gh call that can trip the GitHub back-off runs through this module, so it
// is loaded whenever a GitHub window can end.
setUpstreamProbe("github", probeGitHub);

/** `gh api rate_limit` resources for `token` (ambient auth when absent). The endpoint does not count against the limit. */
async function readRateLimit(token: string | undefined): Promise<Record<string, { remaining?: unknown; limit?: unknown; used?: unknown; reset?: unknown } | undefined>> {
  const env = token ? { ...process.env, GH_TOKEN: token } : { ...process.env };
  const { stdout } = await execFileAsync("gh", ["api", "rate_limit"], { encoding: "utf-8", timeout: 30_000, env });
  return JSON.parse(stdout)?.resources ?? {};
}

/**
 * The Foreman token's remaining GraphQL and core quota, from GitHub's `rate_limit` endpoint, which does not count
 * against the limit (https://docs.github.com/en/rest/rate-limit/rate-limit). Spawned directly, like the probe:
 * it must work while the back-off refuses `runGhAsync`, and it is not usage.
 */
export async function readBudget(): Promise<BudgetReading> {
  const res = await readRateLimit(process.env.FOREMAN_GITHUB_TOKEN);
  const pick = (b: { remaining?: unknown; limit?: unknown; reset?: unknown } | undefined) =>
    typeof b?.remaining === "number" && typeof b.limit === "number"
      ? { remaining: b.remaining, limit: b.limit, ...(typeof b.reset === "number" ? { reset: b.reset } : {}) }
      : undefined;
  // `rate_limit` reports one counter, and not always the same one: remember it like the rest, and go by the scarcest.
  const free = pick(res.graphql);
  graphqlCounters.note(free);
  return { graphql: graphqlCounters.worst() ?? free, ...(free ? { metered: free } : {}), core: pick(res.core) };
}
setBudgetReader(readBudget);

/**
 * Every GitHub account the Foreman and the sessions it spawns act as, by the env var holding its token. The hourly
 * usage line counts only this process's spawns; the EM, Tech Lead and SRE spend their own accounts' quota out of
 * sight, so each is read from its own `rate_limit` (2026-11-29: the EM's account hit its limit unseen).
 */
export const GH_ACCOUNT_TOKEN_ENVS: Record<string, string> = {
  foreman: "FOREMAN_GITHUB_TOKEN", em: "EM_GITHUB_TOKEN", techlead: "TECHLEAD_GITHUB_KEY", sre: "SRE_GITHUB_KEY",
};

/** One account's core, graphql and search quota (reset as an ISO time), or the first line of why it could not be read. Never throws, never names the token. */
export async function readAccountQuota(token: string): Promise<Record<string, unknown>> {
  try {
    const res = await readRateLimit(token);
    const pick = (b: { used?: unknown; remaining?: unknown; reset?: unknown } | undefined) => ({
      used: typeof b?.used === "number" ? b.used : null,
      remaining: typeof b?.remaining === "number" ? b.remaining : null,
      reset: typeof b?.reset === "number" ? new Date(b.reset * 1000).toISOString() : null,
    });
    return { core: pick(res.core), graphql: pick(res.graphql), search: pick(res.search) };
  } catch (err) {
    const msg = err instanceof Error ? err.message.split("\n")[0] : String(err);
    return { error: (token ? msg.split(token).join("<token>") : msg).slice(0, 200) };
  }
}

/** The hourly line's `accountQuota`: every account whose token env var is set, read in parallel, as one JSON string. */
export async function readAccountQuotas(): Promise<{ accountQuota: string }> {
  const entries = await Promise.all(Object.entries(GH_ACCOUNT_TOKEN_ENVS)
    .filter(([, env]) => process.env[env])
    .map(async ([name, env]) => [name, await readAccountQuota(process.env[env]!)] as const));
  return { accountQuota: JSON.stringify(Object.fromEntries(entries)) };
}

/** When the EM account's quota resets (epoch ms), or null when it cannot be read. */
export async function readEmQuotaReset(): Promise<number | null> {
  const token = process.env.EM_GITHUB_TOKEN;
  if (!token) return null;
  try {
    const res = await readRateLimit(token);
    const resets = [res.core, res.graphql, res.search]
      .filter((b) => typeof b?.remaining === "number" && b.remaining <= 0 && typeof b.reset === "number")
      .map((b) => (b!.reset as number) * 1000);
    return resets.length ? Math.max(...resets) : null;
  } catch { return null; }
}
setAccountQuotaReader(readAccountQuotas);
