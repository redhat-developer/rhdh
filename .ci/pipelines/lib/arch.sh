#!/usr/bin/env bash

# Module: arch
# Description: Architecture-variant support: which architecture a job asks for
#   and whether the cluster it logged into can run those workloads.
# Dependencies: jq, kubectl (or oc), lib/log.sh

if [[ -n "${ARCH_LIB_SOURCED:-}" ]]; then
  return 0
fi
readonly ARCH_LIB_SOURCED=1

# shellcheck source=.ci/pipelines/lib/log.sh
source "${DIR}/lib/log.sh"

# Print the architecture this job must run on, e.g. arm64 for
# e2e-ocp-arm64-helm-nightly.
# EXPECTED_ARCH (env_variables.sh) wins so the guard and the architecture-aware
# image defaults cannot disagree; the JOB_NAME fallback keeps the guard working
# when only this library is sourced.
# Uses globals: EXPECTED_ARCH, JOB_NAME
arch::expected() {
  if [[ -n "${EXPECTED_ARCH:-}" ]]; then
    printf '%s\n' "${EXPECTED_ARCH}"
    return 0
  fi
  if [[ "${JOB_NAME:-}" == *-arm64-* ]]; then
    printf 'arm64\n'
  fi
}

# Bound the cluster queries so a hung API cannot stall a job.
arch::_kubectl() {
  if command -v kubectl &> /dev/null; then
    kubectl --request-timeout=10s "$@"
  else
    oc --request-timeout=10s "$@"
  fi
}

# Print "<node>=<arch>" for every node that can run workloads, one per line.
# Control-plane and master nodes are skipped: they carry a NoSchedule taint, so
# RHDH never lands there, and a hybrid cluster may legitimately mix them with
# workload nodes of another architecture.
# Args:
#   $1 - nodes_json: output of `kubectl get nodes -o json`
arch::_workload_nodes() {
  local nodes_json=$1

  jq -r '
    .items[]
    | select(.spec.unschedulable != true)
    | select([(.spec.taints // [])[] | select(.effect == "NoSchedule" or .effect == "NoExecute")] | length == 0)
    | "\(.metadata.name)=\(.metadata.labels["kubernetes.io/arch"] // "unknown")"
  ' <<< "${nodes_json}"
}

# Verify after cluster login that every node able to run workloads reports the
# architecture the job asked for, and log the architectures found so a wrong
# cluster is obvious in the job log.
# Returns:
#   0 - The job asks for no architecture, or every workload node matches it
#   1 - The nodes cannot be read, none can run workloads, or one has another arch
arch::assert_cluster() {
  local expected
  expected=$(arch::expected)
  if [[ -z "${expected}" ]]; then
    return 0
  fi

  local nodes
  if ! nodes=$(arch::_kubectl get nodes -o json 2> /dev/null); then
    log::error "Cannot verify the ${expected} cluster architecture: failed to list nodes"
    return 1
  fi

  local workload_nodes
  workload_nodes=$(arch::_workload_nodes "${nodes}")
  if [[ -z "${workload_nodes}" ]]; then
    log::error "Cannot verify the ${expected} cluster architecture: no node can run workloads"
    return 1
  fi

  log::info "Node architectures: $(paste -sd ' ' - <<< "${workload_nodes}")"

  local mismatched
  mismatched=$(awk -F= -v expected="${expected}" '$2 != expected' <<< "${workload_nodes}")
  if [[ -n "${mismatched}" ]]; then
    log::error "Expected every workload node to run ${expected}, but these report another architecture:"
    log::error "${mismatched//$'\n'/, }"
    return 1
  fi

  log::success "All workload nodes run ${expected}"
}

# Log the node and architecture running the RHDH hub container, so an
# architecture-variant job shows where RHDH landed.
# No-op unless the job asks for an architecture; best-effort, never fails the job.
# Args:
#   $1 - namespace: namespace where RHDH is deployed
# Uses globals: IMAGE_REGISTRY, IMAGE_REPO, IMAGE_REPO_BASE
arch::log_pod_node_arch() {
  local namespace=${1:-}
  if [[ -z "${namespace}" || -z "$(arch::expected)" ]]; then
    return 0
  fi

  local image="${IMAGE_REGISTRY:-quay.io}/${IMAGE_REPO:-rhdh-community/rhdh}"
  local baseline_image=""
  if [[ -n "${IMAGE_REPO_BASE:-}" ]]; then
    baseline_image="${IMAGE_REGISTRY:-quay.io}/${IMAGE_REPO_BASE}"
  fi
  local pods pod_node pod node node_json arch

  if ! pods=$(arch::_kubectl get pods -n "${namespace}" -o json 2> /dev/null); then
    log::warn "Cannot read the pods in ${namespace}; not logging the RHDH node architecture"
    return 0
  fi
  pod_node=$(jq -r \
    --arg image "${image}" \
    --arg baseline_image "${baseline_image}" '
    .items[]
    | select(.metadata.deletionTimestamp == null)
    | select(.spec.nodeName != null and .spec.nodeName != "")
    | select(any(.status.conditions[]?; .type == "Ready" and .status == "True"))
    | select(any(.spec.containers[]?;
        (.image | startswith($image))
        or ($baseline_image != "" and (.image | startswith($baseline_image)))))
    | "\(.metadata.name) \(.spec.nodeName)"
  ' <<< "${pods}" 2> /dev/null | head -1)
  if [[ -z "${pod_node}" ]]; then
    log::debug "No ready pod running ${image} in ${namespace}; not logging its node architecture"
    return 0
  fi
  pod=${pod_node%% *}
  node=${pod_node#* }

  if ! node_json=$(arch::_kubectl get node "${node}" -o json 2> /dev/null); then
    log::warn "Cannot read node ${node}"
    return 0
  fi

  arch=$(jq -r '.metadata.labels["kubernetes.io/arch"] // "unknown"' <<< "${node_json}")
  log::info "RHDH pod ${pod} runs on node ${node} (kubernetes.io/arch=${arch})"
}
