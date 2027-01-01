#!/usr/bin/env node
/**
 * Acceptance for slashbin-ai-foreman#553: the built `work-board` observer, fed Foreman events, sends the board's
 * messages to a LOCAL sink (never a real receiver). Run after `npm run build`:
 *   node scripts/foreman/foreman-work-board-acceptance.mjs
 * Matrix: a blocked card says why; a running session names its card and seat; the columns are the lifecycle's own;
 * a card waiting on a grant says so; a card names its assignees; an unchanged board is sent once; an outage and a restart lose no history and
 * keep its order; an approved card that is not being built says why (readiness, blocked-by, queued, unreadable),
 * says where a named card stands, clears when picked, and is written to history once, across a restart; switched off,
 * or without the signing key, nothing is sent. What the picker itself answers is in test/readiness.test.mjs.
 * STUB-ONLY: a real receiver would record these made-up cards as live board history.
 */
import http from "node:http";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkBoardPlugin } from "../../dist/plugins/work-board.js";
import { observers, registerPlugin, startPlugins, stopPlugins } from "../../dist/plugins/registry.js";
import { BASE_URL_ENV, keyEnv } from "../../dist/signed-post.js";
import { STAGES } from "../../dist/lifecycle.js";
import { setStateDir } from "../../dist/state-dir.js";

const R = "o/r";
const item = (n) => ({ issueNumber: n, repo: R });
const card = (n, stage) => ({ item: item(n), title: `Card ${n}`, url: `https://github.com/${R}/issues/${n}`, state: "open", stage, labels: [], assignees: { 1: ["al"], 2: ["bo"] }[n] ?? [] });
const snapshot = () => {
  const cards = [card(1, "approved"), card(2, "approved"), card(3, "pendingVerification")];
  return { kind: "snapshot", repo: R, cards, items: cards.map((c) => ({ item: c.item, stage: c.stage, detail: "", ...(c.stage === "pendingVerification" ? { waitReason: "grant" } : {}) })) };
};

let status = 202;
const got = [];
const srv = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => { if (status === 202) got.push(JSON.parse(Buffer.concat(chunks))); res.writeHead(status).end(); });
});
await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));

const dir = mkdtempSync(join(tmpdir(), "work-board-acceptance-"));
setStateDir(dir);
process.env[BASE_URL_ENV] = `http://127.0.0.1:${srv.address().port}`;
process.env[keyEnv("foreman-board")] = "acceptance-signing-key";

const logger = { info() {}, debug() {}, error() {}, warn() {}, child() { return logger; } };
const cfg = { workBoard: { enabled: true }, sessionEnv: [], repos: [{ githubRepo: R }] };
let p;
const start = () => { p = new WorkBoardPlugin(); p.start(cfg, { logger, configText: () => null }); };
const send = async (...events) => { for (const e of events) await p.observer.onEvent(e, logger); await p.observer.flush(); await p.observer.flush(); };
const of = (kind) => got.filter((m) => m.kind === kind);
const latest = (n) => of("snapshot").at(-1).cards.find((c) => c.number === n);

let failures = 0;
const check = (name, fn) => { try { fn(); console.log(`PASS  ${name}`); } catch (e) { failures++; console.log(`FAIL  ${name}: ${e.message}`); } };

start();
await send(
  snapshot(),
  { kind: "blocked", item: item(1), reason: "waits on a decision" },
  { kind: "session", session: { phase: "implement", status: "started", repo: R, items: [item(2)], runId: "run-1" } },
);
check("a blocked card says why", () => { assert.equal(latest(1).stage, "blocked"); assert.equal(latest(1).hold.action, "waits on a decision"); });
check("a running session names its card and seat", () => { assert.equal(latest(2).stage, "implementing"); assert.equal(latest(2).agent.seat, "Foreman"); });
check("a card waiting on a grant says so", () => assert.equal(latest(3).waitReason, "grant"));
check("two people's cards each name their own, and an unassigned one names nobody", () => assert.deepEqual([1, 2, 3].map((n) => latest(n).assignees), [["al"], ["bo"], []]));
check("the columns are the lifecycle's own, in order", () => assert.deepEqual(of("heartbeat")[0].stages.map((s) => s.id), [...STAGES]));

const sent = of("snapshot").length;
await send(snapshot());
check("an unchanged board is not sent again", () => assert.equal(of("snapshot").length, sent));

const before = of("change").length;
status = 503;
await send({ kind: "prLink", item: item(2), prUrl: `https://github.com/${R}/pull/7` }, { kind: "merged", item: item(2) });
p.stop();
start();
await send({ kind: "promoted", item: item(2) });
status = 202;
await send();
check("an outage and a restart lose no history and keep its order", () => assert.deepEqual(of("change").slice(before).map((c) => c.type), ["pr", "merged", "promoted"]));

// Approved cards the picker did not take: `pickup.reason` is its own answer for the pass (null = nothing holds it).
const waits = { 11: "its Pre-Flight waits on #20 to be CLOSED", 12: "blocked by #21", 13: "Queued behind open Foreman PR #7", 14: "its blockers could not be read (HTTP 502)" };
const waiting = (reasons) => {
  const cards = [...Object.keys(waits).map((n) => ({ ...card(Number(n), "approved"), pickup: { reason: reasons[n] ?? null } })), card(20, "pendingVerification")];
  return { kind: "snapshot", repo: R, cards, items: cards.map((c) => ({ item: c.item, stage: c.stage, detail: "" })) };
};
const history = (n) => of("change").filter((c) => c.number === n).map((c) => c.type);
await send(waiting(waits));
const column = of("heartbeat")[0].stages.find((c) => c.id === "pendingVerification").name;
check("readiness wait: the card says why, and where the named card stands", () => {
  assert.equal(latest(11).stage, "approved");
  assert.equal(latest(11).waitReason, null);
  assert.equal(latest(11).hold.action, `${waits[11]} (${R}#20 is now at ${column})`);
});
check("blocked-by: the card says why", () => assert.equal(latest(12).hold.action, waits[12]));
check("queued: the card names the PR ahead of it", () => assert.equal(latest(13).hold.action, waits[13]));
check("unreadable: the card says so, not that nothing holds it", () => assert.equal(latest(14).hold.action, waits[14]));
await send(waiting(waits));
p.stop();
start();
await send(waiting(waits), waiting(waits));
check("restart: the reason stays and its start is written once", () => {
  assert.ok(latest(11).hold.action.startsWith(waits[11]));
  for (const n of Object.keys(waits)) assert.deepEqual(history(Number(n)), ["hold"]);
});
await send(waiting({}), waiting({}));
check("wait cleared: no hold, and its end is written once", () => {
  for (const n of Object.keys(waits)) { assert.equal(latest(Number(n)).hold, null); assert.deepEqual(history(Number(n)), ["hold", "unhold"]); }
});
p.stop();

// Through the registry, as the daemon starts it: the same snapshot sends nothing off, and one message or more on.
registerPlugin(new WorkBoardPlugin());
const sentWhen = async (enabled) => {
  const before = got.length;
  await startPlugins({ ...cfg, workBoard: { enabled } }, { logger, configText: () => null });
  for (const o of observers()) { await o.onEvent(snapshot(), logger); await o.flush(); await o.flush(); }
  await stopPlugins();
  return got.length - before;
};
const off = await sentWhen(false);
const on = await sentWhen(true);
check("switched off, nothing is sent", () => { assert.equal(off, 0); assert.ok(on > 0, "and the same events are sent when on"); });

delete process.env[keyEnv("foreman-board")];
const total = got.length;
start();
check("without the signing key nothing is sent", () => { assert.equal(p.observer, undefined); assert.equal(got.length, total); });

srv.closeAllConnections();
srv.close();
rmSync(dir, { recursive: true, force: true });
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
