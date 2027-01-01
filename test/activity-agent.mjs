// Shared by the tests that run an agent through the stage that really starts it: a fake agent that reports steps
// (docs/activity.md) and waits until the Foreman has queued them, and a recorder in place of the queue.
import assert from "node:assert/strict";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { setActivityQueue } from "../dist/activity/queue.js";

/**
 * Source to put in a fake agent (ESM). With `file` absent it does nothing. Holding "steps" it prints one step, started on stdout and
 * finished on stderr; holding "hang" it prints none. Either way it then waits for `<file>.go`, and exits 9 if that never comes.
 */
export const agentSteps = (file) => `
{
  const { existsSync, readFileSync } = await import("node:fs");
  if (existsSync(${JSON.stringify(file)})) {
    if (readFileSync(${JSON.stringify(file)}, "utf8") === "steps") {
      process.stdout.write('AGENT_ACTIVITY {"v":1,"step":1,"state":"started","tool":"Bash"}\\n');
      process.stderr.write('AGENT_ACTIVITY {"v":1,"step":1,"state":"finished","tool":"Bash","exit":0,"ok":true}\\n');
    }
    for (let i = 0; !existsSync(${JSON.stringify(`${file}.go`)}); i++) { if (i > 400) process.exit(9); await new Promise((r) => setTimeout(r, 25)); }
  }
}
`;

/** Record what is queued while `fn` runs. Each agent's steps let it finish, so one whose steps are not queued live fails. */
export async function recordActivity(file, mode, fn) {
  const q = [], go = () => writeFileSync(`${file}.go`, "");
  rmSync(`${file}.go`, { force: true });
  writeFileSync(file, mode);
  setActivityQueue({ write: (r) => {
    q.push(r);
    if (r.kind === "start") rmSync(`${file}.go`, { force: true });
    if (mode === "steps" && q.filter((x) => x.session === r.session && x.kind === "step").length === 2) go();
  } });
  try { await fn(q, go); } finally { setActivityQueue(null); for (const f of [file, `${file}.go`]) if (existsSync(f)) rmSync(f); }
  return q;
}

/** The lines of the one session of `phase`. */
export const sessionOf = (q, phase) => {
  const ids = new Set(q.filter((r) => r.phase === phase).map((r) => r.session));
  assert.equal(ids.size, 1, `one ${phase} session, got ${ids.size} of ${JSON.stringify([...new Set(q.map((r) => r.phase))])}`);
  return q.filter((r) => ids.has(r.session));
};

/** A session that started before its agent, showed the agent's step live, and ended covered with the agent's exit code. */
export function assertLive(q, phase, about, exit = 0) {
  const s = sessionOf(q, phase);
  assert.deepEqual(s.map((r) => [r.kind, r.state]), [["start", undefined], ["step", "started"], ["step", "finished"], ["end", undefined]], phase);
  for (const r of s) assert.deepEqual({ repo: r.repo, cards: r.cards, pr: r.pr }, { pr: undefined, ...about }, phase);
  assert.deepEqual([s[3].steps, s[3].covered, s[3].missed, s[3].exit, s[3].timedOut], [1, true, 0, exit, false], phase);
}
