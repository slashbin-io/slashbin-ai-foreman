// A PR a person built with no approved issue behind it (foreman#533). Review, revise, dev verification and release all
// run on an issue, so such a PR was reviewed once and then nothing carried it on. The EM writes the issue from the PR
// before any review is spent: this raises the `unlinked-pr` notice once per PR and holds the review until it is answered.
//
// Agent work is never handed over here: a PR whose every commit is an agent's is reviewed with no issue, as before.

import type { AgentConfig, RepoConfig } from "../config.js";
import type { Logger } from "../logger.js";
import type { PrCommitAuthor, UnlinkedPr, UnlinkedPrHandoff } from "../code-host.js";
import type { ForemanRuntime } from "../runtime.js";
import { codeHost, roleFor } from "../plugins/registry.js";
import { HandoffNotSaved, UNSTICK_MAX_ATTEMPTS, unstickKey } from "../unstick.js";

/** One question per PR for its whole life: a new commit on it never asks again. */
export const unlinkedPrDedupeKey = (repo: string, pr: number): string => `unlinked-pr:${repo}#${pr}`;

/**
 * The commits a person wrote. An agent is a login in `agents` (compared without case) or a GitHub App; a commit GitHub
 * ties to no account is a person's, since every agent commits under an account. A merge commit is nobody's work.
 */
export function personCommits(commits: readonly PrCommitAuthor[], agents: readonly string[]): PrCommitAuthor[] {
  const known = new Set(agents.map((a) => a.toLowerCase()));
  return commits.filter((c) => !c.merge && !c.bot && !(c.login && known.has(c.login.toLowerCase())));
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
      const self = await codeHost().foremanLogin(repoConfig.repoPath);
      if (!self) throw new Error("the Foreman's own login is unknown");
      const agents = [self, ...(repoConfig.trustedActors ?? []), ...config.backoff.skip.agentLogins];
      people = personCommits(await codeHost().prCommitAuthors(repoConfig, u.prNumber), agents);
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
