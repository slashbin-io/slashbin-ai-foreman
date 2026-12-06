import { codeHost } from "./plugins/registry.js";
import type { ReviewBar } from "./code-host.js";
import type { Logger } from "./logger.js";

/**
 * The review bar a builder session carries (EM#1718 wave 3b). The read itself is the
 * code host's (`readReviewBar`, src/github/review-bar.ts); this is the prompt block and
 * the fail-closed gate: no bar, no session.
 */
export type { ReviewBar };

/** The prompt block for a bar. */
export function reviewBarBlock(bar: ReviewBar): string {
  return `\n\n--- Review bar (hash ${bar.hash}, tech lead commit ${bar.commit}) ---\n` +
    "This is the review bar the Tech Lead applies to this repository. Meet it before you push.\n\n" +
    `${bar.text}\n--- End review bar ---`;
}

type Reader = (repo: string) => Promise<ReviewBar>;
let reader: Reader = (r) => codeHost().readReviewBar(r);
/** Test seam: replace the reader (the test preload gives workflow tests a fixed bar). */
export function setReviewBarReader(r: Reader | null): void { reader = r ?? ((repo) => codeHost().readReviewBar(repo)); }

/** Fail-closed fetch for a phase: the block, or the error that stops the session. */
export async function reviewBarForSession(
  repo: string, phase: string, logger: Logger, read: Reader = (r) => reader(r),
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  try {
    const bar = await read(repo);
    logger.info(`Review bar for ${repo}: hash ${bar.hash} at ${bar.commit}`);
    return { ok: true, text: reviewBarBlock(bar) };
  } catch (e) {
    const error = `review bar unavailable (${(e as Error).message}); ${phase} not started — a builder never builds without it`;
    logger.error(`${phase} not started for ${repo}: ${error}`);
    return { ok: false, error };
  }
}
