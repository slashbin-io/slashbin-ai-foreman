#!/usr/bin/env bash
# Fail-closed gitleaks wrapper. Exit 0 only when gitleaks exits 0.
# usage: run.sh <repo-dir> [<log-opts>]   (log-opts e.g. "origin/main..HEAD"; empty = full history)
set -u
dir="${1:-}"; range="${2:-}"
[ -d "$dir" ] || { echo "scanner error, not a clean result: path '$dir' is not a directory"; exit 1; }
args=(git --redact --verbose --exit-code 2 --no-banner)
[ -n "$range" ] && args+=(--log-opts="$range")
gitleaks "${args[@]}" "$dir"
rc=$?
case $rc in
  0) echo "secret-scan: clean"; exit 0 ;;
  2) echo "secret-scan: LEAK FOUND (rule, file and line above; value redacted)"; exit 1 ;;
  *) echo "scanner error, not a clean result (exit $rc)"; exit 1 ;;
esac
