#!/usr/bin/env bash
set -euo pipefail

cd /app

args=(
  compile experiments/bun-compile/embedded-entry.ts
  --production
  --aot-allow-code-from-disk
  --sourcemap=external
  --outfile /out/rhdh-backend-embedded
)

if [[ "${BUN_COMPILE_TRIM:-0}" == "1" ]]; then
  args+=(--trim)
fi
if [[ "${BUN_AOT_RECORD_ORDER:-0}" == "1" ]]; then
  args+=(--aot-record-order)
fi
if [[ -n "${BUN_AOT_ORDER_FILE:-}" ]]; then
  args+=(--aot-order "$BUN_AOT_ORDER_FILE")
fi

# The runtime-assets stage packs the allowlisted files, minus frontend source
# maps, into one gzip-compressed archive. embedded-entry.ts extracts it before
# starting the backend.
args+=(--asset runtime-assets.tar.gz)

exec bun "${args[@]}"
