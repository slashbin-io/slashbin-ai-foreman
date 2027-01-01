// The operator-hold label (`operatorHoldLabel`): its id, looked up when holds
// are weighed, and whether a card carries it. A Blocked card that does waits on
// an operator's answer.

import { findLabelByName } from "./board.js";
import type { PaperclipEnv } from "./env.js";
import type { IndexPort } from "./ports.js";

/** How long an absent or unread operator-hold label is trusted before it is looked up again. */
export const HOLD_LABEL_RETRY_MS = 5 * 60_000;

export class OperatorHoldLabel {
  /**
   * The label's id: a string, null (unset, or the company has none), "unread" (the lookup failed: every
   * descriptor-less Blocked card is held, fail closed) or undefined (not looked up yet).
   */
  private labelId: string | null | "unread" | undefined;
  private readAt = 0;

  constructor(private readonly env: PaperclipEnv, private readonly index: IndexPort) {}

  /** A reloaded config may rename the label: look it up again. */
  reset(): void {
    this.labelId = undefined;
  }

  /**
   * Look the label up. A found id is kept; an absent label or a failed read is asked again after
   * HOLD_LABEL_RETRY_MS, so a label made later (the escalation refuses an ask without it) is seen without a restart.
   */
  async load(now = Date.now()): Promise<void> {
    if (typeof this.labelId === "string" && this.labelId !== "unread") return;
    if (this.labelId !== undefined && now - this.readAt < HOLD_LABEL_RETRY_MS) return;
    const name = this.env.cfg.operatorHoldLabel;
    if (!name) { this.labelId = null; this.readAt = now; return; }
    const r = await this.env.safeCall("read labels", () => findLabelByName(this.env.client, name));
    this.labelId = r.ok ? r.value : "unread";
    this.readAt = now;
  }

  /**
   * True when a Blocked card waits on an operator's answer: it carries the label, which the escalation leaves with
   * no unblock descriptor. With the label unread, a descriptor-less Blocked card is held (fail closed).
   */
  holds(id: string): boolean {
    if (this.labelId === "unread") return !this.index.blockAction.has(id);
    if (typeof this.labelId !== "string") return false;
    return this.index.rowContent.get(id)?.labelIds?.includes(this.labelId) === true;
  }
}
