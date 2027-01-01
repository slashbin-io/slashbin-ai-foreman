import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHmac } from "node:crypto";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkBoardPlugin, workBoardMissingEnv } from "../dist/plugins/work-board.js";
import { BASE_URL_ENV, keyEnv } from "../dist/signed-post.js";
import { STAGES } from "../dist/lifecycle.js";
import { setStateDir, stateDir } from "../dist/state-dir.js";

const R = "o/r";
const KEY_ENV = keyEnv("foreman-board");
const KEY = "test-signing-key-123";
const item = (n) => ({ issueNumber: n, repo: R });
const card = (n, stage, extra = {}) => ({ item: item(n), title: `Card ${n}`, url: `https://github.com/${R}/issues/${n}`, state: "open", stage, labels: ["approved"], ...extra });
const snap = (cards, items = cards.map((c) => ({ item: c.item, stage: c.stage, detail: "" }))) => ({ kind: "snapshot", repo: R, cards, items });
const session = (phase, status, numbers, extra = {}) => ({ kind: "session", session: { phase, status, repo: R, items: numbers.map(item), runId: `run-${phase}`, at: "2026-01-02T03:04:05.000Z", ...extra } });
const cfg = (extra = {}) => ({ workBoard: { enabled: true }, sessionEnv: [], repos: [{ githubRepo: R }, { githubRepo: "o/quiet" }], ...extra });

// The receiver's validation, rule by rule: a message that fails it is stored there as malformed.
const text = (v) => typeof v === "string" && v.length > 0;
const textOrNull = (v) => v === null || text(v);
const num = (v) => Number.isInteger(v) && v > 0 && v <= 2147483647;
const instant = (v) => typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v);
const repo = (v) => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v);
function assertValid(m) {
  const ok = (cond, what) => assert.ok(cond, `${what}: ${JSON.stringify(m).slice(0, 400)}`);
  ok(m.v === 1 && /^[A-Za-z0-9._:-]{1,200}$/.test(m.eventId) && instant(m.at), "envelope");
  if (m.kind === "snapshot") {
    ok(repo(m.repo) && m.cards.length <= 1000 && new Set(m.cards.map((c) => c.number)).size === m.cards.length, "snapshot");
    for (const c of m.cards) {
      assert.deepEqual(Object.keys(c).sort(), ["agent", "assignees", "hold", "labels", "number", "pr", "signoff", "stage", "title", "url", "waitReason"]);
      ok(num(c.number) && text(c.title) && text(c.url) && text(c.stage) && c.labels.every(text) && c.assignees.every(text), "card");
      ok(textOrNull(c.waitReason) && (c.pr === null || num(c.pr)), "card optional fields");
      ok(c.hold === null || (text(c.hold.action) && textOrNull(c.hold.commentUrl)), "hold");
      ok(c.signoff === null || (num(c.signoff.pr) && text(c.signoff.url) && c.signoff.unsigned.every(num)), "signoff");
      ok(c.agent === null || (text(c.agent.seat) && text(c.agent.phase) && instant(c.agent.startedAt)), "agent");
    }
  } else if (m.kind === "change") {
    ok(repo(m.repo) && num(m.number) && ["stage", "session", "hold", "unhold", "pr", "merged", "promoted", "release"].includes(m.type), "change");
    for (const k of ["stage", "agent", "detail", "url"]) ok(textOrNull(m[k] ?? null), k);
    ok((m.detail ?? "").length <= 500, "detail length");
  } else {
    ok(m.kind === "heartbeat" && m.repos.every(repo) && m.stages.length > 0, "heartbeat");
    for (const s of m.stages) ok(text(s.id) && text(s.name) && text(s.meaning) && textOrNull(s.owner), "stage");
  }
}

let srv, got, status, plugin, dir, savedDir, savedEnv, warns, logger;
beforeEach(async () => {
  got = []; status = 202; warns = [];
  logger = { info() {}, debug() {}, error() {}, warn: (m) => warns.push(m), child() { return logger; } };
  srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      if (status === 202) got.push({ url: req.url, headers: req.headers, raw, m: JSON.parse(raw) });
      res.writeHead(status).end();
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  dir = mkdtempSync(join(tmpdir(), "work-board-"));
  savedDir = stateDir(); setStateDir(dir);
  savedEnv = [BASE_URL_ENV, KEY_ENV].map((k) => [k, process.env[k]]);
  process.env[BASE_URL_ENV] = `http://127.0.0.1:${srv.address().port}`;
  process.env[KEY_ENV] = KEY;
});
afterEach(async () => {
  plugin?.stop(); plugin = null;
  for (const [k, v] of savedEnv) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  setStateDir(savedDir);
  srv.closeAllConnections();
  await new Promise((r) => srv.close(r));
  rmSync(dir, { recursive: true, force: true });
});

const start = (config = cfg()) => { plugin = new WorkBoardPlugin(); plugin.start(config, { logger, configText: () => null }); };
const send = async (...events) => {
  for (const e of events) await plugin.observer.onEvent(e, logger);
  await settle();
};
// A pass already in flight ends first; the second flush sends what arrived during it.
const settle = async () => { await plugin.observer.flush(); await plugin.observer.flush(); };
const of = (kind) => got.map((g) => g.m).filter((m) => m.kind === kind);
const latest = (n) => of("snapshot").findLast((m) => m.repo === R).cards.find((c) => c.number === n);
const queued = () => readFileSync(join(dir, "work-board", "changes.jsonl"), "utf8").split("\n").filter(Boolean);

test("off, or on without its environment: nothing is sent and the missing names are said once", async () => {
  const off = new WorkBoardPlugin();
  assert.equal(off.enabled({ workBoard: { enabled: false } }), false);
  assert.equal(off.observer, undefined);
  delete process.env[KEY_ENV];
  assert.deepEqual(workBoardMissingEnv(), [KEY_ENV]);
  start();
  assert.equal(plugin.observer, undefined);
  assert.equal(warns.length, 1);
  assert.match(warns[0], new RegExp(KEY_ENV));
  assert.equal(got.length, 0);
});

test("the heartbeat lists every repo and every stage in lifecycle order", async () => {
  start(); await settle();
  const [beat, ...more] = of("heartbeat");
  assert.equal(more.length, 0, "one is sent until the next is due");
  assertValid(beat);
  assert.deepEqual(beat.repos, [R, "o/quiet"]);
  assert.deepEqual(beat.stages.map((s) => s.id), [...STAGES]);
});

test("each body is signed, and carries its event id as the job id", async () => {
  start(); await settle();
  const { url, headers, raw, m } = got[0];
  assert.equal(url, "/slashbin/foreman-board/events");
  assert.equal(headers["x-slashbin-job-id"], m.eventId);
  assert.equal(headers["x-slashbin-signature"], `sha256=${createHmac("sha256", KEY).update(raw).digest("hex")}`);
});

test("a snapshot carries every key, only open staged cards, and is not sent again unchanged", async () => {
  start();
  const cards = [
    card(3, "awaitingSignoff", { signoff: { pr: 9, url: "https://github.com/o/r/pull/9", unsigned: [3], extra: 1 } }),
    card(1, "pendingVerification"),
    card(2, "blocked", { hold: { action: "Pick a name", comment: "long", commentUrl: "" }, labels: ["approved", "", "urgent"] }),
    card(4, null), card(5, "done"), card(6, null, { state: "completed" }),
  ];
  const items = [{ item: item(1), stage: "pendingVerification", detail: "", waitReason: "grant" }];
  await send(snap(cards, items), snap(cards, items));
  const sent = of("snapshot");
  assert.equal(sent.length, 1);
  assertValid(sent[0]);
  assert.deepEqual(sent[0].cards.map((c) => c.number), [1, 2, 3]);
  assert.equal(latest(1).waitReason, "grant");
  assert.deepEqual(latest(2).hold, { action: "Pick a name", commentUrl: null });
  assert.deepEqual(latest(2).labels, ["approved", "urgent"]);
  assert.deepEqual(latest(3).signoff, { pr: 9, url: "https://github.com/o/r/pull/9", unsigned: [3] });
  await send(snap(cards.slice(0, 1)));
  assert.deepEqual(of("snapshot").at(-1).cards.map((c) => c.number), [3]);
  assert.ok(of("snapshot").at(-1).at > sent[0].at);
});

test("each card carries its own assignees, [] when none; only a changed assignee sends a new snapshot", async () => {
  start();
  const cards = (one) => [card(1, "approved", { assignees: one }), card(2, "approved", { assignees: ["bo"] }), card(3, "approved", { assignees: [] }), card(4, "approved")];
  await send(snap(cards(["al", "cy"])));
  assertValid(of("snapshot")[0]);
  assert.deepEqual([1, 2, 3, 4].map((n) => latest(n).assignees), [["al", "cy"], ["bo"], [], []]);
  await send(snap(cards(["cy", "al"])));
  assert.equal(of("snapshot").length, 1, "the same people in another order is not a change");
  await send(snap(cards(["bo"])));
  assert.equal(of("snapshot").length, 2);
  assert.deepEqual(latest(1).assignees, ["bo"]);
});

test("a running session places its cards and names the agent; a card it may not place stays put", async () => {
  start();
  await send(snap([card(1, "approved"), card(2, "approved")]), session("implement", "started", [1, 2], { cardHeld: [2] }));
  assert.equal(latest(1).stage, "implementing");
  assert.deepEqual(latest(1).agent, { seat: "Foreman", phase: "implement", startedAt: "2026-01-02T03:04:05.000Z" });
  assert.equal(latest(2).stage, "approved");
  assert.equal(latest(2).agent, null);
  await send(session("implement", "finished", [1, 2], { workedItems: [item(1)], outcome: "completed", detail: "built" }));
  assert.equal(latest(1).agent, null);
  assert.deepEqual(of("change").slice(-2).map((c) => c.detail), ["implement finished: built", "implement finished: not worked in this run"]);
  got.forEach((g) => assertValid(g.m));
});

test("a hold shows with its reason until it is lifted, worked again, or the card moves on", async () => {
  const hold = { kind: "blocked", item: item(1), reason: "no PR came out" };
  start();
  await send(snap([card(1, "approved")]), hold, hold);
  assert.equal(latest(1).stage, "blocked");
  assert.deepEqual(latest(1).hold, { action: "no PR came out", commentUrl: null });
  assert.equal(of("change").filter((c) => c.type === "hold").length, 1, "a repeated hold is one history line");

  await send({ kind: "unblocked", item: item(1), reason: "ready again" });
  assert.equal(latest(1).stage, "approved");
  assert.equal(latest(1).hold, null);

  await send(hold, session("implement", "started", [1]), session("implement", "failed", [1]));
  assert.equal(latest(1).stage, "approved");
  assert.equal(latest(1).hold, null);

  await send(hold, { kind: "transition", item: item(1), from: "approved", to: "inReview", stage: "inReview" });
  assert.equal(latest(1).stage, "inReview");
  assert.equal(of("change").filter((c) => c.type === "hold").length, 3);

  await send({ kind: "escalated", item: item(1), reason: "which one?" }, snap([card(1, "changesRequested")]));
  assert.equal(latest(1).stage, "needsRuling", "a ruling is owed whatever the labels say");
  got.forEach((g) => assertValid(g.m));
});

test("moves, links and releases are history lines; a finished card leaves the board", async () => {
  start();
  const release = { kind: "release", release: { repo: R, state: "waiting", pr: 8, url: "https://github.com/o/r/pull/8", issues: [item(1), item(2)], productionBranch: "main", waitReason: "its window opens at 3" } };
  await send(
    snap([card(1, "implementing"), card(2, "releasing")]),
    { kind: "prLink", item: item(1), prUrl: "https://github.com/o/r/pull/7" },
    { kind: "merged", item: item(1) }, { kind: "promoted", item: item(1) }, release, release,
    { kind: "verifyWaiting", item: item(1), reason: "deploy pending" }, { kind: "verifyWaiting", item: item(1), reason: "deploy pending" },
    { kind: "transition", item: item(2), from: "releasing", to: "released", stage: "done" },
  );
  assert.equal(latest(1).pr, 7);
  assert.equal(latest(2), undefined);
  assert.deepEqual(of("change").map((c) => [c.number, c.type, c.detail]), [
    [1, "pr", null], [1, "merged", null], [1, "promoted", null],
    [1, "release", "Release waiting: its window opens at 3"], [2, "release", "Release waiting: its window opens at 3"],
    [1, "session", "Dev verification is waiting: deploy pending"],
    [2, "stage", "releasing → released"],
  ]);
  got.forEach((g) => assertValid(g.m));
});

test("an outage: history is resent in order after a restart, snapshots only at their newest, and it is said once", async () => {
  status = 503;
  start();
  await send(snap([card(1, "approved")]), { kind: "prLink", item: item(1), prUrl: "https://github.com/o/r/pull/7" }, { kind: "merged", item: item(1) });
  await send(snap([card(1, "merged")]));
  assert.equal(warns.length, 1);
  assert.match(warns[0], /send failed: HTTP 503/);
  const ids = queued().map((l) => JSON.parse(l).eventId);
  assert.equal(ids.length, 3);

  plugin.stop();
  appendFileSync(join(dir, "work-board", "changes.jsonl"), '{"v":1,"kind":"chan'); // torn by a crash
  start();
  await send({ kind: "promoted", item: item(1) });
  status = 202;
  await send(snap([card(1, "merged")]));
  assert.deepEqual(of("change").map((c) => c.type), ["pr", "merged", "stage", "promoted"]);
  assert.deepEqual(of("change").slice(0, 3).map((c) => c.eventId), ids, "a resend keeps its event id");
  assert.equal(of("snapshot").length, 1);
  assert.equal(latest(1).pr, 7, "the PR is remembered across the restart");
  assert.deepEqual(queued(), []);
  assert.match(warns.at(-1), /recovered/);
});

test("a receiver that never answers does not hold the event queue", async () => {
  srv.removeAllListeners("request");
  srv.on("request", () => {});
  start();
  const t = Date.now();
  await plugin.observer.onEvent({ kind: "merged", item: item(1) }, logger);
  assert.ok(Date.now() - t < 1000);
  assert.equal(queued().length, 1, "already on disk");
});

test("text is redacted before it is cut, and never ends in half a character", async () => {
  process.env.BOARD_TEST_SECRET = "hunter2hunter2";
  try {
    start(cfg({ sessionEnv: ["BOARD_TEST_SECRET"] }));
    await send(
      snap([card(1, "approved", { title: `Leak hunter2hunter2 ${KEY}` })]),
      { kind: "blocked", item: item(1), reason: `${"x".repeat(495)}hunter2hunter2` },
      { kind: "unblocked", item: item(1), reason: `${"y".repeat(499)}😀` },
    );
  } finally { delete process.env.BOARD_TEST_SECRET; }
  const wire = got.map((g) => g.raw.toString()).join("\n");
  assert.ok(!wire.includes("hunter2") && !wire.includes(KEY));
  assert.equal(of("change").at(-1).detail, "y".repeat(499));
  got.forEach((g) => assertValid(g.m));
});

test("a changed config is picked up without losing the queue", async () => {
  start(); await settle();
  const before = plugin.observer;
  plugin.reconfigure(cfg({ repos: [{ githubRepo: "o/new" }] }), { logger, configText: () => null });
  assert.equal(plugin.observer, before);
});

// ---- where a card stands: every producer path, not only an announced hold ----

const waiting = (n, reason, extra = {}) => ({ item: item(n), reason, ...extra });
const waits = (...items) => ({ kind: "waiting", repo: R, items });
const lines = (n, ...types) => of("change").filter((c) => c.number === n && types.includes(c.type)).map((c) => [c.type, c.detail]);
const restart = () => { plugin.stop(); start(); };

for (const [name, extra, stage] of [["skipped", { skipped: true }, "blocked"], ["not skipped", { skipped: false }, "approved"], ["unmarked", {}, "approved"]]) {
  test(`a card in the waiting set (${name}) shows its reason until the set no longer has it`, async () => {
    start();
    await send(snap([card(1, "approved"), card(2, "approved")]), waits(waiting(1, "its input is missing", extra)));
    assert.equal(latest(1).stage, stage);
    assert.equal(latest(1).hold.action, "its input is missing");
    assert.equal(latest(2).hold, null);
    await send(snap([card(1, "approved"), card(2, "approved")]), waits(waiting(1, "its input is missing", extra)));
    assert.equal(latest(1).stage, stage, "an ordinary snapshot keeps it");
    assert.equal(latest(1).hold.action, "its input is missing");
    await send(waits(waiting(2, "another reason")));
    assert.equal(latest(1).hold, null, "no longer in the set");
    assert.equal(latest(1).stage, "approved");
    await send(waits());
    assert.equal(latest(2).hold, null, "an empty set clears it");
    assert.deepEqual(lines(1, "hold", "unhold"), [["hold", "its input is missing"], ["unhold", "No longer waiting: its input is missing"]]);
    got.forEach((g) => assertValid(g.m));
  });
}

test("a dev verification's wait is on the card, redacted and cut, until it resumes or the card moves on", async () => {
  start();
  const merged = snap([card(1, "merged"), card(2, "merged")]);
  await send(merged, { kind: "verifyWaiting", item: item(1), reason: `${KEY} ${"x".repeat(600)}` }, { kind: "verifyWaiting", item: item(2), reason: "deploy pending" });
  assert.match(latest(1).hold.action, /^Dev verification is waiting: /);
  assert.ok(latest(1).hold.action.length <= 500 && !latest(1).hold.action.includes(KEY));
  restart();
  await send(merged);
  assert.equal(latest(2).hold.action, "Dev verification is waiting: deploy pending");
  await send(session("verify", "started", [1]), snap([card(1, "merged"), card(2, "pendingVerification")]));
  assert.equal(latest(1).hold, null, "resumed");
  assert.equal(latest(2).hold, null, "moved on");
  got.forEach((g) => assertValid(g.m));
});

for (const [form, record] of [
  ["a deferral for an unavailable verifier, which keeps no record", {}],
  ["a scheduled wait, whose held record stays until the verdict", { verifyHeld: true, heldReason: `${KEY} ${"x".repeat(600)}` }],
]) {
  test(`a resumed dev verification is shown running, with no expired reason: ${form}`, async () => {
    start();
    const waiting = snap([card(1, "merged")], [{ item: item(1), stage: "merged", detail: "", ...record }]);
    await send(waiting, { kind: "verifyWaiting", item: item(1), reason: `${KEY} ${"x".repeat(600)}` }, waiting);
    const reason = latest(1).hold.action;
    assert.ok(reason.length <= 500 && reason.includes("xxx") && !reason.includes(KEY));
    const running = () => assert.deepEqual([latest(1).stage, latest(1).agent?.seat, latest(1).hold], ["verifying", "SRE", null]);
    await send(session("verify", "started", [1]));
    running();
    await send(waiting, snap([card(1, "merged"), card(2, "approved")], waiting.items));
    running();
    await send(session("verify", "completed", [1]), snap([card(1, "pendingVerification")]));
    assert.deepEqual([latest(1).stage, latest(1).agent, latest(1).hold], ["pendingVerification", null, null]);
    got.forEach((g) => assertValid(g.m));
  });
}

test("a stage move is written once, whether a snapshot, an event or both show it", async () => {
  start();
  await send(snap([card(1, "approved"), card(2, "approved")]));
  await send(snap([card(1, "approved"), card(2, "approved")]));
  assert.deepEqual(lines(1, "stage"), [], "the first sight of a card is not a move");
  await send(snap([card(1, "inReview"), card(2, "approved")]));
  await send(snap([card(1, "inReview"), card(2, "approved")]));
  await send({ kind: "transition", item: item(2), from: "approved", to: "inReview" }, snap([card(1, "inReview"), card(2, "inReview")]));
  assert.deepEqual(lines(1, "stage"), [["stage", "approved → inReview"]]);
  assert.deepEqual(lines(2, "stage"), [["stage", "approved → inReview"]]);
  restart();
  await send(snap([card(1, "merged"), card(2, "inReview")]));
  await send(snap([card(2, "inReview")]));
  assert.deepEqual(lines(1, "stage"), [["stage", "approved → inReview"], ["stage", "inReview → merged"]]);
});

test("a hold outlives a restart until the source says it is over", async () => {
  start();
  const held = [{ item: item(1), stage: "approved", detail: "", foremanHeld: true }];
  await send(snap([card(1, "approved")], held), { kind: "blocked", item: item(1), reason: "needs an input" });
  restart();
  await send(snap([card(1, "approved")], held));
  assert.deepEqual([latest(1).stage, latest(1).hold.action], ["blocked", "needs an input"]);
  await send(snap([card(1, "approved")], [{ ...held[0], foremanHeld: false }]));
  assert.deepEqual([latest(1).stage, latest(1).hold], ["approved", null]);
  assert.deepEqual(lines(1, "hold", "unhold"), [["hold", "needs an input"], ["unhold", "No longer held: needs an input"]]);
});

test("a held dev verification found at startup, with no event, is blocked and says why", async () => {
  start();
  const held = { item: item(1), stage: "merged", detail: "", verifyHeld: true, heldReason: "the check failed twice" };
  await send(snap([card(1, "merged"), card(2, "merged")], [held, { ...held, item: item(2), heldReason: undefined }]));
  assert.deepEqual([latest(1).stage, latest(1).hold.action], ["blocked", "the check failed twice"]);
  assert.equal(latest(2).hold.action, "Dev verification is held");
  restart();
  await send(snap([card(1, "merged"), card(2, "merged")], [held]));
  assert.deepEqual([latest(1).stage, latest(1).hold.action], ["blocked", "the check failed twice"], "after a restart");
  await send(session("verify", "started", [1]), session("verify", "failed", [1]));
  assert.deepEqual([latest(1).stage, latest(1).hold.action], ["blocked", "the check failed twice"], "still held after a run");
  await send(snap([card(1, "merged")]));
  assert.deepEqual([latest(1).stage, latest(1).hold], ["merged", null]);
});

test("a card whose PR the source already knows shows it with no event", async () => {
  start();
  await send(snap([card(1, "inReview", { pr: 12 })]));
  assert.equal(latest(1).pr, 12);
});

// ---- an approved card that is not being built says why ----

const pick = (n, reason) => card(n, "approved", { pickup: { reason } });

for (const reason of ["its Pre-Flight waits on o/quiet#8 to be CLOSED", "blocked by #9", "Queued behind open Foreman PR #7", "its blockers could not be read (HTTP 502)"]) {
  test(`an approved card says why it is not built: ${reason}`, async () => {
    start();
    for (let i = 0; i < 3; i++) await send(snap([pick(1, reason), pick(2, null)]));
    restart();
    await send(snap([pick(1, reason), pick(2, null)]));
    assert.equal(latest(1).stage, "approved");
    assert.deepEqual(latest(1).hold, { action: reason, commentUrl: null });
    assert.equal(latest(1).waitReason, null);
    assert.equal(latest(2).hold, null);
    assert.deepEqual(lines(1, "hold", "unhold"), [["hold", reason]], "one line, not one per pass or restart");
    await send(snap([card(1, "approved")]));
    assert.equal(latest(1).hold.action, reason, "a pass that did not judge it leaves the last answer");
    await send(snap([pick(1, null)]), snap([pick(1, null)]));
    assert.equal(latest(1).hold, null);
    assert.deepEqual(lines(1, "hold", "unhold"), [["hold", reason], ["unhold", `No longer waiting: ${reason}`]]);
    got.forEach((g) => assertValid(g.m));
  });
}

test("a wait that names another card says where that card stands, and follows it", async () => {
  start();
  const other = (stage) => ({ ...snap([]), repo: "o/quiet", cards: [{ ...card(8, stage), item: { issueNumber: 8, repo: "o/quiet" } }], items: [] });
  await send(snap([pick(1, "waits on o/quiet#8 to be CLOSED"), pick(2, "blocked by #3"), card(3, "implementing"), pick(4, "waits on o/unknown#5")]), other("merged"));
  const name = (id) => of("heartbeat")[0].stages.find((s) => s.id === id).name;
  assert.equal(latest(2).hold.action, `blocked by #3 (o/r#3 is now at ${name("implementing")})`);
  assert.equal(latest(1).hold.action, `waits on o/quiet#8 to be CLOSED (o/quiet#8 is now at ${name("merged")})`);
  assert.equal(latest(4).hold.action, "waits on o/unknown#5", "an unknown card's place is not guessed");
  await send(other("pendingVerification"));
  assert.equal(latest(1).hold.action, `waits on o/quiet#8 to be CLOSED (o/quiet#8 is now at ${name("pendingVerification")})`);
  assert.equal(lines(1, "hold").length, 1, "the other card's move is not this card's history");
  await send(snap([pick(1, `o/quiet#8 ${"z".repeat(600)}`)]));
  assert.ok(latest(1).hold.action.length <= 500 && latest(1).hold.action.endsWith(`${name("pendingVerification")})`));
});

test("a build that starts ends the wait", async () => {
  start();
  await send(snap([pick(1, "Queued behind the build of #2")]), session("implement", "started", [1]));
  assert.deepEqual([latest(1).stage, latest(1).hold], ["implementing", null]);
  assert.equal(lines(1, "unhold").length, 1);
});

// ---- the queue drains in time proportional to its length ----

test("draining a backlog moves and rewrites O(n) queued changes, in order", async () => {
  const { mkdirSync, writeFileSync } = await import("node:fs");
  const fs = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const { shift, splice, slice } = Array.prototype;
  const write = fs.writeFileSync, realFetch = globalThis.fetch;
  const isQueue = (a) => a.length > 0 && a[0]?.kind === "change";
  for (const n of [1000, 2000, 4000]) {
    const sent = [];
    const ids = Array.from({ length: n }, (_, i) => `c-${n}-${i}`);
    const file = ids.map((eventId, i) => JSON.stringify({ v: 1, kind: "change", eventId, repo: R, number: 1, at: new Date(i).toISOString(), type: "merged" })).join("\n") + "\n";
    mkdirSync(join(dir, "work-board"), { recursive: true });
    writeFileSync(join(dir, "work-board", "changes.jsonl"), file);
    let moved = 0, bytes = 0;
    Array.prototype.shift = function () { if (isQueue(this)) moved += this.length; return shift.call(this); };
    Array.prototype.splice = function (...a) { if (isQueue(this)) moved += this.length; return splice.apply(this, a); };
    Array.prototype.slice = function (...a) { const r = slice.apply(this, a); if (isQueue(this)) moved += r.length; return r; };
    fs.writeFileSync = (path, data, ...rest) => { if (String(path).includes("changes.jsonl")) bytes += data.length; return write(path, data, ...rest); };
    syncBuiltinESMExports();
    globalThis.fetch = async (_url, { body }) => { sent.push(JSON.parse(Buffer.from(body))); return new Response(null, { status: 202 }); };
    try { start(); await settle(); }
    finally {
      globalThis.fetch = realFetch;
      Object.assign(Array.prototype, { shift, splice, slice });
      for (const k of ["shift", "splice", "slice"]) Object.defineProperty(Array.prototype, k, { enumerable: false });
      fs.writeFileSync = write; syncBuiltinESMExports();
    }
    assert.deepEqual(sent.filter((m) => m.kind === "change").map((m) => m.eventId), ids);
    assert.deepEqual(queued(), []);
    assert.ok(moved <= 2 * n, `${n} queued: ${moved} moved`);
    assert.ok(bytes <= 2 * file.length, `${n} queued: ${bytes} bytes rewritten of ${file.length}`);
    plugin.stop();
  }
});

test("each review milestone is one history line at its own time, whichever report carries it, and again for the next review", async () => {
  start();
  const m = (milestone, at, detail) => ({ milestone, at: `2026-01-02T03:0${at}:00.000Z`, ...(detail ? { detail } : {}) });
  const progress = (...milestones) => ({ kind: "reviewProgress", repo: R, pr: 7, items: [item(1)], milestones });
  const first = [m("reading_began", 1), m("reading_complete", 2, "14 files"), m("depth_check_began", 2)];
  await send(snap([card(1, "inReview")]), session("review", "started", [1]), progress(first[0]), progress(...first));
  plugin.stop(); start(); // a restart says none of them twice
  await send(progress(...first), session("review", "finished", [1], { report: { milestones: [...first, m("final_check_complete", 4)] } }));
  await send(session("review", "started", [1], { runId: "run-2" }), progress(m("reading_began", 8)));
  const lines = of("change").filter((c) => c.type === "session" && !/^review /.test(c.detail));
  lines.forEach(assertValid);
  assert.deepEqual(lines.map((c) => [c.at.slice(14, 16), c.agent, c.detail, c.stage ?? null]), [
    ["01", "Tech Lead", "Reading began", null],
    ["02", "Tech Lead", "Reading complete: 14 files", null],
    ["02", "Tech Lead", "Depth check began", null],
    ["04", "Tech Lead", "Final check complete", null],
    ["08", "Tech Lead", "Reading began", null],
  ]);
});
