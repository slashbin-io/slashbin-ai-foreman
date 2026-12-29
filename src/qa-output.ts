// Where QA runs write their output (screenshots and manifest.json), and how long the screenshots are kept.
// One folder per PR, never deleted, had reached about 15 GB by 2026-12-22. A screenshot is read only by the run
// that took it; manifest.json is small, is cited later as evidence, and is kept.
import { mkdirSync } from "node:fs";
import { lstat, readdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const DAY_MS = 86_400_000;
export const QA_SCREENSHOT_MAX_AGE_MS = 7 * DAY_MS;

/** The folder every QA run writes under. FOREMAN_QA_DIR is set by `npm test`, so a test never touches the real one. */
const qaOutputRoot = (): string => process.env.FOREMAN_QA_DIR ?? join(homedir(), ".cache", "foreman-qa");

/**
 * Delete the PNGs under `root` older than `maxAgeMs`; every other file stays. Never throws: a failure goes to
 * `warn` and costs the QA run nothing. Returns how many went.
 */
export async function sweepQaScreenshots(
  root: string, { now = Date.now(), maxAgeMs = QA_SCREENSHOT_MAX_AGE_MS, warn = console.warn }: { now?: number; maxAgeMs?: number; warn?: (msg: string) => void } = {},
): Promise<number> {
  let removed = 0;
  const failed = (path: string, e: unknown): void => {
    // ENOENT: nothing written yet, or another sweep removed it first.
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") warn(`QA screenshot sweep: ${path}: ${String(e).slice(0, 200)}`);
  };
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch (e) { return failed(dir, e); }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      // A symlink is neither a directory nor a file here, so it is never followed or removed.
      if (entry.isDirectory()) { await walk(path); continue; }
      if (!entry.isFile() || !entry.name.endsWith(".png")) continue;
      try {
        if (now - (await lstat(path)).mtimeMs <= maxAgeMs) continue;
        await unlink(path);
        removed++;
      } catch (e) { failed(path, e); }
    }
  };
  await walk(root);
  return removed;
}

/** Process-wide: when this process last started a sweep. */
let lastSweep = 0;

/** The output folder for one QA run, created. Starts the sweep beside the run, at most once a day per process. */
export function qaOutputDir(...segments: string[]): string {
  const root = qaOutputRoot();
  if (Date.now() - lastSweep >= DAY_MS) {
    lastSweep = Date.now();
    void sweepQaScreenshots(root);
  }
  const out = join(root, ...segments);
  mkdirSync(out, { recursive: true });
  return out;
}
