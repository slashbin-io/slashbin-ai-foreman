import type { Logger } from "./logger.js";
import { emitProcessEvent } from "./work-source.js";

/**
 * The repo-level problems active now. Each is announced to the observers once when
 * it starts and once when it ends, as a `condition` event; the code that detects a
 * problem raises it, and the code that sees it end clears it, however often either
 * happens. In memory: a restart announces what is still wrong again.
 */
export const CONDITIONS = ["repo-unreadable", "pass-failed", "checkout-behind", "session-not-started"] as const;

export type Condition = (typeof CONDITIONS)[number];

const active = new Map<Condition, Set<string>>();

/** `subject` has this problem now. Silent when it already had it. */
export function raiseCondition(condition: Condition, subject: string, reason: string, logger: Logger): void {
  let subjects = active.get(condition);
  if (!subjects) active.set(condition, (subjects = new Set()));
  if (subjects.has(subject)) return;
  subjects.add(subject);
  void emitProcessEvent({ kind: "condition", condition, subject, active: true, reason }, logger);
}

/** `subject` no longer has this problem. Silent when it did not have it. */
export function clearCondition(condition: Condition, subject: string, logger: Logger): void {
  if (!active.get(condition)?.delete(subject)) return;
  void emitProcessEvent({ kind: "condition", condition, subject, active: false }, logger);
}

/** The subjects that have this problem now. */
export function activeSubjects(condition: Condition): string[] {
  return [...(active.get(condition) ?? [])];
}
