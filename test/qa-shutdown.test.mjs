import test from "node:test";
import assert from "node:assert/strict";
import { runQaBeforeMerge, SHUTDOWN_HOLD } from "../dist/qa-report.js";

const logger = { info() {}, warn() {}, error() {}, debug() {} };

// foreman#462: shutdown arriving during the awaited marker read must not start a fresh QA runner.
test("no fresh QA runner starts when shutdown arrives during the marker lookup", async () => {
  let down = false, ran = 0;
  const deps = {
    hasMarker: async () => { down = true; return false; },
    run: async () => { ran += 1; return { kind: "errored", detail: "x" }; },
    hasReport: async () => false,
    post: async () => {},
    shutdownRequested: () => down,
  };
  const d = await runQaBeforeMerge("o/r", 1, "a".repeat(40), deps, logger);
  assert.equal(ran, 0);
  assert.equal(d.kind, "hold");
  assert.equal(d.reason, SHUTDOWN_HOLD);
});
