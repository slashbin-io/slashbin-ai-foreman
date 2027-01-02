import type { LogLevel } from "../logger.js";
import type { ActivityRecord } from "./line.js";

/** How far behind the sender is, and what it could not deliver. */
export interface SenderReport {
  readonly kind: "report";
  readonly instance: string;
  readonly time: string;
  readonly behindSeconds: number;
  readonly behindBytes: number;
  readonly sentTodayBytes: number;
  readonly limitReached: boolean;
  readonly textLimitReached: boolean;
  readonly dropped: Readonly<Record<string, number>>;
}

type Value = { stringValue: string } | { intValue: string } | { boolValue: boolean } | { arrayValue: { values: Value[] } };
const value = (v: string | number | boolean | readonly number[]): Value =>
  typeof v === "string" ? { stringValue: v } : typeof v === "boolean" ? { boolValue: v }
    : typeof v === "number" ? { intValue: String(v) } : { arrayValue: { values: v.map(value) } };

/** Each field's attribute name. A field with no name here is not sent. */
const NAMES: Readonly<Record<string, string>> = {
  kind: "foreman.activity", instance: "foreman.instance", session: "foreman.session", seq: "foreman.seq", phase: "foreman.phase",
  repo: "foreman.repo", cards: "foreman.items", pr: "foreman.pr", step: "foreman.step", state: "foreman.step.state", tool: "foreman.tool",
  at: "foreman.step.start", ms: "foreman.duration_ms", exit: "foreman.exit_code", ok: "foreman.ok", bytes: "foreman.output_bytes",
  steps: "foreman.steps", covered: "foreman.covered", missed: "foreman.steps.missed", timedOut: "foreman.timed_out",
  lines: "foreman.lost.lines", reason: "foreman.lost.reason",
  behindSeconds: "foreman.sender.behind_seconds", behindBytes: "foreman.sender.behind_bytes",
  sentTodayBytes: "foreman.sender.sent_today_bytes", limitReached: "foreman.sender.limit_reached",
  textLimitReached: "foreman.sender.text_limit_reached", level: "foreman.level", lane: "foreman.lane", withheld: "foreman.text.withheld", cut: "foreman.text.cut",
};

const BODY = { start: "session started", end: "session ended", lost: "activity lines lost", log: "log line", report: "activity sender report" } as const;

const SEVERITY = { debug: 5, info: 9, warn: 13, error: 17 } as const;
const severity = (level: LogLevel) => ({ severityNumber: SEVERITY[level], severityText: level.toUpperCase() });

function logRecord(r: ActivityRecord | SenderReport): object {
  const attributes = Object.entries(r).flatMap(([k, v]) => (NAMES[k] ? [{ key: NAMES[k], value: value(v) }] : []));
  if (r.kind === "report") for (const [k, n] of Object.entries(r.dropped)) attributes.push({ key: `foreman.sender.dropped.${k}`, value: value(n) });
  const text = "text" in r ? r.text : undefined;
  // Said on every line of a session, since one that hangs has no end line: whether its text is here, and whether a step was seen yet.
  if ("session" in r || r.kind === "log") attributes.push({ key: "foreman.text", value: value(text === undefined ? "withheld" : "sent") });
  if (r.kind === "start" || r.kind === "step") attributes.push({ key: NAMES.covered!, value: value(r.kind === "step") });
  return {
    timeUnixNano: `${Date.parse(r.time)}000000`,
    ...severity(r.kind === "log" ? r.level : "info"),
    body: { stringValue: text !== undefined ? text : r.kind === "step" ? `step ${r.state}` : BODY[r.kind] },
    attributes,
  };
}

/** One OTLP/HTTP JSON logs request body. */
export function logsRequest(serviceName: string, records: readonly (ActivityRecord | SenderReport)[]): string {
  return JSON.stringify({
    resourceLogs: [{
      resource: { attributes: [{ key: "service.name", value: value(serviceName) }] },
      scopeLogs: [{ scope: { name: "foreman.activity" }, logRecords: records.map(logRecord) }],
    }],
  });
}

const trimmed = (v: string | undefined): string | undefined => v?.trim() || undefined;

/** Where logs go, from the standard variables: the logs URL as given, else the base URL plus `/v1/logs`. */
export function logsEndpoint(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const base = trimmed(env.OTEL_EXPORTER_OTLP_ENDPOINT);
  return trimmed(env.OTEL_EXPORTER_OTLP_LOGS_ENDPOINT) ?? (base && `${base.replace(/\/+$/, "")}/v1/logs`);
}

/** Why an endpoint cannot be used; undefined when it can. Never repeats the address. */
export function endpointProblem(url: string): string | undefined {
  let u: URL;
  try { u = new URL(url); } catch { return "it is not a URL"; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return "it is not an http(s) URL";
  return u.username || u.password ? "it carries a username or password; put those in OTEL_EXPORTER_OTLP_HEADERS" : undefined;
}

/** The request headers: `key=value,...`, values percent-decoded. */
export function logsHeaders(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const pair of (trimmed(env.OTEL_EXPORTER_OTLP_LOGS_HEADERS) ?? env.OTEL_EXPORTER_OTLP_HEADERS ?? "").split(",")) {
    const i = pair.indexOf("=");
    if (i < 1) continue;
    const v = pair.slice(i + 1).trim();
    try { out[pair.slice(0, i).trim()] = decodeURIComponent(v); } catch { out[pair.slice(0, i).trim()] = v; }
  }
  return out;
}
