#!/bin/bash

if [[ -n "${MANIFEST_GKE_SOURCED:-}" ]]; then
  return 0
fi
readonly MANIFEST_GKE_SOURCED=1

# shellcheck source=.ci/pipelines/lib/log.sh
source "$DIR"/lib/log.sh

apply_gke_frontend_config() {
  local namespace=$1
  log::info "Applying GKE Frontend Config"
  kubectl apply -f "${DIR}/cluster/gke/manifest/frontend-config.yaml" --namespace="${namespace}"
}

apply_gke_operator_ingress() {
  local namespace=$1
  local service_name=$2
  log::info "Applying GKE Ingress"
  export SERVICE_NAME=$service_name
  envsubst < "${DIR}/cluster/gke/manifest/gke-operator-ingress.yaml" | kubectl apply --namespace="${namespace}" -f -
}

# Function: wait_for_gke_ingress_ip
# Description: Waits until an Ingress in the namespace is assigned the shared
#   static IP. GCE gives that IP to one Ingress at a time, so an Ingress left
#   behind in another namespace keeps serving the RHDH host and the tests would
#   run against a stale instance.
# Arguments:
#   $1 - namespace
#   $2 - timeout seconds (default: 900, a new GCE load balancer takes minutes)
#   $3 - check interval seconds (default: 15)
# Returns:
#   0 - Success
#   1 - No Ingress in the namespace got the static IP before the timeout
wait_for_gke_ingress_ip() {
  local namespace=$1
  local timeout=${2:-900}
  local check_interval=${3:-15}

  if [[ -z "${namespace}" ]]; then
    log::error "wait_for_gke_ingress_ip: missing namespace"
    return 1
  fi

  log::info "Waiting for the GKE Ingress in namespace '${namespace}' to get the static IP (timeout: ${timeout}s)..."
  local elapsed=0
  local address
  while [[ ${elapsed} -lt ${timeout} ]]; do
    # A failed poll must not end the job under errexit; treat it as no address yet.
    address=$(kubectl get ingress --namespace="${namespace}" \
      -o jsonpath='{.items[*].status.loadBalancer.ingress[*].ip}' 2> /dev/null) || address=""
    if [[ -n "${address}" ]]; then
      log::success "GKE Ingress in namespace '${namespace}' has the static IP: ${address}"
      return 0
    fi
    sleep "${check_interval}"
    elapsed=$((elapsed + check_interval))
  done

  log::error "GKE Ingress in namespace '${namespace}' did not get the static IP within ${timeout}s."
  local holders
  holders=$(kubectl get ingress --all-namespaces \
    -o custom-columns='NAMESPACE:.metadata.namespace,NAME:.metadata.name,ADDRESS:.status.loadBalancer.ingress[0].ip' --no-headers \
    2> /dev/null | grep -v '<none>' || true)
  if [[ -n "${holders}" ]]; then
    log::error "An Ingress in another namespace probably holds the static IP. Ingresses with an address:"
    log::error "${holders}"
  fi
  return 1
}
