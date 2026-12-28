#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
upstream="${BUN_UPSTREAM:-/tmp/bun-upstream}"
upstream_ref="${BUN_UPSTREAM_REF:-086e1593d2c1cc6bea017bb3a8760fe3983dbea3}"
app="$repo_root/experiments/bun-compile/dist/express-app"

if [[ ! -d "$upstream/.git" ]]; then
  if [[ -e "$upstream" ]]; then
    echo "$upstream exists but is not a git checkout; set BUN_UPSTREAM to another path" >&2
    exit 1
  fi
  git init -q "$upstream"
  git -C "$upstream" remote add origin https://github.com/oven-sh/bun.git
fi
git -C "$upstream" fetch --depth 1 origin "$upstream_ref"
git -C "$upstream" checkout -q --detach FETCH_HEAD
git -C "$upstream" sparse-checkout set test/aot/servers/app

rm -rf "$app"
mkdir -p "$app"
cp -a "$upstream/test/aot/servers/app/." "$app/"
rm -rf "$app/node_modules" "$app/express-aot" \
  "$app/express-jit.js" "$app/express-node.js"

docker run --rm -v "$app:/app" -w /app oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 \
  bun install --frozen-lockfile

docker run --rm -v "$app:/app" -w /app oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 sh -c '
  set -e
  bun build --target=bun --minify --outfile express-jit.js express.ts
  bun build --target=node --minify --outfile express-node.js express.ts
  bun compile --outfile express-aot express.ts
'

echo "Express AOT fixture written to $app"