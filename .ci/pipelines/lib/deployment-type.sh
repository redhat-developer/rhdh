#!/bin/bash

# Deployment type selection for the K8s (AKS, EKS, GKE) job handlers.
#
# K8s jobs deploy the showcase and showcase-rbac suites sequentially into
# separate namespaces that share a single ingress. CI runs both, which is the
# `all` default. Setting DEPLOYMENT_TYPE to `showcase` or `showcase-rbac`
# deploys only that suite and keeps its namespace after the run, so tests can
# be re-run locally against the same instance. On EKS the Route53 record is
# kept as well; the wildcard ACM certificate is shared per region.

if [[ -n "${DEPLOYMENT_TYPE_SOURCED:-}" ]]; then
  return 0
fi
readonly DEPLOYMENT_TYPE_SOURCED=1

readonly DEPLOYMENT_TYPE_ALL="all"
readonly DEPLOYMENT_TYPE_SHOWCASE="showcase"
readonly DEPLOYMENT_TYPE_SHOWCASE_RBAC="showcase-rbac"

# Print the effective deployment type.
deployment::type() {
  echo "${DEPLOYMENT_TYPE:-${DEPLOYMENT_TYPE_ALL}}"
}

# Fail unless DEPLOYMENT_TYPE is one of the supported values.
deployment::validate() {
  local type
  type=$(deployment::type)

  case "${type}" in
    "${DEPLOYMENT_TYPE_ALL}" | "${DEPLOYMENT_TYPE_SHOWCASE}" | "${DEPLOYMENT_TYPE_SHOWCASE_RBAC}")
      return 0
      ;;
  esac

  log::error "Invalid DEPLOYMENT_TYPE '${type}'. Expected ${DEPLOYMENT_TYPE_ALL}, ${DEPLOYMENT_TYPE_SHOWCASE} or ${DEPLOYMENT_TYPE_SHOWCASE_RBAC}."
  return 1
}

# Check whether a suite should be deployed. `all` deploys both suites.
# Args: suite (showcase|showcase-rbac)
deployment::includes() {
  local suite=$1
  local type
  type=$(deployment::type)

  [[ "${type}" == "${DEPLOYMENT_TYPE_ALL}" || "${type}" == "${suite}" ]]
}

# A single deployment type is kept after the run for local debugging and test
# re-runs; `all` keeps the CI behaviour of deleting every deployment.
deployment::keep() {
  [[ "$(deployment::type)" != "${DEPLOYMENT_TYPE_ALL}" ]]
}

# Delete the namespace of the other suite and prove that it is gone before this
# suite is deployed. A leftover host-less ingress would shadow the new suite on
# the shared AKS and GKE ingress, and its load balancer would hold the EKS ALB.
# namespace::delete reports success even when the namespace survives, so the
# deployment stops here instead of running on top of a stale ingress.
# Returns 0 when the namespace is gone, 1 when it is still there or unreadable
# after the timeout.
# Args: namespace [, timeout_seconds]
deployment::ensure_namespace_absent() {
  local namespace=$1 timeout=${2:-300}
  local interval=2 deadline output rc waiting=false

  namespace::delete "${namespace}"
  deadline=$((SECONDS + timeout))
  while :; do
    rc=0
    output=$(oc get namespace "${namespace}" --request-timeout=15s 2>&1) || rc=$?
    if [[ "${rc}" -eq 0 ]]; then
      if [[ "${waiting}" == "false" ]]; then
        log::info "Waiting up to ${timeout}s for namespace '${namespace}' to be deleted."
        waiting=true
      fi
    elif [[ "${output}" == *NotFound* ]]; then
      return 0
    else
      log::warn "Cannot verify the deletion of namespace '${namespace}': ${output}"
    fi
    if [[ "${SECONDS}" -ge "${deadline}" ]]; then
      log::error "Namespace '${namespace}' is not gone after ${timeout}s; refusing to deploy the next suite over its ingress."
      return 1
    fi
    sleep "${interval}"
  done
}

# Log a kept deployment. Platform-specific resources (DNS records, certificates)
# are handled by the caller.
# Args: namespace, url
deployment::notice_kept() {
  local namespace=$1
  local url=$2
  local state_file="${ARTIFACT_DIR:-/tmp}/kept-deployment.env"

  {
    printf 'KEPT_DEPLOYMENT_TYPE=%s\n' "$(deployment::type)"
    printf 'KEPT_DEPLOYMENT_NAMESPACE=%s\n' "${namespace}"
    printf 'KEPT_DEPLOYMENT_URL=%s\n' "${url}"
  } > "${state_file}"

  log::info "DEPLOYMENT_TYPE=$(deployment::type) keeps the deployment after the run."
  log::info "Namespace '${namespace}' kept at ${url}"
  log::info "Remove it and Keycloak with: ./local-run.sh --cleanup -j ${JOB_NAME:-<job>}"
}

# Log the Route53 record kept for an EKS deployment. The wildcard ACM
# certificate is shared by all slots in the region and stays in place.
# Args: domain_name
deployment::notice_kept_dns_record() {
  local domain_name=$1

  log::info "Route53 record '${domain_name}' is kept; --cleanup deletes it together with the deployment."
  log::warn "The record reserves the slot until then; the next kept run reuses it."
}

# Resolve the hostname of an EKS deployment and the Route53 target that proves
# ownership. In keep mode the host of a kept deployment is reused when its record
# still belongs to one of the namespaces; an unreadable record aborts instead of
# leaking it. `all` mode always generates a fresh slot, so CI never reads or writes
# the remembered state.
# Sets DEPLOYMENT_EKS_DOMAIN and DEPLOYMENT_EKS_RECORD_TARGET ("localhost" for a
# newly reserved slot, the verified record target for a reused one).
# Requires aws.sh. Args: namespace...
deployment::resolve_eks_domain() {
  local resolved rc=0

  if deployment::keep; then
    resolved=$(aws::find_existing_domain "$@") || rc=$?
    if [[ "${rc}" -eq 0 ]]; then
      IFS=$'\t' read -r DEPLOYMENT_EKS_DOMAIN DEPLOYMENT_EKS_RECORD_TARGET <<< "${resolved}"
      return 0
    fi
    if [[ "${rc}" -ne 1 ]]; then
      return "${rc}"
    fi
  fi
  # shellcheck disable=SC2034 # Read by the EKS job handlers after the call.
  DEPLOYMENT_EKS_DOMAIN=$(aws::generate_domain_name) || return 1
  # shellcheck disable=SC2034 # Read by the EKS job handlers after the call.
  DEPLOYMENT_EKS_RECORD_TARGET="localhost"
}

# Persist the EKS hostname and the target that proves the slot before a suite
# switch. A failure is fatal: the switch deletes the old ingress that would
# otherwise be the only recovery record. Only called in keep mode; `all` mode
# never touches the remembered state.
# Args: domain_name, namespace, record_target
deployment::remember_domain() {
  local domain_name=$1 namespace=$2 record_target=$3

  if aws::remember_domain "${domain_name}" "${namespace}" "${record_target}"; then
    return 0
  fi
  log::error "Cannot remember the EKS hostname; refusing to switch the kept deployment."
  return 1
}

# Release a slot whose state write failed after it was reserved. Only the
# "localhost" reservation placeholder is deleted: a record that points at a load
# balancer belongs to a deployment and must not be touched here.
# Args: domain_name
deployment::release_reserved_domain() {
  local domain_name=$1 snapshot zone_id record targets rc=0

  snapshot=$(eks_domain::record_snapshot "${AWS_EKS_PARENT_DOMAIN}" "${domain_name}") || rc=$?
  case "${rc}" in
    0) ;;
    2)
      log::warn "Reserved EKS hostname '${domain_name}' is already absent."
      return 0
      ;;
    *)
      log::warn "Cannot verify reserved EKS hostname '${domain_name}'; verify that its Route53 record is yours before deleting it by hand."
      return 1
      ;;
  esac
  zone_id=$(printf '%s' "${snapshot}" | cut -f1)
  record=$(printf '%s' "${snapshot}" | cut -f2-)
  if ! targets=$(printf '%s' "${record}" | jq -r '.ResourceRecords[].Value' 2> /dev/null); then
    log::warn "Cannot read the Route53 targets of '${domain_name}'; leaving the record alone."
    return 0
  fi
  targets=$(printf '%s\n' "${targets}" | sed 's/\.$//')
  if [[ -z "${targets}" || "${targets}" != "localhost" ]]; then
    log::warn "EKS hostname '${domain_name}' already points at '${targets}'; leaving the record alone."
    return 0
  fi
  if eks_domain::delete_snapshot "${zone_id}" "${record}"; then
    log::info "Released reserved EKS hostname '${domain_name}'."
    return 0
  fi
  log::warn "Could not delete the reserved Route53 record '${domain_name}'; verify that it still belongs to this run before removing it by hand."
  return 1
}

# Remember the load balancer the kept record points at. Best effort: a failed patch
# only weakens recovery after an interrupted run, the deployment itself is fine.
# Args: lb_hostname
deployment::remember_domain_lb() {
  local lb_hostname=$1

  aws::remember_domain_lb "${lb_hostname}" \
    || log::warn "Could not remember the EKS load balancer; an interrupted run may leak its Route53 slot."
}
