// Session activity (docs/activity.md): the line format, the output filters, the queue's cap and the sender's limits.
// The whole path, with a real sender process, is scripts/foreman/foreman-activity-log-acceptance.mjs, run at the end.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ActivityLineFilter, MAX_TEXT, knownTool, parseActivityLine, readRecord, withoutText } from "../dist/activity/line.js";
import { ActivityQueue, segments, setActivityQueue } from "../dist/activity/queue.js";
import { ActivitySession, INSTANCE, currentActivity, withActivity } from "../dist/activity/session.js";
import { SecretRemover } from "../dist/activity/secrets.js";
import { StreamOutput } from "../dist/activity/stream.js";
import { ActivitySender, SENDER_LIMITS, takeLock } from "../dist/activity/sender.js";
import { endpointProblem, logsEndpoint, logsHeaders } from "../dist/activity/otlp.js";
import { builtWording, wordingOf } from "../dist/activity/wording.js";
import { createLogger, setLogTap } from "../dist/logger.js";

const logger = () => { const lines = []; return { lines, info() {}, debug() {}, error() {}, warn: (m) => lines.push(m), child() { return this; } }; };
const scratch = (t) => { const d = mkdtempSync(join(tmpdir(), "activity-")); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const SESSION = "11111111-2222-4333-8444-555555555555";
const rec = (seq, extra = {}) => ({ kind: "step", instance: INSTANCE, session: SESSION, seq, time: "2026-01-01T00:00:00.000Z", phase: "implement", repo: "o/r", cards: [1], step: seq, state: "finished", tool: "Bash", ...extra });

test("an agent's line is read field by field; anything it adds is gone", () => {
  const l = (o) => `AGENT_ACTIVITY ${JSON.stringify(o)}`;
  assert.deepEqual(parseActivityLine(l({ v: 1, step: 2, state: "finished", tool: "Bash", at: "2026-01-01T00:00:00Z", ms: 5, exit: 1, ok: false, bytes: 9, command: "x", session: "y" })),
    { step: 2, state: "finished", tool: "Bash", at: "2026-01-01T00:00:00.000Z", ms: 5, exit: 1, ok: false, bytes: 9 });
  assert.deepEqual(parseActivityLine(l({ v: 1, step: 1, state: "started", tool: "my secret tool", at: "my secret", ms: "12", exit: 1.5 })), { step: 1, state: "started", tool: "other" });
  for (const bad of [l({ v: 2, step: 1, state: "started" }), l({ v: 1, step: 0, state: "started" }), l({ v: 1, step: 1, state: "secret" }), "AGENT_ACTIVITY nope", "AGENT_ACTIVITY null", l({ v: 1, step: 1, state: "started", pad: "x".repeat(3000) })]) assert.equal(parseActivityLine(bad), undefined);
  assert.deepEqual(["Bash", "command_execution", "mcp__private__get", "Secret", 7].map(knownTool), ["Bash", "command_execution", "mcp", "other", "other"]);
});

test("a queue line is rebuilt from the known fields, and a malformed one is not read", () => {
  assert.deepEqual(readRecord(JSON.stringify({ ...rec(1), note: "secret", tool: "secret" })), { ...rec(1), tool: "other", withheld: "off" });
  for (const [said, kept] of [[{ text: "hi", cut: 3, withheld: "off" }, { text: "hi", cut: 3 }], [{ text: "x".repeat(MAX_TEXT + 1), cut: 3 }, { withheld: "off" }], [{ text: 7 }, { withheld: "off" }], [{ withheld: "a secret" }, { withheld: "off" }], [{ withheld: "too-large" }, { withheld: "too-large" }]])
    assert.deepEqual(readRecord(JSON.stringify({ ...rec(1), ...said })), { ...rec(1), ...kept });
  assert.equal("text" in parseActivityLine('AGENT_ACTIVITY {"v":1,"step":1,"state":"finished","text":"hi"}'), false, "an agent cannot hand in text");
  for (const bad of [{ session: "secret" }, { repo: "a secret" }, { phase: "two words" }, { cards: ["secret"] }, { time: "then" }, { kind: "secret" }, { seq: 0 }]) assert.equal(readRecord(JSON.stringify({ ...rec(1), ...bad })), undefined, JSON.stringify(bad));
});

test("the line filter takes out whole activity lines only, wherever the chunks split", () => {
  const text = "a\nAGENT_ACTIVITY one\nAGENT b\nsay AGENT_ACTIVITY mid\nAGENT_ACTIVITY two";
  for (let n = 1; n <= text.length; n++) {
    const seen = [], f = new ActivityLineFilter((l) => seen.push(l));
    let out = "";
    for (let i = 0; i < text.length; i += n) out += f.push(text.slice(i, i + n));
    out += f.flush();
    assert.deepEqual([out, seen], ["a\nAGENT b\nsay AGENT_ACTIVITY mid\n", ["AGENT_ACTIVITY one", "AGENT_ACTIVITY two"]], `chunks of ${n}`);
  }
});

const plainOf = (events, split = 7) => {
  const steps = { started() {}, finished() {}, toolOf() {} }, s = new StreamOutput(steps, 3), b = Buffer.from(events.map((e) => (typeof e === "string" ? e : JSON.stringify(e))).join("\n"));
  let out = "";
  for (let i = 0; i < b.length; i += split) out += s.push(b.subarray(i, i + split));
  return out + s.end();
};
test("a streamed session's output is the text a plain one prints", () => {
  assert.equal(plainOf([{ type: "system" }, { type: "result", subtype: "success", result: "Häppy.\nFOREMAN_STAGE pass" }, ""]), "Häppy.\nFOREMAN_STAGE pass\n");
  assert.equal(plainOf([{ type: "result", subtype: "error_max_turns", is_error: true, result: null }]), "Error: Reached max turns (3)");
  assert.equal(plainOf([{ type: "result", subtype: "error_during_execution", errors: ["boom"] }]), "Error: boom");
  assert.equal(plainOf(["Error: bad flag", '{"not":"an event"}', "{broken"]), 'Error: bad flag\n{"not":"an event"}\n{broken', "what is not a stream event passes through");
  assert.equal(plainOf([{ type: "assistant", message: { content: [{ type: "text", text: "REVISION_NO_COMMIT" }] } }]), "", "a killed session has no final text");
});

test("the runner streams only inside an activity session, fenced ones too, and hands back the same text", async (t) => {
  const dir = scratch(t), bin = join(dir, "bin"), repo = join(dir, "repo"), home = join(dir, "home");
  for (const d of [bin, repo, home]) mkdirSync(d);
  writeFileSync(join(bin, "package.json"), '{"type":"commonjs"}');
  writeFileSync(join(bin, "claude"), `#!/usr/bin/env node
process.stdin.resume().on("end", () => {
  if (!process.argv.includes("stream-json")) return console.log("final\\nREVISION_NO_COMMIT: none");
  for (const o of [{ type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "Bash" }] } }, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: "x" }] } }, { type: "result", result: "final\\nREVISION_NO_COMMIT: none" }]) console.log(JSON.stringify(o));
});\n`, { mode: 0o755 });
  // A stand-in fence: runs what follows "--", so the fenced path is exercised on any host.
  writeFileSync(join(bin, "bwrap"), '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  const saved = { ...process.env };
  t.after(() => { setActivityQueue(null); for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });
  Object.assign(process.env, { PATH: `${bin}:${saved.PATH}`, HOME: home, AI_AGENT_CONFINE_BWRAP: join(bin, "bwrap") });
  const { spawnClaudeWithOptions } = await import("../dist/session/runner.js");
  const { ForemanRuntime } = await import("../dist/runtime.js");
  const trust = new ForemanRuntime().trust, log = logger(), transcript = join(dir, "t.log");
  const run = (confine) => spawnClaudeWithOptions("go", { trust, cwd: repo, sessionEnv: [], lifecycleLabels: {}, allowedTools: [], maxTurns: 1, maxDurationMs: 30_000, confine, transcriptPath: transcript }, log);
  const q = []; const about = { phase: "revise", repo: "o/r", items: [{ issueNumber: 5, repo: "o/r" }] };
  for (const confine of [false, true]) {
    setActivityQueue(null);
    const plain = await withActivity(about, () => run(confine));
    setActivityQueue({ write: (r) => q.push(r) });
    const streamed = await withActivity(about, () => run(confine));
    assert.deepEqual(streamed, plain, `confine ${confine}`);
    assert.equal(plain.stdout, "final\nREVISION_NO_COMMIT: none\n", plain.stderr);
  }
  assert.deepEqual(q.map((r) => [r.kind, r.seq]), [["start", 1], ["step", 2], ["step", 3], ["end", 4], ["start", 1], ["step", 2], ["step", 3], ["end", 4]]);
  assert.equal(readFileSync(transcript, "utf8").includes('"tool_use"'), false, "the transcript keeps the plain text");
});

test("activity off: the work just runs, and a throw still ends an active session", async (t) => {
  t.after(() => setActivityQueue(null));
  assert.equal(await withActivity({ phase: "em", repo: "o/r", items: [] }, async () => currentActivity()), undefined);
  const q = [];
  setActivityQueue({ write: (r) => q.push(r) });
  await assert.rejects(withActivity({ phase: "em", repo: "o/r", items: [] }, async () => { throw new Error("x"); }), /x/);
  assert.deepEqual(q.map((r) => r.kind), ["start", "end"]);
  for (const r of q) assert.ok(readRecord(JSON.stringify(r)), "every line written can be read back");
  const two = new ActivitySession({ phase: "qa", repo: "o/r", items: [] }), a = two.source(), b = two.source();
  a.line('AGENT_ACTIVITY {"v":1,"step":1,"state":"started"}'); b.line('AGENT_ACTIVITY {"v":1,"step":1,"state":"started"}'); a.line('AGENT_ACTIVITY {"v":1,"step":1,"state":"finished"}');
  assert.deepEqual(q.slice(-3).map((r) => r.step), [1, 2, 1], "two programs' steps do not share a number");
});

test("the queue is private, drops the oldest past its cap, and counts every line it lost", (t) => {
  const dir = join(scratch(t), "q"), log = logger(), line = JSON.stringify(rec(1)).length + 1;
  const q = new ActivityQueue(dir, INSTANCE, log, { segmentBytes: line * 2, capBytes: line * 8 });
  for (let i = 1; i <= 40; i++) q.write(rec(i));
  const rows = segments(dir).flatMap((s) => readFileSync(join(dir, s.name), "utf8").trim().split("\n").map((l) => readRecord(l)));
  const kept = rows.filter((r) => r.kind === "step"), lost = rows.filter((r) => r.kind === "lost").reduce((n, r) => n + r.lines, 0);
  assert.ok(kept.length < 20 && kept.at(-1).seq === 40);
  assert.equal(kept.length + lost, 40, "kept and lost add up, counts inside dropped files included");
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, readdirSync(dir)[0])).mode & 0o777, 0o600);
});

test("a queue that cannot be written never throws, warns once, and counts what it lost", { skip: process.getuid?.() === 0 }, (t) => {
  const dir = join(scratch(t), "q"), log = logger();
  mkdirSync(dir); chmodSync(dir, 0o500);
  const q = new ActivityQueue(dir, INSTANCE, log);
  q.write(rec(1)); q.write(rec(2));
  assert.equal(log.lines.length, 1);
  chmodSync(dir, 0o700);
  q.write(rec(3));
  const rows = readFileSync(join(dir, readdirSync(dir)[0]), "utf8").trim().split("\n").map(readRecord);
  assert.deepEqual(rows.map((r) => r.lines ?? r.seq), [2, 3]);
});

const readAll = (dir) => segments(dir).flatMap((s) => readFileSync(join(dir, s.name), "utf8").trim().split("\n").filter(Boolean).map(readRecord));
const bytesIn = (dir) => segments(dir).reduce((n, s) => n + statSync(join(dir, s.name)).size, 0);
const tally = (rows) => ({ seqs: rows.filter((r) => r.kind === "step").map((r) => r.seq), lost: rows.filter((r) => r.kind === "lost").reduce((n, r) => n + r.lines, 0) });

for (const restarted of [false, true]) {
  test(`two writers: one whose open segment the other removed still gets its new lines sent, by ${restarted ? "a restarted" : "the same"} sender`, async (t) => {
    const dir = scratch(t), st = await store(t), said = [], row = (seq) => rec(100 + seq), size = JSON.stringify(row(1)).length + 1;
    const limits = { segmentBytes: size * 5, capBytes: size * 8 };
    const a = new ActivityQueue(dir, INSTANCE, logger(), limits), b = new ActivityQueue(dir, INSTANCE, logger(), limits);
    for (let i = 1; i <= 3; i++) a.write(row(i));
    let s = sender(dir, st.url, said);
    await drain(s);
    assert.deepEqual(st.seqs(), [101, 102, 103]);
    const first = segments(dir)[0].name;
    for (let i = 11; i <= 16; i++) b.write(row(i));
    assert.ok(!segments(dir).some((x) => x.name === first), "the other writer removed it");
    a.write(row(4)); a.write(row(5));
    assert.ok(!segments(dir).some((x) => x.name === first), "its name does not come back");
    if (restarted) s = sender(dir, st.url, said);
    await drain(s);
    const { dropped } = JSON.parse(readFileSync(join(dir, "sent.json"), "utf8")), got = new Set(st.seqs());
    for (const seq of [4, 5]) assert.ok(got.has(100 + seq), `line ${seq} was sent`);
    assert.equal(got.size + (dropped["queue-full"] ?? 0), 11, "sent and counted lost add up to all that was written");
  });
}

test("writers that take turns stay under the shared cap after every write, and drop the oldest first", (t) => {
  const size = JSON.stringify(rec(100)).length + 1;
  for (const [writers, segment, cap] of [[2, 5, 8], [3, 4, 9], [5, 6, 10], [2, 3, 30]]) {
    const dir = scratch(t), all = Array.from({ length: writers }, () => new ActivityQueue(dir, INSTANCE, logger(), { segmentBytes: size * segment, capBytes: size * cap }));
    let gone = [], before = [];
    for (let i = 0; i < 90; i++) {
      all[i % writers].write(rec(100 + i));
      const at = `${writers} writers, line ${i + 1}`, now = segments(dir).map((s) => s.name), { seqs, lost } = tally(readAll(dir));
      assert.ok(bytesIn(dir) <= size * cap, `${at}: ${bytesIn(dir)} bytes, cap ${size * cap}`);
      assert.equal(seqs.length + lost, i + 1, `${at}: kept and counted lost add up`);
      assert.ok(seqs.includes(100 + i), `${at}: the newest line is kept`);
      const left = before.filter((n) => !now.includes(n));
      assert.deepEqual(left, before.slice(0, left.length), `${at}: the oldest files went first`);
      assert.ok(!now.some((n) => gone.includes(n)), `${at}: no removed name comes back`);
      gone = gone.concat(left); before = now;
    }
    assert.ok(gone.length > 0);
  }
});

test("a full queue whose files cannot be removed does not hang a write", { skip: process.getuid?.() === 0 }, (t) => {
  const dir = scratch(t), size = JSON.stringify(rec(100)).length + 1, q = new ActivityQueue(dir, INSTANCE, logger(), { segmentBytes: size * 9, capBytes: size * 2 });
  q.write(rec(100)); q.write(rec(101));
  chmodSync(dir, 0o500);
  try { q.write(rec(102)); } finally { chmodSync(dir, 0o700); }
  assert.equal(tally(readAll(dir)).seqs.at(-1), 102);
});

test("files go out and are dropped by age, not by which writer started first", async (t) => {
  const dir = scratch(t), st = await store(t), size = JSON.stringify(rec(100)).length + 1, pause = () => new Promise((ok) => setTimeout(ok, 3));
  const queue = async (capBytes) => { const q = new ActivityQueue(dir, INSTANCE, logger(), { segmentBytes: size * 3, capBytes }); await pause(); return q; };
  const two = [await queue(1e9), await queue(1e9)];
  // The writers take turns, a whole file each.
  for (let i = 0; i < 18; i++) { if (i % 3 === 0) await pause(); two[Math.floor(i / 3) % 2].write(rec(100 + i)); }
  const all = Array.from({ length: 18 }, (_, i) => 100 + i);
  assert.deepEqual(tally(readAll(dir)), { seqs: all, lost: 0 });
  await pause();
  (await queue(size * 12)).write(rec(118));
  assert.deepEqual(tally(readAll(dir)), { seqs: [...all.slice(9), 118], lost: 9 }, "the three oldest files went, from both writers");
  await drain(sender(dir, st.url, []));
  assert.deepEqual(st.seqs(), [...all.slice(9), 118], "sent oldest first");
});

test("two processes that remove each other's segments lose no line uncounted", async (t) => {
  const dir = scratch(t), N = 1500, size = JSON.stringify(rec(1000)).length + 1;
  const script = `import { ActivityQueue } from ${JSON.stringify(new URL("../dist/activity/queue.js", import.meta.url).href)};
const q = new ActivityQueue(${JSON.stringify(dir)}, ${JSON.stringify(INSTANCE)}, { warn() {} }, { segmentBytes: ${size * 4}, capBytes: ${size * 12} });
const r = ${JSON.stringify(rec(1))}, from = Number(process.argv[1]);
for (let i = 0; i < ${N}; i++) q.write({ ...r, seq: from + i });`;
  await Promise.all([1, 10_001].map((from) => promisify(execFile)(process.execPath, ["--input-type=module", "-e", script, String(from)])));
  const { seqs, lost } = tally(readAll(dir));
  assert.ok(bytesIn(dir) <= size * 12, "under the shared cap once both are done");
  // A line caught in a removal is written again, so the count can only be over.
  assert.ok(new Set(seqs).size + lost >= 2 * N, `${new Set(seqs).size} kept + ${lost} lost < ${2 * N}`);
});

async function store(t, answer = () => [200, "{}"]) {
  const got = [];
  const srv = http.createServer((req, res) => { const c = []; req.on("data", (d) => c.push(d)).on("end", () => { const body = JSON.parse(Buffer.concat(c)); got.push(body.resourceLogs[0].scopeLogs[0].logRecords); const [code, text, headers] = answer(got.length, body); res.writeHead(code, headers).end(text); }); });
  await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
  t.after(() => { srv.closeAllConnections(); srv.close(); });
  const at = (l, k) => { const v = l.attributes.find((a) => a.key === `foreman.${k}`)?.value; return v && (v.stringValue ?? v.boolValue ?? Number(v.intValue)); };
  return { got, url: `http://127.0.0.1:${srv.address().port}/v1/logs`, seqs: () => got.flat().map((l) => at(l, "seq")).filter(Boolean), reports: () => got.flat().filter((l) => at(l, "activity") === "report").map((l) => (k) => at(l, k === "instance" ? k : `sender.${k}`)), texts: () => got.flat().filter((l) => at(l, "session")).map((l) => [l.body.stringValue, at(l, "text"), at(l, "text.withheld")]), coverage: () => got.flat().filter((l) => at(l, "session")).map((l) => [at(l, "activity"), at(l, "text"), at(l, "covered")]) };
}
const sender = (dir, url, said, limits = {}, text = false) => new ActivitySender({ dir, url, headers: {}, serviceName: "foreman", instance: INSTANCE, text }, (m) => said.push(m), { ...SENDER_LIMITS, reportMs: 1e9, ...limits });
const drain = async (s) => { for (let i = 0; i < 50 && !(await s.turn()); i++); };

test("the sender carries on from where it stopped, removes finished files, and skips a torn line with a count", async (t) => {
  const dir = scratch(t), st = await store(t), said = [], log = logger(), size = JSON.stringify(rec(1)).length + 1;
  const q = new ActivityQueue(dir, INSTANCE, log, { segmentBytes: size * 3, capBytes: 1e9 });
  for (let i = 1; i <= 4; i++) q.write(rec(i));
  writeFileSync(join(dir, segments(dir)[0].name), '{"half a li', { flag: "a" });
  await drain(sender(dir, st.url, said));
  assert.deepEqual(st.seqs(), [1, 2, 3, 4]);
  assert.equal(segments(dir).length, 1, "the finished file is gone, the one still written stays");
  q.write(rec(5));
  const s = sender(dir, st.url, said, { reportMs: 0 });
  await drain(s);
  assert.deepEqual(st.seqs(), [1, 2, 3, 4, 5], "a new sender does not send the old lines again");
  assert.equal(st.reports().at(-1)("dropped.unreadable"), 1);
  const old = new Date(Date.now() - 3 * 3_600_000);
  utimesSync(join(dir, segments(dir)[0].name), old, old);
  await drain(s);
  assert.equal(segments(dir).length, 0, "a file nobody has written for hours is finished");
});

test("a refused batch is dropped and counted; a moved store is never followed", async (t) => {
  const dir = scratch(t), said = [], q = new ActivityQueue(dir, INSTANCE, logger());
  let n = 0; // the start-up reports are always taken
  const st = await store(t, (_, body) => (body.resourceLogs[0].scopeLogs[0].logRecords[0].body.stringValue.includes("report") ? [200, "{}"] : ++n === 1 ? [400, "secret reason"] : n === 2 ? [200, '{"partialSuccess":{"rejectedLogRecords":"1"}}'] : n === 3 ? [302, "", { location: "http://127.0.0.1:1/" }] : [200, "{}"]));
  q.write(rec(1)); await drain(sender(dir, st.url, said));
  q.write(rec(2)); await drain(sender(dir, st.url, said));
  q.write(rec(3)); await drain(sender(dir, st.url, said));
  assert.deepEqual(st.seqs(), [1, 2, 3]);
  assert.equal(JSON.parse(readFileSync(join(dir, "sent.json"))).dropped.refused, 2);
  assert.ok(said.some((m) => m.includes("refused 1 line(s) (HTTP 400)")) && said.some((m) => m.includes("not taking lines")));
  assert.equal(said.join().includes("secret") || said.join().includes("127.0.0.1"), false, "neither the answer nor the address is logged");
  await drain(sender(dir, st.url, said));
  assert.deepEqual(st.seqs(), [1, 2, 3, 3], "the line it did not take is sent again");
});

test("every line of a session says its text is withheld and whether a step was seen, so a hung one shows it too", async (t) => {
  const dir = scratch(t), st = await store(t), q = new ActivityQueue(dir, INSTANCE, logger());
  q.write(rec(1, { kind: "start" })); q.write(rec(2)); q.write(rec(3, { kind: "end", steps: 0, covered: false, missed: 0, ms: 1 }));
  await drain(sender(dir, st.url, []));
  assert.deepEqual(st.coverage(), [["start", "withheld", false], ["step", "withheld", true], ["end", "withheld", false]]);
});

test("a logs address alone sends steps and no traces; a reload starts, keeps and stops the sender", async (t) => {
  const saved = { ...process.env }, was = (await import("../dist/state-dir.js")).stateDir();
  const { setStateDir } = await import("../dist/state-dir.js"), { OtelPlugin } = await import("../dist/plugins/otel.js");
  const { activityQueue } = await import("../dist/activity/queue.js");
  const p = new OtelPlugin(), ctx = { logger: logger() }, cfg = (activity) => ({ otel: { enabled: true, serviceName: "s", activity } });
  t.after(() => { p.stop(); setStateDir(was); for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });
  for (const k of Object.keys(process.env)) if (k.startsWith("OTEL_")) delete process.env[k];
  setStateDir(scratch(t));
  p.start(cfg(true), ctx);
  assert.equal(activityQueue() ?? null, null, "no address: nothing is queued");
  assert.ok(ctx.logger.lines.some((m) => m.includes("logs address")));
  const said = ctx.logger.lines.length;
  p.reconfigure(cfg(true), ctx);
  assert.equal(ctx.logger.lines.length, said, "a reload does not say it again");
  p.stop();
  process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = (await store(t)).url;
  p.start(cfg(false), ctx);
  assert.equal(activityQueue() ?? null, null);
  p.reconfigure(cfg(true), ctx);
  const q = activityQueue();
  assert.ok(q, "turned on by a reload");
  assert.equal(p.observer, undefined, "no trace exporter without a traces address");
  p.reconfigure(cfg(true), ctx);
  assert.equal(activityQueue(), q, "an unrelated reload leaves it running");
  p.reconfigure(cfg(false), ctx);
  assert.equal(activityQueue() ?? null, null, "turned off by a reload");
});

test("queued text goes out only while text is on and under its own daily limit; the step always goes", async (t) => {
  const st = await store(t), said = [], send = async (limits, text) => { const dir = scratch(t); new ActivityQueue(dir, INSTANCE, logger()).write(rec(1, { text: "3 passed" })); await drain(sender(dir, st.url, said, limits, text)); };
  await send({}, true); await send({}, false); await send({ textDailyBytes: 10 }, true);
  assert.deepEqual(st.texts(), [["3 passed", "sent", undefined], ["step finished", "withheld", "off"], ["step finished", "withheld", "daily-limit"]]);
  assert.equal(said.filter((m) => m.includes("limit for text")).length, 1);
});

test("the secret check removes what it knows, withholds what looks like a secret, and lets ordinary output through", () => {
  const known = ["qzwknown", "valuexkcdrtm"].join(""), check = (s) => new SecretRemover([known]).check(s);
  assert.deepEqual(check(`a ${known} b`), { text: "a [***] b" });
  assert.deepEqual(check(`x${known.slice(3, 16)} `), { withheld: "secret-shape" }, "part of one");
  for (const ordinary of ["# tests 12\n# pass 12\n", "src/a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.", "commit 866dda3f0c1b2a39485766778899aabbccddeeff", "https://github.com/o/r/pull/12", "session 11111111-2222-4333-8444-555555555555"])
    assert.deepEqual(check(ordinary), { text: ordinary });
  for (const shape of [["ghp_", "a1B2".repeat(9)].join(""), ["-----BEGIN ", "PRIVATE KEY-----"].join(""), ["pass", "word=hunter2hunter2"].join(""), "0123abcd".repeat(4), "Qe4t" + "NobodyKnows37dCvi"])
    assert.deepEqual(check(`x ${shape} y`), { withheld: "secret-shape" }, shape);
  assert.deepEqual(check("x ".repeat(40_000)), { withheld: "too-large" });
  const long = check(`first ${"line\n".repeat(6_000)}last`);
  assert.equal(long.text.length, MAX_TEXT);
  assert.equal(long.cut, 30_010 - MAX_TEXT);
  assert.ok(long.text.endsWith("last"), "the end is kept");
});

test("no output can make the secret check slow", () => {
  const r = new SecretRemover(Array.from({ length: 200 }, (_, i) => `Value${i}x${"aB3".repeat(12)}${i}`));
  for (const unit of ["a", "a ", "-", "\x1b[", "\x1b]", "0a 0b ", "a=", "://a:", "eyJ.", "\u200b", "00000000 aa aa aa aa aa ", "aB3\n"]) {
    const s = unit.repeat(Math.floor(65_536 / unit.length)), t0 = performance.now();
    r.check(s);
    assert.ok(performance.now() - t0 < 1_000, JSON.stringify(unit));
  }
});

test("at the day's limit only the report goes out, and the lines wait", async (t) => {
  const dir = scratch(t), st = await store(t), said = [], q = new ActivityQueue(dir, INSTANCE, logger());
  for (let i = 1; i <= 20; i++) q.write(rec(i));
  const s = sender(dir, st.url, said, { dailyBytes: 6_000, batchBytes: 1_000, reportMs: 0 });
  for (let i = 0; i < 30; i++) await s.turn();
  const sent = st.seqs().length;
  assert.ok(sent > 0 && sent < 20, `${sent} sent`);
  assert.equal(said.filter((m) => m.includes("limit")).length, 1);
  const r = st.reports().at(-1);
  assert.equal(r("limit_reached"), true);
  assert.equal(r("instance"), INSTANCE, "the report names the Foreman it speaks for");
  assert.ok(r("behind_bytes") > 0 && r("behind_seconds") > 0);
});

test("one sender per queue; a dead or silent one's lock is taken over", (t) => {
  const dir = scratch(t), a = takeLock(dir);
  assert.ok(a);
  assert.equal(takeLock(dir), undefined);
  const old = new Date(Date.now() - 120_000);
  utimesSync(join(dir, "sender.lock"), old, old);
  assert.ok(takeLock(dir), "silent");
  writeFileSync(join(dir, "sender.lock"), "999999999");
  const c = takeLock(dir);
  assert.ok(c, "dead");
  c.release();
  assert.equal(existsSync(join(dir, "sender.lock")), false);
});

test("the address and headers come from the standard variables; an unusable address is named without repeating it", () => {
  assert.equal(logsEndpoint({}), undefined);
  assert.equal(logsEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://h/otlp/" }), "https://h/otlp/v1/logs");
  assert.equal(logsEndpoint({ OTEL_EXPORTER_OTLP_ENDPOINT: "https://h", OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: "https://l/x" }), "https://l/x");
  assert.deepEqual(logsHeaders({ OTEL_EXPORTER_OTLP_HEADERS: "authorization=Basic%20abc==, x-a = 1" }), { authorization: "Basic abc==", "x-a": "1" });
  assert.equal(endpointProblem("https://h/v1/logs"), undefined);
  for (const bad of ["nope secret", "file:///secret", "https://user:secret@h"]) assert.ok(endpointProblem(bad) && !endpointProblem(bad).includes("secret"));
});

test("a log message goes out as the Foreman's own wording, whatever it quotes", () => {
  const word = wordingOf([["could not read ", " of ", ""], ["", " is done"], ["ready"]]), names = new Set(["app"]);
  const say = (m) => word(m, names);
  assert.equal(say("could not read /srv/x of app"), "could not read … of app");
  assert.equal(say("could not read 404 of 12345678"), "could not read 404 of …");
  assert.equal(say("could not read a of b of c"), "could not read … of …");
  assert.equal(say("could not read  of "), "could not read  of ");
  assert.equal(say("a secret is done"), "… is done");
  assert.equal(say("ready"), "ready");
  for (const m of ["ready or not", "could not read x", "anything else", "x".repeat(17_000) + " is done"]) assert.equal(say(m), undefined, m.slice(0, 30));
  const t = Date.now();
  say(`could not read ${" of".repeat(5_000)}`);
  assert.ok(Date.now() - t < 200, "a hostile message is not slow");
});

test("the built list holds the source's wordings: plain, chosen, joined and through a const", () => {
  const word = builtWording(), say = (m) => word(m, new Set());
  assert.equal(say("Daemon starting"), "Daemon starting");
  assert.equal(say("activity: could not write the local queue (ENOSPC); the lines lost are counted"), "activity: could not write the local queue (…); the lines lost are counted");
  assert.equal(say("not a message of the Foreman at all"), undefined);
});

test("a tap that fails, or that logs itself, never stops or repeats a log line", (t) => {
  t.after(() => setLogTap(null));
  const printed = [];
  t.mock.method(process.stdout, "write", (s) => { printed.push(s); return true; });
  const logger = createLogger({ format: "json", level: "info" });
  let calls = 0;
  setLogTap(() => { calls++; logger.warn("from the tap"); throw new Error("broken"); });
  logger.info("one"); logger.info("two"); logger.debug("below the level");
  process.stdout.write.mock.restore();
  assert.deepEqual([calls, printed.length], [2, 4]);
});

test("a log line is rebuilt from its own fields, and turning session text off keeps its wording", () => {
  const line = { kind: "log", instance: INSTANCE, time: "2027-01-01T00:00:00.000Z", level: "warn", cards: [4], repo: "o/r", text: "ready" };
  assert.deepEqual(readRecord(JSON.stringify({ ...line, error: "secret" })), line);
  for (const bad of [{ level: "loud" }, { cards: ["x"] }, { cards: undefined }]) assert.equal(readRecord(JSON.stringify({ ...line, ...bad })), undefined);
  assert.equal(withoutText(line, "off").text, "ready");
  assert.equal(withoutText(line, "daily-limit").text, undefined);
});

for (const [name, file] of [
  ["build, failure, stall, outage, restart and hung store, on a local stand-in store", "foreman-activity-log-acceptance.mjs"],
  ["what a session prints, with planted secrets plain and encoded, on a local stand-in store", "foreman-activity-text-acceptance.mjs"],
  ["the Foreman's own log, quoting planted values, on a local stand-in store", "foreman-service-log-acceptance.mjs"],
]) test(`end to end: ${name}`, async () => {
  const script = fileURLToPath(new URL(`../scripts/foreman/${file}`, import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [script], { timeout: 180_000 }).catch((e) => assert.fail(e.stdout || String(e)));
  assert.match(stdout, /ALL PASS/);
});
