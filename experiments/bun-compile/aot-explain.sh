#!/usr/bin/env bash
# Reproduce Bun's AOT slow-path report for the entrypoint RHDH ships.
#
# Usage:
#   aot-explain.sh           # text report for packages/backend/dist/index.cjs.js
#   aot-explain.sh --ts      # text report for the TypeScript source entrypoint
#   aot-explain.sh --json    # complete JSONL report for the shipped entrypoint
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo_root"
out="$repo_root/experiments/bun-compile/dist"
mkdir -p "$out"

entrypoint="packages/backend/dist/index.cjs.js"
label="cjs"
mode="text"
for arg in "$@"; do
  case "$arg" in
    --ts)
      entrypoint="packages/backend/src/index.ts"
      label="ts"
      ;;
    --json)
      mode="json"
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

if [[ ! -f "$entrypoint" ]]; then
  echo "Missing $entrypoint. Run 'yarn build' first." >&2
  exit 1
fi

bun_image='oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8'
run_bun() {
  if [[ -n "${BUN:-}" ]]; then
    "$BUN" "$@"
  else
    docker run --rm -v "$repo_root:/app" -w /app "$bun_image" "$@"
  fi
}

if [[ "$mode" == "json" ]]; then
  raw="$out/aot-explain-$label.raw.jsonl"
  json="$out/aot-explain-$label.jsonl"
  run_bun check --aot --explain=json "$entrypoint" \
    >"$raw" 2>"$out/aot-explain-$label.stderr"
  grep '^{' "$raw" >"$json"
  echo "Wrote $json (JSON objects) and $raw (compiler warnings)"
  wc -l "$json"
else
  report="$out/aot-explain-$label.txt"
  run_bun check --aot --explain "$entrypoint" >"$report" 2>&1
  echo "Wrote $report"
  grep -a 'full speed\|warnings:' "$report" | tail -5 || true
fi
