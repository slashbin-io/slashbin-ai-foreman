// The unstick stage (foreman#103): stuck work reaches the EM directly.
//
// Each pass reads what is stuck (src/unstick.ts: persisted state plus the
// `stuck` events that recorded the in-memory stops), calls
// `<emRepoPath>/bin/em.mjs unstick` once for each question not yet answered,
// and records the outcome in the issue's record (issue-records.ts; issue 0: the repo's record). It never clears a block (the
// unblock checks do, when the cause is gone), never writes Paperclip, and runs
// whether or not Paperclip is on. Without `emRepoPath` it does nothing.
//
// Follow-up, per question (src/unstick.ts `nextStep`):
//  - failed (any exit but 0/2/3, or the timer): called again next pass, up to
//    UNSTICK_MAX_ATTEMPTS for one reason, then the escalation owner is told.
//  - refused (the EM's runner was out of tokens or rate-limited): costs no
//    attempt; called again once the limit lifts (the stated reset, else the
//    `backoff.upstream` window, longer each refusal in a row). The refusal also
//    pauses the EM's runner daemon-wide (upstream "EM"): no other question, in
//    this repo or another, is put to it until the limit lifts.
//  - invoked: for a `handoff` kind (the release gate) the answer is delivered: never asked again, never given up on,
//    never a stall until the reason changes. For a blocker kind it is a handoff, not a resolution. While the question still stands it
//    is called again after `backoff.handoff` (2 h, then 4 h, ...), up to
//    `maxRecalls`; then the escalation owner is told, once.
//  - escalated / declined: final until the reason changes. A decline on a
//    recall (the EM's "already answered this reason") is the handoff still
//    standing, not a decision: it counts as a recall, so the watch goes on.

import { resolve } from "node:path";
import type { AgentConfig, RepoConfig } from "../config.js";
import type { Logger } from "../logger.js";
import { roleFor } from "../plugins/registry.js";
import type { UnstickOutcome, Unsticker } from "../plugins/contract.js";
import { fieldTable, type IssueRecord, type IssueRecords, type RepoRecord } from "../issue-records.js";
import { EM_UPSTREAM, isUpstreamBlocked, reportRunResult, tryAcquire } from "../upstream-backoff.js";
import { backoffDelay } from "../backoff.js";
import { EVENT_KINDS, lifecycleOf, outcomeAsReceipt, storedAsReceipt, answeredDecomposeTags, RECEIPT_KEEP_MS, nextDecompose, decomposeInFlight, decomposeTag, releaseGateCandidateReason, releaseNotBefore, UNSTICK_MAX_ATTEMPTS, SPENT_QUESTION_REARM, handoffGiveUpComment, unstickGiveUpComment, derivedCandidates, nextStep, openEntry, prHoldPr, unstickKey, type DecomposeCandidate, type UnstickCandidate, type UnstickEntry } from "../unstick.js";
import { asActiveRun, isShutdownRequested, itemOf } from "./common.js";
import { report as reportStall, resolve as resolveStall, nameAffected, sweep as sweepStalls, unresolvedStalls, stallClockEnabled } from "../stall-clock.js";
import { isDeployFailureHold, devVerifyHolding } from "./verify.js";
import { unlinkedFixPremise } from "./implement.js";
import { codeHost } from "../plugins/registry.js";
import type { CodeHost } from "../code-host.js";
import type { ForemanRuntime } from "../runtime.js";
import { emit, workSourceFor, writeProgress } from "../work-source.js";
import { gateAnswered, planStageStalls, releaseWaits } from "../stage-stalls.js";
import type { StageOrDone } from "../lifecycle.js";

function transcript(repoConfig: RepoConfig, what: string, cycleNumber: number): string {
  const ts = new Date().toISOString().replace(/[:.]/g, "-");
  return resolve(process.cwd(), "logs", "unstick", `${repoConfig.name}-${what}-cycle${cycleNumber}-${ts}.log`);
}

/**
 * Apply `fn` to the persisted questions about `issue` (its record's table; issue 0: the repo's own) and save them.
 * Resolves false when the record could not be read or saved, in which case nothing changed.
 */
async function mutate(rt: ForemanRuntime, repoConfig: RepoConfig, issue: number, fn: (table: Record<string, UnstickEntry>, receipts: Record<string, string>) => void): Promise<boolean> {
  if (issue <= 0) {
    return rt.records.updateRepoRecord(repoConfig, (d) => {
      const table = { ...(d.unstick ?? {}) };
      const receipts = { ...(d.receipts ?? {}) };
      fn(table, receipts);
      d.unstick = table;
      d.receipts = Object.keys(receipts).length ? receipts : undefined;
    });
  }
  return rt.records.updateIssueRecord(repoConfig, issue, (d) => {
    const table = { ...(d.unstick ?? {}) };
    fn(table, {});
    d.unstick = table;
  });
}

/** The standing question `key` about `issue`; undefined when there is none or the record cannot be read. */
async function entryOf(rt: ForemanRuntime, repoConfig: RepoConfig, issue: number, key: string): Promise<UnstickEntry | undefined> {
  if (issue <= 0) return (await rt.records.loadRepoRecord(repoConfig))?.unstick?.[key];
  return (await rt.records.loadIssueRecord(repoConfig, issue))?.unstick?.[key];
}

const toStatus = (o: UnstickOutcome): UnstickEntry["status"] => o.kind;

/** The EM's own runner, as an upstream: one refusal pauses every EM call daemon-wide until the limit lifts. */
export { EM_UPSTREAM };

/** The entry an outcome leaves: what each kind spends, and when a refusal may be called again. Pure, exported for tests. */
export function applyOutcome(cur: UnstickEntry, o: UnstickOutcome, nowMs: number, upstream: { baseMs: number; capMs: number; factor: number }): UnstickEntry {
  const at = new Date(nowMs).toISOString();
  // The recalls made on a standing handoff; undefined when none was handed off. An `invoked` entry written before
  // `recalls` existed is a handoff too, with none made yet.
  const handedOff = cur.recalls ?? (cur.status === "invoked" ? 0 : undefined);
  const { waitUntil: _w, ...rest } = cur;
  // A call made on a question whose first burst is spent is a re-arm: it is ONE call (attempts keep counting, never
  // reset), and each failed one lengthens the wait to the next (`SPENT_QUESTION_REARM`).
  const rearm = cur.attempts >= UNSTICK_MAX_ATTEMPTS;
  if (o.kind === "refused") {
    const refusals = (cur.refusals ?? 0) + 1;
    const until = o.resetAtMs !== undefined && o.resetAtMs > nowMs ? o.resetAtMs : nowMs + backoffDelay(refusals, upstream);
    // A refusal is not an answer: the prior status's recall count is kept, the attempt is not spent.
    return { ...rest, attempts: cur.attempts, ...(handedOff !== undefined ? { recalls: handedOff } : {}), status: "refused", refusals, waitUntil: new Date(until).toISOString(), lastCallAt: at, detail: o.detail.slice(0, 500) };
  }
  // A policy block is not an answer and not a failure: nothing is spent, and it waits (`nextStep`) until the reason changes.
  if (o.kind === "held") {
    return { ...rest, attempts: cur.attempts, ...(handedOff !== undefined ? { recalls: handedOff } : {}), status: "held", lastCallAt: at, detail: o.detail.slice(0, 500) };
  }
  const { refusals: _r, ...clean } = rest;
  // A recall the EM declines as already answered: the handoff stands and the watch goes on (a decline is final
  // only for a question never handed off). `recalls` is set exactly while a handoff is being watched.
  // An unlinked-fix decline is final whenever it comes: its answer is "not the fix", never "already answered" (slashbin-ai-foreman#397).
  if (o.kind === "declined" && handedOff !== undefined && cur.kind !== "unlinked-fix") {
    return { ...clean, status: "invoked", attempts: cur.attempts + 1, lastCallAt: at, recalls: handedOff + 1, ...(o.detail ? { detail: o.detail.slice(0, 500) } : {}) };
  }
  // `recalls` starts at 0 with the first handoff; every later handoff for the same reason is a recall.
  return {
    ...clean,
    status: toStatus(o),
    attempts: cur.attempts + 1,
    lastCallAt: at,
    ...(rearm && o.kind === "failed" ? { rearms: (cur.rearms ?? 0) + 1 } : {}),
    ...(o.kind === "invoked" ? { recalls: handedOff === undefined ? 0 : handedOff + 1 } : {}),
    ...(o.detail ? { detail: o.detail.slice(0, 500) } : {}),
  };
}

/** How often the EM is asked which approved epics have no child: its answer is a six-minute board scan. */
export const EPIC_DECOMPOSE_CHECK_MS = 30 * 60_000;
/**
 * How long one unstick pass may keep starting EM sessions. The pass asks every standing question in turn and each
 * call may run to its session timeout, so an unbounded pass ran 4 h+ (EM#4078, 2026-12-05: twenty `stalled` epic
 * questions, many timing out) while the epic-decompose scan, which runs only at a pass's start, never ran. Past
 * the budget no new call starts; the questions not asked wait for the next pass, which scans first. A question
 * already asked is on its back-off then, so the next pass reaches the rest instead of asking the first ones again.
 */
export const UNSTICK_PASS_BUDGET_MS = EPIC_DECOMPOSE_CHECK_MS;
let lastDecomposeCheck = 0;
/** Test seam: forget when the last check ran. */
/**
 * The held questions whose `blocked` label still stands, read once per repo for all of that repo's held questions
 * (never one read per question: each read scans the repo's issue snapshot, so per-question would be N x H). A repo whose
 * labels cannot be read keeps every one of its questions held. Pure of state: the caller lifts the ones absent here.
 */
export async function blockedHeldQuestions(
  candidates: ReadonlyArray<UnstickCandidate>,
  entries: ReadonlyMap<UnstickCandidate, UnstickEntry | undefined>,
  homeOf: ReadonlyMap<UnstickCandidate, RepoConfig>,
  repoConfig: RepoConfig,
  log: Logger,
): Promise<Map<RepoConfig, Set<number>>> {
  const heldIssues = new Map<RepoConfig, number[]>();
  for (const c of candidates) {
    const e = entries.get(c);
    if (e && e.status === "held" && e.reason === c.reason && c.issue > 0) {
      const where = homeOf.get(c) ?? repoConfig;
      const list = heldIssues.get(where);
      if (list) list.push(c.issue); else heldIssues.set(where, [c.issue]);
    }
  }
  const stillBlocked = new Map<RepoConfig, Set<number>>();
  for (const [where, numbers] of heldIssues) {
    try { stillBlocked.set(where, new Set(await codeHost().blockedAmong(where, numbers, log))); } catch { stillBlocked.set(where, new Set(numbers)); /* unreadable: stays held */ }
  }
  return stillBlocked;
}

export function resetDecomposeThrottle(): void { lastDecomposeCheck = 0; }

/**
 * The repo that carries the epic-decompose questions: the epics live in `epicRepo`, which is no configured repo,
 * so the repo-level record of the first repo that runs stages holds them (one deterministic place, one asker).
 */
export function decomposeHost(config: AgentConfig): RepoConfig | undefined {
  return config.repos[0];
}

/**
 * An open epic of `epicRepo` that is approved, held by nothing and has no child wakes the EM once, one at a time
 * (docs/em-coordination.md §3). Raises at most one alert into `repoConfig`'s repo record; never throws.
 */
async function raiseDecompose(rt: ForemanRuntime, repoConfig: RepoConfig, config: AgentConfig, unsticker: Unsticker, log: Logger): Promise<void> {
  const label = repoConfig.epicRefLabel;
  if (!config.epicRepo || !label || !unsticker.epicDecompose || decomposeHost(config)?.name !== repoConfig.name) return;
  if (Date.now() - lastDecomposeCheck < EPIC_DECOMPOSE_CHECK_MS || isUpstreamBlocked("github")) return;
  try {
    const record = await rt.records.loadRepoRecord(repoConfig);
    if (record === null) return;
    const table = record?.unstick ?? {};
    // One at a time: while a call is open, nothing is asked. With the stall clock on the scan is still paid: the epic
    // just asked has no stall until a scan opens one, and an open stall clears only when a scan drops its epic.
    const inFlight = decomposeInFlight(table);
    if (inFlight && !stallClockEnabled()) return;
    lastDecomposeCheck = Date.now();
    const due = await unsticker.epicDecompose(config, log);
    if (!due) return;
    await trackDueEpics(rt, repoConfig, config, due, record, log);
    if (inFlight) return;
    const alert = nextDecompose(due, table, label, UNSTICK_MAX_ATTEMPTS, record.receipts);
    if (alert && await rt.handoffs.raise(repoConfig, alert)) log.info(`Asking the EM about approved ${label} #${alert.dedupeKey.split("-")[0]} (epic-decompose)`);
  } catch (err) {
    log.warn(`Could not check for approved epics with no child: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Where an epic's records live: the epic is an issue of `epicRepo`, so its stall is keyed under that repo and the
 * epic's own number, never the host's (the host's numbers are another space). The same config otherwise.
 */
export const epicHome = (repoConfig: RepoConfig, config: AgentConfig): RepoConfig | null =>
  config.epicRepo ? { ...repoConfig, githubRepo: config.epicRepo } : null;

/** The epic a stored `epic-decompose` question is about: its tag starts with the epic number. */
const tagEpic = (e: UnstickEntry): number => Number.parseInt(e.tag ?? "", 10);

/**
 * The epics whose stall the epic repo's records may hold, read from durable state only: the index of epics with an open
 * stall plus the epics the EM was ever asked about. Nothing here depends on the previous scan, so a restart loses none.
 */
export function heldEpics(record: RepoRecord | null): number[] {
  const tagged = Object.values(record?.unstick ?? {}).filter((e) => e.kind === "epic-decompose").map(tagEpic);
  const answered = answeredDecomposeTags(record?.receipts).map((tag) => Number.parseInt(tag, 10));
  return [...new Set([...(record?.epicStalls ?? []), ...tagged, ...answered])].filter((n) => Number.isInteger(n) && n >= 1);
}

/**
 * One `epic-unanswered` stall per due epic, started when its prerequisite closed (`afterClosedAt`) or, with no child,
 * when it was approved. A held epic absent from this scan's list is resolved, however the process got here: the
 * durable index and the asked-about epics say which to look at. The index is widened before any report and narrowed
 * only after the resolves, so an interrupted scan leaves a superset, never a stall nobody can find. Dark behind
 * FOREMAN_STALL_CLOCK; a failure is logged and never stops the pass.
 */
async function trackDueEpics(rt: ForemanRuntime, repoConfig: RepoConfig, config: AgentConfig, due: readonly DecomposeCandidate[], record: RepoRecord, log: Logger): Promise<void> {
  if (!stallClockEnabled() || !config.epicRepo) return;
  const home = epicHome(repoConfig, config)!;
  // Queued behind the one-at-a-time call is not stalled. A breakdown is tracked once its current question has been
  // asked: its stall goes to a `stalled` session, which cannot file the child of an epic still waiting its turn
  // (EM#1414, 2026-11-29). A stalled card is tracked only once the EM's call for it is spent with the card still
  // listed, else every queued card raises its own `stalled` call at once.
  const questions = Object.values(record.unstick ?? {}).filter((e) => e.kind === "epic-decompose");
  const asked = new Set([...questions.map((e) => e.tag), ...answeredDecomposeTags(record.receipts)]);
  const spent = new Set(questions.filter((e) => e.status === "failed" && e.attempts >= UNSTICK_MAX_ATTEMPTS).map((e) => e.tag));
  due = due.filter((d) => (d.stalled ? spent : asked).has(decomposeTag(d)));
  const dueNow = new Set(due.map((d) => d.epic));
  const setIndex = (epics: Iterable<number>) => rt.records.updateRepoRecord(repoConfig, (d) => { d.epicStalls = [...new Set(epics)].sort((a, b) => a - b); });
  if (!(await setIndex([...(record.epicStalls ?? []), ...dueNow]))) { log.warn("Could not record the due epics' stall index; their stalls are not tracked this scan"); return; }
  for (const d of due) {
    const parses = (t?: string | null): t is string => typeof t === "string" && !Number.isNaN(Date.parse(t));
    try {
      await reportStall(rt, home, {
        issue: d.epic, cause: "epic-unanswered", eventAt: d.after && parses(d.afterClosedAt) ? d.afterClosedAt : d.approvedAt,
        affected: [`${config.epicRepo}#${d.epic}`], resolver: config.unstickEscalationOwner ?? "EM",
        nextAction: d.stalled ? `build or finish the untouched card: ${d.after}` : "break the epic down: file its next wave of child issues",
        resumptionCondition: d.stalled ? "the card is touched or closed" : "a child of the epic is filed, or the epic leaves the due list",
      });
    } catch (err) {
      log.warn(`Could not report the stall of due epic #${d.epic}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const now = new Date().toISOString();
  for (const epic of heldEpics(record)) if (!dueNow.has(epic)) await resolveStall(rt, home, epic, "epic-unanswered", now);
  await setIndex(dueNow);
}

/**
 * The handoff-stall index, widened once for a batch of give-ups before any is reported: one write however many, so the
 * cost is linear in the batch. A restart or a closed issue never leaves a stall nobody can find. Dark without the flag.
 */
async function widenHandoffIndex(rt: ForemanRuntime, repoConfig: RepoConfig, known: Set<number>, issues: Iterable<number>): Promise<void> {
  if (!stallClockEnabled()) return;
  const fresh = [...new Set(issues)].filter((n) => n >= 1 && !known.has(n));
  if (fresh.length === 0) return;
  if (await rt.records.updateRepoRecord(repoConfig, (d) => { d.handoffStalls = [...new Set([...(d.handoffStalls ?? []), ...fresh])].sort((a, b) => a - b); })) for (const n of fresh) known.add(n);
}

/**
 * Stage stalls (stage-stalls.ts): each open card the work source shows at a ruled stage holds a stall of that stage's
 * cause, opened on the first pass that sees it there and resolved on the first that sees it elsewhere or closed; the
 * sweep raises it past the bound. The repo record's `stageStalls` index finds a closed card's stall, which no list
 * shows; a card is indexed before its stall is reported, so none is ever unfindable. Runs only when the open issues
 * and their stages were both read; dark without the flag. Anything unreadable is left for the next pass.
 *
 * Returns `loaded` with every card whose stall it resolved read again: resolving drops the stall's `stalled`
 * question, and a record read before that would put the question back and deliver it.
 */
async function trackStageStalls(rt: ForemanRuntime, repoConfig: RepoConfig, config: AgentConfig, open: ReadonlySet<number> | null, loaded: IssueRecords, repoRecord: RepoRecord | null, log: Logger): Promise<IssueRecords> {
  if (!stallClockEnabled() || !open) return loaded;
  let stages: Map<number, StageOrDone>;
  const held = new Set<number>();
  try {
    const source = workSourceFor(repoConfig);
    const items = await source.snapshot(repoConfig, log);
    stages = new Map(items.map((i) => [i.item.issueNumber, i.stage]));
    if (source.pickupHold) {
      for (const [n, s] of stages) if (s === "approved" && await source.pickupHold(repoConfig, n)) held.add(n);
    }
  } catch (err) {
    log.warn(`Could not read stages for the stage stalls: ${err instanceof Error ? err.message : String(err)}`);
    return loaded;
  }
  // The picker's own occupancy: a build or revise session running, what its last pass found holding the build (gate 1,
  // an open feature PR; gate 2, a merge awaiting dev verification), or an open feature PR. A failed PR read is not
  // occupancy, so a read that keeps failing still stalls.
  let buildOccupied = rt.builds.isInFlight(repoConfig.name) || rt.memory.buildHeldBy.has(repoConfig.name);
  if (!buildOccupied && [...stages.values()].includes("approved")) {
    try { buildOccupied = (await codeHost().findOpenFeaturePR(repoConfig)) !== null; }
    catch (err) { log.warn(`Could not read the open feature PR for the stage stalls: ${err instanceof Error ? err.message : String(err)}`); }
  }
  // A merged release in a wait the SRE timed is not stalled. Releases that cannot be read are not a wait, so a read
  // that keeps failing still stalls.
  let waiting = new Set<number>();
  if ([...stages.values()].includes("releasing")) {
    try { waiting = releaseWaits((await rt.releases.loadReleases(repoConfig, log))?.releases ?? [], Date.now()); }
    catch (err) { log.warn(`Could not read the releases for the stage stalls: ${err instanceof Error ? err.message : String(err)}`); }
  }
  const indexed = new Set(repoRecord?.stageStalls ?? []);
  const gone = [...indexed].filter((n) => !open.has(n));
  const closed = gone.length > 0 ? await rt.records.loadIssueRecords(repoConfig, gone) : null;
  const unreadable = [...loaded.unavailable, ...(closed?.unavailable ?? [])].filter((n) => indexed.has(n));
  const plan = planStageStalls(
    stages,
    new Map([...loaded.records].map(([n, r]) => [n, r.stalls])),
    new Map([...(closed?.records ?? [])].map(([n, r]) => [n, r.stalls])),
    unreadable,
    repoConfig.githubRepo,
    buildOccupied,
    held,
    waiting,
    new Set([...loaded.records].filter(([n, r]) => gateAnswered(n, r.unstick, repoConfig.github.shippedDarkLabel)).map(([n]) => n)),
  );
  const now = new Date().toISOString();
  const index = new Set(plan.index);
  const resolved = new Set<number>();
  for (const { issue, cause } of plan.resolve) {
    let ok = false;
    try { ok = await resolveStall(rt, repoConfig, issue, cause, now); }
    catch (err) { log.warn(`Could not resolve the ${cause} stall on #${issue}: ${err instanceof Error ? err.message : String(err)}`); }
    if (ok) resolved.add(issue);
    else index.add(issue); // unresolved: the index keeps it so the next pass finds it again
  }
  const same = index.size === indexed.size && [...index].every((n) => indexed.has(n));
  // Index first: a stall reported on a card the index does not hold would be lost once the card closes.
  const indexSaved = same || await rt.records.updateRepoRecord(repoConfig, (d) => { d.stageStalls = index.size > 0 ? [...index].sort((a, b) => a - b) : undefined; });
  for (const { holder, cause, cards } of plan.own) {
    let ok = false;
    try { ok = await nameAffected(rt, repoConfig, holder, cause, cards.map((c) => `${repoConfig.githubRepo}#${c.issue}`)); }
    catch (err) { log.warn(`Could not name ${cards.map((c) => `#${c.issue}`).join(", ")} in the ${cause} stall on #${holder}: ${err instanceof Error ? err.message : String(err)}`); }
    if (ok) for (const c of cards) log.info(`stage-stall owner #${c.issue} ${c.stage} -> ${repoConfig.githubRepo}#${holder}:${cause}`);
  }
  if (!indexSaved) log.warn("Could not save the stage-stall index; no stage stall is reported this pass");
  else for (const { issue, rule } of plan.report) {
    try {
      await reportStall(rt, repoConfig, {
        issue, cause: rule.cause, eventAt: now, affected: [`${repoConfig.githubRepo}#${issue}`],
        resolver: rule.resolver === "EM" ? config.unstickEscalationOwner ?? "EM" : rule.resolver,
        nextAction: rule.nextAction, resumptionCondition: rule.resumptionCondition,
      });
      log.info(`stage-stall owner #${issue} ${stages.get(issue)} -> ${repoConfig.githubRepo}#${issue}:${rule.cause}`);
    } catch (err) {
      log.warn(`Could not report the ${rule.cause} stall on #${issue}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const reread = [...resolved].filter((n) => loaded.records.has(n));
  if (reread.length === 0) return loaded;
  const fresh = await rt.records.loadIssueRecords(repoConfig, reread);
  const records = new Map(loaded.records);
  const unavailable = new Set(loaded.unavailable);
  for (const n of reread) {
    const r = fresh.records.get(n);
    if (r) records.set(n, r);
    else { records.delete(n); unavailable.add(n); } // unreadable now: left alone this pass, like any unread record
  }
  return { records, unavailable };
}

/** A handoff the pass gave up on: the stall starts when the question first appeared. Issue 0 and `stalled` are never reported. */
async function reportGiveUp(rt: ForemanRuntime, repoConfig: RepoConfig, config: AgentConfig, log: Logger, c: UnstickCandidate, entry: Pick<UnstickEntry, "since">, known: Set<number>): Promise<void> {
  if (c.issue < 1 || c.kind === "stalled" || !stallClockEnabled()) return;
  try {
    await widenHandoffIndex(rt, repoConfig, known, [c.issue]);
    await reportStall(rt, repoConfig, {
      issue: c.issue, cause: "handoff-gave-up", eventAt: entry.since, affected: [`${repoConfig.githubRepo}#${c.issue}`],
      resolver: config.unstickEscalationOwner ?? "EM", nextAction: `take ${c.kind}: the EM handoff gave up`,
      resumptionCondition: `the ${c.kind} question stops standing on the issue`, evidence: c.reason.slice(0, 200),
    });
  } catch (err) {
    log.warn(`Could not report the handoff stall on #${c.issue}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Drop each standing `unlinked-fix` question whose premise is gone, from the record and from `loaded`, so no call is made
 * on it and the stall sweep below finds nothing standing on its issue (slashbin-ai-foreman#397). Without this the question
 * stood until its item closed, and the EM was asked, then a `handoff-gave-up` stall opened, on something nobody could
 * truthfully answer. Never raises anything: a fact that cannot be read keeps the question.
 */
async function withdrawStaleUnlinkedFixes(rt: ForemanRuntime, repoConfig: RepoConfig, config: AgentConfig, issues: Awaited<ReturnType<CodeHost["getOpenIssues"]>> | null, loaded: IssueRecords, log: Logger): Promise<void> {
  const standing: Array<{ n: number; key: string; holder: number }> = [];
  for (const [n, r] of loaded.records) {
    for (const [key, e] of Object.entries(r.unstick ?? {})) {
      const holder = e.kind === "unlinked-fix" ? Number(e.tag) : NaN;
      if (Number.isInteger(holder)) standing.push({ n, key, holder });
    }
  }
  if (standing.length === 0) return;
  let relations: Awaited<ReturnType<CodeHost["relationsOf"]>> = new Map();
  try {
    relations = await codeHost().relationsOf(repoConfig, [...new Set(standing.map((s) => s.n))], log);
  } catch (err) {
    log.warn(`unlinked-fix premises: relations not read (${(err instanceof Error ? err.message : String(err)).split("\n")[0]}); only the hold is checked`);
  }
  // The held verification, read afresh from the board and the records, so it does not wait on a build pass that may not run:
  // the merged open issues, as implement reads them (`devVerifyHolding`). Unreadable board: unknown, the question stays.
  // A check-defect release or a switch-off is left out, which only keeps a question that implement would already have dropped.
  const held = issues
    ? devVerifyHolding(issues.filter((i) => codeHost().hasLabel(i, repoConfig.lifecycleLabels.prMerged)).map((i) => i.number), fieldTable(loaded, "verifyHeld"), config.backoff.verifyRetry.maxAttempts, fieldTable(loaded, "stalls"))
    : undefined;
  for (const { n, key, holder } of standing) {
    if (unlinkedFixPremise(holder, held, relations.get(n))) continue;
    if (!await mutate(rt, repoConfig, n, (table) => { delete table[key]; })) continue;
    delete loaded.records.get(n)!.unstick?.[key];
    log.info(`#${n}: the unlinked-fix question about #${holder} is withdrawn — its premise no longer holds`);
  }
}

/**
 * Release each reconcile `dead-zone` hold whose issue has left the dead zone: it now carries `pr merged` or a later lifecycle
 * label (`pr approved`, `ready for prod release`, `release pending`, `prod verification held`, `ready to close`). Reconcile
 * raises the hold when recovery's label write fails, but a later recovery that succeeds is only a transition, so the hold
 * stood on a card the verify stage had already moved on: the EM was asked about it four times and a `handoff-gave-up` stall
 * opened on nothing (2026-12-17). Same release as a closed PR's hold: `unblocked` when no other blocker stands, else only
 * this question is dropped. The give-up stall opened on this question resolves here too, in the same pass: the sweep below
 * resolves a give-up stall only when no question at all stands unanswered, and the stage the card moved to may raise its own.
 *
 * The release stage raises `dead-zone` as well, for a release read that keeps failing (`noteReleaseRead`); that hold's
 * premise is `releaseReadHeld`, which only a working read clears, so an issue still carrying it is never released here.
 * An unreadable board keeps the hold.
 */
async function releaseLeftDeadZones(rt: ForemanRuntime, repoConfig: RepoConfig, issues: Awaited<ReturnType<CodeHost["getOpenIssues"]>> | null, loaded: IssueRecords, log: Logger): Promise<void> {
  if (!issues) return;
  const labels = repoConfig.lifecycleLabels;
  const onward = [labels.prMerged, labels.prApproved, labels.readyForProd, labels.releasePending, labels.prodVerifyHeld, labels.readyToClose].filter(Boolean);
  const byNumber = new Map(issues.map((i) => [i.number, i]));
  for (const [n, r] of loaded.records) {
    const table = r.unstick ?? {};
    const key = unstickKey(n, "dead-zone");
    if (!table[key] || r.releaseReadHeld) continue;
    const issue = byNumber.get(n);
    if (!issue || !onward.some((l) => codeHost().hasLabel(issue, l))) continue;
    const gaveUp = unstickKey(n, "stalled", "handoff-gave-up");
    const others = Object.entries(table).some(([k, e]) => k !== key && k !== gaveUp && lifecycleOf(e.kind) === "blocker");
    if (others) {
      if (!await mutate(rt, repoConfig, n, (t) => { delete t[key]; })) continue;
      delete r.unstick?.[key];
      log.info(`#${n}: the dead-zone hold is dropped — the issue has advanced; another hold still stands`);
    } else {
      await emit(rt, { kind: "unblocked", item: itemOf(repoConfig, n), reason: "unblocked: the issue left the dead zone (its lifecycle label moved on) — the dead-zone hold is over" }, repoConfig, log);
      delete r.unstick;
      log.info(`#${n}: released — the issue left the dead zone`);
    }
    const stall = unresolvedStalls(r.stalls).find((st) => st.cause === "handoff-gave-up");
    if (!stall || !stall.nextAction.startsWith("take dead-zone:")) continue;
    try {
      if (await resolveStall(rt, repoConfig, n, "handoff-gave-up", new Date().toISOString())) {
        r.stalls = { ...r.stalls, "handoff-gave-up": { ...stall, state: "resolved", resolvedAt: new Date().toISOString() } };
      }
    } catch (err) {
      log.warn(`Could not resolve the dead-zone give-up stall on #${n}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/**
 * Release each PR hold (`revision-stalemate`, `revision-exhausted`, `needs-ruling`) whose PR is no longer open. Those
 * holds clear only from the PR (a push, a ruling), so a merge or a close left them standing: the card stayed in Blocked
 * after the work shipped and the EM was asked again about a question nobody could answer (2026-11-28, a docs card). With no
 * other blocker standing on the issue, the release is an `unblocked` event, which moves the card back to the column its
 * labels call for and clears the question; otherwise only this question is dropped. An unreadable PR keeps the hold.
 */
async function releaseClosedPrHolds(rt: ForemanRuntime, repoConfig: RepoConfig, loaded: IssueRecords, log: Logger): Promise<void> {
  const openByPr = new Map<number, boolean | null>();
  for (const [n, r] of loaded.records) {
    const table = r.unstick ?? {};
    const gone: string[] = [];
    const prs = new Set<number>();
    for (const [key, e] of Object.entries(table)) {
      const pr = prHoldPr(e);
      if (pr === null) continue;
      if (!openByPr.has(pr)) openByPr.set(pr, await codeHost().isPrOpen(repoConfig.githubRepo, pr, repoConfig.repoPath));
      if (openByPr.get(pr) === false) { gone.push(key); prs.add(pr); }
    }
    if (gone.length === 0) continue;
    // The give-up stall is derived from these holds (it opens when the EM handoff on one gives up), so it is not another
    // blocker: counting it dropped the hold without an `unblocked`, the stall then resolved, and the card stayed Blocked.
    const gaveUp = unstickKey(n, "stalled", "handoff-gave-up");
    const others = Object.entries(table).some(([key, e]) => !gone.includes(key) && key !== gaveUp && lifecycleOf(e.kind) === "blocker");
    const names = [...prs].map((p) => `PR #${p}`).join(", ");
    if (others) {
      if (!await mutate(rt, repoConfig, n, (t) => { for (const key of gone) delete t[key]; })) continue;
      for (const key of gone) delete r.unstick?.[key];
      log.info(`#${n}: the hold on ${names} is dropped — the PR is no longer open; another hold still stands`);
      continue;
    }
    await emit(rt, { kind: "unblocked", item: itemOf(repoConfig, n), reason: `unblocked: ${names} is no longer open (merged or closed) — its hold is over` }, repoConfig, log);
    delete r.unstick;
    log.info(`#${n}: released — ${names} is no longer open, so its hold is over`);
  }
}

/**
 * `items` in ascending `ms` order, equal keys kept in input order, in linear time: a three-pass LSD radix sort on 16-bit
 * digits of a non-negative epoch-millisecond key (2^48 ms reaches the year 10889). An unparseable key sorts first.
 */
export function stableByTime<T>(items: T[], ms: (item: T) => number): T[] {
  const keys = items.map((it) => { const k = ms(it); return Number.isFinite(k) && k > 0 ? Math.min(Math.floor(k), 2 ** 48 - 1) : 0; });
  let order = items.map((_, i) => i);
  for (let shift = 0; shift < 48; shift += 16) {
    const digit = (i: number) => Math.floor(keys[i] / 2 ** shift) % 65536;
    const count = new Uint32Array(65537);
    for (const i of order) count[digit(i) + 1]++;
    for (let d = 1; d <= 65536; d++) count[d] += count[d - 1];
    const next = new Array<number>(order.length);
    for (const i of order) next[count[digit(i)]++] = i;
    order = next;
  }
  return order.map((i) => items[i]);
}

/** Returns how many EM calls this pass made. Never throws. */
export async function tryUnstick(
  rt: ForemanRuntime,
  repoConfig: RepoConfig,
  config: AgentConfig,
  base: Logger,
  cycleNumber: number,
  deps: { comment?: CodeHost["commentOnIssue"]; shutdownRequested?: () => boolean; passBudgetMs?: number; now?: () => number } = {},
): Promise<number> {
  const clock = deps.now ?? Date.now;
  const passStarted = clock();
  const budgetMs = deps.passBudgetMs ?? UNSTICK_PASS_BUDGET_MS;
  let budgetSpent = false;
  const unsticker = roleFor("unstick", config);
  if (!unsticker) return 0;
  const repoName = repoConfig.name;
  const log = base.child({ cycle: cycleNumber, repo: repoName, phase: "unstick" });
  try {
    // The issues this pass looks at: the repo's open ones. When GitHub cannot be read there are none, and the
    // pass keeps to what is held in state (the questions about no issue) and prunes nothing it cannot see.
    let issues: Awaited<ReturnType<CodeHost["getOpenIssues"]>> | null = null;
    if (!isUpstreamBlocked("github")) {
      try {
        issues = await codeHost().getOpenIssues(repoConfig.githubRepo, repoConfig.repoPath, log);
      } catch (err) {
        log.warn(`Could not read open issues for the unstick pass: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const open = issues ? new Set(issues.map((i) => i.number)) : null;
    // An issue whose record cannot be read is not an issue with nothing stuck: it is left alone this pass.
    await raiseDecompose(rt, repoConfig, config, unsticker, log);
    // The epics' stalls live on the epic repo's own records, under the epic's number.
    const repoRecord = await rt.records.loadRepoRecord(repoConfig);
    const epics = heldEpics(repoRecord);
    const home = epicHome(repoConfig, config);
    // Stalls past their bound are raised once (`stalled`) before this pass reads the questions back. Dark: a no-op without FOREMAN_STALL_CLOCK.
    if (issues) {
      try {
        await sweepStalls(rt, repoConfig, new Date().toISOString(), issues.map((i) => i.number), log);
        if (home && epics.length > 0) await sweepStalls(rt, home, new Date().toISOString(), epics);
      }
      catch (err) { log.warn(`Stall sweep failed: ${err instanceof Error ? err.message : String(err)}`); }
    }
    // The repo's own record holds the questions about no issue; unreadable, none of them is touched this pass.
    const loaded = await trackStageStalls(rt, repoConfig, config, open, await rt.records.loadIssueRecords(repoConfig, new Set(open ?? [])), repoRecord, log);
    // The epics' own records: their `stalled` questions are delivered from here, to the epic's repo and number.
    const epicLoaded = home && epics.length > 0 ? await rt.records.loadIssueRecords(home, new Set(epics)) : null;
    await withdrawStaleUnlinkedFixes(rt, repoConfig, config, issues, loaded, log);
    await releaseClosedPrHolds(rt, repoConfig, loaded, log);
    await releaseLeftDeadZones(rt, repoConfig, issues, loaded, log);
    const homeOf = new Map<UnstickCandidate, RepoConfig>();
    const epicCandidates: UnstickCandidate[] = [];
    for (const r of epicLoaded?.records.values() ?? []) {
      for (const e of Object.values(r.unstick ?? {})) {
        if (!EVENT_KINDS.has(e.kind)) continue;
        const c: UnstickCandidate = { issue: e.issue, kind: e.kind, reason: e.reason, ...(e.tag ? { tag: e.tag } : {}) };
        epicCandidates.push(c);
        homeOf.set(c, home!);
      }
    }
    const candidates: UnstickCandidate[] = derivedCandidates({
      verifyHeld: fieldTable(loaded, "verifyHeld"),
      skipped: fieldTable(loaded, "skipped"),
    }, {
      verifyMaxAttempts: config.backoff.verifyRetry.maxAttempts,
      isDeployFailureHold,
    });

    // The release gate is read off the board, not off state: an issue at
    // `pr approved` (and not yet `ready for prod release`) waits on the EM's
    // outcome gate.
    if (issues) {
      const { prApproved, readyForProd } = repoConfig.lifecycleLabels;
      for (const i of issues) {
        if (codeHost().hasLabel(i, prApproved) && !codeHost().hasLabel(i, readyForProd)) {
          // Our own policy hold adds `blocked`; that label is not a new question while the entry is held on it.
          const heldOnIt = loaded.records.get(i.number)?.unstick?.[unstickKey(i.number, "release-gate")]?.status === "held";
          const names = i.labels.map((l) => l.name).filter((n) => !(heldOnIt && n === repoConfig.github.blockedLabel));
          // The EM answers where a grant can live (`grantState`); the Foreman only carries its answer in the reason.
          // One call per issue, in turn. No answer keeps the last reason, so a flaky read is not a new question.
          const grantState = unsticker.grantState ? await unsticker.grantState(repoConfig, config, i.number, log) : null;
          const prior = loaded.records.get(i.number)?.unstick?.[unstickKey(i.number, "release-gate")];
          // `**Release not before:** YYYY-MM-DD` in the issue body holds the release until that UTC date; the reason carries it
          // while ahead, so the date arriving re-calls the gate. Unreadable body: undefined keeps the prior reason's part.
          let notBefore: string | null | undefined;
          try { notBefore = releaseNotBefore(await codeHost().readIssueBody(repoConfig, i.number)); } catch { notBefore = undefined; }
          const reason = releaseGateCandidateReason(names, grantState, prior?.reason, notBefore);
          candidates.push({ issue: i.number, kind: "release-gate", reason });
        }
      }
    }

    // Event-kind entries are candidates for as long as they stand.
    const standingQuestions = [...loaded.records.values()].flatMap((r) => Object.values(r.unstick ?? {})).concat(Object.values(repoRecord?.unstick ?? {}));
    for (const e of standingQuestions) {
      if (EVENT_KINDS.has(e.kind) && !storedAsReceipt(e)) candidates.push({ issue: e.issue, kind: e.kind, reason: e.reason, ...(e.tag ? { tag: e.tag } : {}) });
    }

    const live = new Set(candidates.map((c) => unstickKey(c.issue, c.kind, c.tag)));
    const now = new Date().toISOString();
    // One write per issue (and one for the repo's own questions). A derived question ends with its condition;
    // an event question ends when its issue is no longer open, which a record of an open issue never shows.
    // Grouped once by issue: a scan of every candidate per issue is O(issues x candidates).
    const byIssue = new Map<number, UnstickCandidate[]>();
    for (const c of candidates) (byIssue.get(c.issue) ?? byIssue.set(c.issue, []).get(c.issue)!).push(c);
    const issuesInPlay = new Set<number>([0, ...loaded.records.keys(), ...byIssue.keys()]);
    for (const n of issuesInPlay) {
      if (n === 0 ? repoRecord === null : loaded.unavailable.has(n)) continue;
      const mine = byIssue.get(n) ?? [];
      await mutate(rt, repoConfig, n, (table, receipts) => {
        // A notice already taken, or an answered breakdown question, is a receipt and not a standing question: this
        // is also the move of the entries stored before receipts held them (EM#2501).
        for (const [key, e] of Object.entries(table)) {
          if (storedAsReceipt(e)) { receipts[key] ||= e.lastCallAt ?? now; delete table[key]; }
        }
        for (const [key, at] of Object.entries(receipts)) if (Date.parse(now) - Date.parse(at) > RECEIPT_KEEP_MS) delete receipts[key];
        for (const [key, e] of Object.entries(table)) if (!EVENT_KINDS.has(e.kind) && !live.has(key)) delete table[key];
        for (const c of mine) {
          const key = unstickKey(c.issue, c.kind, c.tag);
          table[key] = openEntry(table[key], c, now);
        }
      });
    }

    // A handoff stall ends when no question stands on its issue any more (the hold cleared, or the issue closed) or the
    // EM answered the standing one for good: it declined, or it escalated after the Foreman's own give-up notice (the
    // notice stamps `gaveUpAt`; a later call is the EM's). The index finds a closed issue's stall, which no list shows.
    // Dark without the flag: nothing is resolved and the index is left exactly as it stands.
    const known = new Set<number>(repoRecord?.handoffStalls ?? []);
    if (stallClockEnabled()) {
      const indexed = new Set(known);
      const stale = [...indexed].filter((n) => !loaded.records.has(n));
      const extra = stale.length > 0 ? await rt.records.loadIssueRecords(repoConfig, new Set(stale)) : null;
      const answered = (n: number, c: UnstickCandidate) => {
        const e = (loaded.records.get(n)?.unstick ?? {})[unstickKey(c.issue, c.kind, c.tag)];
        if (!e || e.reason !== c.reason) return false;
        // A delivered handoff is not a stall (#385): the give-up stalls the old watch opened on a release gate resolve.
        // The old watch gave up on a delivered gate only after recalling it, so an `escalated` entry with recalls was a delivery.
        if (lifecycleOf(c.kind) === "handoff" && (e.status === "invoked" || (e.status === "escalated" && (e.recalls ?? 0) > 0))) return true;
        if (e.status === "declined" || e.status === "escalated") return !e.gaveUpAt || (!!e.lastCallAt && Date.parse(e.lastCallAt) > Date.parse(e.gaveUpAt));
        return false;
      };
      const stalled = new Set<number>(indexed);
      for (const [n, r] of [...loaded.records, ...(extra?.records ?? [])]) {
        if (!unresolvedStalls(r.stalls).some((st) => st.cause === "handoff-gave-up")) { stalled.delete(n); continue; }
        stalled.add(n);
        if ((byIssue.get(n) ?? []).some((c) => c.kind !== "stalled" && !answered(n, c))) continue;
        await resolveStall(rt, repoConfig, n, "handoff-gave-up", now);
        stalled.delete(n);
      }
      // An index entry whose record could not be read stays: the next pass tries again.
      for (const n of stale) if (extra?.unavailable.has(n)) stalled.add(n);
      if (stalled.size !== indexed.size || [...stalled].some((n) => !indexed.has(n))) {
        if (await rt.records.updateRepoRecord(repoConfig, (d) => { d.handoffStalls = stalled.size > 0 ? [...stalled].sort((a, b) => a - b) : undefined; })) {
          known.clear();
          for (const n of stalled) known.add(n);
        }
      }
    }

    let calls = 0;
    const policy = { maxAttempts: UNSTICK_MAX_ATTEMPTS, handoff: config.backoff.handoff };
    // Each step is read first, so the give-ups are indexed in one write before any is reported.
    const plan: Array<{ c: UnstickCandidate; key: string; where: RepoConfig; entry: UnstickEntry; step: ReturnType<typeof nextStep> }> = [];
    const all = [...candidates, ...epicCandidates];
    const loadedEntries = new Map<UnstickCandidate, UnstickEntry | undefined>();
    for (const c of all) loadedEntries.set(c, await entryOf(rt, homeOf.get(c) ?? repoConfig, c.issue, unstickKey(c.issue, c.kind, c.tag)));
    const stillBlocked = await blockedHeldQuestions(all, loadedEntries, homeOf, repoConfig, log);
    for (const c of all) {
      const key = unstickKey(c.issue, c.kind, c.tag);
      const where = homeOf.get(c) ?? repoConfig;
      let entry = loadedEntries.get(c);
      // A policy hold ends when its blocked label is lifted: the unchanged question is asked again, nothing spent or lost.
      if (entry && entry.status === "held" && entry.reason === c.reason && c.issue > 0 && !stillBlocked.get(where)?.has(c.issue)) {
        await mutate(rt, where, c.issue, (table) => { const cur = table[key]; if (cur && cur.status === "held" && cur.reason === c.reason) table[key] = { ...cur, status: "pending" }; });
        entry = { ...entry, status: "pending" };
        log.info(`#${c.issue}: the policy-block hold on the ${c.kind} question was lifted, asking again`);
      }
      if (entry) plan.push({ c, key, where, entry, step: nextStep(entry, c, Date.now(), policy) });
    }
    // Never-asked questions first, then the asked ones least recently asked first, ties in candidate order: with the
    // pass budget, a question whose calls keep failing or timing out never holds the head of the queue, and every
    // question is reached in turn (EM#4078). Linear: a stable radix order on the call time, no comparison sort.
    {
      const fresh = plan.filter((p) => !p.entry.lastCallAt);
      const asked = stableByTime(plan.filter((p) => p.entry.lastCallAt), (p) => Date.parse(p.entry.lastCallAt!));
      plan.splice(0, plan.length, ...fresh, ...asked);
    }
    // A call that fails for the last time also gives up; indexing it ahead leaves at worst an entry with no stall,
    // which the next pass's clearing drops.
    const mayGiveUp = (p: (typeof plan)[number]) => p.step === "give-up" || (p.step === "call" && p.entry.attempts + 1 >= UNSTICK_MAX_ATTEMPTS);
    await widenHandoffIndex(rt, repoConfig, known, plan.filter((p) => p.where === repoConfig && mayGiveUp(p)).map((p) => p.c.issue));
    for (const { c, key, where, entry, step } of plan) {
      if (step === "wait") continue;
      if (step === "give-up") {
        await giveUpHandoff(rt, where, config, log, c, key, entry, deps, known);
        continue;
      }
      // A shutdown is under way: no new EM session. The candidates not asked stay in the entry table for the next daemon,
      // so the drain waits for at most the call already running (#462).
      if ((deps.shutdownRequested ?? isShutdownRequested)()) {
        log.info("Shutdown requested: no further EM unstick calls this pass");
        break;
      }
      // The pass's budget is spent: no new EM session, so the next pass (and its decompose scan) is not starved. A
      // give-up still runs: it starts no session.
      if (clock() - passStarted >= budgetMs) {
        if (!budgetSpent) log.info(`Unstick pass budget of ${Math.round(budgetMs / 60_000)} min spent: the questions not asked wait for the next pass`);
        budgetSpent = true;
        continue;
      }
      // The EM's runner is paused by a refusal (this pass, an earlier one, another repo's): no call until it lifts.
      if (!tryAcquire(EM_UPSTREAM)) continue;
      const outcome: UnstickOutcome = await asActiveRun(repoName, "recorded", (signal) => unsticker.unstick(where, config, c.issue, c.kind, c.reason, log,
        signal, transcript(repoConfig, `${c.kind}-${c.issue}`, cycleNumber)));
      calls++;
      const refused = outcome.kind === "refused" ? outcome : undefined;
      reportRunResult(EM_UPSTREAM, !!refused, refused?.detail, refused?.resetAtMs);
      log.info(`EM unstick ${repoConfig.githubRepo}#${c.issue} (${c.kind}): ${outcome.kind}${outcome.detail ? ` — ${outcome.detail.slice(0, 200)}` : ""}`);
      // The EM may have linked an issue to the PR: the review stage must read it live, not from the snapshot before the answer.
      if (c.kind === "unlinked-pr") codeHost().forgetOpenPrs(where.githubRepo);
      let spent: UnstickEntry | undefined;
      await mutate(rt, where, c.issue, (table, receipts) => {
        const cur = table[key];
        // The reason changed while the call ran: it is a new question, answered next pass.
        if (!cur || cur.reason !== c.reason) return;
        table[key] = applyOutcome(cur, outcome, Date.now(), config.backoff.upstream);
        // A notice the EM took, or an answered breakdown question, leaves a receipt and no entry (EM#2501).
        if (outcomeAsReceipt(table[key]!)) {
          receipts[key] = table[key]!.lastCallAt ?? new Date().toISOString();
          delete table[key];
          return;
        }
        // The first burst just ran out: the one give-up notice. A re-arm call after it never says so again.
        if (outcome.kind === "failed" && table[key]!.attempts === UNSTICK_MAX_ATTEMPTS && !table[key]!.gaveUpAt) spent = table[key];
      });
      // A policy block: the card is labelled and told why, once; the question is not asked again until its reason changes.
      if (outcome.kind === "held") {
        if (c.issue > 0) {
          try { await writeProgress(where, itemOf(where, c.issue), { add: [where.github.blockedLabel] }, "policy block", log); } catch (err) { log.warn(`#${c.issue}: could not label it ${where.github.blockedLabel} after a policy block: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`); }
          try {
            await (deps.comment ?? codeHost().commentOnIssue)(where, c.issue, [
              "**Foreman: stopped: Claude policy block**", "",
              `The EM's run on this hold (\`${c.kind}\`) was blocked by Claude's safety layer: ${outcome.detail}`, "",
              "It was not retried and no attempt was spent. The EM or a person decides whether to rephrase, split or drop it, then removes the `blocked` label: the unchanged question is asked again once it is gone (or sooner, if its reason changes). Other cards and repos keep running.",
            ].join("\n"));
          } catch (err) { log.warn(`Could not post the policy-block comment on #${c.issue}: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`); }
        }
        continue;
      }
      // The runner is out of tokens or rate-limited: reportRunResult paused it, so the calls left wait for the reset.
      if (refused) {
        log.warn(`EM unstick refused by its runner — no attempt spent; EM calls paused until the limit lifts`);
        continue;
      }
      // The attempt that spends the last call: say so once, on the issue. Stored
      // `escalated`, an unchanged reason never comments again; if the post
      // fails the entry stays `failed` at the cap (no retry, no throw).
      // Issue 0 is a repo-level hold with no issue to comment on. With no
      // `unstickEscalationOwner` there is nobody to mention: the entry stays
      // `failed` at the cap, as for a failed post, and the log says why.
      if (spent) {
        await reportGiveUp(rt, where, config, log, c, spent, known);
        const owner = config.unstickEscalationOwner;
        const markNoticed = () => mutate(rt, where, c.issue, (table) => {
          const cur = table[key];
          if (cur && cur.reason === c.reason) table[key] = { ...cur, gaveUpAt: new Date().toISOString() };
        });
        if (c.issue <= 0 || !owner) {
          // Nothing to comment on (a repo-level alert) or nobody to mention: say so in the log, once. The question stays
          // `failed` and is asked again on the re-arm back-off.
          log.warn(`EM unstick ${repoConfig.githubRepo}#${c.issue} (${c.kind}): EM unreachable after ${UNSTICK_MAX_ATTEMPTS} calls — ${owner ? "no issue to comment on" : "no unstickEscalationOwner configured, so nobody is mentioned"}; it is asked again on a back-off of ${Math.round(SPENT_QUESTION_REARM.baseMs / 3_600_000)} h up to ${Math.round(SPENT_QUESTION_REARM.capMs / 3_600_000)} h`);
          await markNoticed();
        } else {
          try {
            await (deps.comment ?? codeHost().commentOnIssue)(where, c.issue, unstickGiveUpComment(owner, spent));
            await mutate(rt, where, c.issue, (table) => {
              const cur = table[key];
              if (cur && cur.reason === c.reason) table[key] = { ...cur, status: "escalated", gaveUpAt: new Date().toISOString() };
            });
            log.warn(`EM unstick ${repoConfig.githubRepo}#${c.issue} (${c.kind}): EM unreachable after ${UNSTICK_MAX_ATTEMPTS} calls — escalated to @${owner}`);
          } catch (err) {
            log.warn(`Could not post the unstick give-up comment on #${c.issue}: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
          }
        }
      }
    }
    return calls;
  } catch (err) {
    log.warn(`Unstick pass failed: ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  }
}

/**
 * A handoff made again and again that never moved the issue: tell the
 * escalation owner once (stored `escalated`, so an unchanged reason never
 * comments again). Issue 0 has nowhere to comment and, like no configured
 * owner, is only logged; `gaveUpAt` stops it being reported every pass.
 */
async function giveUpHandoff(
  rt: ForemanRuntime, repoConfig: RepoConfig, config: AgentConfig, log: Logger,
  c: UnstickCandidate, key: string, entry: UnstickEntry, deps: { comment?: CodeHost["commentOnIssue"] }, known: Set<number>,
): Promise<void> {
  await reportGiveUp(rt, repoConfig, config, log, c, entry, known);
  const owner = config.unstickEscalationOwner;
  const what = `EM unstick ${repoConfig.githubRepo}#${c.issue} (${c.kind}): handed off ${entry.attempts} times since ${entry.since} and still stuck`;
  const mark = (fields: Partial<UnstickEntry>) => mutate(rt, repoConfig, c.issue, (table) => {
    const cur = table[key];
    if (cur && cur.reason === c.reason) table[key] = { ...cur, ...fields };
  });
  if (!owner || c.issue <= 0) {
    log.warn(`${what} — ${owner ? "no issue to comment on" : "no unstickEscalationOwner configured, so nobody is mentioned"}`);
    await mark({ gaveUpAt: new Date().toISOString() });
    return;
  }
  try {
    await (deps.comment ?? codeHost().commentOnIssue)(repoConfig, c.issue, handoffGiveUpComment(owner, entry));
    await mark({ status: "escalated", gaveUpAt: new Date().toISOString() });
    log.warn(`${what} — escalated to @${owner}`);
  } catch (err) {
    // Not marked: the next pass tries the comment again.
    log.warn(`Could not post the handoff give-up comment on #${c.issue}: ${err instanceof Error ? err.message.split("\n")[0] : String(err)}`);
  }
}
