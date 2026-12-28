#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo_root"

bun_bin="${BUN:-bun}"
bun_version="$($bun_bin --version)"
if [[ "$bun_version" != 1.5.* ]]; then
  echo "Bun 1.5.x is required (found $bun_version). Set BUN=/path/to/bun." >&2
  exit 1
fi

entrypoint="packages/backend/dist/index.cjs.js"
if [[ ! -f "$entrypoint" ]]; then
  echo "Missing $entrypoint. Run 'yarn build' first." >&2
  exit 1
fi

trim="${BUN_COMPILE_TRIM:-0}"
default_outfile="$repo_root/experiments/bun-compile/dist/rhdh-backend"
if [[ "$trim" == "1" ]]; then
  default_outfile="$repo_root/experiments/bun-compile/dist/rhdh-backend-trim"
fi
outfile="${1:-$default_outfile}"
mkdir -p "$(dirname "$outfile")"

args=(
  compile "$entrypoint"
  --production
  --aot-allow-code-from-disk
  --outfile "$outfile"
)
if [[ "$trim" == "1" ]]; then
  args+=(--trim)
fi
if [[ "${BUN_COMPILE_SOURCEMAP:-1}" == "1" ]]; then
  args+=(--sourcemap=external)
fi

exec "$bun_bin" "${args[@]}"
