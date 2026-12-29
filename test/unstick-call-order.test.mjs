// The unstick plan's call order (EM#4078): retries least recently asked first, ties in candidate order, in linear time.
import test from "node:test";
import assert from "node:assert/strict";
import { stableByTime } from "../dist/phases/unstick.js";

const ms = (it) => Date.parse(it.at);
const ids = (xs) => xs.map((x) => x.id).join("");
const t = (h) => `2026-12-05T0${h}:00:00Z`;

test("distinct retry times go oldest first (R1, R3, R7, R8)", () => {
  assert.equal(ids(stableByTime([{ id: "A", at: t(3) }, { id: "B", at: t(2) }, { id: "C", at: t(1) }], ms)), "CBA");
});

test("equal times keep candidate order (R2, R4)", () => {
  assert.equal(ids(stableByTime([{ id: "A", at: t(1) }, { id: "B", at: t(1) }, { id: "C", at: t(1) }], ms)), "ABC");
});

test("tied oldest, intermediate and newest groups each keep candidate order", () => {
  const xs = [["A", 3], ["B", 1], ["C", 2], ["D", 1], ["E", 3], ["F", 2]].map(([id, h]) => ({ id, at: t(h) }));
  assert.equal(ids(stableByTime(xs, ms)), "BDCFAE");
});

test("keys differing only above the low 16 or 32 bits sort right", () => {
  const xs = [{ id: "A", k: 2 ** 40 + 5 }, { id: "B", k: 2 ** 20 }, { id: "C", k: 70_000 }, { id: "D", k: 5 }];
  assert.equal(ids(stableByTime(xs, (x) => x.k)), "DCBA");
});

test("an unparseable time sorts first", () => {
  assert.equal(ids(stableByTime([{ id: "A", at: t(1) }, { id: "B", at: "nope" }], ms)), "BA");
});

test("shuffled plans of 150 to 1200 match a stable comparison sort, with key reads linear (R5, R6)", () => {
  let seed = 7;
  const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
  for (const n of [150, 300, 600, 1200]) {
    const xs = Array.from({ length: n }, (_, i) => ({ id: i, k: Date.parse("2026-12-01T00:00:00Z") + Math.floor(rand() * n / 4) * 60_000 }));
    let reads = 0;
    const got = stableByTime(xs, (x) => { reads++; return x.k; });
    const want = xs.map((x, i) => [x, i]).sort((a, b) => a[0].k - b[0].k || a[1] - b[1]).map(([x]) => x);
    assert.deepEqual(got.map((x) => x.id), want.map((x) => x.id), `n=${n}`);
    assert.equal(reads, n, `n=${n}: one key read per item`);
  }
});
