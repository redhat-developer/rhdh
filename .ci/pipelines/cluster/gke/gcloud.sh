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
  uninstall_olm
  delete_rhdh_operator
  # The GKE cluster is long-lived; release the Keycloak load balancer.
  keycloak::delete
}
