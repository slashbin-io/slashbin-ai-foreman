// What a step's text may never carry (docs/activity.md "Text"): a known secret or a piece of one in any form, a secret from
// any settings file the session loads, and anything at all once text is turned off. Every value here is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

// Each of these is cut AFTER it is encoded, so a cut can fall inside an escape, a byte or a base64 group.
const unicode = (s, which) => s.replace(which, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
const inCapitals = (s) => s.replace(/%..|(?<=\\u)[0-9a-f]{4}/g, (x) => x.toUpperCase());
const json = (v) => JSON.stringify(v).slice(1, -1);
const strict = (v) => encodeURIComponent(v).replace(/[!'()*~_.-]/g, (c) => `%${hex(c)}`);
const ESCAPES = {
  "every control by number": (v) => unicode(v.replace(/["\\]/g, "\\$&"), /[^\x20-\x7e]/g), "for a web page": (v) => unicode(json(v), /[<>&'+]|[^\x20-\x7e]/g), "every mark by number": (v) => unicode(v, /[^A-Za-z0-9]/g),
};
const ENCODED = {
  plain: (v) => v, hex, HEX: FORMS.HEX, percent: encodeURIComponent, "percent, small": FORMS["percent, small"], "percent, a whole address": encodeURI,
  "percent, every mark": (v) => inCapitals(strict(v)), "percent, every mark, small": (v) => strict(v).replace(/%../g, (x) => x.toLowerCase()), "a form field": (v) => new URLSearchParams({ a: v }).toString().slice(2), JSON: json,
  ...Object.fromEntries(Object.entries(ESCAPES).flatMap(([n, f]) => [[`JSON, ${n}`, f], [`JSON, ${n}, capitals`, (v) => inCapitals(f(v))]])),
};
// Base64 from the first character that carries any of the value to the last, in each alignment.
for (const e of ["base64", "base64url"]) for (const pad of [0, 1, 2]) ENCODED[`${e} at ${pad}`] = (v) => b64(e, pad)(v).slice(Math.floor((pad * 8) / 6), Math.ceil(((pad + Buffer.byteLength(v)) * 8) / 6));
const { short: _, ...LONG } = VALUES;
const CUT_VALUES = {
  ...LONG, grouped: "aabbccdd-eeff-gggg-hhhh-iiiiiiiiiiii", "three lines": "Zq7w\nKnownValue91\r\nxKcd\t44mPq", controls: "ab\x01cd\x7fef\"gh\\ij'kl<mn>op&qr st+uv", accents: "pässwörd-größer-ñandú-42",
};

test("no 12 letters and digits cut from an encoded secret get out, wherever the cut falls", () => {
  let cases = 0;
  const out = [];
  for (const [kind, value] of Object.entries(CUT_VALUES)) {
    const remover = new SecretRemover([value]);
    for (const [form, encode] of Object.entries(ENCODED)) {
      const whole = encode(value), cuts = new Set();
      for (const n of [12, 13, 19]) for (let i = 0; i < whole.length; i++) { const c = piece(whole, i, n); if (count(c) === n) cuts.add(c); }
      [...cuts].forEach((c, i) => {
        // Every cut in one piece and spaced out; every other way of splitting on the first, the last and some between.
        const splits = i % 11 === 0 || i === cuts.size - 1 ? Object.entries(SPLITS) : ["in one piece", "spaces"].map((s) => [s, SPLITS[s]]);
        for (const [split, apart] of splits) {
          const r = remover.check(`before: ${apart(c)} :after`);
          cases++;
          if (r.text !== undefined && !(r.text.includes("[***]") && count(r.text) <= count("beforeafter") + 6)) out.push(`${kind} / ${form} / ${split}: ${JSON.stringify(r.text)}`);
        }
      });
    }
  }
  assert.ok(cases > 20_000, `${cases} cases`);
  assert.deepEqual(out.slice(0, 20), [], `${out.length} of ${cases} got out`);
});

test("no terminal code or invisible letter between a secret's characters hides it", () => {
  const r = new SecretRemover([LOWER]);
  for (const code of ["\x1b(B", "\x1b[0m", "\x9b31m", "\x1bc", "\x1b]8;;http://x\x07", "\x1bPq\x1b\\", "\u3164", "\u034f", "\u2060"])
    for (const s of [LOWER, LOWER.slice(3, 15)]) assert.ok(!/[d-o]{3}/.test((r.check([...s].join(code)).text ?? "").replace(/[^a-z]/g, "")), JSON.stringify(code));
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

const toolServers = (tag, name = "x") => ({ mcpServers: { [name]: {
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
    ...["type", "command", "args", "scopes", "subscriptionType", "rateLimitTier"].map((n) => [`a server named ${n}`, { given: JSON.stringify(toolServers("given", n)) }, secretsOf("given")]),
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

/** What the store would be sent for a Bash step that printed `content`. */
const exported = (policy, content) => {
  const records = [];
  setActivityQueue({ write: (r) => records.push(r) });
  const s = new StreamOutput(new ActivitySession({ phase: "implement", repo: "o/r", items: [] }).source(), 5, policy);
  for (const o of [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "Bash", input: { command: "x" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content }] } },
  ]) s.push(Buffer.from(`${JSON.stringify(o)}\n`));
  setActivityQueue(null);
  return logsRequest("foreman", records);
};

test("a secret stays one when it names a file or folder that is here, wherever it comes from", (t) => {
  const saved = { ...process.env };
  setTextOn(true);
  t.after(() => { setTextOn(false); for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); });
  const dir = scratch(t), cwd = join(dir, "repo"), mcpConfig = join(dir, "given.json"), home = join(dir, "home"), name = (n) => LOWER + n, at = (n) => join(cwd, "keys", name(n));
  for (const d of [at("dir"), join(cwd, ".claude"), join(home, ".claude"), join(dir, "keys")]) mkdirSync(d, { recursive: true });
  for (const f of [at("file"), join(dir, "keys", name("up"))]) writeFileSync(f, "");
  symlinkSync(at("file"), at("link"));
  const PATHS = {
    "a file": at("file"), "a folder": at("dir"), "a link": at("link"), absent: at("none"), relative: `keys/${name("file")}`, "from here": `./keys/${name("dir")}`, "from above": `../keys/${name("up")}`,
    "a list": `${at("file")}:${at("dir")}`, "a list with one absent": `${at("file")}:${at("none")}`, "a relative list": `keys/${name("file")}:keys/${name("dir")}`,
  };
  const server = (o) => JSON.stringify({ mcpServers: { x: { command: "node", ...o } } }), signIn = join(home, ".claude", ".credentials.json");
  const project = join(cwd, ".mcp.json"), settings = join(cwd, ".claude", "settings.json"), dotEnv = join(cwd, ".env");
  const given = (o) => { writeFileSync(mcpConfig, server(o)); return { mcpConfig }; };
  const SOURCES = {
    "GitHub token": (v) => ({ ghToken: v }), "extra variable": (v) => ({ extraEnv: { PLANTED: v } }),
    "session variable": (v) => { process.env.PLANTED_SESSION = v; return { sessionEnv: ["PLANTED_SESSION"] }; },
    "the Foreman's own key": (v) => { process.env.EM_GITHUB_TOKEN = v; }, "export header": (v) => { process.env.OTEL_EXPORTER_OTLP_LOGS_HEADERS = `Authorization=${encodeURIComponent(v)}`; },
    "given server's variable": (v) => given({ env: { KEY: v } }), "given server's header": (v) => given({ headers: { KEY: v } }), "given server's argument": (v) => given({ args: ["-y", v] }),
    "checkout server's variable": (v) => { writeFileSync(project, server({ env: { KEY: v } })); }, "checkout settings": (v) => { writeFileSync(settings, JSON.stringify({ env: { KEY: v } })); },
    "checkout .env": (v) => { writeFileSync(dotEnv, `KEY=${v}\n`); }, "model sign-in": (v) => { writeFileSync(signIn, JSON.stringify({ oauth: { accessToken: v } })); },
  };
  const out = [];
  for (const [source, plant] of Object.entries(SOURCES)) for (const [kind, value] of Object.entries(PATHS)) {
    for (const k of ["PLANTED_SESSION", "EM_GITHUB_TOKEN", "OTEL_EXPORTER_OTLP_LOGS_HEADERS"]) delete process.env[k];
    for (const f of [project, settings, dotEnv]) rmSync(f, { force: true });
    process.env.HOME = home;
    writeFileSync(signIn, "{}");
    const policy = sessionText({ cwd, activityText: true, ...plant(value) }, true);
    assert.ok(exported(policy, "12 tests passed").includes("12 tests passed"), `${source} / ${kind}: ordinary output goes`);
    for (const s of [value, LOWER.slice(0, 12), LOWER.slice(7, 20), [...LOWER.slice(0, 12)].join(" ")]) if (/abcdef|hijklm|a b c d/.test(exported(policy, `printed ${s} here`))) out.push(`${source} / ${kind}: ${s}`);
  }
  assert.deepEqual(out, []);
});

test("where the checkout is, is no secret as a tool server's argument; the rest of the argument is one, and so is the same path anywhere else", (t) => {
  setTextOn(true);
  t.after(() => setTextOn(false));
  // A plain name: a random one can itself look like a secret, and is then withheld.
  const dir = join(tmpdir(), `activity-text-${process.pid}`);
  mkdirSync(dir);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cwd = join(dir, "checkoutfolder"), mcpConfig = join(dir, "given.json");
  mkdirSync(cwd);
  const policy = (server) => { writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { x: server } })); return sessionText({ cwd, activityText: true, mcpConfig }, true); };
  const ordinary = `${cwd}/src/index.ts:3 failed`, path = `${cwd}/scripts/toolserverentry.mjs`, argument = policy({ args: [path, `${dir}/otherplace/privatename.js`, cwd] });
  assert.deepEqual(argument(ordinary), { text: ordinary });
  assert.deepEqual(argument(`ran ${path}`), { text: `ran ${cwd}/[***]` });
  for (const s of ["toolserverentry", "otherplace/privatename"]) assert.deepEqual(argument(`x ${s} y`), { withheld: "secret-shape" }, s);
  for (const server of [{ env: { ROOT: path } }, { headers: { ROOT: path } }, { args: [{ nested: path }] }, { args: ["/elsewhere/checkoutfolder/src"] }])
    assert.deepEqual(policy(server)("x checkoutfolder/src y"), { withheld: "secret-shape" }, JSON.stringify(server));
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
