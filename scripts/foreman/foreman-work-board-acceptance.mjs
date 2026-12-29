#!/usr/bin/env node
/**
 * Acceptance for slashbin-ai-foreman#553: the built `work-board` observer, fed Foreman events, sends the board's
 * messages to a LOCAL sink (never a real receiver). Run after `npm run build`:
 *   node scripts/foreman/foreman-work-board-acceptance.mjs
 * Matrix: a blocked card says why; a running session names its card and seat; the columns are the lifecycle's own;
 * a card waiting on a grant says so; an unchanged board is sent once; an outage and a restart lose no history and
 * keep its order; without the signing key nothing is sent.
 */
import http from "node:http";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkBoardPlugin } from "../../dist/plugins/work-board.js";
import { BASE_URL_ENV, keyEnv } from "../../dist/signed-post.js";
import { STAGES } from "../../dist/lifecycle.js";
import { setStateDir } from "../../dist/state-dir.js";

const R = "o/r";
const item = (n) => ({ issueNumber: n, repo: R });
const card = (n, stage) => ({ item: item(n), title: `Card ${n}`, url: `https://github.com/${R}/issues/${n}`, state: "open", stage, labels: [] });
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
p.stop();

delete process.env[keyEnv("foreman-board")];
const total = got.length;
start();
check("without the signing key nothing is sent", () => { assert.equal(p.observer, undefined); assert.equal(got.length, total); });

srv.closeAllConnections();
srv.close();
rmSync(dir, { recursive: true, force: true });
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
