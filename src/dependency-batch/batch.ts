// A dependency batch: what one batch issue stands for: a set of Dependabot PRs, and the
// open critical/high alerts no such PR fixes (either may be empty).
//
// A value object. It has an identity and nothing else: no behaviour that knows
// about GitHub, filing or outcomes. Two batches are the same batch exactly when
// they cover the same PRs at the same head commits and the same alerts, so a Dependabot push (a new
// head SHA) is a different batch and the old batch's outcome does not speak for
// it. Same keying as no-commit-streak.ts (PR + head SHA).

/** One Dependabot PR at one head commit. */
export interface DependencyPrRef {
  readonly number: number;
  /** The PR's head commit. `unknown` only when the host did not return one. */
  readonly headSha: string;
}

export const UNKNOWN_HEAD = "unknown";

export class DependencyBatch {
  /** The PRs, ordered by number, each once. */
  readonly prs: readonly DependencyPrRef[];
  /**
   * Open critical/high alerts that no open Dependabot PR fixes, each as `manifest:package>=patched`
   * (see `alertRef`), sorted, each once. Empty for a PR-only batch, whose key is then unchanged.
   */
  readonly alerts: readonly string[];

  private constructor(prs: readonly DependencyPrRef[], alerts: readonly string[]) {
    this.prs = prs;
    this.alerts = alerts;
  }

  /** The batch of `prs`: sorted by number and de-duplicated, so the same set always has the same key. */
  static of(prs: Iterable<{ number: number; headSha?: string | null }>, alerts: Iterable<string> = []): DependencyBatch {
    const byNumber = new Map<number, DependencyPrRef>();
    for (const p of prs) byNumber.set(p.number, { number: p.number, headSha: p.headSha || UNKNOWN_HEAD });
    return new DependencyBatch([...byNumber.values()].sort((a, b) => a.number - b.number), [...new Set(alerts)].sort());
  }

  /** Rebuild a batch from what the ledger stored. */
  static fromRefs(refs: readonly DependencyPrRef[], alerts: readonly string[] = []): DependencyBatch {
    return DependencyBatch.of(refs, alerts);
  }

  /** The identity: `627@<sha>,631@<sha>`, then `;alerts=<ref>,<ref>` when alerts are in it. Stable across restarts and processes. */
  get key(): string {
    const prs = this.prs.map((p) => `${p.number}@${p.headSha}`).join(",");
    return this.alerts.length === 0 ? prs : `${prs};alerts=${this.alerts.join(",")}`;
  }

  get isEmpty(): boolean {
    return this.prs.length === 0 && this.alerts.length === 0;
  }

  equals(other: DependencyBatch): boolean {
    return this.key === other.key;
  }
}
