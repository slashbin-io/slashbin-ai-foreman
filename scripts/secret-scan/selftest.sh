#!/usr/bin/env bash
# Planted synthetic secret must fail; clean tree must pass; bad path must fail. Nothing is committed.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
mk() { git -C "$1" init -q && git -C "$1" config user.email t@example.invalid && git -C "$1" config user.name t; }
mkdir "$t/leak" "$t/clean"; mk "$t/leak"; mk "$t/clean"
# generated at run time, inert (not a real key), never written to the repo under test
a="AK"; b="IA"; c="QYLPMN5H"; d="HHFPZAM3"   # assembled here so no key-shaped string sits in source
key="$a$b$c$d"
printf 'aws_access_key_id = %s\n' "$key" > "$t/leak/c.env"
git -C "$t/leak" add . && git -C "$t/leak" commit -qm leak
echo ok > "$t/clean/a.txt"; git -C "$t/clean" add . && git -C "$t/clean" commit -qm clean
if "$here/run.sh" "$t/leak" >"$t/leak.log" 2>&1; then echo "FAIL: planted secret passed"; exit 1; fi
grep -q "REDACTED" "$t/leak.log" || { echo "FAIL: no redaction marker in leak log"; exit 1; }
if grep -q "$key" "$t/leak.log"; then echo "FAIL: key value printed"; exit 1; fi
"$here/run.sh" "$t/clean" >/dev/null 2>&1 || { echo "FAIL: clean tree failed"; exit 1; }
if "$here/run.sh" "$t/nope" >/dev/null 2>&1; then echo "FAIL: bad path passed"; exit 1; fi
# A leak committed on a branch stays red after a deletion-only follow-up; rewriting it out turns it green (EM#5317).
mkdir "$t/pr"; mk "$t/pr"
git -C "$t/pr" commit -q --allow-empty -m base
base="$(git -C "$t/pr" rev-parse HEAD)"
scan() { "$here/run.sh" "$t/pr" "$base..HEAD" >"$t/pr.log" 2>&1; }
red() { if scan; then echo "FAIL: $1 passed"; exit 1; fi; grep -q "LEAK FOUND" "$t/pr.log" || { echo "FAIL: $1 was red for another reason"; exit 1; }; }
printf 'aws_access_key_id = %s\n' "$key" > "$t/pr/planted.txt"; git -C "$t/pr" add . && git -C "$t/pr" commit -qm leak
red "leak on the branch"
git -C "$t/pr" rm -q planted.txt && git -C "$t/pr" commit -qm delete
red "deletion-only follow-up"
git -C "$t/pr" reset -q --hard "$base"
echo ok > "$t/pr/a.txt"; git -C "$t/pr" add . && git -C "$t/pr" commit -qm rewritten
scan || { echo "FAIL: rewritten history failed"; exit 1; }
echo "selftest ok"
