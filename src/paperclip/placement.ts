// Placement: where a card goes and who holds it. `move` writes the card's
// status, holder and stage label from `paperclip.board`; it keeps the Foreman's
// blocks (the reason, the role, the stage they were made at, a pending ruling)
// in memory and in the block store across a restart; it defers a move that
// would cut across a run of the card's assignee; and it keeps the issue and
// stage labels. It owns those blocks and the label ids. The card index's state
// and the session holds reach it by constructor injection, never by import.

import { customerLabelsOf, ensureCustomerLabels, ensureIssueLabel, ensureStageLabels, findLabelByName, FOREMAN_BLOCKED_PREFIX, NO_CUSTOMER_LABEL, SESSION_STAGE, stageTarget, withCustomerLabels, withIssueLabel, withStage, type PaperclipBucket } from "./board.js";
import type { PaperclipStage } from "./config.js";
import type { PaperclipEnv } from "./env.js";
import type { IndexPort } from "./ports.js";
import {
  CARD_WRITES_PER_SNAPSHOT, ESCALATION_ACTION_PREFIX, LABEL_BLOCK_ACTION, PAPERCLIP_STEPS, RECEIVER_HOLD_ENTRY,
  type CardBlock, type CardBlockStore, type Holds, type PaperclipStepMove, type RowContent,
} from "./steps.js";

type Bucket = PaperclipBucket;

/** How long an absent or unread operator-hold label is trusted before it is looked up again. */
export const HOLD_LABEL_RETRY_MS = 5 * 60_000;

export class Placement {
  /** Task id → the last lifecycle stage the mirror placed it in, so a resumed card goes back there. */
  readonly rowStage = new Map<string, PaperclipStage>();
  /** Task id → why the Foreman blocked it, the unblock descriptor's action when it moves to `blocked`. */
  readonly blockedReason = new Map<string, string>();
  /** Task id → the role key that holds its Blocked card when it is not the stage's owner (`sre`: a failed dev deploy). */
  readonly blockedOwner = new Map<string, string>();
  /** Task id → the Paperclip user a card at the `blocked` stage is held by, from its issue's person-hold label (`personHoldLabels`), set each snapshot. */
  readonly personHolds = new Map<string, string>();
  /** A move a run of the card's assignee in flight deferred, retried at the next snapshot. */
  readonly deferredMoves = new Map<string, PaperclipStepMove>();
  /** Task id → the GitHub stage last seen for its issue, from the cycle snapshot. */
  readonly ghStage = new Map<string, PaperclipStage | "done">();
  /**
   * Task id → the GitHub stage its issue was at when the Foreman blocked it
   * (undefined: no snapshot yet). The block stands until the issue moves on,
   * so a snapshot never undoes a block the Foreman just made.
   */
  readonly blockedAt = new Map<string, PaperclipStage | "done" | undefined>();
  /** Task ids this process moved to Blocked because GitHub's blocked label said so. */
  readonly labelBlocked = new Set<string>();
  /** A card a seat's escalation blocked, and the GitHub stage it was first seen at. */
  readonly escalatedAt = new Map<string, string>();
  /** Cards Blocked for an EM scope ruling (`escalated`): no stage update at the hold's stage moves them. */
  readonly rulingHeld = new Set<string>();
  /** Blocks read back from the store at start, not made by this process. */
  readonly restoredBlocks = new Set<string>();
  /** Task id → the block last written to the store, as JSON, so an unchanged one is not rewritten. */
  private readonly savedBlocks = new Map<string, string>();
  /** True once the store's blocks have been read back; a failed read is retried at the next snapshot. */
  private blocksLoaded = false;
  private blocksLoading: Promise<boolean> | null = null;
  /** Task id → the reason its issue is held on GitHub, from the last snapshot's cards: what it says entering Blocked. */
  readonly holdAction = new Map<string, string>();
  /** Stage label key → the company's label id, or the lookup in flight; dropped on failure. */
  private stageLabelIds: Promise<Map<string, string> | null> | null = null;
  /** Customer label name (and the marker) -> id, or the lookup in flight; dropped on failure and on a reload. */
  private customerLabelIds: Promise<Map<string, string> | null> | null = null;
  private customerLabelKey = "";
  /** The registry failure last warned about, so one outage warns once. */
  private customerWarned: unknown;
  /** The company's `issue` label id, once ensured (undefined until a label write needed it). */
  private issueLabelId: string | undefined;
  /**
   * The operator-hold label's id (`operatorHoldLabel`): a string, null (unset, or the company has none), "unread"
   * (the lookup failed: every descriptor-less Blocked card is held, fail closed) or undefined (not looked up yet).
   */
  private holdLabel: string | null | "unread" | undefined;
  private holdLabelAt = 0;
  /** Cards confirmed to carry the issue label, so a sync reads and writes each once. */
  private readonly issueLabelled = new Set<string>();

  constructor(
    private readonly env: PaperclipEnv,
    private readonly blockStore: CardBlockStore | undefined,
    private readonly index: IndexPort,
    private readonly holds: Holds,
    /** Whether a run of the card's assignee is in flight (the session lease reads the board). */
    private readonly runInFlight: (id: string, target: Bucket | "done") => Promise<boolean>,
  ) {}

  /** A reloaded config may rename the labels: look them up again. */
  resetLabels(): void {
    this.stageLabelIds = null;
    this.customerLabelIds = null;
    this.issueLabelId = undefined;
    this.holdLabel = undefined;
  }

  /**
   * Look up the operator-hold label before holds are weighed. A found id is kept; an absent label or a failed
   * read is asked again after HOLD_LABEL_RETRY_MS, so a label made later (the escalation refuses an ask without
   * it) is seen without a restart.
   */
  async loadOperatorHoldLabel(now = Date.now()): Promise<void> {
    if (typeof this.holdLabel === "string" && this.holdLabel !== "unread") return;
    if (this.holdLabel !== undefined && now - this.holdLabelAt < HOLD_LABEL_RETRY_MS) return;
    const name = this.env.cfg.operatorHoldLabel;
    if (!name) { this.holdLabel = null; this.holdLabelAt = now; return; }
    const r = await this.env.safeCall("read labels", () => findLabelByName(this.env.client, name));
    this.holdLabel = r.ok ? r.value : "unread";
    this.holdLabelAt = now;
  }

  /**
   * True when a Blocked card waits on an operator's answer: it carries the operator-hold label, which the escalation
   * leaves with no unblock descriptor. With the label unread, a descriptor-less Blocked card is held (fail closed).
   */
  operatorHold(id: string): boolean {
    if (this.holdLabel === "unread") return !this.index.blockAction.has(id);
    if (typeof this.holdLabel !== "string") return false;
    return this.index.rowContent.get(id)?.labelIds?.includes(this.holdLabel) === true;
  }

  /**
   * Read back the blocks the last process put on its cards: the reason a re-move
   * to Blocked writes, the role that holds it, the stage it was made at and
   * whether it waits on a ruling. Without them a restart moved a needs-ruling
   * card back to the Foreman (its stage read as moved on), and handed a failed
   * deploy's card from the SRE to the EM.
   */
  ensureBlocks(): Promise<boolean> {
    if (!this.blockStore || this.blocksLoaded) return Promise.resolve(true);
    this.blocksLoading ??= this.restoreBlocks().finally(() => {
      this.blocksLoading = null;
    });
    return this.blocksLoading;
  }

  private async restoreBlocks(): Promise<boolean> {
    let blocks: Record<string, CardBlock> | null = null;
    try {
      blocks = (await this.blockStore?.load()) ?? null;
    } catch {
      blocks = null;
    }
    if (!blocks) return false;
    for (const [id, b] of Object.entries(blocks)) {
      if (!b || typeof b !== "object") continue;
      // A block this process already made is newer than the one read back.
      if (this.savedBlocks.has(id) || this.blockedReason.has(id) || this.blockedAt.has(id)) continue;
      if (typeof b.reason === "string") this.blockedReason.set(id, b.reason);
      if (typeof b.owner === "string") this.blockedOwner.set(id, b.owner);
      if ("at" in b) this.blockedAt.set(id, (b.at ?? undefined) as PaperclipStage | "done" | undefined);
      if (b.ruling === true) this.rulingHeld.add(id);
      this.restoredBlocks.add(id);
      this.savedBlocks.set(id, JSON.stringify(b));
    }
    this.blocksLoaded = true;
    return true;
  }

  /** Write card `id`'s block as the maps now hold it, or forget it; only on a change, never throws. */
  persistBlock(id: string): void {
    if (!this.blockStore) return;
    const reason = this.blockedReason.get(id);
    const owner = this.blockedOwner.get(id);
    const block: CardBlock | null = reason === undefined && owner === undefined && !this.blockedAt.has(id) && !this.rulingHeld.has(id) ? null : {
      ...(reason !== undefined ? { reason } : {}),
      ...(owner !== undefined ? { owner } : {}),
      ...(this.blockedAt.has(id) ? { at: this.blockedAt.get(id) ?? null } : {}),
      ...(this.rulingHeld.has(id) ? { ruling: true } : {}),
    };
    const json = block ? JSON.stringify(block) : null;
    if ((this.savedBlocks.get(id) ?? null) === json) return;
    const previous = this.savedBlocks.get(id);
    // Marked saved first, so a burst of calls writes once; put back if the write fails, so the next call retries.
    if (json) this.savedBlocks.set(id, json);
    else this.savedBlocks.delete(id);
    const revert = (): void => {
      if (this.savedBlocks.get(id) !== (json ?? undefined)) return;
      if (previous !== undefined) this.savedBlocks.set(id, previous);
      else this.savedBlocks.delete(id);
    };
    void (async () => {
      try {
        if (!(await this.blockStore!.save(id, block, this.index.repoOfCard(id)))) revert();
      } catch {
        revert(); // best-effort: the block still holds in memory
      }
    })();
  }

  /** The Foreman's block on `id` is over: forget it, here and in the store. */
  clearBlock(id: string): void {
    this.blockedAt.delete(id);
    this.blockedReason.delete(id);
    this.blockedOwner.delete(id);
    this.rulingHeld.delete(id);
    this.restoredBlocks.delete(id);
    this.persistBlock(id);
  }

  /**
   * True when a Blocked card's hold is someone else's: a seat's escalation hop
   * (`process.escalate`) or a person's hold (a release-gate nudge put
   * the card on a person). Every block the Foreman or a GitHub label makes names
   * FOREMAN_BLOCKED_PREFIX, and the receiver's entry text is GitHub's label.
   */
  externalHold(id: string): boolean {
    if (this.index.rowState.get(id) !== `status:${this.env.statusName("blocked")}`) return false;
    // A card waiting on an operator carries no descriptor; its label is the hold (EM#2088). It ends when the label goes.
    if (this.operatorHold(id)) return true;
    const action = this.index.blockAction.get(id);
    if (action === undefined) return false;
    if (action.startsWith(ESCALATION_ACTION_PREFIX)) return true;
    return !action.startsWith(FOREMAN_BLOCKED_PREFIX) && !RECEIVER_HOLD_ENTRY.test(action);
  }

  /**
   * True when a Blocked card waits on an operator's answer. Unlike a seat's hold, which GitHub moving on releases, this
   * one is not tied to a stage: the card keeps its status and holder at every stage until the label is removed.
   */
  private waitsOnOperator(id: string): boolean {
    return this.index.rowState.get(id) === `status:${this.env.statusName("blocked")}` && this.operatorHold(id);
  }

  /**
   * True when a hold on `id` outranks a stage update to `stage`: a needs-ruling
   * block made at that stage (the review's "changes requested" landing after
   * the escalation took SLA-366 back to the Foreman, Foreman #109), or another
   * seat's or a person's hold first seen at it (Foreman #98). A different stage
   * is GitHub moving on, which releases either.
   */
  holdOutranks(id: string, stage: PaperclipStage): boolean {
    if (this.rulingHeld.has(id) && this.blockedAt.get(id) === stage) return true;
    if (this.waitsOnOperator(id)) return true;
    return this.externalHold(id) && (this.escalatedAt.get(id) ?? this.ghStage.get(id)) === stage;
  }

  /**
   * The hold check an event-driven stage move makes first, read live. At the
   * GitHub stage the card was last placed for, the board is read now: a seat's
   * escalation or a person's hold made since the last scan is not in the cache,
   * and the move took the card back from the PO (Foreman #98). True when a hold
   * outranks the move to `stage`. The Foreman's stage events and its deferred
   * moves both pass through here, so neither moves a card past a hold.
   */
  async holdOutranksLive(id: string, stage: PaperclipStage): Promise<boolean> {
    const gh = this.ghStage.get(id);
    // An operator hold outranks every stage, so a cached one is confirmed live: the label may have come off since.
    const sameStage = gh === undefined || gh === stage;
    if (sameStage || this.waitsOnOperator(id)) {
      await this.index.refreshRow(id);
      // Only a Blocked card can be waiting on an operator: no other card costs a label read.
      if (this.index.rowState.get(id) === `status:${this.env.statusName("blocked")}`) await this.loadOperatorHoldLabel();
      if (sameStage && this.externalHold(id) && !this.escalatedAt.has(id)) {
        const at = gh ?? stage;
        // Anchored by the card's own stage label: a hold from an earlier stage is not this one's.
        const placed = await this.placedLabel(id);
        const anchored = !placed || placed === stageTarget(this.env.cfg, at).label;
        this.escalatedAt.set(id, anchored ? at : `placed:${placed}`);
      }
    }
    return this.holdOutranks(id, stage);
  }

  /**
   * True when a needs-ruling block on `id`, made at `stage`, never reached the
   * board: its write failed (Paperclip down) and the card still shows the stage
   * GitHub is at, on the Foreman or the Tech Lead. A card Blocked, or with the
   * ruling's holder (the EM's wake checks it out to in_progress), has it.
   */
  rulingPending(id: string, stage: PaperclipStage): boolean {
    if (!this.rulingHeld.has(id) || this.blockedAt.get(id) !== stage) return false;
    if (this.index.rowState.get(id) === `status:${this.env.statusName("blocked")}`) return false;
    const t = stageTarget(this.env.cfg, PAPERCLIP_STEPS.escalated.stage);
    return !(t.agentId && this.index.rowContent.get(id)?.assigneeAgentId === t.agentId);
  }

  /**
   * True when the card's holder is the one `stage` calls for, or nothing is
   * known to compare. A status alone hides a lost hand-off: pendingVerification
   * shares in_review with inReview, so SLA-2020 sat with the Tech Lead after a
   * failed PATCH and the EM's release gate never ran (Foreman #100). Blocked
   * cards are not compared: their holder is whoever the hold names.
   */
  holderMatches(id: string, stage: PaperclipStage | "done"): boolean {
    if (stage === "done") return true;
    // A person-hold label puts the blocked card on that user; once the label goes, a card still on one of those users is placed again.
    if (stage === "blocked") {
      const have = this.index.rowContent.get(id);
      const user = this.personHolds.get(id);
      if (user) return !have || (have.assigneeUserId === user && !have.assigneeAgentId);
      const people = Object.values(this.env.cfg.personHoldLabels ?? {});
      return !have || !have.assigneeUserId || !people.includes(have.assigneeUserId);
    }
    const t = stageTarget(this.env.cfg, stage);
    if (t.bucket === "blocked" || !t.agentId) return true;
    const have = this.index.rowContent.get(id);
    if (!have) return true;
    return have.assigneeAgentId === t.agentId && !have.assigneeUserId;
  }

  /**
   * True when the card's Release parked label agrees with `stage` (carried on releaseParked, absent on every other
   * stage), or nothing is known to compare. The stage shares the blocked bucket with `blocked` and `awaitingSignoff`,
   * so a status match alone left a Blocked card unlabelled, and a restored card still parked (Foreman review of #420).
   */
  async stageLabelMatches(id: string, stage: PaperclipStage | "done"): Promise<boolean> {
    const ids = await this.stageLabels();
    const parked = ids?.get("releaseParked");
    if (!ids || !parked) return true;
    const has = (this.index.rowContent.get(id)?.labelIds ?? []).includes(parked);
    // Parked takes the label; every other stage must shed it, or a restore to a stage in the same bucket keeps the parked card.
    return stage === "releaseParked" ? has : !has;
  }

  /**
   * A held card its session's start could not move (Paperclip was down) takes
   * the session's column now. Otherwise the hold keeps every later writer off
   * it, and it shows its old column for the whole session: orders_service #131
   * sat in To Do while the SRE verified it, after a 30-second outage
   * (2026-10-14).
   */
  async placeHeld(id: string): Promise<void> {
    const h = this.holds.get(id);
    if (!h || h.placed) return;
    h.placed = await this.move(id, SESSION_STAGE[h.phase], true);
  }

  /**
   * Move the card. A lifecycle stage places it by `paperclip.board`: status,
   * holder and stage label. "done" sets the status and drops the stage label,
   * leaving the holder as it was. A card a live session holds keeps its
   * session stage; the move is kept and made when the session ends. True on
   * success, and when kept.
   *
   * `assigneeUserId: null` with every assignee: Paperclip allows one assignee
   * ("Issue can only have one assignee", 422), and a sync may give the row a
   * board user, so taking the row means releasing that user. The stage label
   * is best-effort: when the labels cannot be read the status still moves.
   */
  async move(id: string, to: PaperclipStepMove, held = false, liveOpen = false): Promise<boolean> {
    if (to === null || to === "waiting") return true;
    if (liveOpen && this.index.statusOwned(id)) return false; // a correction to match GitHub: its status owner's to make
    // Blocks unread, a card's hold is unknown: move nothing (fail closed); the next snapshot places the card.
    if (!(await this.ensureBlocks())) return false;
    // A closed issue's card is terminal; only its close moves it, and only a
    // live GitHub read of the issue as open (`liveOpen`) reopens it (Foreman #112).
    if (to !== "done" && this.index.terminal(id)) {
      if (!liveOpen) return false;
      this.index.markOpen(id);
    }
    const h = this.holds.get(id);
    if (h && !held) {
      if (to !== SESSION_STAGE[h.phase]) h.restore = to;
      return true;
    }
    const t = to === "done" ? null : stageTarget(this.env.cfg, to, (to === "blocked" || to === "releaseParked") ? this.blockedOwner.get(id) : undefined);
    const bucket: Bucket = t?.bucket ?? "done";
    if (await this.runInFlight(id, bucket)) {
      this.deferredMoves.set(id, to);
      return false;
    }
    this.deferredMoves.delete(id);
    let holder: Record<string, unknown> = {};
    // Done is a closed issue's, and nobody's (Foreman #112): a released card left on its holder.
    if (!t) holder = { assigneeAgentId: null, assigneeUserId: null };
    else {
      const person = to === "blocked" ? this.personHolds.get(id) : undefined;
      if (person) holder = { assigneeAgentId: null, assigneeUserId: person };
      else if (t.agentId) holder = { assigneeAgentId: t.agentId, assigneeUserId: null };
      // Paperclip takes `blocked` only with an unblock descriptor.
      if (bucket === "blocked") {
        // A card held on GitHub says why, as the holder wrote it (`ownsCards`).
        const action = this.blockedReason.get(id) ?? ((to === "blocked" || to === "releaseParked") ? this.holdAction.get(id) : undefined) ?? LABEL_BLOCK_ACTION;
        holder.unblockDescriptor = { owner: t.agentId && !person ? { agentId: t.agentId } : "board", action };
      }
    }
    const labelIds = await this.labelIdsFor(id, t?.label ?? null);
    const ok = await this.patch(id, { status: this.env.statusName(bucket), ...holder, ...(labelIds ? { labelIds } : {}) });
    if (ok) {
      this.index.rowState.set(id, `status:${this.env.statusName(bucket)}`);
      const unblock = holder.unblockDescriptor as { action: string } | undefined;
      if (unblock) this.index.blockAction.set(id, unblock.action);
      if (to !== "done") this.rowStage.set(id, to);
      if ("assigneeAgentId" in holder) this.index.setHolder(id, holder.assigneeAgentId as string | null, holder.assigneeUserId as string | null);
      if (to === "done") this.index.markClosed(id);
      if (bucket !== "blocked") for (const held of [this.blockedReason, this.blockedOwner, this.rulingHeld, this.restoredBlocks]) held.delete(id);
      this.persistBlock(id);
    }
    return ok;
  }

  /**
   * Retry the moves a run in flight deferred; the last one asked for wins. A
   * retry is decided again now, not replayed: the run it waited for is the one
   * most likely to have changed the card. Replayed blind, a move deferred during
   * the EM seat's run undid the escalation that run made (SLA-4308 left Blocked
   * for in_review) and put a card back in a column GitHub had left (SLA-4311 to
   * To Do from review), 2026-11-06.
   */
  async retryDeferredMoves(): Promise<void> {
    for (const [id, to] of [...this.deferredMoves]) {
      if (this.holds.has(id) || this.index.closedCards.has(id) || !(await this.stillWanted(id, to))) { this.deferredMoves.delete(id); continue; }
      await this.move(id, to);
    }
  }

  /**
   * A deferred move still stands. The card is read live first, whatever the
   * move: a seat's escalation or a person's hold on it now was made while the
   * move waited, so it is newer and wins, the Foreman's own block or ruling
   * included (it would overwrite the hold's holder and descriptor). A stage move
   * also stands only while GitHub is at that stage (the snapshot running the
   * retry has just placed a card GitHub moved on) and no hold outranks it. The
   * Foreman's blocks (`blocked`, `needsRuling`) are made at whatever stage
   * GitHub is at, and a close (`done`) is not a stage, so neither is compared.
   */
  private async stillWanted(id: string, to: PaperclipStepMove): Promise<boolean> {
    if (to === null || to === "waiting" || to === "done") return true;
    const own = to === "blocked" || to === "needsRuling";
    const gh = this.ghStage.get(id);
    if (!own && gh !== undefined && gh !== to) return false;
    await this.index.refreshRow(id);
    if (this.externalHold(id)) return false;
    return own || !this.holdOutranks(id, to);
  }

  /**
   * The card's label ids with `key`'s stage label as its only one (`key`
   * undefined: the stage labels as they are) and the issue label present
   * once; null when nothing changes or the labels cannot be read. `customer` is the
   * wanted customer label ids (from `wantedCustomer`, marker included); omitted leaves customer labels as they are.
   */
  async stageLabels(): Promise<Map<string, string> | null> {
    this.stageLabelIds ??= (async () => {
      const r = await this.env.safeCall("ensure stage labels", () => ensureStageLabels(this.env.client, this.env.cfg));
      if (!r.ok) this.stageLabelIds = null;
      return r.ok ? r.value : null;
    })();
    return this.stageLabelIds;
  }

  /**
   * The stage-label key the card carries on the board: its own durable record of
   * the stage the Foreman last placed it at. Null when it carries none; undefined
   * when that cannot be told (labels unread, or the row has no label list).
   */
  async placedLabel(id: string): Promise<string | null | undefined> {
    const have = this.index.rowContent.get(id)?.labelIds;
    if (!Array.isArray(have)) return undefined;
    const ids = await this.stageLabels();
    if (!ids) return undefined;
    for (const [key, labelId] of ids) if (have.includes(labelId)) return key;
    return null;
  }

  /**
   * True when a hold on `id` (a seat's escalation, a person's hold) is still the
   * hold of GitHub stage `stage`, so the stage's own placement must not undo it.
   * A card is recomputed from GitHub every pass, never remembered: the hold is
   * anchored by the stage label the card carries, which survives a restart. A
   * card that carries a stage label other than `stage`'s was held at an earlier
   * stage, GitHub has moved on, and the hold is released. A card with no stage
   * label to read falls back to the stage this process first saw it hold at.
   */
  async holdStandsAt(id: string, stage: PaperclipStage | "done"): Promise<boolean> {
    // A card waiting on an operator stays put at every stage until the label comes off; a close still releases it.
    if (stage !== "done" && this.waitsOnOperator(id)) return true;
    const placed = await this.placedLabel(id);
    if (placed) {
      const want = stage === "done" ? null : stageTarget(this.env.cfg, stage).label;
      if (placed !== want) return false;
      this.escalatedAt.set(id, stage);
      return true;
    }
    const seen = this.escalatedAt.get(id);
    if (seen !== undefined && seen !== stage) return false;
    this.escalatedAt.set(id, stage);
    return true;
  }

  async labelIdsFor(id: string, key: string | null | undefined, customer?: readonly string[]): Promise<string[] | null> {
    if (this.index.statusOwned(id)) key = undefined;
    const ids = await this.stageLabels();
    if (!ids) return null;
    await this.issueLabel();
    const row = await this.env.safeCall("read task", () => this.env.client.getIssue(id), id);
    if (!row.ok) return null;
    const current = Array.isArray(row.value?.labelIds) ? row.value.labelIds : [];
    let next = key === undefined ? [...current] : withStage(current, ids, key);
    if (this.issueLabelId) next = withIssueLabel(next, this.issueLabelId);
    if (customer !== undefined) {
      const known = await this.customerLabelIds;
      if (known && customer.length > 0) next = withCustomerLabels(next, [...known.values()], customer);
    }
    if (this.issueLabelId && current.includes(this.issueLabelId)) this.issueLabelled.add(id);
    return next.length === current.length && next.every((x, i) => x === current[i]) ? null : next;
  }

  /**
   * The customer label ids a card of an issue with `issueLabels` should carry, in name order: every
   * registry match, or the `no customer label` marker alone when none matches; never empty. Undefined
   * when the step is off (labels unread, no registry, registry or board unavailable).
   */
  async wantedCustomer(issueLabels: readonly string[] | undefined): Promise<readonly string[] | undefined> {
    const identity = this.env.identity;
    if (!identity || issueLabels === undefined) return undefined;
    let names: string[];
    try {
      names = await identity.customerLabels();
    } catch (err) {
      if (this.customerWarned !== err) {
        this.customerWarned = err;
        this.env.log("warn", `Paperclip mirror: registry customer labels unavailable: ${err instanceof Error ? err.message : String(err)}`);
      }
      return undefined;
    }
    const key = [...names].sort().join("\n");
    if (key !== this.customerLabelKey) this.customerLabelIds = null;
    this.customerLabelKey = key;
    this.customerLabelIds ??= (async () => {
      const r = await this.env.safeCall("ensure customer labels", () => ensureCustomerLabels(this.env.client, names));
      if (!r.ok) this.customerLabelIds = null;
      return r.ok ? r.value : null;
    })();
    const ids = await this.customerLabelIds;
    if (!ids) return undefined;
    const want = customerLabelsOf(issueLabels, names).map((n) => ids.get(n));
    if (want.some((x) => x === undefined)) return undefined;
    if (want.length > 0) return want as string[];
    const marker = ids.get(NO_CUSTOMER_LABEL.name);
    return marker ? [marker] : undefined;
  }

  /** True when `have` does not carry exactly the wanted customer label set (from `wantedCustomer`; undefined: nothing wanted). */
  async customerStale(have: RowContent | undefined, want: readonly string[] | undefined): Promise<boolean> {
    if (want === undefined) return false;
    const known = await this.customerLabelIds;
    if (!known) return false;
    const ids = new Set(known.values());
    const carried = (have?.labelIds ?? []).filter((id) => ids.has(id));
    return carried.length !== want.length || !want.every((id) => carried.includes(id));
  }

  /** The company's `issue` label id, ensured once; undefined when it cannot be read. */
  private async issueLabel(): Promise<string | undefined> {
    if (this.issueLabelId) return this.issueLabelId;
    const f = await this.env.safeCall("ensure issue label", () => ensureIssueLabel(this.env.client));
    return f.ok ? (this.issueLabelId = f.value) : undefined;
  }

  /** The labels a card whose status another system owns is created with: `stage`'s and the issue label; null when they cannot be read. */
  async creationLabels(stage: PaperclipStage | "done" | null): Promise<string[] | null> {
    const ids = await this.stageLabels(), issue = await this.issueLabel();
    const key = stage === null || stage === "done" ? null : stageTarget(this.env.cfg, stage).label;
    const want = key === null ? [issue] : [ids?.get(key), issue];
    return ids && want.every((x) => x !== undefined) ? (want as string[]) : null;
  }

  /** True when the card is not yet known to carry the issue label (so a sync should write it). */
  async needsIssueLabel(id: string, have: RowContent | undefined): Promise<boolean> {
    if (this.issueLabelled.has(id)) return false;
    const issue = await this.issueLabel();
    if (!issue) return false;
    if (have?.labelIds?.includes(issue)) {
      this.issueLabelled.add(id);
      return false;
    }
    return true;
  }

  /**
   * A `comment` in `body` is credited to `commentAuthor`: null = the key's own user (a
   * person's words, or no agent with that login); omitted = the Foreman, as every write is.
   */
  async patch(id: string, body: Record<string, unknown>, commentAuthor?: string | null): Promise<boolean> {
    const sent = await this.index.ownPart(id, body);
    if (typeof sent === "boolean") return sent;
    const r = await this.index.write(id, () => this.env.safeCall("update task", () => this.env.client.updateIssue(id, sent, { commentAuthor }), id));
    if (r?.ok && this.issueLabelId && Array.isArray(sent.labelIds) && sent.labelIds.includes(this.issueLabelId)) this.issueLabelled.add(id);
    return r?.ok ?? false;
  }

  /**
   * The issue label onto every card of a served repo the last scan found without
   * it (`ownsCards`), whatever its issue's state or age: a closed issue the
   * snapshot no longer carries, or cards beyond a snapshot's write cap, still
   * get it. Only the label changes; at most CARD_WRITES_PER_SNAPSHOT a pass.
   */
  async backfillIssueLabels(): Promise<void> {
    const dup = new Set(this.index.duplicates.map((d) => d.id));
    let left = CARD_WRITES_PER_SNAPSHOT;
    for (const [id, have] of this.index.rowContent) {
      if (left <= 0) return;
      const repo = this.index.rowRepo.get(id);
      if (!repo || !this.index.servedRepos.has(repo) || dup.has(id) || !this.index.mirroredKey(repo)) continue;
      if (!(await this.needsIssueLabel(id, have))) continue;
      const labelIds = await this.labelIdsFor(id, undefined);
      if (!labelIds) continue;
      left--;
      await this.patch(id, { labelIds });
    }
  }
}
