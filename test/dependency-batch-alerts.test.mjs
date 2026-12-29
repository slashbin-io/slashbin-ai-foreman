// Alert-driven batches: every open critical/high alert with a published fix is listed, beside any Dependabot PR
// (2026-12-14: two repos with 113 and 24 alerts, none filed).
import test from "node:test";
import assert from "node:assert/strict";
import { DependencyBatchSweep } from "../dist/dependency-batch/sweep.js";
import { DependencyBatchFilingPolicy } from "../dist/dependency-batch/policy.js";
import {
  DependencyDiscovery, SecuritySelection, AlertSelection, BatchIssueComposer, BatchIssueFiler, OpenBatchIssueProbe,
} from "../dist/dependency-batch/collaborators.js";
import { DependencyBatchLanding } from "../dist/dependency-batch/landing.js";
import { DependencyBatch } from "../dist/dependency-batch/batch.js";
import { groupSecurityAlerts, alertRef } from "../dist/dependency-batch/alerts.js";
import { FakeHost, FakeLedger, repoConfig, quiet, logs } from "./dependency-batch-fixtures.mjs";

const sec = (over = {}) => repoConfig({ dependabot: { securityOnly: true }, ...over });
const row = (pkg, manifest, patched, severity = "high") => ({ package: pkg, manifest, patched, severity });
function build(host, ledger) {
  const sweep = new DependencyBatchSweep({
    discovery: new DependencyDiscovery(host), security: new SecuritySelection(host), alerts: new AlertSelection(host),
    openIssue: new OpenBatchIssueProbe(host), ledger, policy: new DependencyBatchFilingPolicy(), composer: new BatchIssueComposer(host),
    filer: new BatchIssueFiler(host), notifier: { async batchLooping() { return true; } },
  });
  return { sweep, landing: new DependencyBatchLanding(ledger, new DependencyDiscovery(host), host) };
}

test("groupSecurityAlerts: one group per manifest and package, highest patched version last, critical wins", () => {
  const g = groupSecurityAlerts([
    row("tar", "desktop/package-lock.json", "8.0.0"), row("tar", "desktop/package-lock.json", "7.5.24", "critical"),
    row("tar", "desktop/package-lock.json", "8.0.2"), row("tar", "desktop/package-lock.json", "8.0.0"),
    row("ws", "a/package-lock.json", "8.9.0"), row("ws", "b/package-lock.json", "8.9.0"),
  ]);
  assert.equal(g.length, 3);
  const tar = g.find((x) => x.package === "tar");
  assert.deepEqual(tar.patched, ["7.5.24", "8.0.0", "8.0.2"]);
  assert.equal(tar.severity, "critical");
  assert.equal(alertRef(tar), "desktop/package-lock.json:tar>=8.0.2");
});

test("alerts with no Dependabot PR at all file one approved batch (PRs on main only, none discovered)", async () => {
  const host = new FakeHost(), ledger = new FakeLedger();
  host.addPr(153, "s153", "chore(deps): bump hono from 4.12.14 to 4.13.7 in /app-a", "main");
  host.alertRows = [row("hono", "app-a/package-lock.json", "4.13.7"), row("undici", "app-b/package-lock.json", "6.29.1", "critical")];
  const { sweep } = build(host, ledger);
  const n = await sweep.run(sec(), quiet);
  assert.equal(n, 100);
  const f = host.filed[0];
  assert.match(f.title, /^chore\(deps\): validate and land 2 dependency updates/);
  assert.deepEqual(f.labels, ["approved", "ship to prod"]);
  assert.match(f.body, /\| `app-b\/package-lock\.json` \| undici \| critical \| `6\.29\.1` \|/);
  assert.match(f.body, /No open Dependabot security pull request targets a working branch for the 2 critical/);
  assert.doesNotMatch(f.body, /Merge the Dependabot branches/);
  assert.match(f.body, /1\. Install from the lockfile/);
});

// The sweep never guesses which alerts a PR fixes (Tech Lead review of #542: a PR for /app-a hid the same package's alert
// in app-b). Whatever the PR says about folder, package or version, every alert row reaches the filed issue.
const REQ = "| [ws](https://github.com/websockets/ws) | `8.20.0` | `8.21.0` |";
const PR_SHAPES = [
  ["root, no folder named", "chore(deps): bump ws from 8.20.0 to 8.21.0", ""],
  ["one folder, the other lockfile", "chore(deps): bump ws from 8.20.0 to 8.21.0 in /app-a", ""],
  ["the alert's own folder", "chore(deps): bump ws from 8.20.0 to 8.21.0 in /app-b", ""],
  ["target below the fix", "chore(deps): bump ws from 8.19.0 to 8.20.0 in /app-b", ""],
  ["target above the fix", "chore(deps): bump ws from 8.20.0 to 9.0.0 in /app-b", ""],
  ["target not a version", "chore(deps): bump ws from 8.20.0 to next in /app-b", ""],
  ["no target", "chore(deps): bump ws in /app-b", "Bumps ws."],
  ["grouped, Updates lines", "chore(deps): bump the npm group across 2 directories with 1 update", "Updates `ws` from 8.20.0 to 8.21.0"],
  ["Bumps link line", "chore(deps): bump the npm group in /app-a", "Bumps [ws](https://github.com/websockets/ws) from 8.20.0 to 8.21.0."],
  ["linked requirements summary", "chore(deps): update ws requirement in /app-a", "Updates the requirements on [ws](https://github.com/websockets/ws) to permit the latest version."],
  ["version table", "chore(deps): bump the npm group with 1 update", `| Package | From | To |\n| --- | --- | --- |\n${REQ}`],
];
for (const [name, title, body] of PR_SHAPES) {
  test(`every alert row is filed beside a PR for the same package: ${name}`, async () => {
    const host = new FakeHost(), ledger = new FakeLedger();
    host.addPr(7, "s7", title, "develop");
    host.prs[0].body = body;
    host.selectSecurityPRs = (prs) => [...prs]; // the PR is in the batch, whatever its text parses to
    host.alertRows = [
      row("ws", "package-lock.json", "8.21.0"), row("ws", "app-a/package-lock.json", "8.21.0", "critical"),
      row("ws", "app-b/package-lock.json", "7.5.11"), row("ws", "app-b/package-lock.json", "8.21.0"),
    ];
    assert.equal(await build(host, ledger).sweep.run(sec(), quiet), 100);
    const f = host.filed[0];
    assert.match(f.title, /validate and land 1 dependency update and 3 security alerts on/);
    assert.match(f.body, /\| #7 \|/);
    assert.match(f.body, /\| `package-lock\.json` \| ws \| high \| `8\.21\.0` \|/);
    assert.match(f.body, /\| `app-a\/package-lock\.json` \| ws \| critical \| `8\.21\.0` \|/);
    assert.match(f.body, /\| `app-b\/package-lock\.json` \| ws \| high \| `7\.5\.11`, `8\.21\.0` \|/);
    assert.match(f.body, /check each row, never assume it/);
    assert.match(f.body, /Merge the Dependabot branches/);
  });
}

test("only non-security PRs open, alerts name other packages -> files the alert batch", async () => {
  const host = new FakeHost(), ledger = new FakeLedger();
  host.addPr(824, "s824", "chore(deps): bump lucide-react from 0.453.0 to 1.68.0", "develop");
  host.alerts = new Set(["tar"]);
  host.alertRows = [row("tar", "desktop/package-lock.json", "8.0.2")];
  const { sweep } = build(host, ledger);
  assert.equal(await sweep.run(sec(), quiet), 100);
  assert.doesNotMatch(host.filed[0].body, /lucide/);
});

test("no alerts and no PRs files nothing; same alert set is not filed while its issue is open; new advisory is a new batch", async () => {
  const host = new FakeHost(), ledger = new FakeLedger();
  const { sweep } = build(host, ledger);
  assert.equal(await sweep.run(sec(), quiet), null);
  host.alertRows = [row("tar", "d/package-lock.json", "8.0.2")];
  assert.equal(await sweep.run(sec(), quiet), 100);
  assert.equal(await sweep.run(sec(), quiet), null); // issue open
  host.closeIssue(100);
  host.alertRows = [row("tar", "d/package-lock.json", "8.0.3")];
  assert.equal(await sweep.run(sec(), quiet), 101); // floor moved: new key
});

test("a landed alert batch is terminal: the same alerts are not re-filed", async () => {
  const host = new FakeHost(), ledger = new FakeLedger();
  host.alertRows = [row("tar", "d/package-lock.json", "8.0.2")];
  const { sweep, landing } = build(host, ledger);
  const n = await sweep.run(sec(), quiet);
  const r = await landing.resolve(sec(), n, "already on develop", quiet);
  assert.equal(r.kind, "landed");
  host.closeIssue(n);
  assert.equal(await sweep.run(sec(), quiet), null);
});

test("an unreadable alert list files no alert batch, and securityOnly off disables the alert path", async () => {
  const host = new FakeHost(), ledger = new FakeLedger();
  host.alertRows = [row("tar", "d/package-lock.json", "8.0.2")];
  host.alertRowsFail = true;
  const l = logs();
  const { sweep } = build(host, ledger);
  assert.equal(await sweep.run(sec(), l), null);
  assert.ok(l.lines.some(([lv, m]) => lv === "warn" && /could not read open security alerts/.test(m)));
  host.alertRowsFail = false;
  assert.equal(await sweep.run(repoConfig(), quiet), null);
});

test("a PR-only batch keeps its old key; an alert batch round-trips through the ledger refs", () => {
  assert.equal(DependencyBatch.of([{ number: 5, headSha: "a" }]).key, "5@a");
  const b = DependencyBatch.of([{ number: 5, headSha: "a" }], ["m:p>=1"]);
  assert.equal(b.key, "5@a;alerts=m:p>=1");
  assert.equal(DependencyBatch.fromRefs(b.prs, b.alerts).key, b.key);
});

test("alerts that landed beside a PR are not filed again once the PR is retired (the key changes, the alerts do not)", async () => {
  const host = new FakeHost(), ledger = new FakeLedger();
  host.addPr(7, "s7", "chore(deps): bump ws from 8.20.0 to 8.21.0", "develop");
  host.alerts = new Set(["ws"]);
  host.alertRows = [row("tar", "d/package-lock.json", "8.0.2")];
  const { sweep, landing } = build(host, ledger);
  const n = await sweep.run(sec(), quiet);
  assert.equal((await landing.resolve(sec(), n, "already on develop", quiet)).kind, "landed");
  host.closeIssue(n);
  assert.equal(host.prs.length, 0);
  assert.equal(await sweep.run(sec(), quiet), null); // the alert stays open until the default branch has the fix
});

test("a new alert is filed alone, not with the ones already settled", async () => {
  const host = new FakeHost(), ledger = new FakeLedger();
  host.alertRows = [row("tar", "d/package-lock.json", "8.0.2")];
  const { sweep, landing } = build(host, ledger);
  const n = await sweep.run(sec(), quiet);
  await landing.resolve(sec(), n, "already on develop", quiet);
  host.closeIssue(n);
  host.alertRows.push(row("ws", "d/package-lock.json", "8.21.0"));
  assert.equal(await sweep.run(sec(), quiet), 101);
  assert.match(host.filed[1].body, /\| ws \|/);
  assert.doesNotMatch(host.filed[1].body, /\| tar \|/);
});

test("an alert whose issue closed with no outcome waits 7 days, then is filed again", async () => {
  const host = new FakeHost(), ledger = new FakeLedger();
  host.alertRows = [row("tar", "d/package-lock.json", "8.0.2")];
  const { sweep } = build(host, ledger);
  const t0 = new Date("2026-12-01T00:00:00Z"), day = 24 * 60 * 60_000;
  const n = await sweep.run(sec(), quiet, t0);
  host.closeIssue(n);
  assert.equal(await sweep.run(sec(), quiet, new Date(t0.getTime() + 6 * day)), null);
  assert.equal(await sweep.run(sec(), quiet, new Date(t0.getTime() + 8 * day)), 101);
});

test("a filing that created no issue does not hold the alert back; an unreadable ledger files nothing", async () => {
  const host = new FakeHost(), ledger = new FakeLedger();
  host.alertRows = [row("tar", "d/package-lock.json", "8.0.2")];
  const { sweep } = build(host, ledger);
  host.ghFails = true;
  assert.equal(await sweep.run(sec(), quiet), null);
  host.ghFails = false;
  ledger.broken = true;
  assert.equal(await sweep.run(sec(), quiet), null);
  ledger.broken = false;
  assert.equal(await sweep.run(sec(), quiet), 100);
});
