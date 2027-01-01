import type { LogTap } from "../logger.js";
import type { ActivityRecord, TextFields } from "./line.js";
import { activityQueue } from "./queue.js";
import { INSTANCE } from "./session.js";
import type { Wording } from "./wording.js";

/** Hands each line the Foreman logs to the local queue, as its own wording only. Of a line's data, the repo, lane, phase and card go. */
export function serviceLogTap(wording: Wording, repos: readonly { readonly name: string; readonly githubRepo: string }[]): LogTap {
  const full = new Map(repos.map((r) => [r.name, r.githubRepo]));
  const names = new Set(repos.flatMap((r) => [r.name, r.githubRepo]));
  const word = (v: unknown): string | undefined => (typeof v === "string" && /^[\w:.-]{1,64}$/.test(v) ? v : undefined);
  return (level, message, data) => {
    const said = wording(message, names), repo = full.get(String(data?.repo)), phase = word(data?.phase), lane = word(data?.lane), card = data?.issue;
    const text: TextFields = said === undefined ? { withheld: "unknown-wording" } : { text: said };
    const line: ActivityRecord = {
      kind: "log", instance: INSTANCE, time: new Date().toISOString(), level, cards: Number.isSafeInteger(card) ? [card as number] : [],
      ...(repo ? { repo } : {}), ...(phase ? { phase } : {}), ...(lane ? { lane } : {}), ...text,
    };
    activityQueue()?.write(line);
  };
}
