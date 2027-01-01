// What a step's text may never carry (docs/activity.md "Text"): a known secret or a piece of one in any form, a secret from
// any settings file the session loads, and anything at all once text is turned off. Every value here is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ActivityQueue, activityQueue, setActivityQueue } from "../dist/activity/queue.js";
import { logsRequest } from "../dist/activity/otlp.js";
import { SecretRemover } from "../dist/activity/secrets.js";
import { ActivitySession, INSTANCE } from "../dist/activity/session.js";
import { StreamOutput } from "../dist/activity/stream.js";
import { sessionText, setTextOn } from "../dist/activity/text.js";

const scratch = (t) => { const d = mkdtempSync(join(tmpdir(), "activity-text-")); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

const LOWER = "abcdefghijklmnopqrstuvwxyz";
const VALUES = {
  "small letters": LOWER, "capitals": LOWER.toUpperCase(), digits: "31415926535897932384626433",
  mixed: ["Zq7wKnown", "Value91xKcd44mPq"].join(""), punctuated: "pq/rs+tu~vw?xy>ab%cd\"ef\\gh&ij<kl", short: ["hunter", "2hunt"].join(""),
};
const count = (s) => (s.match(/[A-Za-z0-9]/g) ?? []).length;
/** The first `n` letters and digits from place `i` on, with what stands between them. */
const piece = (v, i, n) => { let e = i; while (e < v.length && count(v.slice(i, e)) < n) e++; return v.slice(i, e); };
const PARTS = {
  whole: (v) => v, "first 12": (v) => piece(v, 0, 12), "12 inside": (v) => piece(v, 5, 12), "13 inside": (v) => piece(v, 3, 13), "first 18": (v) => piece(v, 0, 18),
  "last 12": (v) => { let i = v.length; while (i && count(v.slice(i)) < 12) i--; return v.slice(i); },
};
const b64 = (enc, pad) => (v) => Buffer.from("~".repeat(pad) + v + "~".repeat(pad)).toString(enc);
const hex = (v) => Buffer.from(v).toString("hex");
const FORMS = {
  plain: (v) => v, hex, "HEX": (v) => hex(v).toUpperCase(),
  ...Object.fromEntries(["base64", "base64url"].flatMap((e) => [0, 1, 2].map((p) => [`${e} at ${p}`, b64(e, p)]))),
  percent: encodeURIComponent, "percent, small": (v) => encodeURIComponent(v).replace(/%../g, (x) => x.toLowerCase()), JSON: (v) => JSON.stringify(v).slice(1, -1),
};
const between = (sep) => (s) => [...s].join(sep);
const SPLITS = {
  "in one piece": (s) => s, spaces: between(" "), tabs: between("\t"), lines: between("\n"), "Windows lines": between("\r\n"), dashes: between("-"), "a dot and a space": between(". "),
  quotes: between('"'), "quoted list": between("', '"), controls: between("\x01"), colours: between("\x1b[31m"), invisible: between("\u200b"), "invisible and a space": between("\u200b \u2060"), "every seventh": (s) => s.replace(/(.{7})/g, "$1\n  "),
};

test("no known secret, and no 12 letters and digits of one, gets out: every kind, part, encoding and way of splitting it", () => {
  let cases = 0;
  const out = [];
  for (const [kind, value] of Object.entries(VALUES)) {
    const remover = new SecretRemover([value]);
    for (const [part, cut] of Object.entries(PARTS)) if (count(cut(value)) >= Math.min(12, count(value))) for (const [form, encode] of Object.entries(FORMS)) for (const [split, apart] of Object.entries(SPLITS)) {
      const shown = apart(encode(cut(value))), r = remover.check(`before: ${shown} :after`);
      cases++;
      // Withheld: nothing is sent. Removed: what is left is at most the few characters an encoding shares with its neighbours.
      if (r.text !== undefined && !(r.text.includes("[***]") && count(r.text) <= count("beforeafter") + 6)) out.push(`${kind} / ${part} / ${form} / ${split}: ${JSON.stringify(r.text)}`);
    }
  }
  assert.ok(cases > 5_000, `${cases} cases`);
  assert.deepEqual(out.slice(0, 20), [], `${out.length} of ${cases} got out`);
});

test("a value too short for pieces is still caught whole, as it is and split, and ordinary words are not taken for one", () => {
  const r = new SecretRemover(["hunter2", "k9Tx"]);
  assert.deepEqual(r.check("the hunter2 key"), { text: "the [***] key" });
  for (const s of ["h u n t e r 2", "hun-ter2", "k 9 T x", Buffer.from("hunter2").toString("base64"), Buffer.from("k9Tx").toString("base64"), hex("k9Tx").replace(/(..)/g, "$1 ")])
    assert.ok(!JSON.stringify(r.check(`x ${s} y`)).includes(s), s);
  for (const s of ["twelve hunters, 2 dogs", "12 tests passed in 3 files"]) assert.deepEqual(r.check(s), { text: s });
});

test("a step that printed a piece of a secret is exported without it", (t) => {
  const records = [];
  setActivityQueue({ write: (r) => records.push(r) });
  t.after(() => setActivityQueue(null));
  const remover = new SecretRemover([LOWER]), fragment = LOWER.slice(0, 12);
  const s = new StreamOutput(new ActivitySession({ phase: "implement", repo: "o/r", items: [] }).source(), 5, (raw) => (raw ? remover.check(raw) : { withheld: "not-command-output" }));
  const say = (o) => s.push(Buffer.from(`${JSON.stringify(o)}\n`));
  say({ type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "Bash", input: { command: "x" } }] } });
  say({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content: `value ${fragment}` }] } });
  const sent = logsRequest("foreman", records);
  assert.ok(sent.includes("secret-shape") && !sent.includes(fragment), sent);
});

const toolServers = (tag) => ({ mcpServers: { x: {
  type: "http", command: "node", args: ["--flag", { nested: [`${tag}argumentsecret`] }], env: { type: `${tag}environmentsecret`, B: `\${B:-${tag}default}` }, headers: { Authorization: `Bearer ${tag}headersecret` },
} } });
const secretsOf = (tag) => ["argumentsecret", "environmentsecret", "default", "headersecret"].map((s) => tag + s);

test("every settings file a session loads gives up its secrets before any text goes; one that cannot be read stops all text", { skip: process.getuid?.() === 0 }, (t) => {
  setTextOn(true);
  t.after(() => setTextOn(false));
  const OK = JSON.stringify(toolServers("given")), PROJECT = JSON.stringify(toolServers("project"));
  const SETTINGS = JSON.stringify({ permissions: { allow: ["Bash(npm test)"] }, env: { TOKEN: "settingsvaluesecret" } });
  for (const [name, { given, project, settings, locked }, known] of [
    ["given only", { given: OK }, secretsOf("given")],
    ["the checkout's only", { project: PROJECT }, secretsOf("project")],
    ["both", { given: OK, project: PROJECT }, [...secretsOf("given"), ...secretsOf("project")]],
    ["the checkout's own variables", { settings: SETTINGS }, ["settingsvaluesecret"]],
    ["neither", {}, []],
    ["given, malformed", { given: "{", project: PROJECT }, null],
    ["the checkout's, malformed", { given: OK, project: "{" }, null],
    ["the checkout's, unreadable", { given: OK, project: PROJECT, locked: true }, null],
    ["the checkout's variables, malformed", { settings: "{" }, null],
  ]) {
    const dir = scratch(t), cwd = join(dir, "repo"), mcpConfig = join(dir, "given.json");
    mkdirSync(join(cwd, ".claude"), { recursive: true });
    if (given) writeFileSync(mcpConfig, given);
    if (project) writeFileSync(join(cwd, ".mcp.json"), project);
    if (settings) writeFileSync(join(cwd, ".claude", "settings.json"), settings);
    if (locked) chmodSync(join(cwd, ".mcp.json"), 0);
    const text = sessionText({ cwd, activityText: true, ...(given ? { mcpConfig } : {}) }, true);
    if (!known) { assert.deepEqual(text("12 tests passed"), { withheld: "secrets-unknown" }, name); continue; }
    assert.deepEqual(text("12 tests passed, npm test, node"), { text: "12 tests passed, npm test, node" }, name);
    for (const s of known) {
      assert.deepEqual(text(`got ${s}.`), { text: "got [***]." }, `${name}: ${s}`);
      if (s.length > 14) assert.deepEqual(text(`got ${s.slice(1, 14)}.`), { withheld: "secret-shape" }, `${name}: part of ${s}`);
    }
  }
});

test("a setting that is a path on this machine is not a secret; the same words where nothing is, are", (t) => {
  setTextOn(true);
  t.after(() => setTextOn(false));
  // A plain name: a random one can itself look like a secret, and is then withheld.
  const dir = join(tmpdir(), `activity-text-${process.pid}`);
  mkdirSync(dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, "repo"), server = join(cwd, "scripts", "toolserver.mjs"), mcpConfig = join(dir, "given.json"), absent = "/nowhere/onthis/machine";
  mkdirSync(join(cwd, "scripts"), { recursive: true });
  writeFileSync(server, "");
  writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { x: { args: [server, "scripts/toolserver.mjs", absent, "toolserversecret"], env: { LIST: `${cwd}:${dir}` } } } }));
  const text = sessionText({ cwd, activityText: true, mcpConfig }, true);
  for (const s of [`at ${server}:3`, "ran scripts/toolserver.mjs", `in ${cwd}`]) assert.deepEqual(text(s), { text: s });
  assert.deepEqual(text(`x ${absent} y`), { text: "x [***] y" });
  assert.deepEqual(text("x toolserversecret y"), { text: "x [***] y" });
});

for (const [name, after] of [["text", { activity: true, text: false }], ["all activity", { activity: false, text: true }]]) {
  test(`turning ${name} off while text is being sent: no request begun after it carries text, and every step still arrives`, async (t) => {
    const { stateDir, setStateDir } = await import("../dist/state-dir.js"), { OtelPlugin } = await import("../dist/plugins/otel.js");
    const saved = { ...process.env }, was = stateDir(), requests = [];
    let off = false, release, held;
    const arrived = new Promise((ok) => { held = ok; }), gate = new Promise((ok) => { release = ok; });
    const srv = http.createServer((req, res) => {
      const begun = off, c = [];
      req.on("data", (d) => c.push(d)).on("end", async () => {
        const body = Buffer.concat(c).toString();
        requests.push({ off: begun, body });
        // The first batch is held until text is off, so the sender has several left at that moment.
        if (body.includes("words of step 1.")) { held(); await gate; }
        res.writeHead(200).end("{}");
      });
    });
    await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
    const limits = { idleMs: 20, batchBytes: 1_000, retry: { baseMs: 20, capMs: 50, factor: 2 } };
    const p = new OtelPlugin(limits), lines = [], logger = { info() {}, debug() {}, error() {}, warn: (m) => lines.push(m), child() { return this; } }, ctx = { logger };
    t.after(() => { p.stop(); srv.closeAllConnections(); srv.close(); setStateDir(was); for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });
    for (const k of Object.keys(process.env)) if (k.startsWith("OTEL_")) delete process.env[k];
    process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = `http://127.0.0.1:${srv.address().port}/v1/logs`;
    const state = scratch(t), N = 30;
    setStateDir(state);
    const q = new ActivityQueue(join(state, "activity"), INSTANCE, logger);
    for (let i = 1; i <= N; i++) q.write({ kind: "step", instance: INSTANCE, session: "11111111-2222-4333-8444-555555555555", seq: i, time: "2026-01-01T00:00:00.000Z", phase: "implement", repo: "o/r", cards: [1], step: i, state: "finished", tool: "Bash", text: `words of step ${i}.` });
    const cfg = (o) => ({ otel: { enabled: true, serviceName: "s", ...o } });
    p.start(cfg({ activity: true, text: true }), ctx);
    await arrived;
    p.reconfigure(cfg(after), ctx);
    off = true;
    release();
    if (!after.activity) {
      await sleep(500);
      assert.equal(activityQueue() ?? null, null);
      p.reconfigure(cfg({ activity: true, text: false }), ctx); // what waited goes out when steps are turned on again
    }
    const seqs = () => new Set(requests.flatMap((r) => [...r.body.matchAll(/"foreman\.seq","value":\{"intValue":"?(\d+)/g)].map((m) => Number(m[1]))));
    for (const end = Date.now() + 15_000; seqs().size < N && Date.now() < end;) await sleep(20);
    assert.equal(seqs().size, N, `steps that arrived; ${lines.join(" | ")}`);
    const later = requests.filter((r) => r.off);
    assert.ok(later.length > 3, `${later.length} requests after`);
    assert.equal(later.filter((r) => r.body.includes("words of step")).length, 0, "requests with text after it was turned off");
  });
}
