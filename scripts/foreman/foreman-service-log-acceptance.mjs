#!/usr/bin/env node
/**
 * Acceptance for the service log (docs/activity.md), on the built Foreman: its real logger writes lines that quote
 * planted values, through the local queue and the sender process, to a LOCAL stand-in log store on loopback.
 * STUB-ONLY: the real log store may receive no service log until `otel.serviceLog` is switched on for production.
 * Run after `npm run build`:
 *   node scripts/foreman/foreman-service-log-acceptance.mjs
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

// None of these is a credential or a customer: made-up values, one for each kind of thing a log line can quote.
const PLANTED = [["Zq7w", "TokenInError91"], ["/srv/", "private/checkout/file.ts"], ["someone", "@customer.example"], ["Acme", " Widgets order 12345678"], ["hun", "ter2"], ["fix/", "secret-branch-name"]].map((p) => p.join(""));

for (const k of Object.keys(process.env)) if (k.startsWith("OTEL_")) delete process.env[k];
let failures = 0;
const check = async (name, fn) => {
  try { await fn(); console.log(`PASS  ${name}`); } catch (e) { failures++; console.log(`FAIL  ${name}: ${String(e?.message ?? e).split("\n")[0]}`); }
};
const until = async (what, fn, ms = 20_000) => {
  const end = Date.now() + ms;
  for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(40); }
};
const tmp = mkdtempSync(join(tmpdir(), "foreman-service-log-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const queue = join(tmp, "activity");

const bodies = [];
const srv = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c)).on("end", () => { bodies.push(Buffer.concat(chunks).toString()); res.writeHead(200, { "content-type": "application/json" }).end("{}"); });
});
await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
process.env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT = `http://127.0.0.1:${srv.address().port}/v1/logs`;
const plain = (v) => v.stringValue ?? v.boolValue ?? (v.intValue !== undefined ? Number(v.intValue) : v.arrayValue.values.map(plain));
const lines = () => bodies.flatMap((b) => JSON.parse(b).resourceLogs.flatMap((r) => r.scopeLogs.flatMap((s) => s.logRecords)))
  .map((l) => ({ body: l.body.stringValue, severity: l.severityText, ...Object.fromEntries(l.attributes.map((a) => [a.key.replace("foreman.", ""), plain(a.value)])) }))
  .filter((l) => l.activity === "log");

const m = Object.assign({}, ...await Promise.all(["plugins/otel", "logger", "state-dir"].map((f) => import(`../../dist/${f}.js`))));
m.setStateDir(tmp);
// The Foreman prints its own lines too; the report below is this script's.
const print = process.stdout.write.bind(process.stdout);
const logger = m.createLogger({ format: "text", level: "info" });
const quietly = (fn) => { process.stdout.write = () => true; try { return fn(); } finally { process.stdout.write = print; } };
const repos = [{ name: "app", githubRepo: "example/app" }];
const config = (serviceLog, over = {}) => ({ otel: { enabled: true, serviceName: "foreman", activity: true, text: false, serviceLog }, repos, ...over });
const ctx = { logger, configText: () => null };
const plugin = new m.OtelPlugin({ idleMs: 50, reportMs: 300, requestMs: 1_500, retry: { baseMs: 100, capMs: 300, factor: 2 } });
const queued = () => readdirSync(queue).filter((f) => f.endsWith(".jsonl")).map((f) => readFileSync(join(queue, f), "utf8")).join("");
/** Logs each line, then one marker, and gives back what arrived up to the marker. */
let mark = 0;
const sent = async (fn) => {
  const before = lines().length;
  const id = 9_000 + ++mark;
  quietly(() => { fn(); logger.info("Daemon starting", { issue: id }); });
  await until("the marker", () => lines().some((l) => l.items?.includes(id)));
  return lines().slice(before).filter((l) => !l.items?.includes(id));
};
const WARN = (what) => `activity: could not write the local queue (${what}); the lines lost are counted`;

quietly(() => plugin.start(config(false), ctx));
await check("off: no line of the log is queued", async () => {
  // The sender makes the queue's directory as it starts.
  await until("the sender to start", () => existsSync(queue));
  quietly(() => logger.warn(WARN("ENOSPC"), { repo: "app" }));
  await sleep(200);
  assert.ok(!queued().includes('"kind":"log"'));
});
quietly(() => plugin.reconfigure(config(true), ctx));
await check("on, by a reload: a line arrives with its level, repo, lane, phase and card", async () => {
  const l = (await sent(() => logger.child({ lane: "build" }).warn(WARN("ENOSPC"), { repo: "app", phase: "implement", issue: 12 }))).at(-1);
  assert.deepEqual([l.body, l.severity, l.level, l.repo, l.lane, l.phase, l.items, l.text],
    [WARN("…"), "WARN", "warn", "example/app", "build", "implement", [12], "sent"]);
});
await check("a short number and a managed repo's name are shown; any other name is not", async () => {
  const rows = await sent(() => { for (const v of ["404", "app", "example/app", "someone-else/app", "12345678"]) logger.warn(WARN(v)); });
  assert.deepEqual(rows.map((r) => r.body), ["404", "app", "example/app", "…", "…"].map(WARN));
});
await check("whatever a line quotes, in its message or its data, stays here", async () => {
  const rows = await sent(() => {
    for (const v of PLANTED) {
      logger.error(WARN(v));
      logger.error(`${WARN("x")} ${v}`);
      logger.error(v, { repo: v, phase: `${v} x`, lane: `${v}/`, issue: v, error: v, path: v });
    }
  });
  assert.equal(rows.length, PLANTED.length * 3);
  assert.ok(rows.every((r) => r.repo === undefined && r.severity === "ERROR"));
});
await check("a message that is none of the Foreman's wordings is counted as a line and its words withheld", async () => {
  const rows = await sent(() => logger.info("zzz entirely unknown words"));
  assert.deepEqual(rows.map((r) => [r.body, r.text, r["text.withheld"]]), [["log line", "withheld", "unknown-wording"]]);
});
await check("a level the log does not print is not sent", async () => assert.deepEqual(await sent(() => logger.debug(WARN("x"))), []));
quietly(() => plugin.reconfigure(config(false), ctx));
await check("off again, by a reload: nothing more is queued", async () => {
  const before = queued().split('"kind":"log"').length;
  quietly(() => logger.warn(WARN("x")));
  assert.equal(queued().split('"kind":"log"').length, before);
});
await check("no planted value in what the store received or in the local queue", () => {
  const all = bodies.join("") + queued();
  assert.ok(lines().length > 20, `${lines().length} lines looked at`);
  for (const v of PLANTED) assert.ok(!all.includes(v) && !all.includes(JSON.stringify(v).slice(1, -1)), `value ${PLANTED.indexOf(v) + 1} got out`);
});
quietly(() => plugin.stop());
await until("the sender to end", () => !readdirSync(queue).includes("sender.lock"));
srv.closeAllConnections(); srv.close();
console.log(failures ? `\n${failures} FAILED` : "\nALL PASS");
process.exit(failures ? 1 : 0);
