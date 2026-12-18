#!/usr/bin/env node
// Acceptance (read-only, post-deploy): a person-built `approved-for-human` issue whose closing PR merged
// to develop enters normal dev verification and unblocks its release (#519).
//   node scripts/acceptance/human-merged-verify.mjs --repo <owner/repo> --issue <N> --release-pr <N> [--base develop]
// 1. the repo's verify stage is live: some issue there sits past dev verification (`pr approved` or `release pending`).
// 2. the issue's closing PR is merged to the base and inside the 30-PR window findIssuesMergedToBase reads.
// 3. the Foreman moved the issue past `pr merged` (it carries pr merged, pr approved or ready for prod release).
// 4. dev verification passed: the issue carries `pr approved` or `ready for prod release`.
// 5. after EM sign-off, the release PR's `foreman/em-sign-off` check is success.
// Checks 3-5 are post-deploy; before the Foreman change deploys they FAIL by design.
import { execFileSync } from 'node:child_process';
const argv = process.argv.slice(2);
const opt = (k, d) => (argv.includes(k) ? argv[argv.indexOf(k) + 1] : d);
const REPO = opt('--repo'), ISSUE = Number(opt('--issue')), REL = Number(opt('--release-pr')), BASE = opt('--base', 'develop');
if (!REPO || !ISSUE || !REL) { console.log('usage: --repo <owner/repo> --issue <N> --release-pr <N> [--base develop]'); process.exit(2); }
const gh = (...a) => JSON.parse(execFileSync('gh', a, { encoding: 'utf8', maxBuffer: 1 << 26 }));
let failed = 0, n = 0;
const check = (name, ok, detail = '') => { n++; console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` (${detail})` : ''}`); if (!ok) failed++; };
let issue, verified, merged, checks;
try {
  issue = gh('issue', 'view', String(ISSUE), '-R', REPO, '--json', 'labels,state');
  verified = ['pr approved', 'release pending'].flatMap((l) => gh('issue', 'list', '-R', REPO, '--state', 'all', '--label', l, '-L', '1', '--json', 'number,labels'));
  merged = gh('pr', 'list', '-R', REPO, '--state', 'merged', '--base', BASE, '-L', '30', '--json', 'number,title,body,commits');
  checks = gh('pr', 'view', String(REL), '-R', REPO, '--json', 'statusCheckRollup').statusCheckRollup ?? [];
} catch (e) { console.log(`HARNESS BROKEN: GitHub read failed (${e.message})`); process.exit(2); }
const labels = issue.labels.map((l) => l.name);
// Same forms the Foreman's extractImplementedIssues accepts: optional colon, in the title, body or a commit message.
const closes = new RegExp(`\\b(close[sd]?|fix(e[sd])?|resolve[sd]?):?\\s+#${ISSUE}\\b`, 'i');
const text = (p) => [p.title, p.body, ...(p.commits ?? []).flatMap((c) => [c.messageHeadline, c.messageBody])].filter(Boolean).join('\n');
const idx = merged.findIndex((p) => closes.test(text(p)));
check('1 verify stage is live on the repo', verified.length > 0, verified.length ? `#${verified[0].number} is past dev verification` : 'no issue is past dev verification');
check(`2 closing PR merged to ${BASE} and inside the 30-PR window`, idx >= 0, idx >= 0 ? `PR #${merged[idx].number} at position ${idx + 1} of ${merged.length}` : 'not found');
check('3 issue moved past pr merged', labels.some((l) => ['pr merged', 'pr approved', 'ready for prod release', 'release pending'].includes(l)), labels.join(', '));
check('4 dev verification passed', labels.some((l) => ['pr approved', 'ready for prod release', 'release pending'].includes(l)), labels.join(', '));
const signoff = checks.find((c) => (c.context ?? c.name) === 'foreman/em-sign-off');
const state = signoff ? (signoff.state ?? signoff.conclusion ?? '').toLowerCase() : 'missing';
check(`5 release PR #${REL} foreman/em-sign-off is success`, state === 'success', state);
console.log(`${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
