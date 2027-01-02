// The session lease: which cards a live session holds or the build has claimed, and the proof of it on
// the Foreman agent's metadata. While any session runs the agent's metadata
// carries a lease naming the cards it holds, renewed every few minutes; a sync
// reading the board defers to it, and on start the lease returns any card a dead
// process left in progress. Foremen on several computers share one lease: each
// row names its computer, and another computer's row is left alone while that
// computer renews it. It also publishes the config file the process runs
// on, writes the agent's running/idle status, and says whether a run of a
// card's assignee is in flight. It owns the holds and the running sessions.

import { createHash } from "node:crypto";
import { hostname } from "node:os";
import type { SessionEvent } from "../adapters.js";
import { CONFIG_KEY, LIVE_LEASE_KEY, SESSION_FALLBACK_STAGE, liveRows, type LiveLease, type PaperclipBucket } from "./board.js";
import type { PaperclipEnv } from "./env.js";
import type { Holds, PaperclipStepMove } from "./steps.js";

export class SessionLease {
  /** Task id → the live sessions holding it: how many, the phase of the first, and the stage a state reported meanwhile asks for. */
  readonly holds: Holds = new Map();
  /**
   * Cards the build claimed whose session has not started: the claim puts a card
   * in progress first, so its row is on the lease from the claim on.
   */
  private readonly claims = new Set<string>();
  /** Running sessions, by repo + phase + items. */
  private readonly sessions = new Map<string, { event: SessionEvent; since: Date }>();
  /** The agent status last written, so an unchanged one is never re-sent. */
  private agentStatusSent: string | null = null;
  /** The Foreman agent's metadata minus the lease, so a lease write keeps every other key. */
  private agentMetadata: Record<string, unknown> | null = null;
  /** The sha256 of the config text last published, so an unchanged reload writes nothing. */
  private publishedSha: string | null = null;
  /**
   * Lease recovery, until it settles. A session event waits on it: recovery
   * read orders_service#87 as in progress (its implement session had died with
   * the old process), the new process's review session moved the card to the
   * Tech Lead meanwhile, and recovery's write then landed last — the card sat
   * in To-do while the Tech Lead reviewed PR #90 (2026-10-05).
   */
  recovery: Promise<void> = Promise.resolve();

  constructor(
    private readonly env: PaperclipEnv,
    /** Moves a card (placement); recovery returns a dead session's card to its stage with it. */
    private readonly move: (id: string, to: PaperclipStepMove) => Promise<boolean>,
    /** The name this Foreman's rows carry. */
    private readonly computer = hostname(),
  ) {}

  /** The rows another computer wrote, each with whether it is still renewed. A row naming no computer is this one's. */
  private others(lease: unknown): Array<{ row: LiveLease["rows"][number]; live: boolean }> {
    const { leaseAt, rows } = (lease ?? {}) as Partial<LiveLease>;
    return (Array.isArray(rows) ? rows : []).filter((row) => row?.computer && row.computer !== this.computer)
      .map((row) => ({ row, live: liveRows({ [LIVE_LEASE_KEY]: { leaseAt, rows: [row] } }, Date.now(), this.env.cfg.liveLeaseMinutes).size > 0 }));
  }

  /** Put a claimed card on the lease; call it before the card is moved. */
  claim(id: string): Promise<boolean> {
    this.claims.add(id);
    return this.writeLease();
  }

  /** A claim's session started or ended; true when the card was still only claimed. */
  unclaim(id: string): boolean {
    return this.claims.delete(id);
  }

  /** Whether this process holds or has claimed the card. */
  private mine(id: string): boolean {
    return this.holds.has(id) || this.claims.has(id);
  }

  /**
   * True when writing `status` on card `id` would take it from another
   * computer's session: this process does not hold it, the status takes it out
   * of progress without closing it, and the lease, read now, has that
   * computer's live row for it or cannot be read. The card's last seen status is
   * not asked: another Foreman can have taken it since.
   */
  async refusesStatus(id: string, status: unknown): Promise<boolean> {
    if (!this.env.cfg.agentId || this.mine(id) || typeof status !== "string") return false;
    if ((["in_progress", "done", "cancelled"] as const).some((b) => this.env.statusName(b) === status)) return false;
    const agent = await this.env.safeCall("read agent", () => this.env.client.getAgent(this.env.cfg.agentId!));
    if (!agent.ok) return true;
    const lease = (agent.value?.metadata as Record<string, unknown> | null | undefined)?.[LIVE_LEASE_KEY];
    return this.others(lease).some((o) => o.live && o.row.id === id);
  }

  /** Return the cards of another computer's lapsed rows, while running; session events wait, as on `recover`. */
  housekeep(): Promise<void> {
    this.recovery = this.recovery.then(() => this.recoverLease(true));
    return this.recovery;
  }

  /** Recover the last process's lease; session events wait on `recovery` until it settles. */
  recover(): Promise<void> {
    this.recovery = this.recoverLease();
    return this.recovery;
  }

  /** Renew the lease while any session holds a card. */
  renew(): void {
    if (this.holds.size || this.claims.size) void this.writeLease();
  }

  /** Record a session start, hand-off or end for the agent's status. */
  trackSession(event: SessionEvent): void {
    const key = `${event.repo}|${event.phase}|${event.items.map((i) => i.issueNumber).join(",")}`;
    if (event.status === "started") this.sessions.set(key, { event, since: new Date() });
    else if (event.status === "handoff") {
      const s = this.sessions.get(key);
      this.sessions.set(key, { event: { ...(s?.event ?? event), reviewer: event.reviewer }, since: s?.since ?? new Date() });
    } else this.sessions.delete(key);
  }

  /**
   * Return the cards of sessions that are gone to the stage each came from, and
   * drop their rows. At start these are this computer's rows (this process has
   * no session yet) and other computers' lapsed ones; `running`, only the
   * latter, and nothing is written unless one is dropped. Another computer's row
   * is dropped only after its card was handled. Never throws.
   */
  async recoverLease(running = false): Promise<void> {
    if (!this.env.cfg.agentId) return;
    const agent = await this.env.safeCall("read agent", () => this.env.client.getAgent(this.env.cfg.agentId!));
    if (!agent.ok) return;
    const lease = (agent.value?.metadata as Record<string, unknown> | null | undefined)?.[LIVE_LEASE_KEY] as Partial<LiveLease> | undefined;
    const others = this.others(lease);
    const live = new Set(others.filter((o) => o.live).map((o) => o.row));
    const gone = running ? others.filter((o) => !o.live).map((o) => o.row) : (lease?.rows ?? []).filter((r) => !live.has(r));
    const handled = new Set<string>();
    for (const r of gone) {
      if (r?.id && (await this.returnCard(r))) handled.add(r.id);
    }
    if (running && !handled.size) return;
    await this.writeLease(handled);
  }

  /** Put a gone session's card back in its stage; false when that could not be done and is to be tried again. */
  private async returnCard(r: LiveLease["rows"][number]): Promise<boolean> {
    if (this.mine(r.id) || !(r.phase in SESSION_FALLBACK_STAGE)) return true;
    const row = await this.env.safeCall("read task", () => this.env.client.getIssue(r.id), r.id);
    if (!row.ok) return false;
    if (row.value?.status !== this.env.statusName("in_progress") || this.mine(r.id)) return true;
    return this.move(r.id, r.fallback ?? SESSION_FALLBACK_STAGE[r.phase]);
  }

  /**
   * The lease: the cards held or claimed right now, stamped now, and other computers' rows
   * as they are, `at` included. This process's row replaces any other for its
   * card. A row for a `handled` card is dropped if it is still lapsed at this
   * write: one renewed since it was read stays. Paperclip replaces the whole
   * metadata object, so the agent's other keys are read fresh before every
   * write: a key someone else set since (githubLogin, by the EM's github-login.mjs)
   * survives, and only the lease and the published config are the Foreman's.
   * Unread, the lease is not written. Never throws.
   */
  async writeLease(handled: ReadonlySet<string> = new Set()): Promise<boolean> {
    if (!this.env.cfg.agentId) return false;
    const agent = await this.env.safeCall("read agent", () => this.env.client.getAgent(this.env.cfg.agentId!));
    if (!agent.ok) return false;
    const { [LIVE_LEASE_KEY]: old, ...rest } = (agent.value?.metadata ?? {}) as Record<string, unknown>;
    const config = this.agentMetadata?.[CONFIG_KEY];
    this.agentMetadata = config === undefined ? rest : { ...rest, [CONFIG_KEY]: config };
    const now = new Date().toISOString();
    type Row = LiveLease["rows"][number];
    const mine: Array<[string, Pick<Row, "phase" | "fallback">]> = [
      ...this.holds,
      ...[...this.claims].filter((id) => !this.holds.has(id)).map((id): [string, Pick<Row, "phase">] => [id, { phase: "implement" }]),
    ];
    const rows: LiveLease["rows"] = [
      ...this.others(old).filter((o) => !this.mine(o.row.id) && (o.live || !handled.has(o.row.id))).map((o) => o.row),
      ...mine.map(([id, h]) => ({ id, phase: h.phase, ...(h.fallback ? { fallback: h.fallback } : {}), computer: this.computer, at: now })),
    ];
    const lease: LiveLease = { leaseAt: rows.map((r) => r.at ?? "").sort().at(-1) || now, rows };
    const r = await this.env.safeCall("update agent", () =>
      this.env.client.updateAgent(this.env.cfg.agentId!, { metadata: { ...(this.agentMetadata ?? {}), [LIVE_LEASE_KEY]: lease } }));
    return r.ok;
  }

  /**
   * Publish the config file this process runs on its agent's metadata
   * (`foremanConfig`), so anything else that places the same cards reads the
   * Foreman's mapping instead of a copy of it. `text` is the file as loaded; it
   * is stored less its trailing newline and hashed that way. Refused, with a
   * warning, when the file holds a secret-shaped key or a known secret value.
   * Unchanged text writes nothing. Never throws.
   */
  async publishConfig(text: string): Promise<void> {
    if (this.env.cfg.publishConfig === false || !this.env.cfg.agentId) return;
    const body = text.replace(/\n+$/, "");
    const sha256 = createHash("sha256").update(body).digest("hex");
    if (sha256 === this.publishedSha) return;
    const refusal = configSecretRefusal(body, this.env.secrets);
    if (refusal) {
      this.env.logger.warn(`paperclip: config not published: ${refusal}`);
      return;
    }
    await this.recovery;
    if (this.agentMetadata === null) {
      const agent = await this.env.safeCall("read agent", () => this.env.client.getAgent(this.env.cfg.agentId!));
      if (!agent.ok) return;
      const { [LIVE_LEASE_KEY]: _old, ...rest } = (agent.value?.metadata ?? {}) as Record<string, unknown>;
      this.agentMetadata = rest;
    }
    // The lease write carries every other key, so the config rides on it.
    this.agentMetadata = { ...this.agentMetadata, [CONFIG_KEY]: { sha256, publishedAt: new Date().toISOString(), text: body } };
    if (await this.writeLease()) {
      this.publishedSha = sha256;
      this.env.logger.info(`paperclip: published config sha256=${sha256.slice(0, 12)}`);
    }
  }

  /** The agent's status: running while any session runs, else idle. Written only on a change. */
  async syncAgentStatus(): Promise<void> {
    if (!this.env.cfg.agentStatus || !this.env.cfg.agentId) return;
    const want = this.sessions.size ? "running" : "idle";
    if (this.agentStatusSent === want) return;
    const r = await this.env.safeCall("update agent", () => this.env.client.updateAgent(this.env.cfg.agentId!, { status: want }));
    if (r.ok) this.agentStatusSent = want;
  }

  /**
   * True when moving `id` to `to` now would cut across a run of the card's
   * assignee. Assigning a card to a seat that wakes on assignment opens a run
   * whose checkout flips the card to in_progress; a second write within a
   * second or two that sets any other status (and reassigns) makes Paperclip
   * cancel the run, and the cancel's recovery settle leaves an execution hold
   * that freezes the card (SLA-2959, 2026-10-29). A write leaving the status
   * in_progress cancels cleanly (SLA-2948, SLA-2918), so it goes through.
   *
   * Decided on the card's own `executionRunId` / `checkoutRunId`, as the API
   * returns them, not on a timer: on SLA-2959 the row already showed the
   * checkout (status in_progress) when the second write arrived, and a timer
   * would also delay every legitimate back-to-back reassignment. An unreadable
   * row defers nothing.
   */
  async runInFlight(id: string, target: PaperclipBucket | "done"): Promise<boolean> {
    if (target === "in_progress") return false;
    const row = await this.env.safeCall("read task", () => this.env.client.getIssue(id), id);
    const assignee = row.ok ? row.value?.assigneeAgentId : undefined;
    if (row.ok && assignee && assignee !== this.env.cfg.agentId && (row.value?.executionRunId || row.value?.checkoutRunId)) return true;
    return false;
  }
}

/** Why a config text must not be published, or null: a secret-shaped key holding a value, or a known secret's value anywhere in it. */
export function configSecretRefusal(text: string, secrets: ReadonlyArray<{ name: string; value: string }>): string | null {
  for (const s of secrets) if (s.value && text.includes(s.value)) return `it contains the value of ${s.name}`;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return "it is not JSON"; }
  const found: string[] = [];
  const walk = (v: unknown, path: string): void => {
    if (!v || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const at = path ? `${path}.${k}` : k;
      if (SECRET_KEY.test(k) && typeof x === "string" && x.length > 0) found.push(at);
      walk(x, at);
    }
  };
  walk(parsed, "");
  return found.length ? `secret-shaped key ${found.join(", ")}` : null;
}

const SECRET_KEY = /(api[_-]?key|token|secret|password)$/i;
