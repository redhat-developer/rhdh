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

# Print the hostname of an EKS deployment. In keep mode the host of a kept
# deployment is reused when its Route53 record still belongs to one of the
# namespaces; an unreadable record aborts instead of leaking it. `all` mode
# always generates a fresh slot, so CI never reads or writes the remembered state.
# Requires aws.sh. Args: namespace...
deployment::eks_domain_name() {
  local domain_name rc=0

  if deployment::keep; then
    domain_name=$(aws::find_existing_domain "$@") || rc=$?
    if [[ "${rc}" -eq 0 ]]; then
      echo "${domain_name}"
      return 0
    fi
    if [[ "${rc}" -ne 1 ]]; then
      return "${rc}"
    fi
  fi
  aws::generate_domain_name
}

# Persist the EKS hostname before a suite switch. A failure is fatal: the switch
# deletes the old ingress that would otherwise be the only recovery record. Only
# called in keep mode; `all` mode never touches the remembered state.
# Args: domain_name, namespace
deployment::remember_domain() {
  local domain_name=$1 namespace=$2

  if aws::remember_domain "${domain_name}" "${namespace}"; then
    return 0
  fi
  log::error "Cannot remember the EKS hostname; refusing to switch the kept deployment."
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
