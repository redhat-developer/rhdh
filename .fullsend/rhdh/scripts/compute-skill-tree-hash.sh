#!/usr/bin/env bash
# Compute a Fullsend-compatible #sha256= tree hash for a GitHub skill directory URL.
#
# Fullsend hashes files fetched via git sparse checkout at the pinned ref. Paths
# are relative to the skill directory (SKILL.md, scripts/...). Do not use git
# archive, tar, or an unpushed local working tree.
#
# Usage:
#   .fullsend/rhdh/scripts/compute-skill-tree-hash.sh \
#     'https://github.com/kim-tsao/rhdh-security-skills/tree/<commit>/skills/cve/plugins-package-impact'
#
#   .fullsend/rhdh/scripts/compute-skill-tree-hash.sh --pin <url>
#   .fullsend/rhdh/scripts/compute-skill-tree-hash.sh --verify-harness

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../../.." && pwd)"

OWNER=""
REPO=""
REF=""
PATH_IN_REPO=""
CLONE_URL=""

usage() {
  cat <<'EOF'
Usage:
  compute-skill-tree-hash.sh [--pin] <github-tree-url>
  compute-skill-tree-hash.sh --verify-harness

Examples:
  compute-skill-tree-hash.sh \
    'https://github.com/kim-tsao/rhdh-security-skills/tree/abc123/skills/cve/plugins-package-impact'

  compute-skill-tree-hash.sh --pin \
    'https://github.com/kim-tsao/rhdh-security-skills/tree/abc123/skills/cve/plugins-package-impact'
EOF
}

parse_github_tree_url() {
  local url="$1"
  url="${url%%#*}"

  if [[ "$url" =~ ^https://github.com/([^/]+)/([^/]+)/tree/([^/]+)/(.+)$ ]]; then
    OWNER="${BASH_REMATCH[1]}"
    REPO="${BASH_REMATCH[2]}"
    REF="${BASH_REMATCH[3]}"
    PATH_IN_REPO="${BASH_REMATCH[4]}"
    CLONE_URL="https://github.com/${OWNER}/${REPO}.git"
    return 0
  fi

  echo "Expected: https://github.com/<owner>/<repo>/tree/<ref>/<path>" >&2
  return 1
}

compute_tree_hash() {
  local root="$1"
  python3 - "$root" <<'PY'
import hashlib
import os
import sys

root = sys.argv[1]

def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()

files = {}
for dirpath, _, filenames in os.walk(root):
    for name in filenames:
        full = os.path.join(dirpath, name)
        rel = os.path.relpath(full, root).replace("\\", "/")
        with open(full, "rb") as fh:
            files[rel] = fh.read()

entries = sorted(f"{path}:{sha256(content)}" for path, content in files.items())
print(sha256(("\n".join(entries) + "\n").encode()))
PY
}

fetch_tree_at_ref() {
  local tmp walk_root
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' RETURN

  local -a auth_args=()
  if [[ -n "${GH_TOKEN:-${GITHUB_TOKEN:-}}" ]]; then
    auth_args=( -c "http.extraHeader=Authorization: Bearer ${GH_TOKEN:-$GITHUB_TOKEN}" )
  fi

  git -C "$tmp" init -q
  git -C "$tmp" remote add origin "$CLONE_URL"
  git -C "$tmp" sparse-checkout init --cone
  git -C "$tmp" sparse-checkout set "$PATH_IN_REPO"

  if [[ ${#auth_args[@]} -gt 0 ]]; then
    git "${auth_args[@]}" -C "$tmp" fetch --depth 1 --filter=blob:none origin "$REF"
  else
    git -C "$tmp" fetch --depth 1 --filter=blob:none origin "$REF"
  fi
  if [[ $? -ne 0 ]]; then
    echo "git fetch failed for ${CLONE_URL} ref ${REF}" >&2
    return 1
  fi
  if [[ ${#auth_args[@]} -gt 0 ]]; then
    git "${auth_args[@]}" -C "$tmp" checkout -q FETCH_HEAD
  else
    git -C "$tmp" checkout -q FETCH_HEAD
  fi

  walk_root="$tmp/$PATH_IN_REPO"
  if [[ ! -d "$walk_root" ]]; then
    echo "Path not found at ref ${REF}: ${PATH_IN_REPO}" >&2
    return 1
  fi

  compute_tree_hash "$walk_root"
}

verify_harness_pins() {
  local harness_dir="${REPO_ROOT}/.fullsend/rhdh/harness"
  local failed=0
  local file line full url declared expected

  for file in "$harness_dir"/*.yaml; do
    while IFS= read -r line; do
      [[ "$line" =~ https://github.com/[^/]+/[^/]+/tree/ ]] || continue
      [[ "$line" =~ (https://github.com/[^[:space:]\"]+) ]] || continue

      full="${BASH_REMATCH[1]}"
      url="${full%%#*}"

      if [[ "$full" =~ \#sha256=([0-9a-f]{64}) ]]; then
        declared="${BASH_REMATCH[1]}"
      else
        declared=""
      fi

      parse_github_tree_url "$url"
      if ! expected="$(fetch_tree_at_ref)"; then
        echo "FAIL $(basename "$file"): could not fetch ${url}" >&2
        failed=1
        continue
      fi

      if [[ "$declared" != "$expected" ]]; then
        echo "FAIL $(basename "$file"): expected ${expected}, got ${declared:-<missing>}" >&2
        echo "     ${full}" >&2
        failed=1
      else
        echo "OK   $(basename "$file"): ${declared}"
      fi
    done < <(grep 'https://github.com/.*/tree/' "$file" || true)
  done

  return "$failed"
}

PIN=0
case "${1:-}" in
  --verify-harness)
    verify_harness_pins
    exit $?
    ;;
  --pin)
    PIN=1
    shift
    ;;
  -h | --help)
    usage
    exit 0
    ;;
esac

if [[ $# -ne 1 ]]; then
  usage
  exit 1
fi

URL="${1%%#*}"
parse_github_tree_url "$URL"
HASH="$(fetch_tree_at_ref)"

if [[ "$PIN" -eq 1 ]]; then
  echo "${URL}#sha256=${HASH}"
else
  echo "$HASH"
fi
