#!/usr/bin/env bash
set -e

# Invoked only after rhdh-e2e-secrets has retrieved and validated the profile.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=.ci/pipelines/lib/log.sh
source "$SCRIPT_DIR/../.ci/pipelines/lib/log.sh"
if [[ "${RHDH_E2E_SECRET_FD:-}" != 3 ]] || ! { true <&3; } 2> /dev/null; then
  log::error "Run local-run.sh to provide the secret stream."
  exit 1
fi
# shellcheck source=e2e-tests/local-secrets.sh
source "$SCRIPT_DIR/local-secrets.sh"
# The secret stream removed the caller's cloud credentials, which the kubeconfig
# auth plugins need to reach the cluster. local-run.sh saved copies for this setup;
# podman does not forward them to the container.
local_secrets::restore_caller_environment "${RHDH_LOCAL_SECRETS_CALLER_VARIABLES[@]}"

log::section "Setting up cluster access"
SA_NAME="rhdh-local-tester"
SA_NAMESPACE="rhdh-local-test"
SA_BINDING_NAME="${SA_NAME}-binding"
if [[ "$CONTAINER_PLATFORM" == "ocp" || "$CONTAINER_PLATFORM" == "osd-gcp" ]]; then
  if ! oc cluster-info &> /dev/null; then
    log::error "Not logged into OpenShift cluster; run oc login."
    exit 1
  fi
  K8S_CLUSTER_URL=$(oc whoami --show-server)
  oc create namespace "$SA_NAMESPACE" 2> /dev/null || log::info "Namespace already exists"
  oc create serviceaccount "$SA_NAME" -n "$SA_NAMESPACE" 2> /dev/null || log::info "Service account already exists"
  oc adm policy add-cluster-role-to-user cluster-admin "system:serviceaccount:${SA_NAMESPACE}:${SA_NAME}" 2> /dev/null || true
  K8S_CLUSTER_TOKEN=$(oc create token "$SA_NAME" -n "$SA_NAMESPACE" --duration=8h)
else
  if ! kubectl cluster-info &> /dev/null; then
    log::error "Cannot connect to Kubernetes cluster; check your kubeconfig."
    exit 1
  fi
  K8S_CLUSTER_URL=$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')
  kubectl create namespace "$SA_NAMESPACE" 2> /dev/null || log::info "Namespace already exists"
  kubectl create serviceaccount "$SA_NAME" -n "$SA_NAMESPACE" 2> /dev/null || log::info "Service account already exists"
  kubectl create clusterrolebinding "$SA_BINDING_NAME" \
    --clusterrole=cluster-admin \
    --serviceaccount="${SA_NAMESPACE}:${SA_NAME}" 2> /dev/null || true
  K8S_CLUSTER_TOKEN=$(kubectl create token "$SA_NAME" -n "$SA_NAMESPACE" --duration=8h)
fi
log::info "K8S_CLUSTER_URL: $K8S_CLUSTER_URL"

# Record the verified target as pending. `--cleanup` keeps using the previous
# last-run.env until this launch reaches the container, so a launch that fails
# before starting podman cannot hide the earlier deployment from cleanup.
LAST_RUN_FILE="$SCRIPT_DIR/.local-test/last-run.env"
PENDING_RUN_FILE="$SCRIPT_DIR/.local-test/pending-run.env"
mkdir -p "$(dirname "$LAST_RUN_FILE")"
printf 'JOB_NAME=%s\nK8S_CLUSTER_URL=%s\n' \
  "$JOB_NAME" "$K8S_CLUSTER_URL" > "$PENDING_RUN_FILE"

log::section "Copying repo to work directory"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
WORK_DIR="$SCRIPT_DIR/.local-test/rhdh"
rm -rf "$WORK_DIR"
mkdir -p "$WORK_DIR"
rsync -a --exclude='node_modules' --exclude='.env' --exclude='.local-test' --exclude='playwright-report' --exclude='test-results' "$REPO_ROOT/" "$WORK_DIR/"

log::section "Starting Container (rhdh-e2e-runner)"
PODMAN_ARGS=(
  run
  -v "$WORK_DIR":/tmp/rhdh
  -v "$SCRIPT_DIR/container-init.sh":/tmp/container-init.sh:ro
  -i -u root --privileged --rm --init
  --mount "type=tmpfs,destination=/tmp/secrets,tmpfs-mode=0700"
  -e K8S_CLUSTER_URL="$K8S_CLUSTER_URL"
  -e CONTAINER_PLATFORM="$CONTAINER_PLATFORM"
  -e JOB_NAME="$JOB_NAME"
  -e IMAGE_REGISTRY="$IMAGE_REGISTRY"
  -e IMAGE_REPO="$IMAGE_REPO"
  -e TAG_NAME="$TAG_NAME"
  -e POSTGRESQL_IMAGE_REGISTRY="${POSTGRESQL_IMAGE_REGISTRY:-}"
  -e POSTGRESQL_IMAGE_REPO="${POSTGRESQL_IMAGE_REPO:-}"
  -e POSTGRESQL_IMAGE_TAG="${POSTGRESQL_IMAGE_TAG:-}"
  -e SKIP_TESTS="$SKIP_TESTS"
  -e DEPLOYMENT_TYPE="${DEPLOYMENT_TYPE:-all}"
  -e DISCONNECTED="$DISCONNECTED"
  -e LOCAL_DISCONNECTED="${LOCAL_DISCONNECTED:-}"
  -e FORCE_KEYCLOAK_REDEPLOY="${FORCE_KEYCLOAK_REDEPLOY:-}"
  "$RUNNER_IMAGE"
  /bin/bash /tmp/container-init.sh
)
# The generated token precedes the secret stream on stdin so it never appears
# in the container environment, podman inspect output, or process arguments.
# The container writes config.env before it deploys. Only then is the pending
# target real: a launch that never reached that point keeps the previous one.
promote_pending_run() {
  [[ -f "$WORK_DIR/.local-test/config.env" ]] || return 0
  mv "$PENDING_RUN_FILE" "$LAST_RUN_FILE" \
    || log::warn "Could not record the cluster target for --cleanup: $PENDING_RUN_FILE"
}

# Signals have to reach podman while this script waits for it to exit, so the
# promotion below can still run after a clean container exit or an interruption.
PODMAN_PID=''
forward_runner_signal() {
  local exit_code=$1 pid
  trap '' INT TERM HUP
  # Ask bash for its jobs: a job exists from the moment it is forked, before the
  # following line can record $!.
  for pid in $(jobs -p); do
    kill -TERM "${pid}" 2> /dev/null || true
    wait "${pid}" 2> /dev/null || true
  done
  promote_pending_run
  exit "${exit_code}"
}
trap 'forward_runner_signal 130' INT
trap 'forward_runner_signal 143' TERM
trap 'forward_runner_signal 129' HUP

PODMAN_EXIT_CODE=0
podman "${PODMAN_ARGS[@]}" 0< <(
  printf '%s\n' "$K8S_CLUSTER_TOKEN"
  cat <&3
) 3<&- &
PODMAN_PID=$!
wait "$PODMAN_PID" || PODMAN_EXIT_CODE=$?
trap - INT TERM HUP
promote_pending_run
exit "$PODMAN_EXIT_CODE"
