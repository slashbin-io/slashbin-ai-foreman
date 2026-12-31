// The recently merged PRs of one base branch, with the commit messages that say what each implements.

import type { PrCommit } from "./discovery.js";

/** One merged PR, in the field names `gh pr list --json` uses. */
export interface MergedPr {
  number: number;
  url: string;
  state: string;
  title: string;
  body: string;
  headRefName: string;
  mergedAt: string | null;
  commits: PrCommit[];
}

/**
 * The `gh` arguments that list the last `limit` PRs merged into `base`, newest first; read the answer with
 * `parseMergedPrs`.
 *
 * Never `gh pr list --json commits`: gh's own query also asks for up to 100 authors of every commit, and GitHub prices
 * a query by the lists it asks for (https://docs.github.com/en/graphql/overview/rate-limits-and-query-limits-for-the-graphql-api).
 * Measured with `rateLimit { cost }` on 2026-12-30: 30 points for 30 PRs, against 1 for this query. At about 90 listings
 * an hour it was most of the Foreman's 5,000-point budget, and the lockouts it caused read to verify as "no merged PR".
 */
export function mergedPrsArgs(repo: string, base: string, limit: number): string[] {
  const [owner, name] = repo.split("/");
  const query = `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) {
  pullRequests(states: MERGED, baseRefName: ${JSON.stringify(base)}, first: ${limit}, orderBy: { field: CREATED_AT, direction: DESC }) {
    nodes { number url state title body headRefName mergedAt commits(first: 100) { nodes { commit { oid messageHeadline messageBody } } } } } } }`;
  return ["api", "graphql", "-f", `query=${query}`];
}

type Node = Omit<MergedPr, "commits"> & { commits?: { nodes?: ({ commit?: PrCommit } | null)[] } };

/** The PRs in `mergedPrsArgs`' answer. Throws when the answer holds no list: unread is never "none merged". */
export function parseMergedPrs(out: string): MergedPr[] {
  const parsed = JSON.parse(out || "{}") as {
    data?: { repository?: { pullRequests?: { nodes?: (Node | null)[] } } | null } | null; errors?: { message?: string }[];
  };
  const nodes = parsed.data?.repository?.pullRequests?.nodes;
  if (!Array.isArray(nodes)) throw new Error(`merged PRs not read: ${(parsed.errors ?? []).map((e) => e.message).join("; ") || "no data"}`);
  return nodes.filter((n): n is Node => n !== null).map((n) => ({
    ...n, title: n.title ?? "", body: n.body ?? "", headRefName: n.headRefName ?? "",
    commits: (n.commits?.nodes ?? []).flatMap((c) => (c?.commit ? [c.commit] : [])),
  }));
}
