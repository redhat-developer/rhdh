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
  if ! body=$(curl -fsS --retry 2 --connect-timeout 10 --max-time 30 "${LIFECYCLE_API_URL}" 2> /dev/null); then
    log::warn "Product Life Cycles API unreachable: ${LIFECYCLE_API_URL}"
    return 1
  fi
  if ! jq -e '.data[0].versions | type == "array"' <<< "${body}" > /dev/null 2>&1; then
    log::warn "Product Life Cycles API returned no RHDH versions"
    return 1
  fi
  printf '%s\n' "${body}"
}

# Print the X.Y versions in support on a date, oldest first.
# Support comes from the phase end dates, never the lagging "type" field: a
# version is supported when it has reached GA and any phase still runs on $2.
# Args: $1 - lifecycle JSON; $2 - date (YYYY-MM-DD)
lifecycle::supported_versions() {
  local json=$1 today=$2
  jq -r --arg today "${today}" '
    .data[0].versions[]
    | select(.name | test("^[0-9]+\\.[0-9]+$"))
    | select(([.phases[] | select(.name == "General availability") | .end_date // "" | .[:10]][0] // "") as $ga
        | $ga == "" or $ga <= $today)
    | select([.phases[] | .end_date // "" | .[:10] | select(test("^[0-9]{4}-"))] | max // "" | . >= $today)
    | .name
  ' <<< "${json}" | sort -V
}

# Print the X.Y versions inside an extended (EUS/LTS) phase on a date, oldest first.
# Args: $1 - lifecycle JSON; $2 - date (YYYY-MM-DD)
lifecycle::extended_support_versions() {
  local json=$1 today=$2
  jq -r --arg today "${today}" --arg re "${LIFECYCLE_EXTENDED_PHASE_REGEX}" '
    .data[0].versions[]
    | select(.name | test("^[0-9]+\\.[0-9]+$"))
    | select(any(.phases[];
        (.name | test($re; "i")) and ((.end_date // "" | .[:10]) >= $today)))
    | .name
  ' <<< "${json}" | sort -V
}

# Print supported versions older than the current stream, oldest first.
# Args: $1 - lifecycle JSON; $2 - current stream (X.Y); $3 - date (YYYY-MM-DD)
lifecycle::upgrade_sources() {
  local json=$1 current=$2 today=$3 version
  while IFS= read -r version; do
    [[ -z "${version}" || "${version}" == "${current}" ]] && continue
    if [[ "$(printf '%s\n%s\n' "${version}" "${current}" | sort -V | head -n1)" == "${version}" ]]; then
      echo "${version}"
    fi
  done < <(lifecycle::supported_versions "${json}" "${today}")
}

# Pick the Helm upgrade baseline (newest supported version below the current
# stream) and log where it came from. Falls back to the release-* branch
# lookup when the API is unreachable or lists no older supported version.
# Older supported and EUS/LTS versions are logged; their hops need RHIDP-13520.
# Args: $1 - current stream (X.Y)
lifecycle::resolve_upgrade_source() {
  local current=$1 today json sources previous extended
  today="${LIFECYCLE_TODAY:-$(date -u +%F)}"

  if json=$(lifecycle::fetch); then
    sources=$(lifecycle::upgrade_sources "${json}" "${current}" "${today}")
    previous=$(tail -n1 <<< "${sources}")
    if [[ -n "${previous}" ]]; then
      log::info "Upgrade source ${previous} from the Product Life Cycles API (supported on ${today}: $(paste -sd' ' - <<< "${sources}"))"
      local older
      older=$(grep -vxF "${previous}" <<< "${sources}" | paste -sd' ' -)
      [[ -n "${older}" ]] && log::info "Older supported sources not exercised yet (chained hops): ${older}"
      extended=$(lifecycle::extended_support_versions "${json}" "${today}" | paste -sd' ' -)
      [[ -n "${extended}" ]] && log::info "Versions in an extended support phase (direct hops): ${extended}"
      echo "${previous}"
      return 0
    fi
    log::warn "Product Life Cycles API lists no supported version older than ${current}"
  fi

  previous=$(common::get_previous_release_version "${current}") || return 1
  log::info "Upgrade source ${previous} from release-* branches (fallback)"
  echo "${previous}"
}
