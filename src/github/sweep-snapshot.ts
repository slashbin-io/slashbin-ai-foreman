import { fleetState } from "../github-state.js";
import { ghAsync } from "./gh.js";

/** One open PR as the merge-state sweep reads it. */
export interface SweepPr { number: number; headRefName: string; isDraft: boolean; mergeStateStatus: string }

/**
 * How long one fleet-wide sweep read serves every repo's sweep. The review lane passes each repo about once a
 * minute; the first pass in a window reads every repo that has an open PR in ONE GraphQL query, and the rest read
 * that. A BEHIND PR is updated by the sweep itself, which drops that repo's entry (`dropSweepSnapshot`).
 */
export const SWEEP_SNAPSHOT_MS = 90_000;
/** A repo with this many open PRs may have more than one page: it is read live, as before. */
const PAGE = 100;

interface Entry { prs: (SweepPr & { baseRefName: string })[] | null }
let snap: { at: number; byRepo: Map<string, Entry> } | null = null;
let inflight: Promise<void> | null = null;
/** Invalidations are numbered so a refresh in flight can tell which of its repos were written to while it read. */
let seq = 0;
let allDroppedAt = 0;
const droppedAt = new Map<string, number>();

/** Forget one repo's entry (a write that can change its PRs), or all of them. */
export function dropSweepSnapshot(repo?: string): void {
  seq++;
  if (repo === undefined) { allDroppedAt = seq; droppedAt.clear(); } else droppedAt.set(repo, seq);
  if (!snap) return;
  if (repo === undefined) snap = null;
  else snap.byRepo.delete(repo);
}

function query(repos: string[]): string {
  const blocks = repos.map((r, i) => {
    const [owner, name] = r.split("/");
    return `r${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { pullRequests(states: OPEN, first: ${PAGE}) { pageInfo { hasNextPage } nodes { number headRefName baseRefName isDraft mergeStateStatus } } }`;
  });
  return `query { ${blocks.join("\n")} }`;
}

async function refresh(cwd: string, now: number): Promise<void> {
  const started = seq;
  const repos = fleetState.reposWithOpenPrs();
  const byRepo = new Map<string, Entry>();
  if (repos.length > 0) {
    let body: string;
    try {
      body = await ghAsync(["api", "graphql", "-f", `query=${query(repos)}`], cwd);
    } catch (err) {
      // `gh api graphql` exits non-zero when any alias errored but still prints the partial body.
      const out = (err as { stdout?: Buffer | string } | null)?.stdout;
      body = typeof out === "string" ? out : out?.toString() ?? "";
    }
    let data: Record<string, { pullRequests?: { pageInfo?: { hasNextPage?: boolean }; nodes?: (SweepPr & { baseRefName: string })[] } } | null> = {};
    try { data = (JSON.parse(body) as { data?: typeof data }).data ?? {}; } catch { /* every repo reads live */ }
    repos.forEach((r, i) => {
      const c = data[`r${i}`]?.pullRequests;
      // A repo the query could not read, or one whose list may be cut short, has no entry: its sweep reads live.
      if (c?.nodes && !c.pageInfo?.hasNextPage && c.nodes.length < PAGE) byRepo.set(r, { prs: c.nodes });
    });
  }
  // A write that landed while the query was in flight makes that repo's rows stale: publish only the repos not invalidated since it began.
  if (allDroppedAt > started) byRepo.clear();
  for (const r of [...byRepo.keys()]) if ((droppedAt.get(r) ?? 0) > started) byRepo.delete(r);
  snap = { at: now, byRepo };
}

/**
 * The open PRs against `base` in `repo`, from the fleet-wide sweep read, or null when it cannot vouch for the
 * repo (state off, repo not watched, the query failed for it, or it may hold more than one page): read live then.
 * 2026-11-30: one `pr list` per repo per pass was 877 GraphQL calls an hour, and a quiet-repo replay could not
 * apply to the repos with no webhook feed (always "changed"); one query for the fleet is ~40.
 */
export async function sweepPrsFromSnapshot(repo: string, base: string, cwd: string, now = Date.now()): Promise<SweepPr[] | null> {
  if (!fleetState.isEnabled(repo)) return null;
  if (!snap || now - snap.at >= SWEEP_SNAPSHOT_MS) {
    inflight ??= refresh(cwd, now).finally(() => { inflight = null; });
  }
  await inflight;
  const entry = snap?.byRepo.get(repo);
  if (!entry?.prs) return null;
  return entry.prs.filter((p) => p.baseRefName === base).map(({ number, headRefName, isDraft, mergeStateStatus }) => ({ number, headRefName, isDraft, mergeStateStatus }));
}
