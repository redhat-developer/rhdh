#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
out="$repo_root/experiments/bun-compile/dist/security"
mkdir -p "$out"
rm -f "$out"/trivy-*.json "$out"/*.tar

trivy=(docker run --rm
  -v "$out:/out"
  -v "$repo_root:/src:ro"
  -v trivy-cache:/root/.cache/
  aquasec/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36)

scan_image() {
  local image="$1" name="$2"
  docker save "$image" -o "$out/$name.tar"
  "${trivy[@]}" image --scanners vuln --format json \
    --output "/out/trivy-$name.json" --input "/out/$name.tar"
}

scan_image rhdh-bun:secure secure
scan_image rhdh-bun:optimized optimized
scan_image rhdh-node:optimized node

"${trivy[@]}" fs --scanners vuln --format json \
  --output /out/trivy-yarn.json /src/yarn.lock

python3 - "$out" <<'PY'
import collections
import json
from pathlib import Path
import sys

out = Path(sys.argv[1])
for path in sorted(out.glob("trivy-*.json")):
    data = json.loads(path.read_text())
    counts = collections.Counter()
    for result in data.get("Results", []):
        for vuln in result.get("Vulnerabilities") or []:
            counts[vuln.get("Severity", "UNKNOWN")] += 1
    print(f"{path.stem}: {sum(counts.values())} {dict(counts)}")
PY