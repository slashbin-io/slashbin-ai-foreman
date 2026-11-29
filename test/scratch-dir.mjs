// A scratch directory its creator owns: removed when the process ends, and marked for the reaper.
// (Copy of the EM repo scripts/lib/scratch-dir.mjs; keep the two in step.)
//
// /tmp inode exhaustion (2026-11-28) came from tools that made throwaway git clones and
// fixture repos under /tmp and never removed them. scripts/tmp-reclaim.sh and
// .claude/hooks/tmp_reaper_hook.py keep every git tree (they never judge whether a repo's
// work is saved) EXCEPT one whose creator wrote `.slashbin-disposable` at its root. So a
// creator does two things: delete its own tree when it ends (here: exit, error, signal),
// and, for the case where the process is killed hard (SIGKILL cannot be caught), leave the
// marker so the reaper can finish the job once the tree is stale and unheld.
//
//   const dir = scratchDir('skills-publish-test-');          // removed on exit/error/signal
//   await withScratchDir('x-', async (dir) => { ... });      // removed when the callback ends
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const DISPOSABLE_MARKER = '.slashbin-disposable';

const live = new Set();
let hooked = false;

function removeAll() {
  for (const d of live) {
    try { rmSync(d, { recursive: true, force: true }); } catch { /* the reaper has the marker */ }
  }
  live.clear();
}

function hook() {
  if (hooked) return;
  hooked = true;
  process.on('exit', removeAll);
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => { removeAll(); process.exit(128 + ({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15 })[sig]); });
  }
}

/** Make a directory under `base`, marked disposable, removed when this process ends. */
export function scratchDir(prefix, base = tmpdir()) {
  const dir = mkdtempSync(join(base, prefix));
  writeFileSync(join(dir, DISPOSABLE_MARKER), '');
  live.add(dir);
  hook();
  return dir;
}

/** Remove one directory now (the creator is done with it early). */
export function disposeScratch(dir) {
  live.delete(dir);
  rmSync(dir, { recursive: true, force: true });
}

/** Run fn(dir) and remove the directory when it returns or throws. */
export async function withScratchDir(prefix, fn, base = tmpdir()) {
  const dir = scratchDir(prefix, base);
  try { return await fn(dir); } finally { disposeScratch(dir); }
}
