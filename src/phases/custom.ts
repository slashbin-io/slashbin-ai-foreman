// Custom (configured) stages: run a skill per stage, remember its verdict per head.

import type { RepoConfig } from "../config.js";
import type { Logger } from "../logger.js";
import { emit, runHold, runStarted } from "../work-source.js";
import { runCustomStage } from "./custom-workflow.js";
import { type CustomStage, type StageResult } from "../stages.js";
import { isUpstreamBlocked, tryAcquire, reportRefusal } from "../upstream-backoff.js";
import { runnerName } from "../refusal.js";
import { CycleEvent, activeRuns, itemOf, holdPolicyBlocked } from "./common.js";
import { reportLaunchThrew } from "./implement.js";
import { codeHost } from "../plugins/registry.js";
import type { CodeHost } from "../code-host.js";
import type { ForemanRuntime } from "../runtime.js";

/**
 * Run one custom stage for one repo: a single Claude session on the stage's
 * skill (runCustomStage), against the open feature PR. Nothing in flight → `ok`
 * with no session, so a pass with no open PR reaches the stages after it.
 *
 * Goes through the same gates as the other Claude phases: the upstream
 * back-off (`tryAcquire` / `reportRefusal`), the per-repo abort
 * controller, and the shutdown check in the dispatch loop. A run the upstream
 * refused is `blocked` without a verdict (not remembered, retried next pass).
 */
export async function tryCustomStage(
  rt: ForemanRuntime,
  repoConfig: RepoConfig,
  stage: CustomStage,
  logger: Logger,
  events: CycleEvent[],
): Promise<StageResult & { ran: boolean }> {
  const stageLogger = logger.child({ phase: `stage:${stage.id}` });
  if (isUpstreamBlocked("github") || isUpstreamBlocked(runnerName())) {
    return { outcome: "blocked", reason: "upstream back-off", ran: false };
  }

  let pr: Awaited<ReturnType<CodeHost["findOpenFeaturePR"]>>;
  try {
    pr = await codeHost().findOpenFeaturePR(repoConfig);
  } catch (err) {
    // Could not look is not "nothing to check": hold the later stages this pass.
    return { outcome: "blocked", reason: `work in flight unreadable: ${err instanceof Error ? err.message : String(err)}`, ran: false };
  }
  if (!pr) return { outcome: "ok", ran: false };

  const key = `${repoConfig.name}\0${stage.id}`;
  const prior = rt.memory.customStageVerdicts.get(key);
  if (prior && prior.headSha === pr.headSha) {
    // A policy block holds this card: no session until its blocked label is lifted (a person or the EM decides).
    if (prior.policyHeld && prior.policyHeld.length > 0) {
      let stillHeld = true;
      try { stillHeld = (await codeHost().blockedAmong(repoConfig, prior.policyHeld, stageLogger)).length > 0; } catch { /* unreadable: stays held */ }
      if (stillHeld) return { outcome: prior.outcome, reason: prior.reason, ran: false };
      rt.memory.customStageVerdicts.delete(key);
      stageLogger.info(`Stage "${stage.id}": the policy-block hold on PR #${pr.number} was lifted, running it again`);
    } else {
      return { outcome: prior.outcome, reason: prior.reason, ran: false };
    }
  }

  // No verdict in memory (a fresh runtime, a restart) is not "nothing held": a card already labelled blocked is not launched on.
  if (!prior && pr.issueNumbers.length > 0) {
    try {
      const heldNow = await codeHost().blockedAmong(repoConfig, pr.issueNumbers, stageLogger);
      if (heldNow.length > 0) return { outcome: "blocked", reason: `held: ${heldNow.map((n) => `#${n}`).join(", ")} labelled ${repoConfig.github.blockedLabel}`, ran: false };
    } catch { /* unreadable: the stage runs as it did */ }
  }

  const hold = await runHold({ phase: stage.id, items: pr.issueNumbers, pr: pr.number }, repoConfig, stageLogger);
  if (hold !== null) return { outcome: "blocked", reason: `held: ${hold}`, ran: false };
  if (!tryAcquire(runnerName())) return { outcome: "blocked", reason: "upstream back-off", ran: false };
  const runAbort = new AbortController();
  activeRuns.set(runAbort, repoConfig.name);
  const run = runStarted({ phase: stage.id, items: pr.issueNumbers, pr: pr.number }, repoConfig, runAbort, stageLogger);
  try {
    const result = await runCustomStage(
      rt.trust, repoConfig, stage,
      { prNumber: pr.number, issueNumbers: pr.issueNumbers, headSha: pr.headSha, headBranch: pr.headBranch },
      stageLogger, runAbort.signal,
    ).catch(reportLaunchThrew);
    reportRefusal(runnerName(), result.upstreamLimit);
    // Stopped by the work source: no verdict is remembered, so the stage runs again once the hold lifts.
    if (run.stopped !== null && result.verdict !== "pass") return { outcome: "blocked", reason: `stopped: ${run.stopped}`, ran: false };
    if (result.upstreamLimit?.kind === "policy_block") {
      const policyHeld = await holdPolicyBlocked(repoConfig, pr.issueNumbers, result.upstreamLimit, stageLogger);
      const reason = `policy block: ${result.upstreamLimit.reason}`;
      // Remembered for this head: later passes launch nothing and report nothing until the label is lifted.
      rt.memory.customStageVerdicts.set(key, { headSha: pr.headSha, outcome: "blocked", reason, policyHeld });
      // The card says why, who decides and what releases it; the hold is reported like any stage block.
      const why = `stage "${stage.id}" stopped: ${runnerName()} policy block (${result.upstreamLimit.reason}) on PR #${pr.number}`;
      // The card carries the resolver and the release condition too, not only the stop reason.
      const cardWhy = `${why}. Not retried: the EM or a person decides whether to rephrase, split or drop it, then removes the ${repoConfig.github.blockedLabel} label to run it again`;
      const where = `${repoConfig.githubRepo} PR #${pr.number}`;
      stageLogger.warn(`Stage "${stage.id}" ${why} — held until the ${repoConfig.github.blockedLabel} label is lifted`);
      events.push({ message: `⛔ Stage "${stage.id}" stopped on ${where}: ${runnerName()} policy block. Not retried; held until the \`${repoConfig.github.blockedLabel}\` label is lifted.`, level: "warn" });
      for (const n of policyHeld) {
        try {
          await codeHost().commentOnIssue(repoConfig, n, [
            "**Foreman: stopped: Claude policy block**", "",
            `The \`${stage.id}\` stage on PR #${pr.number} was blocked by Claude's safety layer: ${result.upstreamLimit.reason}`, "",
            `It was not retried. The EM or a person decides whether to rephrase, split or drop it, then removes the \`${repoConfig.github.blockedLabel}\` label: the stage runs again once it is gone. Other cards and repos keep running.`,
          ].join("\n"));
        } catch (err) { stageLogger.warn(`Could not post the policy-block comment on #${n}: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`); }
        await emit(rt, { kind: "blocked", item: itemOf(repoConfig, n), reason: cardWhy }, repoConfig, stageLogger);
      }
      return { outcome: "blocked", reason, ran: false };
    }
    if (result.upstreamLimit) return { outcome: "blocked", reason: result.upstreamLimit.reason, ran: false };

    const outcome = result.verdict === "pass" ? "ok" : result.verdict;
    rt.memory.customStageVerdicts.set(key, { headSha: pr.headSha, outcome, reason: result.reason });
    const where = `${repoConfig.githubRepo} PR #${pr.number}`;
    if (outcome === "ok") {
      stageLogger.info(`Stage "${stage.id}" passed on ${where}`);
      events.push({ message: `Stage "${stage.id}" passed on ${where}`, level: "info" });
    } else {
      stageLogger.warn(`Stage "${stage.id}" ${outcome} on ${where}: ${result.reason ?? "no reason given"} — later stages held until ${pr.headBranch} moves`);
      events.push({
        message: `${outcome === "blocked" ? "⛔" : "⚠️"} Stage "${stage.id}" ${outcome} on ${where}: ${result.reason ?? "no reason given"}. Later stages are held for this repo until \`${pr.headBranch}\` moves.`,
        level: outcome === "blocked" ? "warn" : "error",
      });
      const why = `stage "${stage.id}" ${outcome} on PR #${pr.number}: ${result.reason ?? "no reason given"}`;
      for (const n of pr.issueNumbers) await emit(rt, { kind: "blocked", item: itemOf(repoConfig, n), reason: why }, repoConfig, stageLogger);
    }
    return { outcome, reason: result.reason, ran: true };
  } finally {
    activeRuns.delete(runAbort);
    run.end();
  }
}

