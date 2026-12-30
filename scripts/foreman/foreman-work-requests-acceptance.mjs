#!/usr/bin/env node
/**
 * Acceptance for slashbin-ai-foreman#558: the built `work-requests` observer, fed Foreman events, asks and closes
 * requests on a LOCAL stand-in for the service (never a real one). Run after `npm run build`:
 *   node scripts/foreman/foreman-work-requests-acceptance.mjs
 * Matrix: an action needed is asked of the stage's agent, once; a stage the Foreman drives, or a card a person holds,
 * asks nobody; a failed deploy goes to its own agent; a returned request is accepted and an open one withdrawn when
 * the card moves on; an outage, a lost answer and a restart ask once; switched off, or without the key, nothing is sent.
 * STUB-ONLY: a real service would put these made-up cards in front of real agents.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkRequestsPlugin } from "../../dist/plugins/work-requests.js";
import { observers, registerPlugin, startPlugins, stopPlugins } from "../../dist/plugins/registry.js";
import { DEFAULT_HANDOFF_LABELS } from "../../dist/handoff.js";
import { KEY_ENV, URL_ENV } from "../../dist/work-requests-client.js";
import { setStateDir } from "../../dist/state-dir.js";
import { startService } from "../../test/_work-request-service.mjs";

const R = "o/r";
const card = (n, stage, labels = []) => ({ item: { issueNumber: n, repo: R }, title: `Card ${n}`, url: `https://github.com/${R}/issues/${n}`, state: "open", stage, labels });
const snapshot = (...cards) => ({ kind: "snapshot", repo: R, cards, items: cards.map((c) => ({ item: c.item, stage: c.stage, detail: "" })) });

const svc = await startService();
const dir = mkdtempSync(join(tmpdir(), "work-requests-acceptance-"));
setStateDir(dir);
process.env[URL_ENV] = svc.url;
process.env[KEY_ENV] = svc.key;

const logger = { info() {}, debug() {}, error() {}, warn() {}, child() { return logger; } };
const cfg = { workRequests: { enabled: true, to: { pendingVerification: "EM", blocked: "EM", deployFailed: "SRE" } }, lifecycleLabels: DEFAULT_HANDOFF_LABELS, sessionEnv: [], repos: [{ githubRepo: R }] };
let p;
const start = () => { p = new WorkRequestsPlugin(); p.start(cfg, { logger, configText: () => null }); };
const send = async (...events) => { for (const e of events) await p.observer.onEvent(e, logger); for (let i = 0; i < 3; i++) await p.observer.flush(); };
const of = (n) => svc.all().filter((r) => r.work.startsWith(`${R}#${n}:`));

let failures = 0;
const check = (name, fn) => { try { fn(); console.log(`PASS  ${name}`); } catch (e) { failures++; console.log(`FAIL  ${name}: ${e.message}`); } };

start();
const board = [card(1, "pendingVerification"), card(2, "inReview"), card(3, "pendingVerification", ["approved-for-human"]), card(4, "merged"), card(5, "pendingVerification")];
await send(snapshot(...board), { kind: "blocked", item: board[3].item, reason: "the dev deploy failed", owner: "sre" }, snapshot(...board), snapshot(...board));
check("an action needed is asked of the stage's agent, once, saying what and when it is done", () => {
  assert.equal(of(1).length, 1);
  assert.equal(of(1)[0].to, "EM");
  assert.match(of(1)[0].work, /Run the release gate/);
  assert.match(of(1)[0].doneMeans, /ready for prod release/);
});
check("a stage the Foreman drives asks nobody", () => assert.equal(of(2).length, 0));
check("a card a person holds asks nobody", () => assert.equal(of(3).length, 0));
check("a failed deploy goes to its own agent, with the reason", () => { assert.equal(of(4)[0].to, "SRE"); assert.match(of(4)[0].work, /the dev deploy failed/); });

of(1)[0].state = "returned";
await send(snapshot(card(1, "releaseAuthorized"), card(5, "releaseAuthorized")));
check("a returned request is accepted when the card moves on", () => assert.equal(of(1)[0].state, "done"));
check("an open request is withdrawn when the card moves on, saying where it went", () => { assert.equal(of(5)[0].state, "cancelled"); assert.match(of(5)[0].reason, /moved on/); });

svc.mode = "lost";
await send(snapshot(card(6, "pendingVerification")));
svc.mode = "down";
await send(snapshot(card(6, "pendingVerification")));
p.stop();
start();
svc.mode = "up";
await send(snapshot(card(6, "pendingVerification")));
check("a lost answer, an outage and a restart ask once", () => { assert.equal(of(6).length, 1); assert.ok(svc.calls.filter((c) => c.tool === "request_work" && c.args.work.startsWith(`${R}#6:`)).length > 1, "and it was sent more than once"); });
p.stop();

// Through the registry, as the daemon starts it: the same snapshot asks nobody when off, and the agent when on.
registerPlugin(new WorkRequestsPlugin());
const askedWhen = async (enabled, n) => {
  const before = svc.attempts;
  await startPlugins({ ...cfg, workRequests: { ...cfg.workRequests, enabled } }, { logger, configText: () => null });
  for (const o of observers()) { await o.onEvent(snapshot(card(n, "pendingVerification")), logger); await o.flush(); await o.flush(); }
  await stopPlugins();
  return svc.attempts - before;
};
const off = await askedWhen(false, 7);
const on = await askedWhen(true, 7);
check("switched off, nobody is asked", () => { assert.equal(off, 0); assert.ok(on > 0, "and the same card asks when on"); });

delete process.env[KEY_ENV];
start();
check("without the key nobody is asked", () => assert.equal(p.observer, undefined));

await svc.close();
rmSync(dir, { recursive: true, force: true });
console.log(failures ? `${failures} check(s) failed` : "all checks passed");
process.exit(failures ? 1 : 0);
