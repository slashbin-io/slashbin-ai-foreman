import { test, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import fs, { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkRequestsPlugin } from "../dist/plugins/work-requests.js";
import { KEY_ENV, URL_ENV, workRequestsProblems } from "../dist/work-requests-client.js";
import { DEFAULT_HANDOFF_LABELS, STAGE_HANDOFF, WORK_REQUEST_NEEDS } from "../dist/handoff.js";
import { configSchema } from "../dist/config.js";
import { secretValues } from "../dist/session/env.js";
import { STAGES } from "../dist/lifecycle.js";
import { setStateDir, stateDir } from "../dist/state-dir.js";
import { startService } from "./_work-request-service.mjs";

const R = "o/r";
const item = (n, repo = R) => ({ issueNumber: n, repo });
const card = (n, stage, extra = {}) => ({ item: item(n), title: `Card ${n}`, url: `https://github.com/${R}/issues/${n}`, state: "open", stage, labels: ["approved"], ...extra });
const snap = (...cards) => ({ kind: "snapshot", repo: R, cards, items: cards.map((c) => ({ item: c.item, stage: c.stage, detail: "" })) });
const blocked = (n, reason, extra = {}) => ({ kind: "blocked", item: item(n), reason, ...extra });
const session = (phase, status, n) => ({ kind: "session", session: { phase, status, repo: R, items: [item(n)], runId: `run-${phase}` } });
const EVERY = { pendingVerification: "EM", awaitingRelease: "EM", awaitingSignoff: "EM", prodVerifyHeld: "EM", needsRuling: "EM", blocked: "EM", deployFailed: "SRE" };
const cfg = (to = EVERY, extra = {}) => ({ workRequests: { enabled: true, to }, sessionEnv: [], repos: [{ githubRepo: R }], lifecycleLabels: DEFAULT_HANDOFF_LABELS, github: { shippedDarkLabel: "shipped dark" }, ...extra });
const MIN = 60_000;

let svc, plugin, dir, savedDir, warns, logger;
beforeEach(async () => {
  warns = [];
  logger = { info() {}, debug() {}, error() {}, warn: (m) => warns.push(m), child() { return logger; } };
  svc = await startService();
  dir = mkdtempSync(join(tmpdir(), "work-requests-"));
  savedDir = stateDir(); setStateDir(dir);
  process.env[URL_ENV] = svc.url;
  process.env[KEY_ENV] = svc.key;
});
afterEach(async () => {
  mock.timers.reset();
  plugin?.stop(); plugin = null;
  delete process.env[URL_ENV]; delete process.env[KEY_ENV];
  setStateDir(savedDir);
  await svc.close();
  rmSync(dir, { recursive: true, force: true });
});

const start = (config = cfg()) => { plugin = new WorkRequestsPlugin(); plugin.start(config, { logger, configText: () => null }); };
const settle = async () => { for (let i = 0; i < 3; i++) await plugin.observer.flush(); };
const send = async (...events) => { for (const e of events) await plugin.observer.onEvent(e, logger); await settle(); };
const restart = async (config) => { plugin.stop(); start(config); await settle(); };
const later = (ms) => { const at = Date.now() + ms; mock.timers.reset(); mock.timers.enable({ apis: ["Date"], now: at }); };
const states = () => svc.all().map((r) => r.state);

test("the needs that can be configured are every stage whose holder must act, and a failed deploy", () => {
  assert.deepEqual([...WORK_REQUEST_NEEDS], [...STAGES.filter((s) => STAGE_HANDOFF[s].act), "deployFailed"]);
});

test("a card that needs an action asks the agent for its stage once, saying what, why and when it is done", async () => {
  start();
  await send(snap(card(1, "pendingVerification", { pr: 7 })), snap(card(1, "pendingVerification", { pr: 7 })));
  assert.equal(svc.all().length, 1);
  const [r] = svc.all();
  assert.equal(r.to, "EM");
  assert.match(r.work, /^o\/r#1: Card 1\n/);
  assert.match(r.work, /Run the release gate for o\/r#1/);
  assert.match(r.work, /https:\/\/github\.com\/o\/r\/pull\/7/);
  assert.match(r.work, /cannot answer questions here/);
  assert.match(r.doneMeans, /`ready for prod release` is on o\/r#1/);
});

test("a stage the Foreman drives, one with no agent, and a card a person holds ask nobody", async () => {
  start(cfg({ needsRuling: "EM" }));
  await send(snap(card(1, "approved"), card(2, "inReview"), card(3, "pendingVerification")));
  await restart(cfg());
  await send(snap(card(4, "pendingVerification", { labels: ["Approved-For-Human"] })));
  assert.equal(svc.attempts, 0);
});

test("a failed deploy goes to its own agent, or to the blocked agent when it has none", async () => {
  start();
  await send(snap(card(1, "merged")), blocked(1, "the deploy failed", { owner: "sre" }), snap(card(1, "merged")));
  assert.equal(svc.all()[0].to, "SRE");
  assert.match(svc.all()[0].work, /Reason: the deploy failed/);
  assert.match(svc.all()[0].work, /deploy to dev failed/);
  const { deployFailed: _, ...rest } = EVERY;
  await restart(cfg(rest));
  await send(snap(card(1, "merged")));
  await send();
  assert.deepEqual(svc.all().map((r) => [r.to, r.state]), [["SRE", "cancelled"], ["EM", "requested"]]);
});

test("shipped dark asks for the enablement, not the release gate", async () => {
  start();
  await send(snap(card(1, "pendingVerification", { labels: ["shipped dark"] })));
  assert.match(svc.all()[0].work, /shipped dark/);
});

test("a release that waits on a sign-off is asked for once, however many of its issues show it", async () => {
  start();
  const signoff = { pr: 50, url: `https://github.com/${R}/pull/50`, unsigned: [1, 2] };
  await send(snap(card(1, "awaitingSignoff", { signoff }), card(2, "awaitingSignoff", { signoff }), card(3, "awaitingSignoff", { signoff })));
  assert.equal(svc.all().length, 1);
  assert.match(svc.all()[0].work, /o\/r#1, o\/r#2/);
  await send(snap(card(2, "awaitingSignoff", { signoff: { ...signoff, unsigned: [2] } }), card(3, "awaitingSignoff", { signoff })));
  assert.deepEqual(states(), ["requested"], "one issue leaving does not end it");
});

test("an issue its release's sign-off already names gets no request of its own; one in a release opened by hand does", async () => {
  start();
  const signoff = { pr: 50, url: `https://github.com/${R}/pull/50`, unsigned: [1, 2] };
  await send(snap(card(1, "awaitingRelease"), card(4, "awaitingRelease")));
  assert.equal(svc.all().length, 2, "no sign-off is held, so each card asks");
  await send(snap(card(1, "awaitingRelease"), card(2, "awaitingRelease"), card(3, "awaitingSignoff", { signoff }), card(4, "awaitingRelease")));
  assert.deepEqual(states(), ["cancelled", "requested", "requested"]);
  assert.match(svc.all()[1].work, /^o\/r#4: /);
  assert.match(svc.all()[2].work, /o\/r#1, o\/r#2/);
  await send(snap(card(1, "awaitingRelease"), card(2, "awaitingRelease"), card(4, "awaitingRelease")));
  assert.equal(svc.all().length, 5, "the hold is gone and the cards are not: each asks again");
});

test("with no agent named for sign-offs, an issue a held release lists still asks", async () => {
  start(cfg({ awaitingRelease: "EM" }));
  const signoff = { pr: 50, url: `https://github.com/${R}/pull/50`, unsigned: [1] };
  await send(snap(card(1, "awaitingRelease"), card(3, "awaitingSignoff", { signoff })));
  assert.deepEqual(svc.all().map((r) => r.work.split(":")[0]), ["o/r#1"]);
});

test("a returned request is accepted when the card moves on", async () => {
  start();
  await send(snap(card(1, "pendingVerification")));
  svc.all()[0].state = "returned";
  await send(snap(card(1, "pendingVerification")));
  assert.equal(states()[0], "returned", "not before the card moves");
  await send(snap(card(1, "releaseAuthorized")));
  assert.deepEqual(states(), ["done"]);
});

test("a request nobody took is withdrawn when the card moves on, saying where it went; a closed card's too", async () => {
  start();
  await send(snap(card(1, "pendingVerification"), card(2, "pendingVerification")));
  await send(snap(card(1, "releaseAuthorized")));
  assert.deepEqual(states(), ["cancelled", "cancelled"]);
  assert.match(svc.all()[0].reason, /o\/r#1 moved on: The EM verified it/);
  assert.match(svc.all()[1].reason, /o\/r#2 is closed/);
});

test("an agent that accepted has ten minutes to return its result after the card moves on", async () => {
  start();
  await send(snap(card(1, "pendingVerification"), card(2, "pendingVerification")));
  for (const r of svc.all()) r.state = "accepted";
  await send(snap(card(1, "releaseAuthorized"), card(2, "releaseAuthorized")));
  assert.deepEqual(states(), ["accepted", "accepted"]);
  svc.all()[0].state = "returned";
  await settle();
  assert.deepEqual(states(), ["done", "accepted"]);
  later(11 * MIN);
  await settle();
  assert.deepEqual(states(), ["done", "cancelled"]);
});

test("a card that comes back while its request is still held keeps it; one answered meanwhile is asked again", async () => {
  start();
  await send(snap(card(1, "pendingVerification"), card(2, "pendingVerification")));
  for (const r of svc.all()) r.state = "accepted";
  await send(snap(card(1, "releaseAuthorized"), card(2, "releaseAuthorized")));
  svc.mode = "down";
  await send(snap(card(1, "pendingVerification"), card(2, "pendingVerification")));
  svc.all()[1].state = "returned";
  svc.mode = "up";
  await settle();
  later(11 * MIN);
  await settle();
  assert.deepEqual(svc.all().map((r) => [r.work.slice(0, 5), r.state]), [["o/r#1", "accepted"], ["o/r#2", "done"], ["o/r#2", "requested"]]);
});

test("a declined request is not asked again while the reason stands; a new reason asks again", async () => {
  start();
  await send(snap(card(1, "approved")), blocked(1, "attempt 1 of 3: waits on #8"), snap(card(1, "approved")));
  svc.all()[0].state = "declined";
  await send(blocked(1, "attempt 2 of 3: waits on #8"), snap(card(1, "approved")));
  assert.deepEqual(states(), ["declined"]);
  await send(blocked(1, "attempt 2 of 3: waits on #9"), snap(card(1, "approved")));
  assert.deepEqual(states(), ["declined", "requested"]);
  await send(blocked(1, "the build is broken"), snap(card(1, "approved")));
  assert.deepEqual(states(), ["declined", "requested"], "a request still open is kept");
});

test("a session running on the card leaves its request as it is", async () => {
  start();
  await send(snap(card(1, "prodVerifyHeld")));
  await send(session("prodVerify", "started", 1), snap(card(1, "prodVerifyHeld")));
  await send(session("prodVerify", "failed", 1), snap(card(1, "prodVerifyHeld")));
  assert.deepEqual(states(), ["requested"]);
});

test("an outage and a restart lose nothing and ask once, also when the answer was lost", async () => {
  start();
  svc.mode = "lost";
  await send(snap(card(1, "pendingVerification")));
  svc.mode = "down";
  await restart();
  await send(snap(card(1, "pendingVerification", { title: "Renamed" })));
  assert.equal(warns.filter((w) => /send failed/.test(w)).length, 2, "once per outage and start");
  svc.mode = "up";
  await settle();
  assert.deepEqual(states(), ["requested"]);
  assert.equal(warns.filter((w) => /recovered/.test(w)).length, 1);
  await restart();
  await send(snap(card(1, "releaseAuthorized")));
  assert.deepEqual(states(), ["cancelled"]);
});

test("a need that ends before its request was ever sent asks nobody; one whose answer was lost is withdrawn", async () => {
  start();
  svc.mode = "lost";
  await send(snap(card(1, "pendingVerification"), card(2, "pendingVerification")));
  assert.equal(svc.all().length, 1, "the pass stops at the first failure");
  svc.mode = "up";
  await send(snap());
  assert.deepEqual(states(), ["cancelled"]);
});

test("a refusal is told once, waits five minutes, and holds up no other request", async () => {
  start(cfg({ ...EVERY, needsRuling: "Nobody" }));
  await send(snap(card(1, "needsRuling"), card(2, "pendingVerification")));
  await settle();
  assert.deepEqual(svc.all().map((r) => r.to), ["EM"]);
  assert.equal(warns.filter((w) => /refused: No agent named Nobody/.test(w)).length, 1);
  svc.agents.push("Nobody");
  later(6 * MIN);
  await settle();
  assert.deepEqual(svc.all().map((r) => r.to), ["EM", "Nobody"]);
});

test("a refused key is not tried again for five minutes", async () => {
  start();
  svc.mode = "denied";
  await send(snap(card(1, "pendingVerification")));
  const tried = svc.attempts;
  await send(snap(card(1, "pendingVerification"), card(2, "pendingVerification")));
  assert.equal(svc.attempts, tried);
  svc.mode = "up";
  later(6 * MIN);
  await settle();
  assert.equal(svc.all().length, 2);
});

test("a repo the Foreman no longer watches has its requests withdrawn", async () => {
  start();
  await send(snap(card(1, "pendingVerification")));
  plugin.reconfigure(cfg(EVERY, { repos: [] }), { logger, configText: () => null });
  await settle();
  assert.deepEqual(states(), ["cancelled"]);
});

test("nothing is asked while what is owed cannot be saved", async () => {
  mkdirSync(join(dir, "work-requests"));
  writeFileSync(join(dir, "work-requests", "request-000000000001.json"), "not json");
  chmodSync(join(dir, "work-requests"), 0o500);
  start();
  await send(snap(card(1, "pendingVerification")));
  assert.equal(svc.attempts, 0);
  assert.equal(warns.filter((w) => /could not save/.test(w)).length, 1);
  chmodSync(join(dir, "work-requests"), 0o700);
  await settle();
  assert.equal(svc.all().length, 1);
});

/** What is written to the requests' files while `run` goes on. */
const measured = async (run) => {
  const write = fs.writeFileSync, sizes = [];
  fs.writeFileSync = (path, text, ...rest) => { if (!String(path).includes("notes.json")) sizes.push(text.length); return write(path, text, ...rest); };
  syncBuiltinESMExports();
  try { await run(); } finally { fs.writeFileSync = write; syncBuiltinESMExports(); }
  return { bytes: sizes.reduce((a, b) => a + b, 0) };
};

test("the work of saving grows with the number of requests, not with its square, and none is left on disk at the end", async () => {
  const bytes = [];
  for (const n of [100, 200, 400]) {
    start();
    const cards = Array.from({ length: n }, (_, i) => card(i + 1, "pendingVerification", { title: "x".repeat(1000) }));
    const asked = svc.all().length;
    const m = await measured(() => send(snap(...cards)));
    assert.equal(svc.all().length - asked, n);
    bytes.push(m.bytes);
    await send(snap());
    assert.deepEqual(readdirSync(join(dir, "work-requests")).filter((f) => f.startsWith("request-")), []);
    plugin.stop();
  }
  for (const i of [1, 2]) assert.ok(bytes[i] / bytes[i - 1] < 2.2, `bytes written for 100, 200 and 400 requests: ${bytes.join(", ")}`);
});

test("a release's request is written out once per snapshot, however many of its issues show it", async () => {
  let built = 0; // writing a request out reads the label names once
  start(Object.defineProperty(cfg(), "lifecycleLabels", { get() { built++; return DEFAULT_HANDOFF_LABELS; } }));
  for (const n of [100, 200, 400]) {
    const signoff = { pr: n, url: `https://github.com/${R}/pull/${n}`, unsigned: Array.from({ length: n }, (_, i) => i + 1) };
    built = 0;
    await send(snap(...signoff.unsigned.map((i) => card(i, "awaitingSignoff", { signoff }))));
    assert.equal(built, 1, `${n} issues`);
  }
  assert.deepEqual(states(), ["cancelled", "cancelled", "requested"]);
});

test("a release's unsigned list is read a fixed number of times, however many of its cards carry it", async () => {
  start();
  const perIssue = [];
  for (const n of [50, 100, 200]) {
    let reads = 0;
    const unsigned = new Proxy(Array.from({ length: n }, (_, i) => i + 1), { get(t, k, r) { if (typeof k === "string" && /^\d+$/.test(k)) reads++; return Reflect.get(t, k, r); } });
    const signoff = { pr: n, url: `https://github.com/${R}/pull/${n}`, unsigned };
    await send(snap(...Array.from({ length: n }, (_, i) => card(1000 + i, "awaitingSignoff", { signoff })), ...Array.from({ length: n }, (_, i) => card(i + 1, "awaitingRelease"))));
    perIssue.push(reads / n);
  }
  assert.ok(perIssue[0] >= 1, "the list was read through the counter");
  assert.deepEqual(perIssue, [perIssue[0], perIssue[0], perIssue[0]]);
  assert.deepEqual(states(), ["cancelled", "cancelled", "requested"]);
});

test("the order asked survives a restart, and each request has one file", async () => {
  start();
  svc.mode = "down";
  await send(snap(...Array.from({ length: 12 }, (_, i) => card(i + 1, "pendingVerification"))));
  await restart();
  svc.mode = "up";
  await settle();
  assert.deepEqual(svc.all().map((r) => Number(/#(\d+)/.exec(r.work)[1])), Array.from({ length: 12 }, (_, i) => i + 1));
  await send(snap(...Array.from({ length: 13 }, (_, i) => card(i + 1, "pendingVerification"))));
  assert.equal(svc.all().length, 13);
  assert.equal(readdirSync(join(dir, "work-requests")).filter((f) => f.startsWith("request-")).length, 13);
});

test("secrets are taken out of what is asked", async () => {
  start();
  await send(snap(card(1, "approved")), blocked(1, `it printed ${svc.key}`), snap(card(1, "approved")));
  assert.match(svc.all()[0].work, /\[REDACTED:FOREMAN_WORK_REQUESTS_KEY\]/);
  assert.ok(secretValues([]).some((s) => s.name === KEY_ENV));
});

test("a missing address, key or agent, and an address that is not safe, are each named and ask nobody", async () => {
  const env = { [URL_ENV]: "https://x.test/mcp", [KEY_ENV]: "k" };
  const on = { enabled: true, to: { blocked: "EM" } };
  assert.deepEqual(workRequestsProblems(on, env), []);
  assert.deepEqual(workRequestsProblems(on, {}), [`${URL_ENV} is not set`, `${KEY_ENV} is not set`]);
  assert.deepEqual(workRequestsProblems({ enabled: true, to: {} }, env), ["workRequests.to names no agent"]);
  for (const url of ["http://x.test/mcp", "http://127.0.0.1.x.test/", "nonsense"]) {
    assert.deepEqual(workRequestsProblems(on, { ...env, [URL_ENV]: url }), [`${URL_ENV} is not an https address`]);
  }
  delete process.env[KEY_ENV];
  start();
  assert.equal(plugin.observer, undefined);
  assert.match(warns[0], /nobody is asked/);
});

test("off by default, and a stage nobody can act at is not accepted", () => {
  assert.deepEqual(configSchema.shape.workRequests.parse(undefined), { enabled: false, to: {} });
  assert.throws(() => configSchema.shape.workRequests.parse({ to: { approved: "EM" } }));
  assert.equal(new WorkRequestsPlugin().enabled({ workRequests: { enabled: false, to: EVERY } }), false);
});
