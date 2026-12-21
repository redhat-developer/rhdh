#!/bin/bash

if [[ -n "${EKS_OPERATOR_JOBS_SOURCED:-}" ]]; then
  return 0
fi
readonly EKS_OPERATOR_JOBS_SOURCED=1

# shellcheck source=.ci/pipelines/lib/log.sh
source "$DIR"/lib/log.sh
# shellcheck source=.ci/pipelines/lib/deployment-type.sh
source "$DIR"/lib/deployment-type.sh
# shellcheck source=.ci/pipelines/install-methods/operator.sh
source "$DIR"/install-methods/operator.sh
# shellcheck source=.ci/pipelines/cluster/eks/eks-operator-deployment.sh
source "$DIR"/cluster/eks/eks-operator-deployment.sh
# shellcheck source=.ci/pipelines/cluster/eks/aws.sh
source "$DIR"/cluster/eks/aws.sh
# shellcheck source=.ci/pipelines/lib/testing.sh
source "$DIR"/lib/testing.sh
# shellcheck source=.ci/pipelines/playwright-projects.sh
source "$DIR"/playwright-projects.sh

handle_eks_operator() {
  log::info "Starting EKS Operator deployment"

  # Note: aws_eks_verify_cluster removed in PR #3610 - cluster is pre-configured by CI environment
  # Note: aws_eks_get_cluster_info removed in PR #3610 - platform vars are now hardcoded

  export NAME_SPACE="${NAME_SPACE:-showcase-k8s-ci-nightly}"
  export NAME_SPACE_RBAC="${NAME_SPACE_RBAC:-showcase-rbac-k8s-ci-nightly}"

  deployment::validate || return 1

  common::kubectl_login

  cluster_setup_k8s_operator

  keycloak::deploy || return 1

  prepare_operator "3"

  if deployment::includes "${DEPLOYMENT_TYPE_SHOWCASE}"; then
    # EKS gives each suite its own hostname, so a kept deployment does not hold
    # a shared ingress. Reuse its host to keep the reserved Route53 slot.
    deployment::resolve_eks_domain "${NAME_SPACE}" "${NAME_SPACE_RBAC}" || return 1
    EKS_INSTANCE_DOMAIN_NAME="${DEPLOYMENT_EKS_DOMAIN}"
    if deployment::keep; then
      if ! deployment::remember_domain "${EKS_INSTANCE_DOMAIN_NAME}" "${NAME_SPACE}" "${DEPLOYMENT_EKS_RECORD_TARGET}"; then
        deployment::release_reserved_domain "${EKS_INSTANCE_DOMAIN_NAME}"
        return 1
      fi
    fi
    # Drop the other suite's leftover namespace in every mode so an interrupted run
    # cannot hold an ALB. A kept deployment remembers its state above first: the old
    # ingress may be the only recovery record for the reused slot.
    deployment::ensure_namespace_absent "${NAME_SPACE_RBAC}" || return 1
    K8S_CLUSTER_ROUTER_BASE=$EKS_INSTANCE_DOMAIN_NAME
    export K8S_CLUSTER_ROUTER_BASE EKS_INSTANCE_DOMAIN_NAME
    aws::get_certificate "${EKS_INSTANCE_DOMAIN_NAME}"

    initiate_eks_operator_deployment "${NAME_SPACE}" "https://${K8S_CLUSTER_ROUTER_BASE}"
    aws::configure_ingress_and_dns "${NAME_SPACE}" "dh-ingress" "${EKS_INSTANCE_DOMAIN_NAME}"
    if deployment::keep; then
      if [[ "${EKS_DNS_UPDATE_CONFIRMED:-false}" == "true" ]]; then
        deployment::remember_domain_lb "${EKS_INGRESS_HOSTNAME}"
      else
        log::warn "DNS update was not confirmed; keeping the previous ownership record for the EKS slot."
      fi
    fi
    testing::check_and_test "${RELEASE_NAME}" "${NAME_SPACE}" "${PW_PROJECT_SHOWCASE_K8S}" "https://${K8S_CLUSTER_ROUTER_BASE}" 50 30
    if deployment::keep; then
      deployment::notice_kept "${NAME_SPACE}" "https://${K8S_CLUSTER_ROUTER_BASE}"
      deployment::notice_kept_dns_record "${EKS_INSTANCE_DOMAIN_NAME}"
    else
      aws::cleanup_dns_record "${EKS_INSTANCE_DOMAIN_NAME}" \
        || log::warn "Could not clean up the EKS DNS record; continuing with the deployment cleanup"
      cleanup_eks_deployment "${NAME_SPACE}"
    fi
  fi

  if deployment::includes "${DEPLOYMENT_TYPE_SHOWCASE_RBAC}"; then
    # Reuse a kept host before deleting the other suite that owns it.
    deployment::resolve_eks_domain "${NAME_SPACE}" "${NAME_SPACE_RBAC}" || return 1
    EKS_INSTANCE_DOMAIN_NAME="${DEPLOYMENT_EKS_DOMAIN}"
    if deployment::keep; then
      if ! deployment::remember_domain "${EKS_INSTANCE_DOMAIN_NAME}" "${NAME_SPACE_RBAC}" "${DEPLOYMENT_EKS_RECORD_TARGET}"; then
        deployment::release_reserved_domain "${EKS_INSTANCE_DOMAIN_NAME}"
        return 1
      fi
    fi
    # Same pre-delete as above: the state is written before the old ingress goes.
    deployment::ensure_namespace_absent "${NAME_SPACE}" || return 1
    K8S_CLUSTER_ROUTER_BASE=$EKS_INSTANCE_DOMAIN_NAME
    export K8S_CLUSTER_ROUTER_BASE EKS_INSTANCE_DOMAIN_NAME
    aws::get_certificate "${EKS_INSTANCE_DOMAIN_NAME}"

    initiate_rbac_eks_operator_deployment "${NAME_SPACE_RBAC}" "https://${K8S_CLUSTER_ROUTER_BASE}"
    aws::configure_ingress_and_dns "${NAME_SPACE_RBAC}" "dh-ingress" "${EKS_INSTANCE_DOMAIN_NAME}"
    if deployment::keep; then
      if [[ "${EKS_DNS_UPDATE_CONFIRMED:-false}" == "true" ]]; then
        deployment::remember_domain_lb "${EKS_INGRESS_HOSTNAME}"
      else
        log::warn "DNS update was not confirmed; keeping the previous ownership record for the EKS slot."
      fi
    fi
    testing::check_and_test "${RELEASE_NAME}" "${NAME_SPACE_RBAC}" "${PW_PROJECT_SHOWCASE_RBAC_K8S}" "https://${K8S_CLUSTER_ROUTER_BASE}" 50 30
    if deployment::keep; then
      deployment::notice_kept "${NAME_SPACE_RBAC}" "https://${K8S_CLUSTER_ROUTER_BASE}"
      deployment::notice_kept_dns_record "${EKS_INSTANCE_DOMAIN_NAME}"
    else
      aws::cleanup_dns_record "${EKS_INSTANCE_DOMAIN_NAME}" \
        || log::warn "Could not clean up the EKS DNS record; continuing with the deployment cleanup"
      cleanup_eks_deployment "${NAME_SPACE_RBAC}"
    fi
  fi
}
