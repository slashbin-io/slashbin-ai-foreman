// Dead-zone recovery retries a failed label write on a later pass, never only
// once per daemon run (2026-12-17: two GitHub GraphQL 5xx
// errors parked a dev-verified card until a restart).
import { test } from "node:test";
import assert from "node:assert/strict";
import { deadZoneRecoveryDue, DEAD_ZONE_RETRY_MS } from "../dist/phases/reconcile.js";

test("never-tried issue is due", () => {
  assert.equal(deadZoneRecoveryDue(undefined, 1_000), true);
});

test("a failed try is not retried inside the window", () => {
  assert.equal(deadZoneRecoveryDue(1_000, 1_000 + DEAD_ZONE_RETRY_MS - 1), false);
});

test("a failed try is retried once the window passes, without a restart", () => {
  assert.equal(deadZoneRecoveryDue(1_000, 1_000 + DEAD_ZONE_RETRY_MS), true);
});
