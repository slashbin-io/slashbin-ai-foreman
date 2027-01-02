import { readFileSync } from "node:fs";

/**
 * A log message as the Foreman's own wording (docs/activity.md). Each part that varied becomes `…`, unless it is a short
 * number or one of `names`. All other text that comes back is from this repo's source, never from the message, so
 * nothing a message quotes can be in it.
 */
export type Wording = (message: string, names: ReadonlySet<string>) => string | undefined;

const VARIED = "…";
/** The longest message looked at, and the longest wording sent. */
const MAX_MESSAGE = 16 * 1024, MAX_WORDING = 2_000;

/** What stands between the pieces, when `message` is these pieces in order. Each search starts where the last ended, so the time is linear. */
function between(message: string, pieces: readonly string[]): string[] | undefined {
  const first = pieces[0]!, last = pieces.at(-1)!;
  if (pieces.length === 1) return message === first ? [] : undefined;
  if (!message.startsWith(first) || !message.endsWith(last)) return undefined;
  const parts: string[] = [];
  let at = first.length;
  for (const p of pieces.slice(1, -1)) {
    const i = message.indexOf(p, at);
    if (i < 0) return undefined;
    parts.push(message.slice(at, i));
    at = i + p.length;
  }
  const end = message.length - last.length;
  return at <= end ? [...parts, message.slice(at, end)] : undefined;
}

/** `list`: what scripts/build-wording.mjs found in the source, the wording that says most first. */
export function wordingOf(list: readonly (readonly string[])[]): Wording {
  return (message, names) => {
    if (message.length > MAX_MESSAGE) return undefined;
    for (const pieces of list) {
      const parts = between(message, pieces);
      if (parts) return pieces.map((p, i) => (i ? shown(parts[i - 1]!, names) : "") + p).join("").slice(0, MAX_WORDING);
    }
    return undefined;
  };
}
const shown = (part: string, names: ReadonlySet<string>): string => (/^\d{0,7}$/.test(part) || names.has(part) ? part : VARIED);

/** The wordings built with this Foreman. Throws when the list is missing. */
export const builtWording = (): Wording =>
  wordingOf(JSON.parse(readFileSync(new URL("./wording.json", import.meta.url), "utf8")) as string[][]);
