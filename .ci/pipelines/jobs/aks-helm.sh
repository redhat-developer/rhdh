#!/bin/bash

if [[ -n "${AKS_HELM_JOBS_SOURCED:-}" ]]; then
  return 0
fi
readonly AKS_HELM_JOBS_SOURCED=1

# shellcheck source=.ci/pipelines/lib/log.sh
source "$DIR"/lib/log.sh
# shellcheck source=.ci/pipelines/lib/deployment-type.sh
source "$DIR"/lib/deployment-type.sh
# shellcheck source=.ci/pipelines/utils.sh
source "$DIR"/utils.sh
# shellcheck source=.ci/pipelines/cluster/aks/aks-spot-scheduling.sh
source "$DIR"/cluster/aks/aks-spot-scheduling.sh
# shellcheck source=.ci/pipelines/cluster/aks/aks-helm-deployment.sh
source "$DIR"/cluster/aks/aks-helm-deployment.sh
# shellcheck source=.ci/pipelines/lib/testing.sh
source "$DIR"/lib/testing.sh
# shellcheck source=.ci/pipelines/playwright-projects.sh
source "$DIR"/playwright-projects.sh

handle_aks_helm() {
  log::info "Starting AKS Helm deployment"

  export NAME_SPACE="${NAME_SPACE:-showcase-k8s-ci-nightly}"
  export NAME_SPACE_RBAC="${NAME_SPACE_RBAC:-showcase-rbac-k8s-ci-nightly}"

  deployment::validate || return 1

  common::kubectl_login

  # Before OLM and Tekton, so their pods get the spot toleration on creation.
  aks_spot::enable_scheduling || return 1

  K8S_CLUSTER_ROUTER_BASE=$(kubectl get svc nginx --namespace app-routing-system -o jsonpath='{.status.loadBalancer.ingress[0].ip}')
  export K8S_CLUSTER_ROUTER_BASE

  keycloak::deploy || return 1

  cluster_setup_k8s_helm

  if deployment::includes "${DEPLOYMENT_TYPE_SHOWCASE}"; then
    # Only one suite can hold the shared ingress; a kept deployment has to give way.
    if deployment::keep; then
      deployment::ensure_namespace_absent "${NAME_SPACE_RBAC}" || return 1
    fi
    initiate_aks_helm_deployment
    testing::check_and_test "${RELEASE_NAME}" "${NAME_SPACE}" "${PW_PROJECT_SHOWCASE_K8S}" "https://${K8S_CLUSTER_ROUTER_BASE}" 50 30
    if deployment::keep; then
      deployment::notice_kept "${NAME_SPACE}" "https://${K8S_CLUSTER_ROUTER_BASE}"
    else
      namespace::delete "${NAME_SPACE}"
    fi
  fi

  if deployment::includes "${DEPLOYMENT_TYPE_SHOWCASE_RBAC}"; then
    # Only one suite can hold the shared ingress; a kept deployment has to give way.
    if deployment::keep; then
      deployment::ensure_namespace_absent "${NAME_SPACE}" || return 1
    fi
    initiate_rbac_aks_helm_deployment
    testing::check_and_test "${RELEASE_NAME_RBAC}" "${NAME_SPACE_RBAC}" "${PW_PROJECT_SHOWCASE_RBAC_K8S}" "https://${K8S_CLUSTER_ROUTER_BASE}" 50 30
    if deployment::keep; then
      deployment::notice_kept "${NAME_SPACE_RBAC}" "https://${K8S_CLUSTER_ROUTER_BASE}"
    else
      namespace::delete "${NAME_SPACE_RBAC}"
    fi
  fi
}
