// scratch-dir: a creator removes its own tree on success, error, throw and signal, and marks it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { spawnSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scratchDir, withScratchDir, disposeScratch, DISPOSABLE_MARKER } from './scratch-dir.mjs';

const lib = join(dirname(fileURLToPath(import.meta.url)), 'scratch-dir.mjs');

test('scratchDir writes the marker at its root', () => {
  const d = scratchDir('scratch-dir-test-');
  try { assert.equal(existsSync(join(d, DISPOSABLE_MARKER)), true); } finally { disposeScratch(d); }
  assert.equal(existsSync(d), false);
});

test('withScratchDir removes the tree after success and after the callback throws', async () => {
  let seen;
  await withScratchDir('scratch-dir-test-', (d) => { seen = d; mkdirSync(join(d, 'x', '.git'), { recursive: true }); });
  assert.equal(existsSync(seen), false, 'removed after success');
  await assert.rejects(withScratchDir('scratch-dir-test-', (d) => { seen = d; writeFileSync(join(d, 'f'), 'x'); throw new Error('boom'); }), /boom/);
  assert.equal(existsSync(seen), false, 'removed after error');
});

// Child processes that make a scratch dir, report its path, then end the given way.
function child(ending) {
  const base = mkdtempSync(join(tmpdir(), 'scratch-dir-child-'));
  const code = `import(${JSON.stringify(lib)}).then(({ scratchDir }) => {
    const d = scratchDir('c-', ${JSON.stringify(base)}); console.log(d);
    ${ending}
  });`;
  return { base, code };
}

for (const [name, ending] of [
  ['normal exit', ''],
  ['uncaught error', "throw new Error('x');"],
  ['process.exit(3)', 'process.exit(3);'],
]) {
  test(`creator cleanup runs on ${name}`, () => {
    const { base, code } = child(ending);
    try {
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
      const d = r.stdout.trim().split('\n')[0];
      assert.match(d, /\/c-/);
      assert.equal(existsSync(d), false, `${name}: removed`);
    } finally { rmSync(base, { recursive: true, force: true }); }
  });
}

test('creator cleanup runs on SIGTERM', async () => {
  const { base, code } = child('setInterval(() => {}, 1000);');
  try {
    const p = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'ignore'] });
    const d = await new Promise((res) => p.stdout.once('data', (b) => res(b.toString().trim())));
    assert.equal(existsSync(d), true, 'exists while running');
    p.kill('SIGTERM');
    await new Promise((res) => p.once('exit', res));
    assert.equal(existsSync(d), false, 'removed after SIGTERM');
  } finally { rmSync(base, { recursive: true, force: true }); }
});
