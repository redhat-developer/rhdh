#!/bin/bash

# EKS Route53 slot helpers shared by the pipeline scripts (inside the runner) and
# by e2e-tests/local-run.sh --cleanup (on the host).
#
# A kept EKS deployment reserves one `eks-ci-N` CNAME in the parent zone. The slot
# counts as taken only while its record exists, so every reuse and every delete has
# to prove that the record still belongs to this cluster before touching it.
#
# Only aws and jq are required; the caller passes the parent zone, so this file
# does not depend on the pipeline environment.

if [[ -n "${EKS_DOMAIN_SOURCED:-}" ]]; then
  return 0
fi
readonly EKS_DOMAIN_SOURCED=1

# Returns 0 when the hostname is an eks-ci-N slot below the parent zone. With a
# region the hostname has to sit in that region; without one any region matches.
# Args: hostname, parent_zone [, region]
eks_domain::hostname_is_slot() {
  local hostname=$1 parent_zone=$2 region=${3:-}
  local escaped_zone escaped_region

  [[ -n "${hostname}" && -n "${parent_zone}" ]] || return 1
  escaped_zone=${parent_zone//./\\.}
  if [[ -n "${region}" ]]; then
    escaped_region=${region//./\\.}
    [[ "${hostname}" =~ ^eks-ci-[0-9]+\.${escaped_region}\.${escaped_zone}$ ]]
    return
  fi
  [[ "${hostname}" =~ ^eks-ci-[0-9]+\.[a-z0-9-]+\.${escaped_zone}$ ]]
}

# Prints the bare hosted zone ID of the parent zone.
# Args: parent_zone
eks_domain::zone_id() {
  local parent_zone=${1%.}
  local zone_id

  command -v aws > /dev/null 2>&1 || return 1
  command -v jq > /dev/null 2>&1 || return 1
  [[ -n "${parent_zone}" ]] || return 1
  zone_id=$(aws route53 list-hosted-zones --output json 2> /dev/null \
    | jq -r --arg zone "${parent_zone}." '[.HostedZones[] | select(.Name == $zone)] | first | .Id // empty' \
    | sed 's|/hostedzone/||') || return 1
  [[ -n "${zone_id}" ]] || return 1
  echo "${zone_id}"
}

# Prints the zone ID and the complete CNAME record set of a slot on one tab-separated
# line. Deletion reuses this snapshot, so ownership is verified and deleted from the
# same Route53 read instead of two.
# Returns 1 on failure (missing tools, zone, AWS) and 2 when the record is absent.
# Args: parent_zone, hostname
eks_domain::record_snapshot() {
  local parent_zone=$1 hostname=${2%.}
  local zone_id record

  [[ -n "${hostname}" ]] || return 1
  zone_id=$(eks_domain::zone_id "${parent_zone}") || return 1
  record=$(aws route53 list-resource-record-sets --hosted-zone-id "${zone_id}" \
    --query "ResourceRecordSets[?Name == '${hostname}.' && Type == 'CNAME'].{Name:Name,Type:Type,TTL:TTL,ResourceRecords:ResourceRecords}" \
    --output json 2> /dev/null) || return 1
  [[ -n "${record}" && "${record}" != "[]" && "${record}" != "null" ]] || return 2
  record=$(printf '%s' "${record}" | jq -c '.[0]') || return 1
  printf '%s\t%s\n' "${zone_id}" "${record}"
}

# Deletes the exact record set from a verified snapshot. Route53 rejects a DELETE
# whose values no longer match, so a slot that changed hands is not touched.
# Returns 0 when deleted, 1 on failure.
# Args: zone_id, record_json
eks_domain::delete_snapshot() {
  local zone_id=$1 record=$2 batch tmp

  [[ -n "${zone_id}" && -n "${record}" ]] || return 1
  batch=$(printf '%s' "${record}" | jq -c '{Changes: [{Action: "DELETE", ResourceRecordSet: .}]}') || return 1
  # A suffix after the Xs would make BSD mktemp create the literal template name.
  tmp=$(mktemp "${TMPDIR:-/tmp}/route53-XXXXXX") || return 1
  if ! printf '%s\n' "${batch}" > "${tmp}"; then
    rm -f "${tmp}"
    return 1
  fi
  if aws route53 change-resource-record-sets --hosted-zone-id "${zone_id}" \
    --change-batch "file://${tmp}" > /dev/null; then
    rm -f "${tmp}"
    return 0
  fi
  rm -f "${tmp}"
  return 1
}

# Prints the CNAME targets currently published for the hostname.
# Returns 1 on failure (missing tools, zone, AWS) and 2 when the record is absent,
# because an absent record means the slot is free for another cluster to claim.
# Args: parent_zone, hostname
eks_domain::record_targets() {
  local snapshot record record_targets rc=0

  snapshot=$(eks_domain::record_snapshot "$@") || rc=$?
  [[ "${rc}" -eq 0 ]] || return "${rc}"
  record=$(printf '%s\n' "${snapshot}" | cut -f2-)
  record_targets=$(printf '%s' "${record}" | jq -r '.ResourceRecords[].Value') || return 1
  printf '%s\n' "${record_targets}" | sed 's/\.$//'
}

# Deletes the CNAME of a slot. The caller has to prove that the record belongs to
# the deployment first; this function only refuses to run without a hostname.
# Returns 0 when deleted, 2 when the record is absent, 1 on any other failure.
# Args: parent_zone, hostname
eks_domain::delete_record() {
  local snapshot zone_id record rc=0

  snapshot=$(eks_domain::record_snapshot "$@") || rc=$?
  [[ "${rc}" -eq 0 ]] || return "${rc}"
  zone_id=$(printf '%s' "${snapshot}" | cut -f1)
  record=$(printf '%s' "${snapshot}" | cut -f2-)
  eks_domain::delete_snapshot "${zone_id}" "${record}"
}
