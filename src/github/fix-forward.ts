// Fix-forward release holds (EM#4646). A release card held by `blocked` is either waiting for a revert or a person
// (the old reading, the only one before), or being fixed forward: the EM filed fix cards and linked each as GitHub
// "blocked by" on the held card. The dependency is a structured link (`blockersOf`), never prose.
//
// Origin: a customer release card (2026-12-11). The Tech Lead refused release PR #27 for 10 commits that reached
// develop without an approved PR; the EM chose to fix forward with seven fix cards. The stall clock still told the EM
// every 90 minutes to "revert", and once the fixes merged nobody re-ran the Tech Lead's landed review, so the release
// waited on an EM hand-step.

import type { LifecycleLabels, RepoConfig } from "../config.js";
import type { FixForward } from "../code-host.js";
import { blockerRef, blockersOf, unmetBlockers, type Blocker } from "./blockers.js";

export type { FixForward };

/** Pure: classify a hold from each held issue's blockers. An empty `held` is `none`. */
export function classifyFixForward(blockers: ReadonlyMap<number, readonly Blocker[]>, labels: LifecycleLabels, repo: string): FixForward {
  if (blockers.size === 0 || [...blockers.values()].some((b) => b.length === 0)) return { kind: "none" };
  const refs = (bs: readonly Blocker[]) => [...new Set(bs.map((b) => blockerRef(b, repo)))].sort();
  const all = [...blockers.values()].flat();
  const unmet = unmetBlockers(all, labels);
  return unmet.length > 0 ? { kind: "waiting", on: refs(unmet) } : { kind: "fixed", via: refs(all) };
}

/** Read the held issues' blocked-by links and classify the hold. Throws on a failed read. */
export async function readFixForward(config: RepoConfig, held: readonly number[]): Promise<FixForward> {
  const blockers = new Map<number, Blocker[]>();
  for (const n of held) blockers.set(n, await blockersOf(config.githubRepo, n, config.repoPath));
  return classifyFixForward(blockers, config.lifecycleLabels, config.githubRepo);
}
