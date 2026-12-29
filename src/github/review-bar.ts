import { ghAsync } from "./gh.js";
import type { ReviewBar } from "../code-host.js";

/**
 * The review bar the Tech Lead applies, as the builder receives it (EM#1718 wave 3b).
 *
 * The Tech Lead publishes its composed bar under `bar/published/` on `develop`
 * (index.json + one {text,hash,sources} file per profile). The Foreman reads it
 * from GitHub at one commit, with the lookup `process.review_bar` uses
 * (the process bundle's review-bar reader): byRepo, then
 * byName, then default, lowercase keys. It does not call that MCP tool: the
 * Foreman has no client or token for the process bundle, and builder sessions
 * must not be given it (it carries Paperclip write tools).
 *
 * Fail closed: any failure throws, and the caller does not start the session.
 */
export const BAR_OWNER = "slashbin-io";
export const BAR_REPO = "slashbin_ai_tech_lead";
export const BAR_BRANCH = "develop";
export const BAR_DIR = "bar/published";

/** Reads one gh api endpoint; the test seam. */
export type GhRead = (args: string[]) => Promise<string>;

const defaultRead: GhRead = (args) => ghAsync(args, process.cwd());
const RAW = ["-H", "Accept: application/vnd.github.raw+json"];

interface Entry { file?: unknown; hash?: unknown }

export async function fetchReviewBar(repo: string, read: GhRead = defaultRead): Promise<ReviewBar> {
  const base = `repos/${BAR_OWNER}/${BAR_REPO}`;
  const commit = (await read(["api", `${base}/commits/${BAR_BRANCH}`, "--jq", ".sha"])).trim();
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`no ${BAR_BRANCH} commit to read the review bar from`);
  const file = async (path: string) => read(["api", ...RAW, `${base}/contents/${BAR_DIR}/${path}?ref=${commit}`]);

  let index: { byRepo?: Record<string, Entry>; byName?: Record<string, Entry>; default?: Entry };
  try { index = JSON.parse(await file("index.json")); } catch (e) {
    throw new Error(`${BAR_DIR}/index.json at ${commit} unreadable (${(e as Error).message})`);
  }
  const key = repo.trim().toLowerCase();
  const bare = key.includes("/") ? key.slice(key.lastIndexOf("/") + 1) : key;
  const entry = (key.includes("/") ? index.byRepo?.[key] : undefined) ?? index.byName?.[bare] ?? index.default;
  if (!entry || typeof entry.file !== "string" || entry.file.includes("..") || entry.file.startsWith("/")) {
    throw new Error(`${BAR_DIR}/index.json at ${commit} has no entry for "${key}" and no default`);
  }
  const raw = await file(entry.file);
  let doc: { text?: unknown; hash?: unknown } | undefined;
  try {
    const p = JSON.parse(raw);
    if (p && typeof p === "object" && typeof p.text === "string") doc = p;
  } catch { /* the blob is the text itself */ }
  const text = doc ? (doc.text as string) : raw;
  const hash = doc?.hash ?? entry.hash;
  if (!text.trim()) throw new Error(`${BAR_DIR}/${entry.file} at ${commit} is empty`);
  if (typeof hash !== "string" || !hash) throw new Error(`${BAR_DIR}/${entry.file} at ${commit} carries no hash`);
  return { text, hash, commit };
}
