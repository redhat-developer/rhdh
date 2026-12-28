#!/bin/bash
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
RUNNER_IMAGE="${RUNNER_IMAGE:-quay.io/rhdh-community/rhdh-e2e-runner:main}"
RUN_CONFIG_FILE="$SCRIPT_DIR/.local-test/run-config.env"
SECRET_PROFILE="$SCRIPT_DIR/e2e-secrets.profile.json"

# Source logging library
# shellcheck source=../.ci/pipelines/lib/log.sh
source "$SCRIPT_DIR/../.ci/pipelines/lib/log.sh"
# shellcheck source=../.ci/pipelines/lib/deployment-type.sh
source "$SCRIPT_DIR/../.ci/pipelines/lib/deployment-type.sh"
# shellcheck source=../.ci/pipelines/lib/eks-domain.sh
source "$SCRIPT_DIR/../.ci/pipelines/lib/eks-domain.sh"
# shellcheck source=e2e-tests/local-secrets.sh
source "$SCRIPT_DIR/local-secrets.sh"

# ========== CLI Flags ==========
show_help() {
  cat << EOF
Usage: ./local-run.sh [OPTIONS]

Run RHDH e2e tests locally against a Kubernetes cluster (OCP, AKS, EKS, GKE).

Options:
  -j, --job JOB_NAME      Job name (e.g., pull-ci-redhat-developer-rhdh-main-e2e-ocp-helm)
                          Platform is derived from job name (*ocp*, *aks*, *eks*, *gke*, *osd*)
  -R, --registry REGISTRY Image registry (default: quay.io)
  -r, --repo IMAGE_REPO   Image repository (e.g., rhdh/rhdh-hub-rhel9 or rhdh/rhdh-hub-rhel10)
  -t, --tag TAG_NAME      Image tag (e.g., next, latest, 1.5)
  -p, --pr PR_NUMBER      PR number (sets repo to rhdh-community/rhdh, tag to pr-<number>)
  -i, --runner-image IMG  Override the e2e runner container image
                          (default: quay.io/rhdh-community/rhdh-e2e-runner:main)
  -s, --skip-tests        Deploy only, skip running tests
  -d, --deployment TYPE   Deployment type for K8s jobs: showcase, showcase-rbac, or all
                          (default: all). A single type is kept after the run for local
                          test re-runs; "all" deletes both deployments (CI behaviour).
  -c, --cleanup           Delete the kept K8s deployment namespaces, the tester service
                          account and the Keycloak namespace, then exit without deploying.
                          Uses -j or the saved configuration to pick the platform.
  -h, --help              Show this help message

Examples:
  # Interactive mode (default)
  ./local-run.sh

  # Deploy downstream RHEL 10 next image on OCP, skip tests
  ./local-run.sh --repo rhdh/rhdh-hub-rhel10 --tag next --skip-tests

  # Deploy downstream RHEL 9 next image on OCP, skip tests
  ./local-run.sh --repo rhdh/rhdh-hub-rhel9 --tag next --skip-tests

  # Deploy and test a PR image on OCP
  ./local-run.sh -j pull-ci-redhat-developer-rhdh-main-e2e-ocp-helm --pr 4023

  # Deploy a PR image for host-side debugging
  ./local-run.sh -j pull-ci-redhat-developer-rhdh-main-e2e-ocp-helm --pr 4023 --skip-tests

  # Deploy only showcase on AKS and keep it for local test re-runs
  ./local-run.sh -j periodic-ci-redhat-developer-rhdh-main-e2e-aks-helm-nightly -r rhdh/rhdh-hub-rhel10 -t next -s -d showcase

  # Deploy only showcase-rbac on EKS and keep it for local test re-runs
  ./local-run.sh -j periodic-ci-redhat-developer-rhdh-main-e2e-eks-helm-nightly -r rhdh/rhdh-hub-rhel10 -t next -s -d showcase-rbac

  # Remove the kept K8s deployment and Keycloak when you are done
  ./local-run.sh --cleanup -j periodic-ci-redhat-developer-rhdh-main-e2e-eks-helm-nightly

  # Run both deployments on GKE and delete them after the run
  ./local-run.sh -j periodic-ci-redhat-developer-rhdh-main-e2e-gke-helm-nightly -r rhdh/rhdh-hub-rhel10 -t next -s -d all

  # Disconnected OCP (requires a real OpenShift cluster; uses internal image registry)
  ./local-run.sh -j periodic-ci-redhat-developer-rhdh-main-e2e-ocp-disconnected-operator-nightly -r rhdh-community/rhdh -t next -s
  ./local-run.sh -j periodic-ci-redhat-developer-rhdh-main-e2e-ocp-disconnected-helm-nightly -r rhdh-community/rhdh -t next -s

  # Use a locally built runner image
  ./local-run.sh --runner-image localhost/rhdh-e2e-runner:test

EOF
  exit 0
}

# Parse command line arguments
while [[ $# -gt 0 ]]; do
  case $1 in
    -j | --job)
      CLI_JOB_NAME="$2"
      shift 2
      ;;
    -R | --registry)
      CLI_IMAGE_REGISTRY="$2"
      shift 2
      ;;
    -r | --repo)
      CLI_IMAGE_REPO="$2"
      shift 2
      ;;
    -t | --tag)
      CLI_TAG_NAME="$2"
      shift 2
      ;;
    -p | --pr)
      CLI_IMAGE_REPO="rhdh-community/rhdh"
      CLI_TAG_NAME="pr-$2"
      shift 2
      ;;
    -i | --runner-image)
      RUNNER_IMAGE="$2"
      shift 2
      ;;
    -s | --skip-tests)
      CLI_SKIP_TESTS="true"
      shift
      ;;
    -d | --deployment)
      if [[ -z "${2:-}" ]]; then
        log::error "Option $1 requires a value: showcase, showcase-rbac, or all"
        exit 1
      fi
      CLI_DEPLOYMENT_TYPE="$2"
      shift 2
      ;;
    -c | --cleanup)
      CLI_CLEANUP="true"
      shift
      ;;
    -h | --help)
      show_help
      ;;
    *)
      log::error "Unknown option: $1"
      echo "Use --help for usage information"
      exit 1
      ;;
  esac
done

# The work copy and log are shared by this checkout. mkdir is an atomic lock
# on macOS and Linux; never remove another invocation's lock automatically.
RUN_LOCK_DIR="$SCRIPT_DIR/.local-test/run.lock"
mkdir -p "$SCRIPT_DIR/.local-test"
if ! mkdir "$RUN_LOCK_DIR" 2> /dev/null; then
  log::error "Another local run owns $RUN_LOCK_DIR. Concurrent runs are not supported."
  log::info "If a previous run was killed, confirm it has stopped before removing this lock directory."
  exit 1
fi
LOG_PID=''
local_run::cleanup() {
  rm -f "$RUN_LOCK_DIR/output"
  rmdir "$RUN_LOCK_DIR"
}
local_run::interrupt() {
  local exit_code=$1 pid runner_signalled=false
  trap '' INT TERM HUP
  # Ask bash for its jobs instead of reading a PID variable: a job exists from
  # the moment it is forked, before the following line can record $!.
  for pid in $(jobs -p); do
    [[ "$pid" == "$LOG_PID" ]] && continue
    # Background shells can inherit ignored SIGINT; use SIGTERM to stop the
    # wrapped runner while preserving the caller's signal in our exit code.
    kill -TERM "$pid" 2> /dev/null || true
    wait "$pid" 2> /dev/null || true
    runner_signalled=true
  done
  if [[ -n "$LOG_PID" ]]; then
    # Without a runner the FIFO reader is still waiting for a writer.
    if [[ "$runner_signalled" == false ]]; then
      kill "$LOG_PID" 2> /dev/null || true
    fi
    wait "$LOG_PID" 2> /dev/null || true
  fi
  exit "$exit_code"
}
trap local_run::cleanup EXIT
trap 'local_run::interrupt 130' INT
trap 'local_run::interrupt 143' TERM
trap 'local_run::interrupt 129' HUP

# Derive the platform from the job name; also used by the host-side cleanup.
local_run::container_platform() {
  case "$1" in
    *aks*) echo "aks" ;;
    *eks*) echo "eks" ;;
    *gke*) echo "gke" ;;
    *osd*) echo "osd-gcp" ;;
    *) echo "ocp" ;;
  esac
}

# Persist the job, image and run mode for the next interactive run and --cleanup.
# The values are validated and written as plain text so a later cleanup can read
# them without sourcing a file.
local_run::save_config() {
  case "${SKIP_TESTS}" in
    true | false) ;;
    *)
      log::error "Invalid SKIP_TESTS '${SKIP_TESTS}'."
      return 1
      ;;
  esac
  deployment::validate || return 1
  if [[ ! "${JOB_NAME}" =~ ^[A-Za-z0-9._-]+$ ]]; then
    log::error "Invalid JOB_NAME '${JOB_NAME}'."
    return 1
  fi
  if [[ ! "${IMAGE_REGISTRY}" =~ ^[A-Za-z0-9._:/-]+$ ]]; then
    log::error "Invalid image registry '${IMAGE_REGISTRY}'."
    return 1
  fi
  if [[ ! "${IMAGE_REPO}" =~ ^[A-Za-z0-9._/-]+$ ]]; then
    log::error "Invalid image repository '${IMAGE_REPO}'."
    return 1
  fi
  if [[ ! "${TAG_NAME}" =~ ^[A-Za-z0-9._-]+$ ]]; then
    log::error "Invalid image tag '${TAG_NAME}'."
    return 1
  fi
  mkdir -p "$(dirname "$RUN_CONFIG_FILE")"
  cat > "$RUN_CONFIG_FILE" << EOF
# Auto-generated by local-run.sh
# Generated at: $(date)
JOB_NAME="$JOB_NAME"
IMAGE_REGISTRY="$IMAGE_REGISTRY"
IMAGE_REPO="$IMAGE_REPO"
TAG_NAME="$TAG_NAME"
SKIP_TESTS="$SKIP_TESTS"
DEPLOYMENT_TYPE="$DEPLOYMENT_TYPE"
EOF
}

# Print the path of a file the last container run left in the host work copy.
local_run::last_run_file() {
  local file="$SCRIPT_DIR/.local-test/rhdh/.local-test/$1"
  [[ -f "$file" ]] && echo "$file"
}

# Print the API server URL recorded by the last run, empty when unknown.
local_run::saved_cluster_url() {
  local file url
  file=$(local_run::last_run_file "config.env") || return 1
  url=$(sed -n 's/^K8S_CLUSTER_URL="\(.*\)"$/\1/p' "$file" | head -1)
  echo "${url}"
}

# Print the namespace of the kept deployment recorded by the last run.
local_run::saved_kept_namespace() {
  local file
  file=$(local_run::last_run_file "artifact_dir/kept-deployment.env") || return 1
  sed -n 's/^KEPT_DEPLOYMENT_NAMESPACE=//p' "$file" | head -1
}

# Print the effective suite namespaces recorded by the last run.
local_run::saved_namespaces() {
  local file
  file=$(local_run::last_run_file "artifact_dir/namespaces.env") || return 1
  sed -n 's/^NAME_SPACE=//p' "$file" | head -1
  sed -n 's/^NAME_SPACE_RBAC=//p' "$file" | head -1
}

# Print the trusted EKS hostname state as domain, zone, cluster and the remembered
# load balancer on one tab-separated line. A missing ConfigMap or namespace means no
# state was recorded (empty output, success); any other read error returns 1 so the
# caller keeps the state instead of making a later retry impossible.
local_run::saved_eks_state() {
  local output
  if output=$(kubectl get configmap rhdh-eks-domain --namespace=rhdh-e2e-state \
    -o jsonpath='{.data.domain}{"\t"}{.data.zone}{"\t"}{.data.cluster}{"\t"}{.data.lb}' 2>&1); then
    printf '%s' "$output"
    return 0
  fi
  case "$output" in
    *NotFound* | *"not found"*) return 0 ;;
  esac
  return 1
}

# Release the Route53 record of a kept EKS deployment. A slot counts as taken only
# while its record exists, so only a record that still belongs here is deleted: the
# reservation placeholder or a load balancer served by one of the namespaces. The
# delete reuses the verified snapshot, so a record that changed hands in between is
# rejected by Route53 instead of being removed.
# Returns 0 when deleted, 2 when absent, 3 when the record is not ours, 1 on failure.
# Args: hostname, parent zone, allowed load balancer hostname...
local_run::release_route53_record() {
  local hostname=${1%.} zone=${2%.}
  shift 2
  local -a targets=()
  local target allowed target_rc=0 matched=false snapshot zone_id record record_targets

  snapshot=$(eks_domain::record_snapshot "$zone" "$hostname") || target_rc=$?
  case "$target_rc" in
    0) ;;
    2) return 2 ;;
    *) return 1 ;;
  esac
  zone_id=$(printf '%s' "$snapshot" | cut -f1)
  record=$(printf '%s' "$snapshot" | cut -f2-)
  record_targets=$(printf '%s' "$record" | jq -r '.ResourceRecords[].Value' 2> /dev/null) || return 1
  while IFS= read -r target; do
    [[ -n "$target" ]] && targets+=("$target")
  done < <(printf '%s\n' "$record_targets" | sed 's/\.$//')

  for target in "${targets[@]}"; do
    if [[ "$target" == "localhost" ]]; then
      matched=true
      break
    fi
    for allowed in "$@"; do
      if [[ "$allowed" == "$target" ]]; then
        matched=true
        break 2
      fi
    done
  done
  [[ "$matched" == "true" ]] || return 3

  eks_domain::delete_snapshot "$zone_id" "$record"
}

# Delete the namespaces a kept K8s deployment leaves behind, including Keycloak.
# Runs on the host because it needs no secrets; the caller already holds the run lock.
local_run::cleanup_kept() {
  # env_variables.sh sets the effective names; the handler fallbacks (for example
  # showcase-k8s-ci-nightly) never apply because NAME_SPACE is already set.
  local namespaces=(showcase showcase-rbac rhdh-local-test rhdh-keycloak)
  local ns host current_url saved_url="" saved_job="${CLEANUP_SAVED_JOB:-}" kept_namespace output identity
  local deleted=0 failures=0 keep_state=false
  local saved_namespaces=() alb_hosts=() ingress_hosts=() allowed_targets=()
  local eks_domain="" eks_zone="" eks_cluster="" eks_lb="" eks_state="" eks_rc=0 state_rc=0

  if ! command -v kubectl > /dev/null 2>&1; then
    log::error "kubectl is required for --cleanup."
    exit 1
  fi
  if ! kubectl cluster-info > /dev/null 2>&1; then
    log::error "Cannot reach the cluster; check your kubeconfig."
    exit 1
  fi

  current_url=$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}' 2> /dev/null)
  log::info "Cluster: ${current_url:-unknown}"
  log::info "Context: $(kubectl config current-context 2> /dev/null || echo unknown)"
  # Only the artefacts of a recorded run of this job describe the deployment:
  # another job's URL and namespaces must not decide where the cleanup runs.
  if [[ "$saved_job" == "$JOB_NAME" ]]; then
    saved_url="${CLEANUP_SAVED_URL:-}"
    if [[ -z "$saved_url" ]]; then
      saved_url=$(local_run::saved_cluster_url || true)
    fi
    if [[ -n "$saved_url" && -n "$current_url" && "$saved_url" != "$current_url" ]]; then
      log::error "The current kubeconfig points to ${current_url}, but the recorded run of ${JOB_NAME} used ${saved_url}."
      log::info "Switch the kubeconfig to ${saved_url} before running --cleanup."
      exit 1
    fi
  else
    if [[ -n "$saved_job" ]]; then
      log::warn "The last recorded run was ${saved_job}, not ${JOB_NAME}; cannot verify the target cluster."
    else
      log::warn "No run of ${JOB_NAME} was recorded; cannot verify the target cluster."
    fi
    log::info "Make sure the kubeconfig points at the cluster that holds the kept deployment."
  fi
  # The tester binding grants cluster-admin. Deleting it while the current
  # kubeconfig authenticates as that account would revoke the permission needed
  # to remove the namespaces, so refuse before changing anything.
  identity=$(kubectl auth whoami -o jsonpath='{.status.userInfo.username}' 2> /dev/null || true)
  if [[ -z "$identity" ]]; then
    log::warn "Could not determine the current Kubernetes identity; cleanup may fail if it uses the tester account."
  elif [[ "$identity" == "system:serviceaccount:rhdh-local-test:rhdh-local-tester" ]]; then
    log::error "The current kubeconfig authenticates as the rhdh-local-tester service account."
    log::info "Cleanup revokes that account's cluster-admin binding, so it could not finish."
    log::info "Switch to a kubeconfig with its own cluster-admin access to this cluster, then re-run --cleanup."
    exit 1
  fi
  if [[ "$saved_job" == "$JOB_NAME" ]]; then
    while IFS= read -r ns; do
      [[ -n "$ns" ]] && saved_namespaces+=("$ns")
    done < <(local_run::saved_namespaces || true)
    if [[ "${#saved_namespaces[@]}" -eq 2 ]]; then
      namespaces=("${saved_namespaces[0]}" "${saved_namespaces[1]}" rhdh-local-test rhdh-keycloak)
    fi
    kept_namespace=$(local_run::saved_kept_namespace || true)
    if [[ -n "$kept_namespace" && " ${namespaces[*]} " != *" ${kept_namespace} "* ]]; then
      namespaces+=("$kept_namespace")
    fi
  fi

  log::section "Removing kept K8s deployments"
  log::warn "This removes the shared test namespaces on the current cluster, including the Keycloak other local deployments may use."
  log::info "Namespace deletion waits for the load balancers to be released."

  if [[ "$CONTAINER_PLATFORM" == "eks" ]]; then
    eks_state=$(local_run::saved_eks_state) || state_rc=$?
    if [[ "$state_rc" -ne 0 ]]; then
      keep_state=true
      failures=$((failures + 1))
      log::error "Cannot read the trusted EKS hostname state from namespace rhdh-e2e-state."
      log::info "Keeping the state so a later --cleanup can retry; check the cluster access and re-run."
    else
      # The here-string adds the newline kubectl does not print, so read fills all fields.
      IFS=$'\t' read -r eks_domain eks_zone eks_cluster eks_lb <<< "$eks_state" || true
      if [[ -z "$eks_domain" ]]; then
        log::warn "No trusted EKS hostname state was recorded; Route53 cleanup needs the original run."
      fi
    fi
    # Capture the hostnames before the namespaces that own them are deleted: the
    # Route53 record is only released when it still points at one of the load
    # balancers, and the legacy fallback prints the ingress hosts as diagnostic hints.
    for ns in "${namespaces[@]}"; do
      while IFS= read -r host; do
        [[ -n "$host" ]] && alb_hosts+=("$host")
      done < <(kubectl get ingress --namespace="$ns" \
        -o jsonpath='{range .items[*]}{.status.loadBalancer.ingress[*].hostname}{"\n"}{end}' 2> /dev/null || true)
      while IFS= read -r host; do
        [[ -n "$host" ]] && ingress_hosts+=("$host")
      done < <(kubectl get ingress --namespace="$ns" \
        -o jsonpath='{range .items[*]}{.spec.rules[*].host}{"\n"}{end}' 2> /dev/null || true)
    done
    allowed_targets=("${alb_hosts[@]}")
    if [[ -n "$eks_lb" ]]; then
      allowed_targets+=("$eks_lb")
    fi
  fi

  # The binding is cluster-scoped and must go first: a caller-authenticated kubeconfig
  # may use the tester token, and deleting its namespace first invalidates the token.
  if ! output=$(kubectl delete clusterrolebinding rhdh-local-tester-binding --ignore-not-found 2>&1); then
    log::error "Cannot delete clusterrolebinding rhdh-local-tester-binding: ${output}"
    failures=$((failures + 1))
  elif [[ "$output" == *"deleted"* ]]; then
    log::info "Deleted clusterrolebinding rhdh-local-tester-binding"
    deleted=$((deleted + 1))
  fi

  for ns in "${namespaces[@]}"; do
    if ! output=$(kubectl get namespace "$ns" 2>&1); then
      if [[ "$output" == *"NotFound"* || "$output" == *"not found"* ]]; then
        log::info "Namespace ${ns} does not exist, nothing to delete"
      else
        log::error "Cannot read namespace ${ns}: ${output}"
        failures=$((failures + 1))
      fi
      continue
    fi
    log::info "Deleting namespace ${ns}"
    if kubectl delete namespace "$ns" --ignore-not-found --timeout=600s; then
      deleted=$((deleted + 1))
    else
      log::warn "Namespace ${ns} did not finish deleting; re-run --cleanup later."
      failures=$((failures + 1))
    fi
  done

  if [[ "$CONTAINER_PLATFORM" == "eks" ]]; then
    if [[ -n "$eks_domain" && -n "$eks_zone" && "$eks_cluster" == "$current_url" ]] \
      && eks_domain::hostname_is_slot "$eks_domain" "$eks_zone"; then
      local_run::release_route53_record "$eks_domain" "$eks_zone" "${allowed_targets[@]}" || eks_rc=$?
      case "$eks_rc" in
        0)
          log::info "Deleted Route53 record '${eks_domain}'"
          deleted=$((deleted + 1))
          ;;
        2) log::info "Route53 record '${eks_domain}' is already absent" ;;
        3)
          keep_state=true
          log::warn "Route53 record '${eks_domain}' does not point at this deployment; leaving it untouched."
          log::warn "Verify that the record belongs to this deployment before deleting it by hand."
          ;;
        *)
          keep_state=true
          failures=$((failures + 1))
          log::warn "Route53 record '${eks_domain}' could not be released; check the AWS credentials and re-run --cleanup."
          ;;
      esac
    else
      if [[ -n "$eks_domain" ]]; then
        # A remembered domain that was not released has to survive: deleting the state
        # namespace would make a later retry, or the manual DNS check, impossible.
        keep_state=true
        log::warn "The recorded Route53 hostname '${eks_domain}' was not released for this cluster; leaving any record untouched."
      elif [[ "$state_rc" -eq 0 ]]; then
        log::warn "No trusted EKS hostname state for this cluster; not deleting any Route53 record."
      fi
      for host in "${ingress_hosts[@]}"; do
        log::warn "Ingress '${host}' may have used a Route53 record; verify ownership before deleting anything."
      done
    fi
    if [[ "$keep_state" == "true" ]]; then
      log::warn "Keeping namespace rhdh-e2e-state so a later --cleanup can retry the Route53 deletion."
    elif kubectl get namespace rhdh-e2e-state > /dev/null 2>&1; then
      if kubectl delete namespace rhdh-e2e-state --ignore-not-found --timeout=600s; then
        deleted=$((deleted + 1))
      else
        failures=$((failures + 1))
      fi
    fi
  fi

  if [[ "$failures" -gt 0 ]]; then
    log::error "Cleanup finished with ${failures} failure(s); re-run --cleanup after fixing them."
    exit 1
  fi
  if [[ "$deleted" -eq 0 ]]; then
    log::warn "Nothing to delete on this cluster."
  else
    log::success "Kept K8s deployments removed"
  fi
}

# Only an executed script runs a deployment or the CLI; the unit tests source this
# file to call the helpers directly.
if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then
  return 0
fi

if [[ "${CLI_CLEANUP:-false}" == "true" ]]; then
  LAST_RUN_FILE="$SCRIPT_DIR/.local-test/last-run.env"
  JOB_NAME="${CLI_JOB_NAME:-}"
  CLEANUP_SAVED_JOB=""
  CLEANUP_SAVED_URL=""
  if [[ -f "$LAST_RUN_FILE" ]]; then
    CLEANUP_SAVED_JOB=$(sed -n 's/^JOB_NAME=//p' "$LAST_RUN_FILE" | head -1)
    CLEANUP_SAVED_URL=$(sed -n 's/^K8S_CLUSTER_URL=//p' "$LAST_RUN_FILE" | head -1)
    if [[ -z "$JOB_NAME" ]]; then
      JOB_NAME="$CLEANUP_SAVED_JOB"
    fi
  fi
  if [[ -z "$JOB_NAME" && -f "$RUN_CONFIG_FILE" ]]; then
    JOB_NAME=$(sed -n 's/^JOB_NAME="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' "$RUN_CONFIG_FILE" | head -1)
  fi
  if [[ -z "$JOB_NAME" ]]; then
    log::error "--cleanup needs a job name: pass -j or run once without --cleanup first."
    exit 1
  fi
  CONTAINER_PLATFORM=$(local_run::container_platform "$JOB_NAME")
  if [[ "$CONTAINER_PLATFORM" == "ocp" || "$CONTAINER_PLATFORM" == "osd-gcp" ]]; then
    log::error "--cleanup removes the kept K8s deployments; for ${CONTAINER_PLATFORM} jobs delete the namespaces with oc."
    log::info "Keycloak lives in namespace rhdh-keycloak."
    exit 1
  fi
  if [[ "$CONTAINER_PLATFORM" == "eks" ]]; then
    for cmd in aws jq; do
      if ! command -v "$cmd" > /dev/null 2>&1; then
        log::error "${cmd} is required to release the Route53 record of a kept EKS deployment."
        log::info "Install ${cmd} and re-run --cleanup."
        exit 1
      fi
    done
  fi
  local_run::cleanup_kept
  exit 0
fi

# ========== Prerequisites Check ==========
PREREQ_FAILED=false
MISSING_CMDS=""

# Check required binaries
# Note: kubectl is needed for AKS/EKS, oc is needed for OCP
for cmd in podman oc kubectl node jq curl rsync; do
  if ! command -v "$cmd" &> /dev/null; then
    MISSING_CMDS="$MISSING_CMDS $cmd"
    PREREQ_FAILED=true
  fi
done

# On macOS, podman runs inside a VM ("podman machine") that needs to be started
# and have enough resources. On Linux, podman runs natively -- no machine needed.
HOST_OS="$(uname -s)"
if [[ "$HOST_OS" == "Darwin" ]] && command -v podman &> /dev/null; then
  if ! command -v bc &> /dev/null; then
    MISSING_CMDS="$MISSING_CMDS bc"
    PREREQ_FAILED=true
  else
    PODMAN_RUNNING=$(podman machine list --format '{{.Name}} {{.Running}}' 2> /dev/null | grep -w "true" | head -1 || true)
    if [[ -z "$PODMAN_RUNNING" ]]; then
      log::error "No podman machine is running"
      log::info "  Run: podman machine start"
      PREREQ_FAILED=true
    else
      # Warn if memory or CPUs are low
      MACHINE_NAME=$(echo "$PODMAN_RUNNING" | awk '{print $1}')
      MACHINE_MEM=$(podman machine list --format '{{.Name}} {{.Memory}}' | grep "^${MACHINE_NAME}" | awk '{print $2}')
      MACHINE_CPUS=$(podman machine list --format '{{.Name}} {{.CPUs}}' | grep "^${MACHINE_NAME}" | awk '{print $2}')
      MEM_GB=$(echo "$MACHINE_MEM" | sed 's/GiB//' | sed 's/MiB//')
      if [[ "$MACHINE_MEM" == *"MiB"* ]] || [[ $(echo "$MEM_GB < 8" | bc -l) -eq 1 ]]; then
        log::warn "Podman machine '$MACHINE_NAME' has only $MACHINE_MEM RAM"
        log::info "  Recommend at least 8GB RAM and 4 CPUs for Playwright tests"
        log::info "  Run: podman machine stop $MACHINE_NAME && podman machine set $MACHINE_NAME --memory 8192 --cpus 4 && podman machine start $MACHINE_NAME"
      elif [[ "$MACHINE_CPUS" -lt 4 ]]; then
        log::warn "Podman machine '$MACHINE_NAME' has only $MACHINE_CPUS CPUs"
        log::info "  Recommend at least 8GB RAM and 4 CPUs for Playwright tests"
      fi
    fi
  fi
fi

# Note: Cluster login check happens after job selection (platform-specific)

if [[ -n "$MISSING_CMDS" ]]; then
  log::error "Missing required commands:$MISSING_CMDS"
  log::info "  Install missing tools:"
  if [[ "$HOST_OS" == "Darwin" ]]; then
    log::info "    brew install podman jq rsync openshift-cli kubernetes-cli"
    log::info "    (bc is pre-installed on macOS, install via 'brew install bc' if missing)"
    log::info "    brew install node"
  else
    log::info "    Install the missing tools using your package manager"
  fi
fi

if [[ "$PREREQ_FAILED" == "true" ]]; then
  exit 1
fi
local_secrets::preflight "$SCRIPT_DIR" "$SECRET_PROFILE" || exit 1

# ========== Interactive Configuration ==========
log::section "RHDH Local Test Runner"

# Check if CLI flags provide all required options (skip interactive mode)
CLI_MODE="false"
if [[ -n "$CLI_IMAGE_REPO" && -n "$CLI_TAG_NAME" ]]; then
  CLI_MODE="true"
  JOB_NAME="${CLI_JOB_NAME:-pull-ci-redhat-developer-rhdh-main-e2e-ocp-helm}"
  IMAGE_REGISTRY="${CLI_IMAGE_REGISTRY:-quay.io}"
  IMAGE_REPO="$CLI_IMAGE_REPO"
  TAG_NAME="$CLI_TAG_NAME"
  SKIP_TESTS="${CLI_SKIP_TESTS:-false}"
  DEPLOYMENT_TYPE="${CLI_DEPLOYMENT_TYPE:-all}"
  log::info "Using CLI flags (non-interactive mode)"
  echo ""
fi

# Check for previous configuration (only if not in CLI mode)
USE_PREVIOUS="false"
if [[ "$CLI_MODE" == "false" && -f "$RUN_CONFIG_FILE" ]]; then
  echo "Previous configuration found:"
  echo "----------------------------------------"
  # shellcheck source=/dev/null
  source "$RUN_CONFIG_FILE"
  # An explicit -d wins over the saved configuration.
  if [[ -n "${CLI_DEPLOYMENT_TYPE:-}" ]]; then
    DEPLOYMENT_TYPE="$CLI_DEPLOYMENT_TYPE"
  fi
  echo "  JOB_NAME:        $JOB_NAME"
  echo "  IMAGE:           ${IMAGE_REGISTRY}/${IMAGE_REPO}:${TAG_NAME}"
  echo "  SKIP_TESTS:      $SKIP_TESTS"
  echo "  DEPLOYMENT_TYPE: ${DEPLOYMENT_TYPE:-all}"
  echo "----------------------------------------"
  echo ""
  echo "Answer 'n' to change the job, image, deployment type, or run mode."
  read -r -p "Use previous configuration? [Y/n]: " use_prev_choice
  use_prev_choice=${use_prev_choice:-Y}
  if [[ "$use_prev_choice" =~ ^[Yy]$ ]]; then
    USE_PREVIOUS="true"
    echo ""
  fi
fi

if [[ "$CLI_MODE" == "false" && "$USE_PREVIOUS" == "false" ]]; then
  # Run mode selection (Deploy only is default for local debugging)
  echo "What do you want to run?"
  echo "  1) Deploy only (recommended for local headed debugging)"
  echo "  2) Deploy and run tests (headless mode, runs all tests)"
  echo ""
  read -r -p "Enter choice [1]: " run_choice
  run_choice=${run_choice:-1}

  case "$run_choice" in
    1) SKIP_TESTS="true" ;;
    2) SKIP_TESTS="false" ;;
    *) SKIP_TESTS="true" ;;
  esac
  echo ""

  # Job selection
  echo "Select test job to run:"
  echo "  1) OCP Helm PR tests (pull-ci-*-ocp-helm)"
  echo "  2) OCP Helm Nightly tests (*ocp*helm*nightly*)"
  echo "  3) OCP Operator Nightly (*ocp*operator*nightly*)"
  echo "  4) OCP Helm Upgrade (*ocp*helm*upgrade*nightly*)"
  echo "  5) AKS Helm Nightly (*aks*helm*nightly*)"
  echo "  6) EKS Helm Nightly (*eks*helm*nightly*)"
  echo "  7) GKE Helm Nightly (*gke*helm*nightly*)"
  echo "  8) OCP Disconnected Operator Nightly (*ocp*disconnected*operator*nightly*)"
  echo "  9) OCP Disconnected Helm Nightly (*ocp*disconnected*helm*nightly*)"
  echo " 10) OCP Helm Runtime + Localization Nightly (*ocp*helm*runtime*localization*nightly*)"
  echo " 11) OCP Operator Runtime Nightly (*ocp*operator*runtime*nightly*)"
  echo " 12) Custom job name"
  echo ""
  read -r -p "Enter choice [1]: " job_choice
  job_choice=${job_choice:-1}

  case "$job_choice" in
    1) JOB_NAME="pull-ci-redhat-developer-rhdh-main-e2e-ocp-helm" ;;
    2) JOB_NAME="periodic-ci-ocp-helm-nightly" ;;
    3) JOB_NAME="periodic-ci-ocp-operator-nightly" ;;
    4) JOB_NAME="periodic-ci-ocp-helm-upgrade-nightly" ;;
    5) JOB_NAME="periodic-ci-aks-helm-nightly" ;;
    6) JOB_NAME="periodic-ci-eks-helm-nightly" ;;
    7) JOB_NAME="periodic-ci-gke-helm-nightly" ;;
    8) JOB_NAME="periodic-ci-redhat-developer-rhdh-main-e2e-ocp-disconnected-operator-nightly" ;;
    9) JOB_NAME="periodic-ci-redhat-developer-rhdh-main-e2e-ocp-disconnected-helm-nightly" ;;
    10) JOB_NAME="periodic-ci-redhat-developer-rhdh-main-e2e-ocp-helm-runtime-localization-nightly" ;;
    11) JOB_NAME="periodic-ci-redhat-developer-rhdh-main-e2e-ocp-operator-runtime-nightly" ;;
    12)
      read -r -p "Enter custom JOB_NAME: " JOB_NAME
      ;;
    *) JOB_NAME="pull-ci-redhat-developer-rhdh-main-e2e-ocp-helm" ;;
  esac
  echo "JOB_NAME: $JOB_NAME"
  echo ""

  # Image selection - Downstream vs PR vs Released vs Custom
  echo "Select image type:"
  echo "  1) Downstream RHEL 9 image (quay.io/rhdh/rhdh-hub-rhel9)"
  echo "  2) Downstream RHEL 10 image (quay.io/rhdh/rhdh-hub-rhel10)"
  echo "  3) PR image (quay.io/rhdh-community/rhdh)"
  echo "  4) Released RHEL 9 image (registry.redhat.io/rhdh/rhdh-hub-rhel9)"
  echo "  5) Released RHEL 10 image (registry.redhat.io/rhdh/rhdh-hub-rhel10)"
  echo "  6) Custom registry image"
  echo ""
  read -r -p "Enter choice [2]: " image_type_choice
  image_type_choice=${image_type_choice:-2}

  case "$image_type_choice" in
    1)
      # Downstream RHEL 9 image
      IMAGE_REGISTRY="quay.io"
      IMAGE_REPO="rhdh/rhdh-hub-rhel9"
      echo ""
      echo "Select image tag (quay.io/rhdh/rhdh-hub-rhel9):"
      echo "  1) next (latest development build)"
      echo "  2) latest (latest stable release)"
      echo "  3) Release-specific tag (e.g., 1.5, 1.4)"
      echo ""
      read -r -p "Enter choice [1]: " tag_choice
      tag_choice=${tag_choice:-1}

      case "$tag_choice" in
        1) TAG_NAME="next" ;;
        2) TAG_NAME="latest" ;;
        3)
          read -r -p "Enter release tag (e.g., 1.5): " TAG_NAME
          ;;
        *) TAG_NAME="next" ;;
      esac
      ;;
    2)
      # Downstream RHEL 10 image
      IMAGE_REGISTRY="quay.io"
      IMAGE_REPO="rhdh/rhdh-hub-rhel10"
      echo ""
      echo "Select image tag (quay.io/rhdh/rhdh-hub-rhel10):"
      echo "  1) next (latest development build)"
      echo "  2) latest (latest stable release)"
      echo "  3) Release-specific tag (e.g., 2.1, 2.0)"
      echo ""
      read -r -p "Enter choice [1]: " tag_choice
      tag_choice=${tag_choice:-1}

      case "$tag_choice" in
        1) TAG_NAME="next" ;;
        2) TAG_NAME="latest" ;;
        3)
          read -r -p "Enter release tag (e.g., 2.1): " TAG_NAME
          ;;
        *) TAG_NAME="next" ;;
      esac
      ;;
    3)
      # PR image
      IMAGE_REGISTRY="quay.io"
      IMAGE_REPO="rhdh-community/rhdh"
      echo ""
      read -r -p "Enter PR number (quay.io/rhdh-community/rhdh:pr-<number>): " PR_NUMBER
      TAG_NAME="pr-${PR_NUMBER}"
      ;;
    4)
      # Released RHEL 9 image
      IMAGE_REGISTRY="registry.redhat.io"
      IMAGE_REPO="rhdh/rhdh-hub-rhel9"
      echo ""
      read -r -p "Enter version tag (e.g., 1.5, 1.4): " TAG_NAME
      ;;
    5)
      # Released RHEL 10 image
      IMAGE_REGISTRY="registry.redhat.io"
      IMAGE_REPO="rhdh/rhdh-hub-rhel10"
      echo ""
      read -r -p "Enter version tag (e.g., 2.1, 2.0): " TAG_NAME
      ;;
    6)
      # Custom registry image
      echo ""
      read -r -p "Enter image registry (e.g., registry.example.com): " IMAGE_REGISTRY
      read -r -p "Enter image repository (e.g., rhdh/rhdh-hub-rhel10): " IMAGE_REPO
      read -r -p "Enter image tag (e.g., 2.1): " TAG_NAME
      ;;
    *)
      IMAGE_REGISTRY="quay.io"
      IMAGE_REPO="rhdh/rhdh-hub-rhel10"
      TAG_NAME="next"
      ;;
  esac
  echo ""
  echo "Image: ${IMAGE_REGISTRY}/${IMAGE_REPO}:${TAG_NAME}"
  echo ""

  # Deployment type selection (K8s jobs only; AKS and GKE share one ingress).
  # An explicit -d skips the prompt and wins over the interactive default.
  if [[ -n "${CLI_DEPLOYMENT_TYPE:-}" ]]; then
    DEPLOYMENT_TYPE="$CLI_DEPLOYMENT_TYPE"
  elif [[ "$JOB_NAME" == *aks* || "$JOB_NAME" == *eks* || "$JOB_NAME" == *gke* ]]; then
    echo "Which deployment?"
    if [[ "$SKIP_TESTS" == "true" ]]; then
      echo "  1) Showcase - kept after the run (default)"
      echo "  2) Showcase RBAC - kept after the run"
      echo "  3) Both - deployed sequentially, then deleted (CI behaviour)"
      echo ""
      read -r -p "Enter choice [1]: " deployment_choice
      deployment_choice=${deployment_choice:-1}

      case "$deployment_choice" in
        2) DEPLOYMENT_TYPE="showcase-rbac" ;;
        3) DEPLOYMENT_TYPE="all" ;;
        *) DEPLOYMENT_TYPE="showcase" ;;
      esac
    else
      echo "  1) Both - sequential, deleted after the tests (default)"
      echo "  2) Showcase only - kept after the tests"
      echo "  3) Showcase RBAC only - kept after the tests"
      echo ""
      read -r -p "Enter choice [1]: " deployment_choice
      deployment_choice=${deployment_choice:-1}

      case "$deployment_choice" in
        2) DEPLOYMENT_TYPE="showcase" ;;
        3) DEPLOYMENT_TYPE="showcase-rbac" ;;
        *) DEPLOYMENT_TYPE="all" ;;
      esac
    fi
    echo ""
  else
    DEPLOYMENT_TYPE="all"
  fi
fi

DEPLOYMENT_TYPE="${DEPLOYMENT_TYPE:-all}"
deployment::validate || exit 1
if [[ "$DEPLOYMENT_TYPE" != "all" && "$JOB_NAME" != *aks* && "$JOB_NAME" != *eks* && "$JOB_NAME" != *gke* ]]; then
  log::error "-d/--deployment is only supported for K8s jobs (AKS, EKS, GKE): $JOB_NAME"
  exit 1
fi
if [[ ! "$JOB_NAME" =~ ^[A-Za-z0-9._-]+$ ]]; then
  log::error "Invalid JOB_NAME '${JOB_NAME}'. Expected letters, digits, dot, underscore or dash."
  exit 1
fi
if [[ ( "$JOB_NAME" == *ocp*runtime*nightly* || "$JOB_NAME" == *ocp*helm*localization*nightly* ) && "$SKIP_TESTS" == "true" ]]; then
  log::error "Runtime jobs deploy RHDH from Playwright. Omit -s or select 'Deploy and run tests' to run them."
  exit 1
fi

# Record the validated run for the next interactive run and for --cleanup without -j.
local_run::save_config
if [[ "$CLI_MODE" == "false" ]]; then
  echo "Configuration saved to: $RUN_CONFIG_FILE"
  echo ""
fi

# Verify image exists (only supported for quay.io)
if [[ "$IMAGE_REGISTRY" == "quay.io" ]]; then
  echo "Verifying image exists on quay.io..."
  IMAGE_CHECK_RESPONSE=$(curl -s "https://quay.io/api/v1/repository/${IMAGE_REPO}/tag/?specificTag=${TAG_NAME}")
  TAG_COUNT=$(echo "$IMAGE_CHECK_RESPONSE" | jq '.tags | length')

  if [[ "$TAG_COUNT" -eq 0 ]]; then
    log::error "Image ${IMAGE_REGISTRY}/${IMAGE_REPO}:${TAG_NAME} does not exist!"
    if [[ "$image_type_choice" == "2" ]]; then
      log::info "The PR image may not have been built yet."
      log::info "Check the PR build status or wait for the image to be pushed."
    fi
    exit 1
  fi
  log::success "Image verified: ${IMAGE_REGISTRY}/${IMAGE_REPO}:${TAG_NAME}"
else
  log::warn "Skipping image verification: not supported for registry '${IMAGE_REGISTRY}'"
fi

# Derive CONTAINER_PLATFORM from JOB_NAME
CONTAINER_PLATFORM=$(local_run::container_platform "$JOB_NAME")

# Host-side Playwright defaults: K8s jobs use Kubernetes-specific projects, and
# several tests only take the K8s path when IS_OPENSHIFT is explicitly false.
if [[ "$CONTAINER_PLATFORM" == "ocp" || "$CONTAINER_PLATFORM" == "osd-gcp" ]]; then
  HOST_IS_OPENSHIFT="true"
  # The projects follow the handler that JOB_NAME selects; single-project jobs
  # reuse their project for the RBAC commands.
  case "$JOB_NAME" in
    *disconnected*)
      HOST_PW_PROJECT_SHOWCASE="smoke-test"
      HOST_PW_PROJECT_RBAC="smoke-test"
      ;;
    *operator*)
      HOST_PW_PROJECT_SHOWCASE="showcase-operator"
      HOST_PW_PROJECT_RBAC="showcase-operator-rbac"
      ;;
    *upgrade*)
      HOST_PW_PROJECT_SHOWCASE="showcase-upgrade"
      HOST_PW_PROJECT_RBAC="showcase-upgrade"
      ;;
    *localization*)
      HOST_PW_PROJECT_SHOWCASE="showcase-localization-de"
      HOST_PW_PROJECT_RBAC="showcase-localization-de"
      log::info "Localization jobs run one project per locale: showcase-localization-de, -es, -fr, -it, -ja."
      ;;
    *fips*)
      HOST_PW_PROJECT_SHOWCASE="showcase-fips"
      HOST_PW_PROJECT_RBAC="showcase-fips"
      ;;
    *)
      HOST_PW_PROJECT_SHOWCASE="showcase"
      HOST_PW_PROJECT_RBAC="showcase-rbac"
      ;;
  esac
else
  HOST_IS_OPENSHIFT="false"
  HOST_PW_PROJECT_SHOWCASE="showcase-k8s"
  HOST_PW_PROJECT_RBAC="showcase-rbac-k8s"
fi

# Disconnected OCP local path: real OpenShift only; runner bootstraps MIRROR_* in-container.
DISCONNECTED="${DISCONNECTED:-false}"
LOCAL_DISCONNECTED="${LOCAL_DISCONNECTED:-}"
if [[ "$JOB_NAME" == *"disconnected"* ]]; then
  if [[ "$CONTAINER_PLATFORM" != "ocp" && "$CONTAINER_PLATFORM" != "osd-gcp" ]]; then
    log::error "Disconnected jobs require an OpenShift cluster (JOB_NAME=$JOB_NAME)."
    exit 1
  fi
  if ! oc whoami > /dev/null 2>&1; then
    log::error "Disconnected jobs require oc login to a live OpenShift cluster before local-run.sh."
    exit 1
  fi
  if ! oc get infrastructures.config.openshift.io cluster > /dev/null 2>&1; then
    log::error "Current kube context is not an OpenShift API (infrastructures.config.openshift.io missing)."
    exit 1
  fi
  DISCONNECTED="true"
  LOCAL_DISCONNECTED="1"
  log::info "Disconnected local mode: DISCONNECTED=true LOCAL_DISCONNECTED=1 (internal image registry)"
fi

log::section "Configuration Summary"
log::info "JOB_NAME:        $JOB_NAME"
log::info "PLATFORM:        $CONTAINER_PLATFORM"
log::info "IMAGE:           ${IMAGE_REGISTRY}/${IMAGE_REPO}:${TAG_NAME}"
log::info "SKIP_TESTS:      $SKIP_TESTS"
log::info "DEPLOYMENT_TYPE: $DEPLOYMENT_TYPE"
if [[ "${DISCONNECTED}" == "true" ]]; then
  log::info "DISCONNECTED / LOCAL_DISCONNECTED: ${DISCONNECTED} / ${LOCAL_DISCONNECTED}"
fi
echo ""
if [[ "$CLI_MODE" == "false" ]]; then
  read -r -p "Press Enter to continue or Ctrl+C to abort..."
  echo ""
fi

# Pull runner image (always attempt; fall back to local copy if pull fails)
log::section "Pulling runner container image"
if ! podman pull "$RUNNER_IMAGE"; then
  if podman image exists "$RUNNER_IMAGE" 2> /dev/null; then
    log::info "Pull failed but image exists locally: $RUNNER_IMAGE"
  else
    log::error "Failed to pull image and no local copy: $RUNNER_IMAGE"
    exit 1
  fi
fi

# Retrieve and validate the profile before the helper mutates cluster resources.
log::section "Loading secrets and starting local runner"
log::info "This will deploy RHDH to your cluster and run tests (if enabled)."
echo ""

# Create log file for container output
CONTAINER_LOG="$SCRIPT_DIR/.local-test/container.log"
mkdir -p "$(dirname "$CONTAINER_LOG")"
log::info "Container log: $CONTAINER_LOG"
echo ""

CONTAINER_EXIT_CODE=0
export CONTAINER_PLATFORM JOB_NAME IMAGE_REGISTRY IMAGE_REPO TAG_NAME
export SKIP_TESTS DEPLOYMENT_TYPE DISCONNECTED LOCAL_DISCONNECTED RUNNER_IMAGE
# Host-side cluster setup runs inside the secret stream, which drops every variable
# named after a secret. Keep the caller's cloud credentials for its kubeconfig auth
# plugins; the container still receives the profile values on the secret stream.
local_secrets::preserve_caller_environment "${RHDH_LOCAL_SECRETS_CALLER_VARIABLES[@]}"
# Cancellation signals every background job and waits for it to stop before
# releasing the checkout lock. Drain the log before reporting the result.
mkfifo "$RUN_LOCK_DIR/output"
tee "$CONTAINER_LOG" < "$RUN_LOCK_DIR/output" &
LOG_PID=$!
local_secrets::exec_with_stream "$SCRIPT_DIR" "$SECRET_PROFILE" \
  bash "$SCRIPT_DIR/local-run-container.sh" \
  > "$RUN_LOCK_DIR/output" 2>&1 &
wait "$!" || CONTAINER_EXIT_CODE=$?
wait "$LOG_PID"
LOG_PID=''

# Container has exited - show next steps
echo ""
log::section "Local Runner Finished - Back on Host"
log::info "You are now back on your host machine."
if [[ "$CONTAINER_PLATFORM" == "ocp" || "$CONTAINER_PLATFORM" == "osd-gcp" ]]; then
  log::info "You are still logged into the cluster via 'oc' CLI."
else
  log::info "You are still logged into the cluster via 'kubectl' CLI."
fi
echo ""

if [[ "$CONTAINER_EXIT_CODE" -ne 0 ]]; then
  log::error "Local runner failed during secret loading, cluster setup, or container execution (exit code: $CONTAINER_EXIT_CODE)."
  echo ""
  log::info "Troubleshooting:"
  echo "   - Container log: $CONTAINER_LOG"
  echo "   - Pod logs: e2e-tests/.local-test/rhdh/.local-test/artifact_dir/"
  if [[ "$CONTAINER_PLATFORM" == "ocp" || "$CONTAINER_PLATFORM" == "osd-gcp" ]]; then
    echo "   - Check cluster pods: oc get pods -A"
    echo "   - Check pod logs: oc logs <pod-name> -n <namespace>"
  else
    echo "   - Check cluster pods: kubectl get pods -A"
    echo "   - Check pod logs: kubectl logs <pod-name> -n <namespace>"
  fi
  echo ""
  exit $CONTAINER_EXIT_CODE
fi

# Print "<project> <url placeholder>" for the deployments this run left behind.
local_run::deployed_projects() {
  case "$DEPLOYMENT_TYPE" in
    showcase) echo "${HOST_PW_PROJECT_SHOWCASE} showcase-url" ;;
    showcase-rbac) echo "${HOST_PW_PROJECT_RBAC} rbac-url" ;;
    *)
      echo "${HOST_PW_PROJECT_SHOWCASE} showcase-url"
      if [[ "$HOST_PW_PROJECT_RBAC" != "$HOST_PW_PROJECT_SHOWCASE" ]]; then
        echo "${HOST_PW_PROJECT_RBAC} rbac-url"
      fi
      ;;
  esac
}

local_run::print_host_setup() {
  # The runner records the effective namespaces; fall back to the env_variables.sh
  # defaults (the handler fallbacks never apply because NAME_SPACE is already set).
  local namespace_showcase=showcase
  local namespace_rbac=showcase-rbac
  local saved=() ns
  while IFS= read -r ns; do
    [[ -n "$ns" ]] && saved+=("$ns")
  done < <(local_run::saved_namespaces || true)
  if [[ "${#saved[@]}" -eq 2 ]]; then
    namespace_showcase="${saved[0]}"
    namespace_rbac="${saved[1]}"
  fi
  log::info "Prepare host dependencies, namespaces, and cluster credentials:"
  echo "   yarn install"
  echo "   export IS_OPENSHIFT=${HOST_IS_OPENSHIFT} NAME_SPACE=${namespace_showcase} NAME_SPACE_RBAC=${namespace_rbac} NAME_SPACE_RUNTIME=showcase-runtime"
  if [[ "$CONTAINER_PLATFORM" == "ocp" || "$CONTAINER_PLATFORM" == "osd-gcp" ]]; then
    echo '   K8S_CLUSTER_URL="$(oc whoami --show-server)" && export K8S_CLUSTER_URL'
    echo '   K8S_CLUSTER_TOKEN="$(oc create token rhdh-local-tester -n rhdh-local-test --duration=8h)" && export K8S_CLUSTER_TOKEN'
  else
    echo '   K8S_CLUSTER_URL="$(kubectl config view --minify -o jsonpath="{.clusters[0].cluster.server}")" && export K8S_CLUSTER_URL'
    echo '   K8S_CLUSTER_TOKEN="$(kubectl create token rhdh-local-tester -n rhdh-local-test --duration=8h)" && export K8S_CLUSTER_TOKEN'
  fi
  echo ""
  log::info "Keycloak: namespace rhdh-keycloak is kept and reused on the next local run."
  log::info "  Realm changes are re-imported automatically; FORCE_KEYCLOAK_REDEPLOY=1 forces a clean redeploy."
  log::info "Bitwarden prerequisites: ../docs/e2e-tests/managing-e2e-secrets.md"
  echo ""
}

if [[ "$SKIP_TESTS" == "true" ]]; then
  log::section "Next Steps: Run Tests Locally (headed mode)"
  echo ""
  if [[ "$CONTAINER_PLATFORM" != "ocp" && "$CONTAINER_PLATFORM" != "osd-gcp" ]]; then
    if [[ "$DEPLOYMENT_TYPE" == "all" ]]; then
      log::warn "DEPLOYMENT_TYPE=all deletes both K8s deployments after the run; use -d showcase or -d showcase-rbac to keep one."
    else
      kept_namespace=$(local_run::saved_kept_namespace || true)
      if [[ -n "$kept_namespace" ]]; then
        log::info "Kept deployment: ${DEPLOYMENT_TYPE} in namespace ${kept_namespace}."
      else
        log::info "Kept deployment: ${DEPLOYMENT_TYPE} (namespace, and the EKS DNS record if any, are left in place)."
      fi
    fi
    log::info "Remove the kept namespaces and Keycloak when done: ./local-run.sh --cleanup -j ${JOB_NAME}"
    echo ""
  else
    log::info "Keycloak and the deployed namespaces stay on the cluster; delete them with oc when done."
    echo ""
  fi
  local_run::print_host_setup
  log::info "Useful Playwright commands:"
  echo ""
  echo "   # Run all tests for a project"
  echo "   BASE_URL=<showcase-url> ./local-test.sh -- --project=${HOST_PW_PROJECT_SHOWCASE} --headed"
  echo "   BASE_URL=<rbac-url> ./local-test.sh -- --project=${HOST_PW_PROJECT_RBAC} --headed"
  echo ""
  echo "   # Run a specific test file (use --workers=1 for sequential execution)"
  echo "   BASE_URL=<rbac-url> ./local-test.sh -- --project=${HOST_PW_PROJECT_RBAC} --headed --workers=1 playwright/e2e/audit-log/auditor-rbac.spec.ts"
  echo "   BASE_URL=<showcase-url> ./local-test.sh -- --project=${HOST_PW_PROJECT_SHOWCASE} --headed --workers=1 playwright/e2e/guest-signin-happy-path.spec.ts"
  echo ""
  echo "   # Run tests matching a pattern"
  echo "   BASE_URL=<rbac-url> ./local-test.sh -- --project=${HOST_PW_PROJECT_RBAC} --headed --workers=1 -g \"role-read\""
  echo "   BASE_URL=<showcase-url> ./local-test.sh -- --project=${HOST_PW_PROJECT_SHOWCASE} --headed --workers=1 -g \"Verify Profile is Guest\""
  echo ""
  echo "   # Interactive UI mode"
  echo "   BASE_URL=<showcase-url> ./local-test.sh -- --project=${HOST_PW_PROJECT_SHOWCASE} --ui"
  echo "   BASE_URL=<rbac-url> ./local-test.sh -- --project=${HOST_PW_PROJECT_RBAC} --ui"
  echo ""
  log::info "Host reports: npx playwright show-report playwright-report"
  echo ""
else
  log::section "Tests Completed"
  log::info "Test artifacts saved to: e2e-tests/.local-test/rhdh/.local-test/artifact_dir/"
  echo ""
  log::info "To view test reports:"
  while read -r project _; do
    echo "   npx playwright show-report .local-test/rhdh/.local-test/artifact_dir/${project}"
  done < <(local_run::deployed_projects)
  echo ""
  log::info "To re-run tests locally (headed mode):"
  local_run::print_host_setup
  while read -r project url; do
    echo "   BASE_URL=<${url}> ./local-test.sh -- --project=${project} --headed"
  done < <(local_run::deployed_projects)
  echo ""
fi

if [[ "$JOB_NAME" == pull-ci-*ocp*helm* ]]; then
  log::info "To reproduce the OCP Helm PR check on the host (CI workers and retries):"
  echo "   export JOB_NAME=\"$JOB_NAME\" IS_OPENSHIFT=true CONTAINER_PLATFORM=ocp"
  echo "   CI=true BASE_URL=<showcase-url> ./local-test.sh -- --project=${HOST_PW_PROJECT_SHOWCASE}"
  echo "   CI=true BASE_URL=<rbac-url> ./local-test.sh -- --project=${HOST_PW_PROJECT_RBAC}"
  echo "   # Add --retries=0 when investigating first-attempt failures."
  echo ""
fi
