#!/bin/bash

if [[ -n "${GKE_HELM_JOBS_SOURCED:-}" ]]; then
  return 0
fi
readonly GKE_HELM_JOBS_SOURCED=1

# shellcheck source=.ci/pipelines/lib/log.sh
source "$DIR"/lib/log.sh
# shellcheck source=.ci/pipelines/lib/deployment-type.sh
source "$DIR"/lib/deployment-type.sh
# shellcheck source=.ci/pipelines/utils.sh
source "$DIR"/utils.sh
# shellcheck source=.ci/pipelines/cluster/gke/gcloud.sh
source "$DIR"/cluster/gke/gcloud.sh
# shellcheck source=.ci/pipelines/cluster/gke/gke-helm-deployment.sh
source "$DIR"/cluster/gke/gke-helm-deployment.sh
# shellcheck source=.ci/pipelines/lib/testing.sh
source "$DIR"/lib/testing.sh
# shellcheck source=.ci/pipelines/playwright-projects.sh
source "$DIR"/playwright-projects.sh

handle_gke_helm() {
  export NAME_SPACE="${NAME_SPACE:-showcase-k8s-ci-nightly}"
  export NAME_SPACE_RBAC="${NAME_SPACE_RBAC:-showcase-rbac-k8s-ci-nightly}"

  deployment::validate || return 1

  common::kubectl_login

  log::info "Creating GKE SSL certificate..."
  gcloud_ssl_cert_create "$GKE_CERT_NAME" "$GKE_INSTANCE_DOMAIN_NAME" "$GOOGLE_CLOUD_PROJECT"

  K8S_CLUSTER_ROUTER_BASE=$GKE_INSTANCE_DOMAIN_NAME
  export K8S_CLUSTER_ROUTER_BASE

  keycloak::deploy || return 1

  K8S_CLUSTER_API_SERVER_URL=$(common::base64_encode "$K8S_CLUSTER_URL")
  export K8S_CLUSTER_API_SERVER_URL

  log::info "Starting GKE Helm deployment"

  cluster_setup_k8s_helm

  if deployment::includes "${DEPLOYMENT_TYPE_SHOWCASE}"; then
    # Only one suite can hold the shared ingress; a kept deployment has to give way.
    if deployment::keep; then
      deployment::ensure_namespace_absent "${NAME_SPACE_RBAC}" || return 1
    fi
    initiate_gke_helm_deployment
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
    initiate_rbac_gke_helm_deployment
    testing::check_and_test "${RELEASE_NAME_RBAC}" "${NAME_SPACE_RBAC}" "${PW_PROJECT_SHOWCASE_RBAC_K8S}" "https://${K8S_CLUSTER_ROUTER_BASE}" 50 30
    if deployment::keep; then
      deployment::notice_kept "${NAME_SPACE_RBAC}" "https://${K8S_CLUSTER_ROUTER_BASE}"
    else
      namespace::delete "${NAME_SPACE_RBAC}"
    fi
  fi
}
