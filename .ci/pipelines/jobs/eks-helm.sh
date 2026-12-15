#!/bin/bash

if [[ -n "${EKS_HELM_JOBS_SOURCED:-}" ]]; then
  return 0
fi
readonly EKS_HELM_JOBS_SOURCED=1

# shellcheck source=.ci/pipelines/lib/log.sh
source "$DIR"/lib/log.sh
# shellcheck source=.ci/pipelines/lib/deployment-type.sh
source "$DIR"/lib/deployment-type.sh
# shellcheck source=.ci/pipelines/utils.sh
source "$DIR"/utils.sh
# shellcheck source=.ci/pipelines/cluster/eks/eks-helm-deployment.sh
source "$DIR"/cluster/eks/eks-helm-deployment.sh
# shellcheck source=.ci/pipelines/cluster/eks/aws.sh
source "$DIR"/cluster/eks/aws.sh
# shellcheck source=.ci/pipelines/lib/testing.sh
source "$DIR"/lib/testing.sh
# shellcheck source=.ci/pipelines/playwright-projects.sh
source "$DIR"/playwright-projects.sh

handle_eks_helm() {
  log::info "Starting EKS Helm deployment"

  # Note: aws_eks_verify_cluster removed in PR #3610 - cluster is pre-configured by CI environment
  # Note: aws_eks_get_cluster_info removed in PR #3610 - platform vars are now hardcoded

  export NAME_SPACE="${NAME_SPACE:-showcase-k8s-ci-nightly}"
  export NAME_SPACE_RBAC="${NAME_SPACE_RBAC:-showcase-rbac-k8s-ci-nightly}"

  deployment::validate || return 1

  common::kubectl_login

  cluster_setup_k8s_helm

  keycloak::deploy || return 1

  if deployment::includes "${DEPLOYMENT_TYPE_SHOWCASE}"; then
    # Keep mode reuses the host of a kept deployment so its Route53 slot is not leaked.
    deployment::resolve_eks_domain "${NAME_SPACE}" "${NAME_SPACE_RBAC}" || return 1
    EKS_INSTANCE_DOMAIN_NAME="${DEPLOYMENT_EKS_DOMAIN}"
    K8S_CLUSTER_ROUTER_BASE=$EKS_INSTANCE_DOMAIN_NAME
    export K8S_CLUSTER_ROUTER_BASE EKS_INSTANCE_DOMAIN_NAME
    if deployment::keep; then
      if ! deployment::remember_domain "${EKS_INSTANCE_DOMAIN_NAME}" "${NAME_SPACE}" "${DEPLOYMENT_EKS_RECORD_TARGET}"; then
        deployment::release_reserved_domain "${EKS_INSTANCE_DOMAIN_NAME}"
        return 1
      fi
    fi

    aws::get_certificate "${EKS_INSTANCE_DOMAIN_NAME}"

    initiate_eks_helm_deployment
    aws::configure_ingress_and_dns "${NAME_SPACE}" "${RELEASE_NAME}-developer-hub" "${EKS_INSTANCE_DOMAIN_NAME}"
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
      namespace::delete "${NAME_SPACE}"
    fi
  fi

  if deployment::includes "${DEPLOYMENT_TYPE_SHOWCASE_RBAC}"; then
    # Keep mode reuses the host of a kept deployment so its Route53 slot is not leaked.
    deployment::resolve_eks_domain "${NAME_SPACE}" "${NAME_SPACE_RBAC}" || return 1
    EKS_INSTANCE_DOMAIN_NAME="${DEPLOYMENT_EKS_DOMAIN}"
    K8S_CLUSTER_ROUTER_BASE=$EKS_INSTANCE_DOMAIN_NAME
    export K8S_CLUSTER_ROUTER_BASE EKS_INSTANCE_DOMAIN_NAME
    if deployment::keep; then
      if ! deployment::remember_domain "${EKS_INSTANCE_DOMAIN_NAME}" "${NAME_SPACE_RBAC}" "${DEPLOYMENT_EKS_RECORD_TARGET}"; then
        deployment::release_reserved_domain "${EKS_INSTANCE_DOMAIN_NAME}"
        return 1
      fi
    fi
    aws::get_certificate "${EKS_INSTANCE_DOMAIN_NAME}"

    initiate_rbac_eks_helm_deployment
    aws::configure_ingress_and_dns "${NAME_SPACE_RBAC}" "${RELEASE_NAME_RBAC}-developer-hub" "${EKS_INSTANCE_DOMAIN_NAME}"
    if deployment::keep; then
      if [[ "${EKS_DNS_UPDATE_CONFIRMED:-false}" == "true" ]]; then
        deployment::remember_domain_lb "${EKS_INGRESS_HOSTNAME}"
      else
        log::warn "DNS update was not confirmed; keeping the previous ownership record for the EKS slot."
      fi
    fi
    testing::check_and_test "${RELEASE_NAME_RBAC}" "${NAME_SPACE_RBAC}" "${PW_PROJECT_SHOWCASE_RBAC_K8S}" "https://${K8S_CLUSTER_ROUTER_BASE}" 50 30
    if deployment::keep; then
      deployment::notice_kept "${NAME_SPACE_RBAC}" "https://${K8S_CLUSTER_ROUTER_BASE}"
      deployment::notice_kept_dns_record "${EKS_INSTANCE_DOMAIN_NAME}"
    else
      aws::cleanup_dns_record "${EKS_INSTANCE_DOMAIN_NAME}" \
        || log::warn "Could not clean up the EKS DNS record; continuing with the deployment cleanup"
      namespace::delete "${NAME_SPACE_RBAC}"
    fi
  fi
}
