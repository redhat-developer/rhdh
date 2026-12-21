#!/bin/bash

if [[ -n "${GCLOUD_GKE_SOURCED:-}" ]]; then
  return 0
fi
readonly GCLOUD_GKE_SOURCED=1

# shellcheck source=.ci/pipelines/lib/log.sh
source "$DIR"/lib/log.sh
# shellcheck source=.ci/pipelines/utils.sh
source "$DIR"/utils.sh
# shellcheck source=.ci/pipelines/install-methods/operator.sh
source "$DIR"/install-methods/operator.sh

gcloud_ssl_cert_create() {
  local cert_name=$1
  local domain=$2
  local project=$3

  local output
  output=$(gcloud compute ssl-certificates create "${cert_name}" --domains="${domain}" --project="${project}" --global 2>&1) || true

  # Check if the output contains ERROR
  if echo "$output" | grep -q "ERROR"; then
    # Check if the error is due to certificate already existing
    if echo "$output" | grep -q "already exists"; then
      log::warn "Certificate '${cert_name}' already exists, continuing..."
    else
      log::error "Error creating certificate '${cert_name}':"
      log::error "$output"
      exit 1
    fi
  else
    log::success "Certificate '${cert_name}' created successfully."
    log::warn "The test might fail if the certificate is not obtained from the certificate authority in time."
  fi
}

cleanup_gke() {
  # OLM stays installed on the long-lived cluster; each deployment removes the
  # RHDH operator it created. Failures must not abort the remaining steps.
  delete_rhdh_operator || log::warn "Failed to delete the RHDH operator during cleanup."
  # The RHDH CatalogSource points at the registry inside the operator namespace.
  kubectl get catalogsource --namespace=olm -o name 2> /dev/null \
    | grep '/rhdh-' | xargs -r kubectl delete --namespace=olm --ignore-not-found \
    || log::warn "Failed to delete the RHDH CatalogSource during cleanup."
  kubectl delete clusterrole,clusterrolebinding \
    -l "olm.owner.namespace=${OPERATOR_MANAGER:-rhdh-operator}" --ignore-not-found \
    || log::warn "Failed to delete OLM-owned RBAC for the RHDH operator."
  # The GKE cluster is long-lived; release the Keycloak load balancer.
  keycloak::delete || log::warn "Failed to delete Keycloak during cleanup."
}
