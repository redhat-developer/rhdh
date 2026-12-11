#!/bin/bash

if [[ -n "${CLEANUP_SOURCED:-}" ]]; then
  return 0
fi
readonly CLEANUP_SOURCED=1

# shellcheck source=.ci/pipelines/reporting.sh
source "$DIR"/reporting.sh
# shellcheck source=.ci/pipelines/cluster/gke/gcloud.sh
source "$DIR"/cluster/gke/gcloud.sh
# shellcheck source=.ci/pipelines/cluster/eks/aws.sh
source "$DIR"/cluster/eks/aws.sh
# shellcheck source=.ci/pipelines/lib/log.sh
source "$DIR"/lib/log.sh
# shellcheck source=.ci/pipelines/lib/keycloak.sh
source "$DIR"/lib/keycloak.sh

cleanup() {
  if [[ $? -ne 0 ]]; then

    log::error "Exited with an error, setting OVERALL_RESULT to 1"
    save_overall_result 1
  fi
  # Write TESTS_PASSED marker to SHARED_DIR for gather-extra/must-gather optimization.
  # When present, the openshift/release post-phase steps can skip heavy artifact collection.
  if [[ "${OVERALL_RESULT:-1}" == "0" && -n "${SHARED_DIR:-}" ]]; then
    touch "${SHARED_DIR}/TESTS_PASSED"
    log::info "TESTS_PASSED marker written to ${SHARED_DIR}"
  fi

  if [[ "${OPENSHIFT_CI}" == "true" ]]; then
    if [[ -n "${DEPLOYMENT_TYPE:-}" && "${DEPLOYMENT_TYPE}" != "all" ]]; then
      log::info "DEPLOYMENT_TYPE=${DEPLOYMENT_TYPE} retains the deployment; skipping CI teardown"
    else
      log::info "Cleaning up before exiting"
      case "$JOB_NAME" in
        *gke*)
          log::info "Calling cleanup_gke"
          cleanup_gke
          ;;
        *eks*)
          if [[ -n "${EKS_INSTANCE_DOMAIN_NAME:-}" ]]; then
            log::info "Calling aws::cleanup_dns_record"
            # cleanup() is the errexit trap of openshift-ci-tests.sh: a DNS failure
            # must not skip the rest of the teardown.
            aws::cleanup_dns_record "${EKS_INSTANCE_DOMAIN_NAME}" \
              || log::warn "Could not clean up the EKS DNS record; continuing teardown"
          fi
          # The EKS cluster is pre-created; deleting the namespace releases the Keycloak
          # load balancer and its security group.
          keycloak::delete
          ;;
      esac
    fi
  fi
  if [[ -n "${DISCONNECTED_TMPDIR:-}" && -d "${DISCONNECTED_TMPDIR}" ]]; then
    rm -rf "${DISCONNECTED_TMPDIR}"
  fi
  if [[ -n "${FIPS_CERT_TMPDIR:-}" && -d "${FIPS_CERT_TMPDIR}" ]]; then
    rm -rf "${FIPS_CERT_TMPDIR}"
  fi
  if [[ -n "${POSTGRES_UPGRADE_DUMP_FILE:-}" ]]; then
    rm -f "${POSTGRES_UPGRADE_DUMP_FILE}" "${POSTGRES_UPGRADE_DUMP_FILE}.restore.log"
  fi
  rm -rf ~/tmpbin
}
