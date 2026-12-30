import type { WorkRequestsConfig } from "./config.js";
import { REQUEST_TIMEOUT_MS } from "./signed-post.js";

// One tool call to the work-request service (docs/work-requests.md): MCP over HTTP, stateless, answered as JSON.

export const URL_ENV = "FOREMAN_WORK_REQUESTS_URL";
export const KEY_ENV = "FOREMAN_WORK_REQUESTS_KEY";

/** `refused`: the service answered no. `denied`: it does not take the key. `down`: no usable answer; it may have acted. */
export type ToolAnswer = { ok: true; value: Record<string, unknown> } | { ok: false; kind: "refused" | "denied" | "down"; error: string };

/** What keeps the plugin from asking anyone, each as a clause: "X is not set". */
export function workRequestsProblems(config: WorkRequestsConfig, env: NodeJS.ProcessEnv = process.env): string[] {
  const problems = [URL_ENV, KEY_ENV].filter((name) => !env[name]?.trim()).map((name) => `${name} is not set`);
  const address = env[URL_ENV]?.trim();
  if (address && !safeAddress(address)) problems.push(`${URL_ENV} is not an https address`);
  if (!Object.values(config.to).some(Boolean)) problems.push("workRequests.to names no agent");
  return problems;
}

/** The key travels in a header, so the address is https, or this machine. */
function safeAddress(address: string): boolean {
  try {
    const { protocol, hostname } = new URL(address);
    return protocol === "https:" || (protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(hostname));
  } catch { return false; }
}

/** Calls one tool and reads its answer. Never throws. */
export async function callTool(name: string, args: Record<string, unknown>): Promise<ToolAnswer> {
  const down = (error: string): ToolAnswer => ({ ok: false, kind: "down", error });
  try {
    const res = await fetch(process.env[URL_ENV]!.trim(), {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${process.env[KEY_ENV]!.trim()}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const body = await res.text();
    if (res.status === 401 || res.status === 403) return { ok: false, kind: "denied", error: `HTTP ${res.status}` };
    if (!res.ok) return down(`HTTP ${res.status}`);
    const { result, error } = JSON.parse(body) as { result?: { isError?: boolean; content?: Array<{ text?: string }> }; error?: { message?: string } };
    const text = result?.content?.[0]?.text;
    if (error || result?.isError) return { ok: false, kind: "refused", error: error?.message ?? text ?? "" };
    const value: unknown = JSON.parse(text ?? "null");
    return value && typeof value === "object" ? { ok: true, value: value as Record<string, unknown> } : down("the answer is not a request");
  } catch (e) {
    const err = e as { name?: string; code?: string; cause?: { code?: string } };
    if (err?.name === "SyntaxError") return down("the answer is not JSON");
    return down(err?.name === "TimeoutError" ? `timeout after ${REQUEST_TIMEOUT_MS} ms` : (err?.cause?.code ?? err?.code ?? err?.name ?? "network error"));
  }
}
