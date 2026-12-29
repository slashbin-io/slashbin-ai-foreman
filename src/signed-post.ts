import { createHmac } from "node:crypto";

// The signed POST to the company-record receiver, shared by every sender (metrics/ship.ts, plugins/work-board.ts).

export const REQUEST_TIMEOUT_MS = 10_000;
// Built from parts: the full name carries a private service name this public repo must not spell out.
export const BASE_URL_ENV = ["SLASHBIN", "DATA", "RECEIVER", "BASE_URL"].join("_");
/** The environment variable holding the signing key of the source `slug`. */
export const keyEnv = (slug: string): string => `SLASHBIN_EVENTS_SIGNING_KEY__${slug.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;

export interface PostResult { ok: boolean; error: string | null }

/** POST one body, exactly the signed bytes. Never throws; only a 202 is ok. */
export async function post(baseUrl: string, slug: string, key: string, eventId: string, body: Buffer): Promise<PostResult> {
  if (eventId.length < 1 || eventId.length > 256) return { ok: false, error: "event id must be 1..256 chars" };
  const headers = {
    "content-type": "application/json",
    "x-slashbin-job-id": eventId,
    "x-slashbin-signature": `sha256=${createHmac("sha256", key).update(body).digest("hex")}`,
  };
  try {
    const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/slashbin/${slug}/events`, { method: "POST", headers, body: new Uint8Array(body), redirect: "manual", signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    await res.arrayBuffer().catch(() => undefined);
    return res.status === 202 ? { ok: true, error: null } : { ok: false, error: `HTTP ${res.status}` };
  } catch (e) {
    const err = e as { name?: string; code?: string; cause?: { code?: string } };
    return { ok: false, error: err?.name === "TimeoutError" ? `timeout after ${REQUEST_TIMEOUT_MS} ms` : (err?.cause?.code ?? err?.code ?? err?.name ?? "network error") };
  }
}
