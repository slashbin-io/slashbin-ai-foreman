import { test } from "node:test";
import assert from "node:assert/strict";
import * as conditions from "../dist/conditions.js";
import * as work from "../dist/work-source.js";
import { GitHubState } from "../dist/github-state.js";

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

test("a problem is announced once when it starts and once when it ends, and a poisoned observer stops nothing", async () => {
  const got = [];
  work.addObserver({ onEvent: async (e) => { if (e.kind === "condition") throw new Error("poisoned"); } });
  work.addObserver({ onEvent: async (e) => { if (e.kind === "condition") got.push([e.condition, e.subject, e.active, e.reason]); } });
  conditions.clearCondition("pass-failed", "example/a implement", quiet);
  conditions.raiseCondition("pass-failed", "example/a implement", "boom", quiet);
  conditions.raiseCondition("pass-failed", "example/a implement", "again", quiet);
  assert.deepEqual(conditions.activeSubjects("pass-failed"), ["example/a implement"]);
  conditions.clearCondition("pass-failed", "example/a implement", quiet);
  conditions.clearCondition("pass-failed", "example/a implement", quiet);
  await work.flushObservers();
  assert.deepEqual(got, [["pass-failed", "example/a implement", true, "boom"], ["pass-failed", "example/a implement", false, undefined]]);
  assert.deepEqual(conditions.activeSubjects("pass-failed"), []);
});

test("every repo is unreadable only when a refresh of all of them reads none", async () => {
  const empty = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
  const more = { pageInfo: { hasNextPage: true, endCursor: "c" }, nodes: [] };
  const node = { issues: empty, pullRequests: empty };
  const down = () => new Error("connect refused");
  const cases = [
    // [name, one response per query, expected transitions of "*" over the refreshes]
    ["every repo refused, refused again, then one reads", [down(), down(), { r0: node }], [true, false], 3],
    ["every repo named in an error", [{ r0: null, r1: null }], [], 1],
    ["a page refused after both repos read, twice", [{ r0: node, r1: { ...node, issues: more } }, down(), { r0: node, r1: { ...node, issues: more } }, down()], [], 2],
    ["a whole re-read refused after both repos read", [{ r0: node, r1: node }, { r0: node, r1: { ...node, issues: more } }, down()], [], 2],
  ];
  for (const [name, responses, want, refreshes] of cases) {
    conditions.clearCondition("repo-unreadable", "*", quiet);
    await work.flushObservers();
    const got = [];
    work.addObserver({ onEvent: async (e) => { if (e.kind === "condition" && e.subject === "*") got.push(e.active); } });
    let clock = Date.parse("2026-10-02T12:00:00Z");
    const s = new GitHubState();
    const runAsync = async (args) => {
      const next = responses.shift();
      if (next instanceof Error) throw next;
      assert.ok(next, `${name}: unexpected query ${args.join(" ")}`);
      return JSON.stringify({ data: next, errors: Object.keys(next).filter((k) => next[k] === null).map((k) => ({ type: "NOT_FOUND", message: "no", path: [k] })) });
    };
    s.configure({ repos: ["a/x", "a/y"], refreshMs: 30_000, runAsync, logger: quiet, now: () => clock });
    for (let i = 0; i < refreshes; i++) {
      await s.warm().catch(() => {});
      clock += 120_000;
    }
    await work.flushObservers();
    assert.deepEqual(got, want, name);
    assert.equal(responses.length, 0, `${name}: every scripted query was sent`);
  }
});
