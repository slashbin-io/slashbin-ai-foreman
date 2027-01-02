// The run seam (`runHold`, `runStarted`) through the real stages. The cases live in scripts/acceptance/run-seam.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

test("a work source can hold a run before it starts and stop it while it runs", () => {
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("../scripts/acceptance/run-seam.mjs", import.meta.url))], { encoding: "utf8", timeout: 120_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
