// What a step's text may never carry (docs/activity.md "Text"): a secret from any settings file the session loads, and
// anything at all once text is turned off. What counts as a secret is activity-secrets.test.mjs. Every value here is made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseEnv } from "node:util";
import { envFileValues } from "../dist/activity/env-file.js";
import { ActivityQueue, activityQueue, setActivityQueue } from "../dist/activity/queue.js";
import { logsRequest } from "../dist/activity/otlp.js";
import { SecretRemover } from "../dist/activity/secrets.js";
import { ActivitySession, INSTANCE } from "../dist/activity/session.js";
import { StreamOutput } from "../dist/activity/stream.js";
import { sessionText, setTextOn } from "../dist/activity/text.js";

const scratch = (t) => { const d = mkdtempSync(join(tmpdir(), "activity-text-")); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

const LOWER = "abcdefghijklmnopqrstuvwxyz";

/** What the store would be sent for a Bash step that printed `content`, and for a session that failed with it. */
const exported = (policy, content) => {
  const records = [];
  setActivityQueue({ write: (r) => records.push(r) });
  const session = new ActivitySession({ phase: "implement", repo: "o/r", items: [] }), s = new StreamOutput(session.source(), 5, policy);
  for (const o of [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "a", name: "Bash", input: { command: "x" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "a", content }] } },
  ]) s.push(Buffer.from(`${JSON.stringify(o)}\n`));
  session.exited(1, false, policy(content));
  session.end();
  setActivityQueue(null);
  return logsRequest("foreman", records);
};

/** Made-up secrets, and what a step printed of each: every case once found to get out. */
const ONCE_OUT = [
  ["ABCDEFGHIJKL", ["ABCDEFGHIJKLİ", "İABCDEFGHIJKL", "İABCDEFGHIJKLİ", "abcdefghijklİ"]], ["ABCΣ", ["ABCΣ", "ABCΣD", "XABCΣ", "abcςd", "abcσ"]],
  ["k9Tx", ["6B:39:54:78", "6b395478", "k 9 T x"]], ["a?bc", ["a % 3 F b c", "a%3Fbc", "A?BC"]],
  ["abcdef\u3164ghijkl", ["abcdef\u3164ghijkl", "abcdefghijkl"]], ["abcdef\x1b(Bghijkl", ["abcdef\x1b(Bghijkl", "abcdefghijkl"]], ["abcdef\x9b31mghijkl", ["abcdef\x9b31mghijkl", "abcdefghijkl"]],
  [LOWER, [LOWER, LOWER.slice(0, 12), LOWER.slice(9, 21), [...LOWER.slice(0, 12)].join(" ")]],
];

test("a finished step is exported without any secret once found to get out, or with no text at all, and ordinary output goes", () => {
  for (const [secret, printed] of ONCE_OUT) {
    const r = new SecretRemover([secret]), policy = (raw) => (raw ? r.check(raw) : { withheld: "not-command-output" });
    assert.ok(exported(policy, "12 tests passed").includes("12 tests passed"));
    for (const shown of printed) {
      const sent = exported(policy, `build ${shown} failed`);
      assert.ok(sent.includes("secret-shape") || (sent.includes("[***]") && !sent.includes(JSON.stringify(shown).slice(1, -1))), `${JSON.stringify(shown)}: ${sent}`);
    }
  }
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

/** A made-up checkout: files by path, then links by path and what each points to (`@` is the folder holding the checkout). */
function checkoutPolicy(t, files, links = {}) {
  const dir = scratch(t), cwd = join(dir, "repo"), put = (p) => { const at = join(cwd, p); mkdirSync(dirname(at), { recursive: true }); return at; };
  mkdirSync(cwd);
  for (const [p, content] of Object.entries(files)) writeFileSync(put(p), content);
  for (const [p, to] of Object.entries(links)) symlinkSync(to.replace("@", dir), put(p));
  return sessionText({ cwd, activityText: true }, true);
}
const UNKNOWN = { withheld: "secrets-unknown" }, plain = (s) => s.replace(/[^a-z0-9]/gi, "").toLowerCase();
/** Ways a step may print `v`: whole, its first and last 12 characters, and encoded. */
const shownAs = (v) => [v, v.slice(0, 12), v.slice(-12), JSON.stringify(v).slice(1, -1), encodeURIComponent(v), Buffer.from(v).toString("hex"), Buffer.from(v).toString("base64")];
/** Which of `printed` can still be read in what a finished step and a failed session export. */
const readable = (policy, printed) => printed.filter((s) => plain(exported(policy, `printed ${s} here`)).includes(plain(s)));
const goes = (policy) => exported(policy, "12 tests passed").includes("12 tests passed");

test("a value in a .env-style file never gets out; a file with a line its readers may take differently stops all text", (t) => {
  setTextOn(true);
  t.after(() => setTextOn(false));
  const FILES = [".env", ".env.local", ".envrc", ".dev.vars", ".npmrc"], MADE_UP = "Zq7XkV9wPj3RtM5y", A = "mK4zQw8LrT2v", B = "Xb7NcJ5yHs9d", out = [];
  const LINES = {
    bare: (v) => `KEY=${v}`, double: (v) => `KEY="${v}"`, exported: (v) => `export KEY=${v}\n`, "exported, quoted": (v) => `export KEY="${v}"\n`, indented: (v) => `  KEY=${v}  \n`, "before a comment": (v) => `# it's a comment\n\nKEY=${v} # the key's\n`,
    "quoted, before a comment": (v) => `KEY="${v}" # the key\n`, "after others": (v) => `A=1\nB="two"\nKEY=${v}\nC=3\n`, "after a byte order mark": (v) => `\ufeffKEY=${v}\n`, "in an address": (v) => `KEY=https://example.test/a%20b?x=1,${v}\n`,
    single: (v) => `KEY='${v}'`, backticks: (v) => `KEY=\`${v}\``, "ended by a mark": (v) => `KEY=${v}#more\nB=${v};more\n`, "in a query": (v) => `KEY=https://example.test/?a=1&key=${v}&b=2\n`, spaced: (v) => `KEY = ${v}\n`,
    "turned off": (v) => `A=1\n# KEY=${v}\n`, "turned off, quoted": (v) => `#export KEY="${v}" # old\n`,
  };
  const NOT_PLAIN = { ".envrc": ["backticks", "ended by a mark", "in a query", "in an address"], ".npmrc": ["single", "backticks", "quoted, before a comment"] };
  for (const file of FILES) for (const n of [4, 5, 6, 7, 8, 16]) for (const [form, line] of Object.entries(LINES)) {
    const v = MADE_UP.slice(0, n), what = `${file} / ${form} / ${n}`, policy = checkoutPolicy(t, { [`app/${file}`]: line(v) });
    if (NOT_PLAIN[file]?.includes(form)) { assert.deepEqual(policy("12 tests passed"), UNKNOWN, what); continue; }
    if (!goes(policy)) out.push(`${what}: ordinary output did not go`);
    // A short value inside a longer one is not one of its own.
    if (form !== "in an address" || n > 12) for (const s of readable(policy, shownAs(v))) out.push(`${what}: ${JSON.stringify(s)}`);
  }
  assert.deepEqual(out, []);

  const BETWEEN = ["\n", "\r", "\r\n", "\n\n", "\nNAME=x\n", "\\n", "\\r", "\\n\\n", "\\r\\n", "\\t", "\\", "\\\\", "\\\\n", "\\\\\\n", "\\\"", "\\'", "\\\n", "\"", "'", "`", "$", "$OTHER", "${OTHER}", "$(cat key)", "\u00a0", "\u2028", "\f", "\0", "\ufffd"];
  const files = FILES.flatMap((file) => [
    ...["", '"', "'", "`"].flatMap((q) => BETWEEN.map((x) => [file, `KEY=${q}${A}${x}${B}${q}\n`])),
    ...['"', "'", "`"].flatMap((q) => [`${q}${A}`, `${q}\n${A}${q}`, `${q}${A}${q}${B}`, `${q}${A}${q} ${B}`, `${q}${A}${q}#${B}`, `${q}${A}${q} # ${q}${B}${q}`, `${A}${q}`, `${q}${A}\\${q}`].map((v) => [file, `KEY=${v}\n`])),
    ...[`KEY=${A}\r\n`, `KEY=${A} B=${B}\n`, `KEY=${A};B=${B}\n`, `KEY=\${OTHER:-${A}}\n`, `{"KEY":"${A}"}`, `KEY: ${A}\n`, `${A}\n`, `"KEY"=${A}\n`].map((content) => [file, content]),
  ]);
  files.push([".envrc", `if true; then\nexport KEY=${A}\nfi`], [".envrc", `export KEY=${A}; echo`], [".envrc", "dotenv"], [".npmrc", "[section]"], [".npmrc", `KEY="${A}#${B}" # note`]);
  for (const [file, content] of files) {
    const policy = checkoutPolicy(t, { [file]: content });
    // Between no quotes, a line break only ends the line: what is after it is then a line of its own, and no plain one.
    assert.deepEqual(policy("12 tests passed"), UNKNOWN, `${file}: ${JSON.stringify(content)}`);
    const sent = exported(policy, `printed ${A} here`);
    assert.ok(sent.split("secrets-unknown").length > 2 && !sent.includes(A), `${file}: ${content}: ${sent}`);
  }
  for (const [file, content] of [
    [".npmrc", "; a comment\n# another\nsave-exact=true\n//registry.example/:_authToken=${TOKEN}\n"],
    [".env", "A=\nB=$NAME\nC=\"${NAME}\"\nD=''\nE=abc\n"],
  ]) assert.ok(goes(checkoutPolicy(t, { [file]: content })), file);
});

test("a value that looks like a variable's name never gets out as it stands, or stops all text", (t) => {
  setTextOn(true);
  t.after(() => setTextOn(false));
  const out = [], went = new Set();
  for (const file of [".env", ".env.local", ".envrc", ".dev.vars", ".npmrc"]) for (const v of ["$zqkdwmxhrvtjbnfp", "${zqkdwmxhrvtjbnfp}", "$_zqkdwmxhrvtjbnfp", "$1zqkdwmxhrvtjbnfp", "${1zqkdwmxhrvtjbnfp}"])
    for (const q of ["", '"', "'", "`"]) for (const [before, after] of [["KEY=", ""], ["export KEY=", ""], ["  KEY = ", " "], ["KEY=\t", "\t"], ["KEY=", " # note"]]) {
      const line = `${before}${q}${v}${q}${after}\n`, policy = checkoutPolicy(t, { [file]: line });
      if (!goes(policy)) { assert.deepEqual(policy("12 tests passed"), UNKNOWN); continue; }
      went.add(file);
      for (const s of readable(policy, [...shownAs(v).filter((x) => !v.includes(x) || x === v), "zqkdwmxhrvtj", "wmxhrvtjbnfp"])) out.push(`${file}: ${JSON.stringify(line)}: ${s}`);
    }
  assert.deepEqual(out, []);
  assert.equal(went.size, 5, "a plain name in no quotes does not stop text in any of the files");
});

test("whatever Node itself reads from a .env-style file is known, or the file stops all text", () => {
  const PARTS = ["", "\n", "\r", "\r\n", "\\n", "\\r", "\\\\n", "\\", "\\\"", "\\\n", '"', "'", "`", "$", "#", " #", " ", ";", "&", "=", "\t", "\u00a0", " B=", "("], QUOTES = ["", '"', "'", "`"];
  let known = 0;
  const out = [];
  for (const open of QUOTES) for (const close of QUOTES) for (const x of PARTS) for (const y of PARTS) for (const inside of [`zqkd${x}wmxh${y}rvtj`, `${x}zqkdwmxhrvtj${y}`]) {
    const content = `KEY=${open}${inside}${close}\n`;
    let values;
    try { values = envFileValues(".env", content); } catch { continue; }
    known++;
    const remover = new SecretRemover(values);
    for (const v of Object.values(parseEnv(content))) for (const s of shownAs(v)) if (v && (v.includes(s) ? s === v || plain(s).length > 11 : true) && plain(remover.check(`printed ${s} here`).text ?? "").includes(plain(s))) out.push([content, s]);
  }
  assert.ok(known > 300, `${known} read`);
  assert.deepEqual(out, []);
});

test("the checkout's own settings are read through folder links; a link that leads back or nowhere stops all text", (t) => {
  setTextOn(true);
  t.after(() => setTextOn(false));
  const MADE_UP = "mK4zQw8LrT2vXb7NcJ5y", printed = [MADE_UP, MADE_UP.slice(4, 16), Buffer.from(MADE_UP).toString("hex")], out = [];
  const SETTINGS = JSON.stringify({ env: { TOKEN: MADE_UP } });
  const LINKS = {
    relative: [{ ".claude": "shared/claude" }, "shared/claude"], absolute: [{ ".claude": "@/repo/shared/claude" }, "shared/claude"], outside: [{ ".claude": "@/elsewhere" }, "../elsewhere"],
    chained: [{ ".claude": "one", one: "two", two: "shared/claude" }, "shared/claude"], deeper: [{ "app/.claude": "../shared/claude" }, "shared/claude"],
  };
  for (const name of ["settings.json", "settings.local.json"]) for (const [what, [links, folder]] of Object.entries(LINKS)) {
    const policy = checkoutPolicy(t, { [`${folder}/${name}`]: SETTINGS }, links);
    if (!goes(policy)) out.push(`${what} ${name}: ordinary output did not go`);
    out.push(...readable(policy, printed).map((s) => `${what} ${name}: ${s}`));
  }
  const held = checkoutPolicy(t, { "../elsewhere/.env": `KEY=${MADE_UP}\n` }, { config: "@/elsewhere" });
  out.push(...readable(held, printed).map((s) => `a linked folder's .env: ${s}`));
  assert.deepEqual(out, []);

  for (const [what, links] of Object.entries({
    "to itself": { ".claude": ".claude" }, "to the checkout": { loop: "." }, "up from below": { "app/up": ".." }, "each other": { ".claude": "other", other: ".claude" },
    "settings folder to nowhere": { ".claude": "absent" }, ".env to nowhere": { ".env": "absent" },
  })) {
    const policy = checkoutPolicy(t, { "README.md": "x" }, links);
    assert.deepEqual(policy("12 tests passed"), UNKNOWN, what);
    assert.ok(!exported(policy, `printed ${MADE_UP} here`).includes(MADE_UP), what);
  }
  assert.ok(goes(checkoutPolicy(t, { "README.md": "x" }, { "docs/old": "absent" })), "a link to nowhere that is no settings file");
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
