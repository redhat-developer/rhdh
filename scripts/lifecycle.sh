#!/usr/bin/env bash
#
# RHDH support windows from the Red Hat Product Life Cycles API, the data behind
# https://access.redhat.com/support/policy/updates/developerhub. Only phase dates
# are read, never phase names or the lagging "type" field.
#
# Requires: jq
#
# Source it for the lifecycle:: functions, or run it:
#   scripts/lifecycle.sh active-branches      # release-1.10 release-2.1 main
#   scripts/lifecycle.sh previous-y-stream 2.1 # 1.10
#   scripts/lifecycle.sh is-eol 1.9            # exit 0 when EOL
#
# LIFECYCLE_API_URL and LIFECYCLE_TODAY (YYYY-MM-DD) override the endpoint and
# the date. Dependencies: curl, jq, git (active-branches only).

LIFECYCLE_API_URL="${LIFECYCLE_API_URL:-https://access.redhat.com/product-life-cycles/api/v1/products?name=Red%20Hat%20Developer%20Hub}"
LIFECYCLE_JSON="${LIFECYCLE_JSON:-}"

# jq: versions named X.Y, with their GA (earliest date) and last end date.
_LIFECYCLE_JQ_VERSIONS='
  def day: (. // "") | .[:10] | select(test("^[0-9]{4}-[0-9]{2}-[0-9]{2}$"));
  .data[0].versions[]
  | select(.name | test("^[0-9]+\\.[0-9]+$"))
  | [.name,
     ([.phases[] | (.start_date, .end_date) | day] | min // "9999"),
     ([.phases[] | .end_date | day] | max // "")]
  | @tsv'

_lifecycle::today() {
  local today="${LIFECYCLE_TODAY:-$(date -u +%F)}"
  if [[ ! "${today}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
    echo "lifecycle: LIFECYCLE_TODAY must be YYYY-MM-DD, got '${today}'" >&2
    return 1
  fi
  echo "${today}"
}

_lifecycle::require_stream() {
  if [[ ! "${1:-}" =~ ^[0-9]+\.[0-9]+$ ]]; then
    echo "lifecycle: expected an X.Y stream, got '${1:-}'" >&2
    return 1
  fi
}

# Load the API response once into LIFECYCLE_JSON (call it outside $(...) so the
# cache sticks). Fails when the API is unreachable or lists no versions.
lifecycle::fetch() {
  [[ -n "${LIFECYCLE_JSON}" ]] && return 0
  [[ -z "${_LIFECYCLE_UNAVAILABLE:-}" ]] || return 1
  local body
  _LIFECYCLE_UNAVAILABLE=1
  if ! body=$(curl -fsS --retry 2 --connect-timeout 10 --max-time 30 "${LIFECYCLE_API_URL}"); then
    echo "lifecycle: Product Life Cycles API unreachable: ${LIFECYCLE_API_URL}" >&2
    return 1
  fi
  if ! jq -e '.data[0].versions | type == "array"' <<< "${body}" > /dev/null 2>&1; then
    echo "lifecycle: Product Life Cycles API returned no RHDH versions" >&2
    return 1
  fi
  LIFECYCLE_JSON=${body}
  _LIFECYCLE_UNAVAILABLE=
}

# Print "name<TAB>ga<TAB>end" per listed X.Y version. Needs lifecycle::fetch first.
_lifecycle::versions() {
  jq -r "${_LIFECYCLE_JQ_VERSIONS}" <<< "${LIFECYCLE_JSON}" || {
    echo "lifecycle: could not parse the Product Life Cycles API response" >&2
    return 1
  }
}

# Exit 0 when X.Y's last support phase has ended. A version the API does not
# list (not released yet) or an unreachable API counts as not EOL.
# Args: $1 - stream (X.Y)
lifecycle::is_eol() {
  local stream=${1:-} today rows end
  _lifecycle::require_stream "${stream}" || return 2
  today=$(_lifecycle::today) || return 2
  lifecycle::fetch || return 1
  rows=$(_lifecycle::versions) || return 1
  end=$(awk -F '\t' -v stream="${stream}" '$1 == stream { print $3 }' <<< "${rows}")
  [[ -n "${end}" && "${end}" < "${today}" ]]
}

# Print the newest released X.Y below the given stream, supported or not
# (2.1 -> 1.10). Fails when the API is unreachable or lists none.
# Args: $1 - stream (X.Y)
lifecycle::previous_y_stream() {
  local stream=${1:-} today rows previous
  _lifecycle::require_stream "${stream}" || return 1
  today=$(_lifecycle::today) || return 1
  lifecycle::fetch || return 1
  rows=$(_lifecycle::versions) || return 1
  previous=$(
    {
      awk -F '\t' -v today="${today}" '$2 <= today { print $1 }' <<< "${rows}"
      echo "${stream}"
    } \
      | sort -uV | awk -v stream="${stream}" '$0 == stream { exit } { previous = $0 } END { print previous }'
  )
  if [[ -z "${previous}" ]]; then
    echo "lifecycle: the API lists no released stream before ${stream}" >&2
    return 1
  fi
  echo "${previous}"
}

# Print the release-X.Y branches that are not EOL, oldest first, then main.
# Branches the API does not list yet (e.g. before GA) stay. If the API is
# unreachable every branch stays.
# Args: $1 - repository URL (default: redhat-developer/rhdh)
lifecycle::active_branches() {
  local repo=${1:-https://github.com/redhat-developer/rhdh} refs branch active=""
  refs=$(git ls-remote --heads "${repo}" 'refs/heads/release-*') || return 1
  lifecycle::fetch || echo "lifecycle: keeping every release branch" >&2
  while IFS= read -r branch; do
    lifecycle::is_eol "${branch#release-}" || active+="${branch} "
  done < <(sed -n 's|.*refs/heads/\(release-[0-9]*\.[0-9]*\)$|\1|p' <<< "${refs}" | sort -V)
  echo "${active}main"
}

if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  set -euo pipefail
  case "${1:-}" in
    active-branches) lifecycle::active_branches "${2:-}" ;;
    previous-y-stream) lifecycle::previous_y_stream "${2:-}" ;;
    is-eol) lifecycle::is_eol "${2:-}" ;;
    *)
      echo "usage: $0 active-branches [repo-url] | previous-y-stream X.Y | is-eol X.Y" >&2
      exit 2
      ;;
  esac
fi
