#!/usr/bin/env node
/**
 * Acceptance for the text on activity lines (docs/activity.md), on the built Foreman: a fake `claude` prints planted
 * values, plain and encoded, through the real session runner, local queue and sender process, to a LOCAL stand-in log
 * store on loopback. The fence is a stand-in too, so this runs where bubblewrap does not.
 * STUB-ONLY: the real log store may receive no text until `otel.text` is switched on for production.
 * Run after `npm run build`:
 *   node scripts/foreman/foreman-activity-text-acceptance.mjs
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// None of these is a credential: made-up values, one for each place a session can read a real one.
const word = (...parts) => parts.join("");
const PLANTED = {
  githubToken: word("Zq7w", "GithubSide", "91xKcd", "44"),
  sessionVariable: word("Lm3v", "SessionEnv", "82pRty", "17"),
  signIn: word("hbnkq", "sgnzf", "gwqaj", "tvxmd"),
  renewedSignIn: word("txcrw", "nwdqz", "jmzeh", "bkvgp"),
  toolServer: word("Vk2d", "ToolServer", "55hBnu", "38"),
  checkoutFile: word("Rj6s", "DotEnvFile", "46fLxo", "71"),
  checkoutToolServer: word("Wd9p", "CheckoutTool", "83mQsa", "24"),
  namesAFolder: word("keys/", "wmbrtq", "plvnxz", "cdkjhg"),
  smallLetters: word("qzvkw", "xjhpt", "bgfmr", "ndlcy"),
  urlPassword: word("p@ss", "Word/In", "Url9"),
};
/** These look like a secret themselves, so text that holds one is withheld whole. The others are taken out of it. */
const LOOK_LIKE_ONE = ["githubToken", "sessionVariable", "toolServer", "checkoutFile", "checkoutToolServer"];
const UNKNOWN = word("Qe4t", "NobodyKnows", "37dCvi", "62");
const b64 = (v, pad = 0, enc = "base64") => Buffer.from("x".repeat(pad) + v + "y".repeat(pad)).toString(enc);
const hex = (v) => Buffer.from(v).toString("hex");
const WAYS = {
  plain: (v) => v,
  "in a sentence": (v) => `the value is "${v}", ok`,
  base64: (v) => b64(v),
  "base64, one in": (v) => b64(v, 1),
  "base64, two in": (v) => b64(v, 2, "base64url"),
  "base64 in short lines": (v) => b64(v).replace(/(.{7})/g, "$1\n"),
  hex,
  "hex in capitals": (v) => hex(v).toUpperCase(),
  "hex with colons": (v) => hex(v).replace(/(..)/g, "$1:"),
  "a hex dump": (v) => `00000000: ${hex(v).replace(/(.{4})/g, "$1 ")}`,
  "percent-encoded": (v) => encodeURIComponent(v),
  "JSON in JSON": (v) => JSON.stringify(JSON.stringify({ a: v })),
  "split by colours": (v) => `${v.slice(0, 7)}\u001b[31m${v.slice(7)}\u001b[0m`,
  "split by an invisible character": (v) => `${v.slice(0, 9)}\u200b${v.slice(9)}`,
  "one character a line": (v) => [...v].join("\n"),
  "spaces between": (v) => [...v].join(" "),
  "twelve from inside": (v) => v.slice(4, 16),
  "cut short": (v) => v.slice(0, -3),
  "base64, cut short": (v) => b64(v).slice(0, 16),
  "hex from inside a byte, spaces between": (v) => [...hex(v).slice(5, 29)].join(" "),
  "percent-encoded, cut": (v) => encodeURIComponent(v).slice(1),
};
/** Everything that would give a planted value away: any 12 letters and digits of it, or of an encoded form, with the punctuation taken out. */
const squash = (s) => s.replace(/[^A-Za-z0-9]/g, "");
const pieces = (s, n) => Array.from({ length: Math.max(0, squash(s).length - n + 1) }, (_, i) => squash(s).slice(i, i + n));
const TRACES = new Set([...Object.values(PLANTED), UNKNOWN].flatMap((v) => [
  ...pieces(v, Math.min(12, squash(v).length)), ...pieces(hex(v), 12), ...pieces(hex(v).toUpperCase(), 12),
  ...[0, 1, 2].flatMap((p) => pieces(Buffer.from(" ".repeat(p) + v).toString("base64").slice([0, 2, 3][p]).replace(/=+$/, "").slice(0, -1), 12)),
]));
const trace = (text) => { const s = squash(text); for (const t of TRACES) if (s.includes(t)) return t; return undefined; };

for (const k of Object.keys(process.env)) if (k.startsWith("OTEL_")) delete process.env[k];
let failures = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`PASS  ${name}`); } catch (e) { failures++; console.log(`FAIL  ${name}: ${String(e?.message ?? e).split("\n")[0]}`); }
};
const until = async (what, fn, ms = 20_000) => {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(40); }
};

const tmp = mkdtempSync(join(tmpdir(), "foreman-activity-text-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const bin = join(tmp, "bin"), repo = join(tmp, "repo"), home = join(tmp, "home"), state = join(tmp, "state");
for (const d of [bin, repo, home, state, join(home, ".claude"), join(repo, "app")]) mkdirSync(d);
const signIn = join(home, ".claude", ".credentials.json"), mcpConfig = join(tmp, "mcp.json");
const writeSignIn = (v) => writeFileSync(signIn, JSON.stringify({ oauth: { accessToken: v, scopes: ["a:b"] } }));
writeSignIn(PLANTED.signIn);
writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { tools: { type: "http", url: "https://tools.example/mcp", headers: { Authorization: `Bearer ${PLANTED.toolServer}` } } } }));
writeFileSync(join(repo, "app", ".env"), `# local\nNAME="${PLANTED.checkoutFile}"\nWORDS=${PLANTED.smallLetters}\nDB_URL=postgres://app:${encodeURIComponent(PLANTED.urlPassword)}@db.example/app\n`);
writeFileSync(join(repo, ".mcp.json"), JSON.stringify({ mcpServers: { own: { command: "node", args: ["server.mjs"], env: { KEY: PLANTED.checkoutToolServer, PLACE: PLANTED.namesAFolder } } } }));
mkdirSync(join(repo, PLANTED.namesAFolder), { recursive: true }); // a secret that is also the name of something here
Object.assign(process.env, { HOME: home, PATH: `${bin}:${process.env.PATH}`, SESSION_VARIABLE: PLANTED.sessionVariable });

// The fake session: runs the steps its plan lists, each `[tool, output, failed?]`, then ends as the plan says.
writeFileSync(join(bin, "package.json"), '{"type":"commonjs"}');
writeFileSync(join(bin, "claude"), `#!/usr/bin/env node
const fs = require("fs"), plan = JSON.parse(fs.readFileSync(process.env.FOREMAN_TEST_PLAN, "utf8"));
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
process.stdin.resume().on("end", () => {
  plan.steps.forEach(([name, content, is_error = false, signIn], i) => {
    if (signIn) fs.writeFileSync(${JSON.stringify(signIn)}, signIn);
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "t" + i, name, input: { command: content } }] } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t" + i, is_error, content: i % 2 ? [{ type: "text", text: content }] : content }] } });
  });
  process.stderr.write(plan.stderr ?? "");
  out({ type: "result", subtype: "success", result: plan.result ?? "done" });
  process.exitCode = plan.code ?? 0;
});
`, { mode: 0o755 });
// The stand-in fence: drops its own arguments and runs the command.
writeFileSync(join(bin, "fence"), '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
process.env.AI_AGENT_CONFINE_BWRAP = join(bin, "fence");
writeFileSync(join(tmp, "agent.mjs"), `
const line = (o) => console.log("AGENT_ACTIVITY " + JSON.stringify(o));
line({ v: 1, step: 1, state: "finished", tool: "Bash", ok: true, text: "words an agent sent itself", withheld: "secret-shape" });
`);

const store = { mode: "ok", bodies: [] };
const srv = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c)).on("end", () => {
    if (store.mode === "hang") return;
    if (store.mode === "ok") store.bodies.push(Buffer.concat(chunks).toString());
    res.writeHead(store.mode === "ok" ? 200 : 503, { "content-type": "application/json" }).end("{}");
  });
});
await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = `http://127.0.0.1:${srv.address().port}/v1/logs`;
const plain = (v) => v.stringValue ?? v.boolValue ?? (v.intValue !== undefined ? Number(v.intValue) : v.arrayValue.values.map(plain));
const records = () => store.bodies.flatMap((b) => JSON.parse(b).resourceLogs.flatMap((r) => r.scopeLogs.flatMap((s) => s.logRecords)))
  .map((l) => ({ body: l.body.stringValue, ...Object.fromEntries(l.attributes.map((a) => [a.key.replace("foreman.", ""), plain(a.value)])) }));
const of = (card) => [...new Map(records().filter((r) => r.items?.includes(card)).map((r) => [r.seq, r])).values()].sort((a, b) => a.seq - b.seq);
const ended = (card) => until(`session ${card} to arrive`, () => { const r = of(card); return r.at(-1)?.activity === "end" ? r : undefined; });
const finished = async (card) => (await ended(card)).filter((r) => r["step.state"] === "finished");

const said = [];
const logger = { info: (m) => said.push(m), warn: (m) => said.push(m), error: (m) => said.push(m), debug() {}, child: () => logger };
const m = Object.assign({}, ...await Promise.all(
  ["plugins/otel", "activity/session", "session/runner", "plugins/agent-cli", "runtime", "state-dir"].map((f) => import(`../../dist/${f}.js`))));
m.setStateDir(state);
const queue = join(state, "activity");
/** A sender ended while text was on leaves its lock behind: it is over when the process the lock names is. */
const senderEnded = () => until("the sender to end", () => {
  let pid;
  try { pid = Number.parseInt(readFileSync(join(queue, "sender.lock"), "utf8"), 10); } catch { return true; }
  try { process.kill(pid, 0); return false; } catch { return true; }
});
const trust = new m.ForemanRuntime().trust;
const start = (text, limits = {}) => {
  const p = new m.OtelPlugin({ idleMs: 50, reportMs: 300, requestMs: 1_500, retry: { baseMs: 100, capMs: 300, factor: 2 }, ...limits });
  p.start({ otel: { enabled: true, serviceName: "foreman", activity: true, text } }, { logger, configText: () => null });
  return p;
};
const session = (card, plan, opts = {}) => {
  const path = join(tmp, `plan-${card}.json`);
  writeFileSync(path, JSON.stringify(plan));
  return m.withActivity({ phase: "implement", repo: "example/app", items: [{ issueNumber: card, repo: "example/app" }] }, () => m.spawnClaudeWithOptions("go", {
    trust, cwd: repo, ghToken: PLANTED.githubToken, sessionEnv: ["SESSION_VARIABLE"], mcpConfig, lifecycleLabels: {}, allowedTools: [], maxTurns: 5,
    maxDurationMs: 30_000, confine: true, activityText: true, extraEnv: { FOREMAN_TEST_PLAN: path }, ...opts,
  }, logger));
};
const CLEAN = { steps: [["Bash", "12 tests passed\n"]] };

let plugin = start(false);
await check("text off: every line says so", async () => {
  await session(1, CLEAN);
  const rows = await ended(1);
  assert.ok(rows.length >= 4 && rows.every((r) => r.text === "withheld" && r["text.withheld"] === "off"), JSON.stringify(rows.at(-1)));
});
plugin.stop();

plugin = start(true);
await check("text on: what a command printed and why a tool failed arrive; a file's content and a tool server's answer do not", async () => {
  await session(2, { steps: [["Bash", "\u001b[32m12 tests\u001b[0m passed\n"], ["Read", "the file's words"], ["Edit", "String to replace not found", true], ["mcp__tools__get", "no such row", true], ["Bash", "Exit code 2\nsrc/a.ts(3,1): error", true]] });
  assert.deepEqual((await finished(2)).map((r) => [r.text, r["text.withheld"] ?? r.body]), [
    ["sent", "12 tests passed\n"], ["withheld", "not-command-output"], ["sent", "String to replace not found"], ["withheld", "not-command-output"], ["sent", "Exit code 2\nsrc/a.ts(3,1): error"]]);
});
await check("a build that fails outright says why", async () => {
  await session(3, { steps: [], result: "Could not build", stderr: `npm error: bad key ${PLANTED.signIn}`, code: 1 });
  const end = (await ended(3)).at(-1);
  assert.deepEqual([end.text, end.body, end.exit_code], ["sent", "Could not build\n\nnpm error: bad key [***]", 1]);
});

let card = 100;
for (const [where, value] of Object.entries(PLANTED).filter(([k]) => k !== "renewedSignIn")) {
  await check(`${where}: removed or withheld in every form, in output, in an error and in a file name`, async () => {
    const shown = Object.values(WAYS).map((w) => w(value));
    const id = ++card;
    await session(id, { steps: [...shown.map((s) => ["Bash", `before\n${s}\nafter`]), ...shown.map((s) => ["Edit", `no such file: /work/${s}.txt`, true])] });
    const rows = await finished(id);
    assert.equal(rows.length, 2 * shown.length);
    rows.forEach((r, i) => assert.ok(!trace(r.body), `"${Object.keys(WAYS)[i % shown.length]}" got out (step ${i + 1})`));
    if (LOOK_LIKE_ONE.includes(where)) assert.equal(rows[0]["text.withheld"], "secret-shape");
    else assert.match(rows[0].body, /^before\n.*\[\*\*\*\].*\nafter$/, "the plain value is taken out and the rest stays");
  });
}
await check("a sign-in renewed while the session runs is known from then on, and the old one still is", async () => {
  await session(200, { steps: [["Bash", `${PLANTED.renewedSignIn} ${PLANTED.signIn}`, false, JSON.stringify({ oauth: { accessToken: PLANTED.renewedSignIn } })]] });
  assert.equal((await finished(200))[0].body, "[***] [***]");
});
await check("a secret nobody listed withholds the whole text", async () => {
  await session(201, { steps: [["Bash", `fine so far\n${UNKNOWN}`], ["Bash", `password: ${UNKNOWN.slice(0, 11)}`], ["Bash", "-----BEGIN PRIVATE KEY-----"]] });
  assert.deepEqual((await finished(201)).map((r) => [r.text, r["text.withheld"], r.body]), Array(3).fill(["withheld", "secret-shape", "step finished"]));
});
await check("a long output keeps its end and says how much was cut; one too long to check is withheld", async () => {
  await session(202, { steps: [["Bash", `${"line of words\n".repeat(2_000)}the end`], ["Bash", "line of words\n".repeat(6_000)]] });
  const [a, b] = await finished(202);
  assert.ok(a.body.endsWith("the end") && a.body.length === 16_384 && a["text.cut"] === 28_007 - 16_384, `${a.body.length} ${a["text.cut"]}`);
  assert.equal(b["text.withheld"], "too-large");
});
await check("not fenced, not marked as ours, or secrets that cannot be listed: nothing is sent", async () => {
  const broken = join(tmp, "broken.json");
  writeFileSync(broken, "{");
  for (const [i, opts, why] of [[301, { confine: false }, "not-fenced"], [302, { activityText: undefined }, "repo-not-marked"], [303, { mcpConfig: broken }, "secrets-unknown"]]) {
    await session(i, CLEAN, opts);
    assert.deepEqual((await finished(i)).map((r) => [r.text, r["text.withheld"]]), [["withheld", why]]);
  }
});
await check("an agent that is not a build session cannot send text, not even by writing it into its own line", async () => {
  await m.withActivity({ phase: "review", repo: "example/app", items: [{ issueNumber: 304, repo: "example/app" }] }, () => m.runAgentCli(tmp, "agent.mjs", [], { PATH: process.env.PATH }, {}, 20_000));
  assert.deepEqual((await finished(304)).map((r) => [r.text, r["text.withheld"]]), [["withheld", "not-a-build-session"]]);
});
await check("a store that never answers does not hold up a run", async () => {
  store.mode = "hang";
  const t = Date.now();
  await session(305, CLEAN);
  const took = Date.now() - t;
  assert.ok(took < 10_000, `took ${took} ms`);
  store.mode = "ok";
  await ended(305);
});
await check("text queued before it was turned off goes out without it", async () => {
  store.mode = "down";
  await session(306, CLEAN);
  plugin.stop();
  await senderEnded();
  plugin = start(false);
  store.mode = "ok";
  assert.deepEqual((await finished(306)).map((r) => [r.text, r["text.withheld"], r.body]), [["withheld", "off", "step finished"]]);
});
plugin.stop();
await senderEnded();
plugin = start(true, { textDailyBytes: 1 });
await check("past the day's limit for text, steps go on without it and the report says so", async () => {
  await session(307, CLEAN);
  assert.deepEqual((await finished(307)).map((r) => [r.text, r["text.withheld"]]), [["withheld", "daily-limit"]]);
  await until("the report", () => records().some((r) => r.activity === "report" && r["sender.text_limit_reached"] === true));
});
plugin.stop();
await senderEnded();

await check("no trace of a planted value, in any form, in what the store received or in the local queue", () => {
  const lines = readdirSync(queue).filter((f) => f.endsWith(".jsonl")).flatMap((f) => readFileSync(join(queue, f), "utf8").split("\n"));
  const all = [...records().map((r) => r.body), ...store.bodies.flatMap((b) => b.split('{"timeUnixNano"')), ...lines];
  assert.ok(all.length > 300, `${all.length} lines looked at`);
  for (const [i, l] of all.entries()) { const t = trace(l); assert.equal(t, undefined, `line ${i} of ${all.length}`); }
});
srv.closeAllConnections(); srv.close();
console.log(failures ? `\n${failures} FAILED` : "\nALL PASS");
process.exit(failures ? 1 : 0);
