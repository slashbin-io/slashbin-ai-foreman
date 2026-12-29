#!/usr/bin/env bash
# Pinned gitleaks install with SHA256 verification. Any failure exits non-zero.
set -euo pipefail
V=8.30.1
SHA=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb
f="$(mktemp -d)/gl.tgz"
curl -fsSL -o "$f" "https://github.com/gitleaks/gitleaks/releases/download/v${V}/gitleaks_${V}_linux_x64.tar.gz"
echo "${SHA}  ${f}" | sha256sum -c -
d="${RUNNER_TEMP:-/tmp}/gitleaks-bin"; mkdir -p "$d"
tar -xzf "$f" -C "$d" gitleaks
echo "$d" >> "${GITHUB_PATH:-/dev/null}"
export PATH="$d:$PATH"
gitleaks version
