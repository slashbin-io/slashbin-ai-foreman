// Publish a QA run's screenshots to the PR's own repository, so whoever can read the PR can see them.
// They go to one commit on a dated ref outside refs/heads and refs/tags: no clone or fetch brings them down,
// no branch workflow runs for them, and the date in the ref name is all the expiry needs.
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RepoConfig } from "../config.js";
import { git } from "../git-exec.js";
import type { Logger } from "../logger.js";
import { QA_PICTURE_DAYS } from "../qa-pictures.js";

const REF_ROOT = "refs/qa-evidence";
const DAY_MS = 86_400_000;
const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The refs in `lsRemote` (`git ls-remote` output) whose date is more than `QA_PICTURE_DAYS` before `now`. Pure. */
export function expiredPictureRefs(lsRemote: string, now: number): string[] {
  const oldest = day(now - QA_PICTURE_DAYS * DAY_MS);
  return lsRemote.split("\n").map((l) => l.split("\t")[1] ?? "")
    .filter((ref) => { const m = /^refs\/qa-evidence\/(\d{4}-\d{2}-\d{2})\//.exec(ref); return !!m && m[1] < oldest; });
}

/** Git's environment with the Foreman's token as a request header for github.com only: never in argv or a URL. */
function gitEnv(token: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
    GIT_CONFIG_VALUE_0: `Authorization: basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
  };
}

/**
 * Push `files` from `dir` and return each one's image URL, pinned to the commit. Throws when they cannot be
 * published. Pictures past their date are removed on the way; a failure there is only logged.
 * `remote` and `now` are for tests.
 */
export async function publishQaPictures(
  config: RepoConfig, pr: number, sha: string, dir: string, files: readonly string[], logger: Logger,
  { remote = `https://github.com/${config.githubRepo}.git`, now = Date.now() }: { remote?: string; now?: number } = {},
): Promise<Map<string, string>> {
  const token = process.env.FOREMAN_GITHUB_TOKEN;
  if (!token) throw new Error("FOREMAN_GITHUB_TOKEN not set");
  const env = gitEnv(token);
  const work = await mkdtemp(join(tmpdir(), "foreman-qa-pictures-"));
  try {
    const run = (...args: string[]): Promise<string> => git(args, work, { env, timeoutMs: 120_000 });
    await run("init", "--quiet");
    for (const f of files) await copyFile(join(dir, f), join(work, f));
    await run("add", "--force", "--", ...files);
    await run("-c", "user.name=Foreman QA", "-c", "user.email=foreman-qa@users.noreply.github.com", "-c", "commit.gpgsign=false",
      "-c", "core.hooksPath=/dev/null", "commit", "--quiet", "-m", `QA pictures for PR #${pr} at ${sha.slice(0, 7)}`);
    const commit = await run("rev-parse", "HEAD");
    // Forced: a re-run on the same head the same day replaces its own pictures.
    await run("push", "--quiet", "--no-verify", remote, `+HEAD:${REF_ROOT}/${day(now)}/pr-${pr}-${sha.slice(0, 7)}`);
    try {
      const old = expiredPictureRefs(await run("ls-remote", remote, `${REF_ROOT}/*`), now);
      if (old.length) await run("push", "--quiet", "--no-verify", remote, ...old.map((ref) => `:${ref}`));
    } catch (e) {
      logger.warn(`QA: old pictures in ${config.githubRepo} not removed: ${String(e).slice(0, 200)}`);
    }
    return new Map(files.map((f) => [f, `https://github.com/${config.githubRepo}/blob/${commit}/${encodeURIComponent(f)}?raw=true`]));
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
