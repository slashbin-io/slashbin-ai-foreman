#!/usr/bin/env node
/**
 * Acceptance for the session activity lines (docs/activity.md), on the built Foreman: a fake `claude` and a fake agent
 * run through the real session runner, local queue and sender process, against a LOCAL stand-in log store on loopback.
 * STUB-ONLY: the real log store may receive nothing until step lines are switched on for production.
 * Run after `npm run build`:
 *   node scripts/foreman/foreman-activity-log-acceptance.mjs
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// Not a credential: words no output line may carry out.
const SECRET = ["planted", "words", "that", "must", "stay"].join("-");
const FORMS = [SECRET, Buffer.from(SECRET).toString("base64").replace(/=+$/, ""), Buffer.from(SECRET).toString("hex"), "private-words-in-output"];
for (const k of Object.keys(process.env)) if (k.startsWith("OTEL_")) delete process.env[k];

let failures = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`PASS  ${name}`); } catch (e) { failures++; console.log(`FAIL  ${name}: ${String(e?.message ?? e).split("\n")[0]}`); }
};
const until = async (what, fn, ms = 20_000) => {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(40); }
};

const tmp = mkdtempSync(join(tmpdir(), "foreman-activity-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const bin = join(tmp, "bin"), repo = join(tmp, "repo"), home = join(tmp, "home"), state = join(tmp, "state");
for (const d of [bin, repo, home, state]) mkdirSync(d);

// The fake session: prints stream events only when asked to, exactly like the real CLI, else its final text.
writeFileSync(join(bin, "package.json"), '{"type":"commonjs"}');
writeFileSync(join(bin, "claude"), `#!/usr/bin/env node
const streamed = process.argv.includes("stream-json"), mode = process.env.ACTIVITY_MODE, S = ${JSON.stringify(SECRET)};
const out = (o) => streamed && process.stdout.write(JSON.stringify(o) + "\\n");
const use = (id, name, input) => out({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
const done = (id, content, is_error = false) => out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error, content }] } });
const end = (text, code) => { if (streamed) out({ type: "result", subtype: "success", is_error: code !== 0, result: text }); else process.stdout.write(text + "\\n"); process.exitCode = code; };
process.stdin.resume().on("end", () => {
  out({ type: "system", subtype: "init", cwd: S });
  if (mode === "quiet") return end("nothing to do", 0);
  use("t1", "Read", { file_path: "/home/" + S });
  done("t1", [{ type: "text", text: "private-words-in-output " + S }]);
  use("t2", "Bash", { command: "echo " + Buffer.from(S).toString("base64") });
  if (mode === "stall") return setInterval(() => {}, 1000);
  if (mode === "fail") { done("t2", "Exit code 2\\n" + S, true); return end("could not build", 1); }
  done("t2", Buffer.from(S).toString("hex"));
  use("t3", "mcp__" + S + "__get", {}); done("t3", "ok");
  use("t4", S, {}); done("t4", "ok");
  end("All done.\\nFOREMAN_STAGE pass", 0);
});
`, { mode: 0o755 });
writeFileSync(join(tmp, "agent.mjs"), `
const line = (o) => console.log("AGENT_ACTIVITY " + JSON.stringify(o));
line({ v: 1, step: 1, state: "started", tool: "Bash", at: new Date().toISOString(), command: ${JSON.stringify(SECRET)} });
line({ v: 1, step: 1, state: "finished", tool: "Bash", ms: 12, exit: 0, ok: true, bytes: 5, output: ${JSON.stringify(SECRET)} });
console.error("AGENT_ACTIVITY " + JSON.stringify({ v: 1, step: 3, state: "finished", tool: ${JSON.stringify(SECRET)}, ms: 1 }));
console.log("AGENT_ACTIVITY not json ${SECRET}");
console.log("VERDICT ok");
`);
process.env.PATH = `${bin}:${process.env.PATH}`;
process.env.HOME = home;

// The stand-in store: "ok" keeps every body, "down" answers 503, "hang" never answers.
const store = { mode: "ok", bodies: [], connections: 0 };
const srv = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c)).on("end", () => {
    if (store.mode === "hang") return;
    if (store.mode === "ok") store.bodies.push(Buffer.concat(chunks).toString());
    res.writeHead(store.mode === "ok" ? 200 : 503, { "content-type": "application/json" }).end("{}");
  });
}).on("connection", () => { store.connections++; });
await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
const plain = (v) => v.stringValue ?? v.boolValue ?? (v.intValue !== undefined ? Number(v.intValue) : v.arrayValue.values.map(plain));
const records = () => store.bodies.flatMap((b) => JSON.parse(b).resourceLogs.flatMap((r) => r.scopeLogs.flatMap((s) => s.logRecords)))
  .map((l) => Object.fromEntries(l.attributes.map((a) => [a.key.replace("foreman.", ""), plain(a.value)])));
const of = (card) => [...new Map(records().filter((r) => r.items?.includes(card)).map((r) => [r.seq, r])).values()].sort((a, b) => a.seq - b.seq);
const ended = (card) => until(`session ${card} to arrive`, () => { const r = of(card); return r.at(-1)?.activity === "end" ? r : undefined; });

const said = [];
const logger = { info: (m) => said.push(m), warn: (m) => said.push(m), error: (m) => said.push(m), debug() {}, child: () => logger };
let m;
try {
  const [otel, activity, runner, cli, runtime, dir] = await Promise.all(
    ["plugins/otel", "activity/session", "session/runner", "plugins/agent-cli", "runtime", "state-dir"].map((f) => import(`../../dist/${f}.js`)));
  m = { ...otel, ...activity, ...runner, ...cli, ...runtime, ...dir };
} catch (e) {
  console.log(`FAIL  the Foreman records session activity: ${String(e.message).split("\n")[0].replace(/'.*dist/, "'dist")}`);
  process.exit(1);
}
m.setStateDir(state);
const queue = join(state, "activity");
const trust = new m.ForemanRuntime().trust;
const limits = { idleMs: 50, reportMs: 300, requestMs: 1_500, retry: { baseMs: 100, capMs: 300, factor: 2 } };
const start = (activityOn = true) => { const p = new m.OtelPlugin(limits); p.start({ otel: { enabled: true, serviceName: "foreman", activity: activityOn } }, { logger, configText: () => null }); return p; };
const session = (card, mode, maxDurationMs = 30_000) => m.withActivity(
  { runId: undefined, phase: "implement", repo: "example/app", items: [{ issueNumber: card, repo: "example/app" }], pr: 7 },
  () => m.spawnClaudeWithOptions("go", { trust, cwd: repo, sessionEnv: [], lifecycleLabels: {}, allowedTools: [], maxTurns: 5, maxDurationMs, extraEnv: { ACTIVITY_MODE: mode } }, logger));

let baseline;
await check("activity off, or on with no address: no connection, no queue, no streaming", async () => {
  process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = `http://127.0.0.1:${srv.address().port}/v1/logs`;
  const off = start(false); baseline = await session(1, "ok"); off.stop();
  delete process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT;
  const none = start(true); await session(2, "ok"); none.stop();
  assert.equal(store.connections, 0);
  assert.equal(existsSync(queue), false);
  assert.equal(baseline.stdout, "All done.\nFOREMAN_STAGE pass\n");
  assert.ok(said.some((l) => l.includes("no step is recorded")));
});

process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = `http://127.0.0.1:${srv.address().port}/v1/logs`;
let plugin = start();
await check("a build's steps arrive numbered, with tool, start, duration, exit code and size", async () => {
  const r = await session(11, "ok");
  assert.deepEqual([r.stdout, r.exitCode], [baseline.stdout, 0], "stdout is what an unstreamed session prints");
  const rows = await ended(11), fin = rows.filter((x) => x["step.state"] === "finished");
  assert.deepEqual(rows.map((x) => x.seq), rows.map((_, i) => i + 1));
  assert.deepEqual(fin.map((x) => [x.step, x.tool]), [[1, "Read"], [2, "Bash"], [3, "mcp"], [4, "other"]]);
  for (const x of fin) assert.ok(x["step.start"] && x.duration_ms >= 0 && x.output_bytes > 0);
  assert.equal(fin[1].exit_code, 0);
  assert.deepEqual([rows[0].phase, rows[0].repo, rows[0].pr, rows.at(-1).covered], ["implement", "example/app", 7, true]);
});
await check("a failed build shows the step that failed and the session's exit code", async () => {
  const r = await session(12, "fail");
  assert.deepEqual([r.stdout, r.exitCode], ["could not build\n", 1]);
  const rows = await ended(12), last = rows.filter((x) => x["step.state"] === "finished").at(-1);
  assert.deepEqual([last.tool, last.exit_code, last.ok, rows.at(-1).exit_code], ["Bash", 2, false, 1]);
});
await check("a stalled build shows the step it is stuck on while it is still running", async () => {
  const run = session(13, "stall", 6_000);
  await until("the stuck step", () => of(13).some((x) => x.step === 2 && x["step.state"] === "started"), 5_500);
  assert.equal(of(13).some((x) => x.activity === "end"), false);
  assert.equal((await run).timedOut, true);
  const rows = await ended(13);
  assert.equal(rows.some((x) => x.step === 2 && x["step.state"] === "finished"), false);
  assert.equal(rows.at(-1).timed_out, true);
});
await check("an agent's AGENT_ACTIVITY lines become steps, leave its output, and a skipped or unreadable one is counted", async () => {
  const r = await m.withActivity({ phase: "verify", repo: "example/app", items: [{ issueNumber: 14, repo: "example/app" }] },
    () => m.runAgentCli(tmp, "agent.mjs", [], { PATH: process.env.PATH }, {}, 20_000));
  assert.deepEqual([r.stdout, r.stderr], ["VERDICT ok\n", ""]);
  const rows = await ended(14);
  assert.deepEqual(rows.filter((x) => x.activity === "step").map((x) => [x["step.state"], x.tool]).sort(), [["finished", "Bash"], ["finished", "other"], ["started", "Bash"]]);
  assert.equal(rows.at(-1)["steps.missed"] , 2);
});
await check("a session that shows no step is listed as not covered", async () => {
  await session(15, "quiet");
  assert.equal((await ended(15)).at(-1).covered, false);
});
await check("an outage loses nothing, and the report says how far behind it was", async () => {
  store.mode = "down";
  await session(16, "ok");
  await until("the outage to be logged", () => said.some((l) => l.includes("not taking lines (HTTP 503)")));
  assert.equal(of(16).length, 0);
  store.mode = "ok";
  const rows = await ended(16);
  assert.deepEqual(rows.map((x) => x.seq), rows.map((_, i) => i + 1));
  await until("a caught-up report", () => { const r = records().filter((x) => x.activity === "report").at(-1); return r && r["sender.behind_bytes"] === 0; });
});
await check("lines queued when the Foreman stops are sent after it starts again", async () => {
  store.mode = "down";
  await session(17, "ok");
  plugin.stop();
  await sleep(200);
  assert.equal(of(17).length, 0);
  plugin = start();
  store.mode = "ok";
  assert.equal((await ended(17)).at(-1).covered, true);
});
await check("a store that never answers does not hold up a run", async () => {
  store.mode = "hang";
  await session(18, "ok");
  const before = store.connections;
  const t = Date.now();
  const r = await session(19, "ok");
  const took = Date.now() - t;
  assert.equal(r.stdout, baseline.stdout);
  assert.ok(before > 0 && of(19).length === 0, "the run ended while the store was still hanging");
  assert.ok(took < 10_000, `took ${took} ms`);
  store.mode = "ok";
  await ended(19);
});
await check("no planted secret, plain or encoded, and no output text reached the store", async () => {
  const all = store.bodies.join("\n");
  assert.ok(all.length > 1_000);
  for (const f of FORMS) assert.equal(all.includes(f), false, `found a planted value (${FORMS.indexOf(f)})`);
});
plugin.stop();
await check("the sender ends on its own once the Foreman lets go of it", () =>
  until("the lock to be released", () => !readdirSync(queue).includes("sender.lock"), 15_000));
srv.closeAllConnections(); srv.close();
console.log(failures ? `\n${failures} FAILED` : "\nALL PASS");
process.exit(failures ? 1 : 0);
