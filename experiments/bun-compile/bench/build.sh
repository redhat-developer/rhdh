#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
out="$repo_root/experiments/bun-compile/dist/bench"
mkdir -p "$out"

# The benchmark mounts this directory at /bench in a digest-pinned BusyBox
# container, so no custom loader image is needed.

docker run --rm \
  -v "$repo_root/experiments/bun-compile/bench:/src:ro" \
  -v "$out:/out" \
  gcc:14@sha256:ae5dd864170e7b0829922d8f25a9bf69443d304ef2b86aef6f86b858a4899779 sh -c '
    set -e
    gcc -O2 -static -pthread -o /out/load /src/load.c
    gcc -O2 -static -o /out/launch /src/launch.c
    strip /out/load /out/launch
  '

echo "Benchmark tools written to $out"