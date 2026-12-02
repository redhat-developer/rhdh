#!/usr/bin/env bash

# RHDH support windows from the Red Hat Product Life Cycles API.
# Dependencies: curl, jq, lib/log.sh, lib/common.sh

if [[ -n "${LIFECYCLE_LIB_SOURCED:-}" ]]; then
  return 0
fi
readonly LIFECYCLE_LIB_SOURCED=1

# shellcheck source=.ci/pipelines/lib/log.sh
source "${DIR}/lib/log.sh"
# shellcheck source=.ci/pipelines/lib/common.sh
source "${DIR}/lib/common.sh"

LIFECYCLE_API_URL="${LIFECYCLE_API_URL:-https://access.redhat.com/product-life-cycles/api/v1/products?name=Red%20Hat%20Developer%20Hub}"

# Phase names that mark a long-term or extended support window (EUS, LTS).
readonly LIFECYCLE_EXTENDED_PHASE_REGEX='extended update support|extended support|long[- ]term|\beus\b|\blts\b'

# Fetch the RHDH lifecycle document. Prints the JSON body.
lifecycle::fetch() {
  local body
  if ! body=$(curl -fsS --retry 2 --connect-timeout 10 --max-time 30 "${LIFECYCLE_API_URL}"); then
    log::warn "Product Life Cycles API unreachable: ${LIFECYCLE_API_URL}"
    return 1
  fi
  if ! jq -e '.data[0].versions | type == "array"' <<< "${body}" > /dev/null 2>&1; then
    log::warn "Product Life Cycles API returned no RHDH versions"
    return 1
  fi
  printf '%s\n' "${body}"
}

# jq: a phase's end date as YYYY-MM-DD, or empty when it is not a date ("N/A").
readonly _LIFECYCLE_JQ_PHASE_END_DEF='def phase_end: (.end_date // "") | .[:10] | select(test("^[0-9]{4}-[0-9]{2}-[0-9]{2}$"));'

# Print the X.Y versions in support on a date, oldest first.
# Support comes from the phase end dates, never the lagging "type" field: a
# version is supported when it has reached GA and any phase still runs on $2.
# Args: $1 - lifecycle JSON; $2 - date (YYYY-MM-DD)
lifecycle::supported_versions() {
  local json=$1 today=$2 versions
  # Capture first: piping jq into sort would hide a jq failure.
  versions=$(jq -r --arg today "${today}" "${_LIFECYCLE_JQ_PHASE_END_DEF}"'
    .data[0].versions[]
    | select(.name | test("^[0-9]+\\.[0-9]+$"))
    | select([.phases[] | select(.name == "General availability")] as $ga
        | ($ga | length) == 0 or (($ga[0] | phase_end) // "9999") <= $today)
    | select([.phases[] | phase_end] | max // "" | . >= $today)
    | .name
  ' <<< "${json}") || return 1
  [[ -z "${versions}" ]] || sort -V <<< "${versions}"
}

# Print the X.Y versions inside an extended (EUS/LTS) phase on a date, oldest first.
# Args: $1 - lifecycle JSON; $2 - date (YYYY-MM-DD)
lifecycle::extended_support_versions() {
  local json=$1 today=$2 versions
  versions=$(jq -r --arg today "${today}" --arg re "${LIFECYCLE_EXTENDED_PHASE_REGEX}" "${_LIFECYCLE_JQ_PHASE_END_DEF}"'
    .data[0].versions[]
    | select(.name | test("^[0-9]+\\.[0-9]+$"))
    | select(any(.phases[] | select(.name | test($re; "i")); (phase_end // "") >= $today))
    | .name
  ' <<< "${json}") || return 1
  [[ -z "${versions}" ]] || sort -V <<< "${versions}"
}

# Print the versions from stdin that are older than $1, keeping their order.
_lifecycle::older_than() {
  local current=$1 version
  while IFS= read -r version; do
    [[ -z "${version}" || "${version}" == "${current}" ]] && continue
    if [[ "$(printf '%s\n%s\n' "${version}" "${current}" | sort -V | head -n1)" == "${version}" ]]; then
      echo "${version}"
    fi
  done
}

# Print supported versions older than the current stream, oldest first.
# Args: $1 - lifecycle JSON; $2 - current stream (X.Y); $3 - date (YYYY-MM-DD)
lifecycle::upgrade_sources() {
  local json=$1 current=$2 today=$3 supported
  supported=$(lifecycle::supported_versions "${json}" "${today}") || return 1
  _lifecycle::older_than "${current}" <<< "${supported}"
}

# Pick the Helm upgrade baseline (newest supported version below the current
# stream) and log where it came from. Falls back to the release-* branch
# lookup when the API is unreachable, unparsable, or lists no older supported
# version (a maintenance branch whose predecessors are all end of life).
# Older supported and EUS/LTS versions are logged; their hops need RHIDP-13520.
# Args: $1 - current stream (X.Y)
lifecycle::resolve_upgrade_source() {
  local current=${1:-} today json sources previous older extended
  if [[ ! "${current}" =~ ^[0-9]+\.[0-9]+$ ]]; then
    log::error "Current release stream must be X.Y, got '${current}'"
    return 1
  fi
  today="${LIFECYCLE_TODAY:-$(date -u +%F)}"
  if [[ ! "${today}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]]; then
    log::error "LIFECYCLE_TODAY must be YYYY-MM-DD, got '${today}'"
    return 1
  fi

  if ! json=$(lifecycle::fetch); then
    :
  elif ! sources=$(lifecycle::upgrade_sources "${json}" "${current}" "${today}"); then
    log::warn "Could not parse the Product Life Cycles API response"
  elif [[ -z "${sources}" ]]; then
    log::warn "Product Life Cycles API lists no supported version older than ${current}"
  else
    previous=$(tail -n1 <<< "${sources}")
    older=$(sed '$d' <<< "${sources}")
    log::info "Upgrade source ${previous} from the Product Life Cycles API (supported on ${today}: $(paste -sd' ' - <<< "${sources}"))"
    if [[ -n "${older}" ]]; then
      log::info "Older supported sources not exercised yet (chained hops): $(paste -sd' ' - <<< "${older}")"
    fi
    extended=$(lifecycle::extended_support_versions "${json}" "${today}" | _lifecycle::older_than "${previous}" | paste -sd' ' -)
    if [[ -n "${extended}" ]]; then
      log::info "Versions in an extended support phase (direct hops): ${extended}"
    fi
    echo "${previous}"
    return 0
  fi

  previous=$(common::get_previous_release_version "${current}") || return 1
  log::warn "Upgrade source ${previous} from release-* branches (fallback)"
  echo "${previous}"
}
