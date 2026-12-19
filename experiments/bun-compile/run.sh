#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo_root"

if [[ -n "${BUN_BACKEND:-}" ]]; then
  binary="$BUN_BACKEND"
elif [[ "${BUN_COMPILE_TRIM:-0}" == "1" && -x "$repo_root/experiments/bun-compile/dist/rhdh-backend-trim" ]]; then
  binary="$repo_root/experiments/bun-compile/dist/rhdh-backend-trim"
else
  binary="$repo_root/experiments/bun-compile/dist/rhdh-backend"
fi
if [[ ! -x "$binary" ]]; then
  echo "Missing executable $binary. Run 'bash experiments/bun-compile/compile.sh' first." >&2
  exit 1
fi

# RHDH's dynamic-plugin loader and package-path resolution expect the
# production dependency tree to remain available on disk.
export NODE_PATH="${NODE_PATH:-$repo_root/node_modules}"
export NODE_ENV="${NODE_ENV:-production}"

if [[ $# -eq 0 ]]; then
  set -- \
    --config app-config.yaml \
    --config app-config.example.yaml \
    --config app-config.example.production.yaml
fi

exec "$binary" "$@"
