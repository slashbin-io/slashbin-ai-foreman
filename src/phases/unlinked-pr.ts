// A PR a person built with no approved issue behind it (foreman#533). Review, revise, dev verification and release all
// run on an issue, so such a PR was reviewed once and then nothing carried it on. The EM writes the issue from the PR
// before any review is spent: this raises the `unlinked-pr` notice once per PR and holds the review until it is answered.
//
// Agent work is never handed over here: a PR whose every commit is an agent's is reviewed with no issue, as before.

import type { AgentConfig, RepoConfig } from "../config.js";
import type { Logger } from "../logger.js";
import type { PrCommitAuthor, UnlinkedPr, UnlinkedPrHandoff } from "../code-host.js";
import type { ForemanRuntime } from "../runtime.js";
import type { WaitingItem } from "../adapters.js";
import { codeHost, roleFor } from "../plugins/registry.js";
import { HandoffNotSaved, UNSTICK_MAX_ATTEMPTS, unstickKey } from "../unstick.js";

/** One question per PR for its whole life: a new commit on it never asks again. */
export const unlinkedPrDedupeKey = (repo: string, pr: number): string => `unlinked-pr:${repo}#${pr}`;

/**
 * The commits a person wrote. An agent is a login in `agents` (compared without case) and nothing else: any other login,
 * a GitHub App's or a merge commit's included, is a person's, and so is a commit GitHub ties to no account.
 */
export function personCommits(commits: readonly PrCommitAuthor[], agents: readonly string[]): PrCommitAuthor[] {
  const known = new Set(agents.map((a) => a.toLowerCase()));
  return commits.filter((c) => !(c.login && known.has(c.login.toLowerCase())));
}

/** The commits of an open PR that a person wrote. Throws when they, or the Foreman's own login, cannot be read. */
async function personCommitsOf(repoConfig: RepoConfig, config: AgentConfig, pr: number): Promise<PrCommitAuthor[]> {
  const self = await codeHost().foremanLogin(repoConfig.repoPath);
  if (!self) throw new Error("the Foreman's own login is unknown");
  const agents = [self, ...(repoConfig.trustedActors ?? []), ...config.backoff.skip.agentLogins];
  return personCommits(await codeHost().prCommitAuthors(repoConfig, pr), agents);
}

/** Text from a commit or a file name goes into the EM's prompt: one line, bounded. */
const plain = (s: string, max: number): string => s.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim().slice(0, max);
const listed = (all: readonly string[], max: number): string => all.slice(0, max).join(", ") + (all.length > max ? ` and ${all.length - max} more` : "");

export function unlinkedPrReason(repo: string, u: UnlinkedPr, people: readonly PrCommitAuthor[], files: readonly string[] | null): string {
  const authors = [...new Set(people.map((c) => `${c.login || "(no login)"} ${plain(c.name, 60)}`.trim()))];
  return `${repo} PR #${u.prNumber} ${u.why}. Commit authors: ${listed(authors, 10)}. ` +
    `Commits: ${listed(people.map((c) => c.sha.slice(0, 8)), 20)}. ` +
    `Files: ${files ? listed(files.map((f) => plain(f, 160)), 30) : "not read"}.`;
}

/**
 * The review stage's hook for a PR no approved issue covers, or undefined when no EM is configured to answer it: a
 * review held for an answer that cannot come would hold the repo's queue forever.
 */
export function unlinkedPrHandoff(rt: ForemanRuntime, repoConfig: RepoConfig, config: AgentConfig, logger: Logger): UnlinkedPrHandoff | undefined {
  if (!roleFor("unstick", config)) return undefined;
  return async (u) => {
    const repo = repoConfig.githubRepo;
    const dedupeKey = unlinkedPrDedupeKey(repo, u.prNumber);
    const key = unstickKey(0, "unlinked-pr", dedupeKey);
    const record = await rt.records.loadRepoRecord(repoConfig);
    if (!record) {
      logger.debug(`${repo}: repo record unreadable; PR #${u.prNumber} waits a pass`);
      return "hold";
    }
    // Answered: the EM linked an issue (then this PR is adopted, not unlinked) or ruled it needs none. Never asked twice.
    if (record.receipts?.[key]) return "review";
    const standing = record.unstick?.[key];
    if (standing) {
      // An EM that could not be reached, or was stopped by a policy block, must not hold the queue: review as before.
      const lost = standing.status === "held" || (standing.status === "failed" && standing.attempts >= UNSTICK_MAX_ATTEMPTS);
      return lost ? "review" : "hold";
    }

    let people: PrCommitAuthor[];
    try {
      people = await personCommitsOf(repoConfig, config, u.prNumber);
    } catch (err) {
      logger.warn(`${repo}: PR #${u.prNumber}: commit authors not read (${err instanceof Error ? err.message.split("\n")[0] : String(err)}); nothing handed to the EM`);
      return "review";
    }
    if (people.length === 0) return "review";

    // The EM reads the PR itself; the list only orients it, so a failed read never stops the hand-off.
    const files = await codeHost().prChangedFiles(repo, u.prNumber, repoConfig.repoPath, logger).catch(() => null);
    try {
      await rt.handoffs.raise(repoConfig, { kind: "unlinked-pr", subject: 0, dedupeKey, reason: unlinkedPrReason(repo, u, people, files) });
      logger.info(`${repo}: PR #${u.prNumber} ${u.why} and a person built it — handed to the EM to write its issue; review waits for the answer`);
    } catch (err) {
      if (!(err instanceof HandoffNotSaved)) throw err;
      logger.warn(`${repo}: PR #${u.prNumber}: unlinked-pr hand-off not saved; raised again next pass`);
    }
    return "hold";
  };
}

/** One question per side-branch PR for its whole life, apart from the no-issue question on the same PR. */
export const sideBranchDedupeKey = (repo: string, pr: number): string => `side-branch:${repo}#${pr}`;

/**
 * A person's PR that names an approved issue, on a branch the Foreman does not own, is reviewed and merged by nothing
 * (foreman#45). The hold was only a log line, so nobody moved it (2026-12-28: two such PRs sat approved and
 * unreviewed). Each such PR is handed to the EM once, as an `unlinked-pr` notice whose reason says SIDE BRANCH. An
 * agent's own side branch stays with the session that pushed it. A failed read or write raises nothing and is tried next pass.
 */
export async function raiseSideBranchHolds(rt: ForemanRuntime, repoConfig: RepoConfig, config: AgentConfig, held: readonly WaitingItem[], logger: Logger): Promise<void> {
  const issuesByPr = new Map<number, number[]>();
  for (const h of held) {
    if (h.sideBranchPr === undefined) continue;
    issuesByPr.set(h.sideBranchPr, [...(issuesByPr.get(h.sideBranchPr) ?? []), h.item.issueNumber]);
  }
  if (issuesByPr.size === 0 || !roleFor("unstick", config)) return;
  const repo = repoConfig.githubRepo;
  const record = await rt.records.loadRepoRecord(repoConfig);
  if (!record) return;
  for (const [pr, issues] of issuesByPr) {
    const dedupeKey = sideBranchDedupeKey(repo, pr);
    const key = unstickKey(0, "unlinked-pr", dedupeKey);
    if (record.receipts?.[key] || record.unstick?.[key]) continue;
    try {
      const people = await personCommitsOf(repoConfig, config, pr);
      if (people.length === 0) continue;
      const why = `SIDE BRANCH: covers approved ${issues.map((n) => `#${n}`).join(", ")} from a branch that does not start \`${repoConfig.branchPrefix ?? "foreman/"}\`, so nothing reviews or merges it`;
      const files = await codeHost().prChangedFiles(repo, pr, repoConfig.repoPath, logger).catch(() => null);
      await rt.handoffs.raise(repoConfig, { kind: "unlinked-pr", subject: 0, dedupeKey, reason: unlinkedPrReason(repo, { prNumber: pr, why }, people, files) });
      logger.info(`${repo}: PR #${pr} covers ${issues.map((n) => `#${n}`).join(", ")} from a side branch — handed to the EM to re-home`);
    } catch (err) {
      logger.warn(`${repo}: PR #${pr}: side-branch hand-off not raised (${err instanceof Error ? err.message.split("\n")[0] : String(err)}); tried again next pass`);
    }
  }
}
