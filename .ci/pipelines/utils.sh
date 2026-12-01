#!/bin/bash

# shellcheck source=.ci/pipelines/reporting.sh
source "${DIR}/reporting.sh"
# shellcheck source=.ci/pipelines/lib/log.sh
source "${DIR}/lib/log.sh"
# shellcheck source=.ci/pipelines/lib/common.sh
source "${DIR}/lib/common.sh"
# shellcheck source=.ci/pipelines/lib/operators.sh
source "${DIR}/lib/operators.sh"
# shellcheck source=.ci/pipelines/lib/k8s-wait.sh
source "${DIR}/lib/k8s-wait.sh"
# shellcheck source=.ci/pipelines/lib/helm.sh
source "${DIR}/lib/helm.sh"
# shellcheck source=.ci/pipelines/lib/namespace.sh
source "${DIR}/lib/namespace.sh"
# shellcheck source=.ci/pipelines/lib/config.sh
source "${DIR}/lib/config.sh"
# shellcheck source=.ci/pipelines/lib/testing.sh
source "${DIR}/lib/testing.sh"
# shellcheck source=.ci/pipelines/lib/keycloak.sh
source "${DIR}/lib/keycloak.sh"

# Constants
PIPELINES_OPERATOR_WEBHOOK="tekton-pipelines-webhook"

# Override GitHub App env vars (showcase and RBAC) with prefixed versions for the same pair index.
# Usage: override_github_app_env_with_prefix <PREFIX>
# Example: override_github_app_env_with_prefix 3
# Replaces GITHUB_APP_APP_ID (and CLIENT_ID, PRIVATE_KEY, CLIENT_SECRET, WEBHOOK_URL, WEBHOOK_SECRET) from _${PREFIX}.
# Replaces GITHUB_APP_APP_ID_RBAC (and same set with _RBAC) from _RBAC_${PREFIX}.
# If any of the prefixed vars is empty, leaves the original envs unchanged.
override_github_app_env_with_prefix() {
  local prefix="$1"
  [[ -n "${prefix}" ]] || return 0

  local app_id_var="GITHUB_APP_APP_ID_${prefix}"
  local client_id_var="GITHUB_APP_CLIENT_ID_${prefix}"
  local private_key_var="GITHUB_APP_PRIVATE_KEY_${prefix}"
  local client_secret_var="GITHUB_APP_CLIENT_SECRET_${prefix}"
  local webhook_url_var="GITHUB_APP_WEBHOOK_URL_${prefix}"
  local webhook_secret_var="GITHUB_APP_WEBHOOK_SECRET_${prefix}"

  local app_id_rbac_var="GITHUB_APP_APP_ID_RBAC_${prefix}"
  local client_id_rbac_var="GITHUB_APP_CLIENT_ID_RBAC_${prefix}"
  local private_key_rbac_var="GITHUB_APP_PRIVATE_KEY_RBAC_${prefix}"
  local client_secret_rbac_var="GITHUB_APP_CLIENT_SECRET_RBAC_${prefix}"
  local webhook_url_rbac_var="GITHUB_APP_WEBHOOK_URL_RBAC_${prefix}"
  local webhook_secret_rbac_var="GITHUB_APP_WEBHOOK_SECRET_RBAC_${prefix}"

  if [[ -n "${!app_id_var:-}" ]] && [[ -n "${!client_id_var:-}" ]] \
    && [[ -n "${!private_key_var:-}" ]] && [[ -n "${!client_secret_var:-}" ]] \
    && [[ -n "${!webhook_url_var:-}" ]] && [[ -n "${!webhook_secret_var:-}" ]]; then
    log::info "Overriding showcase env vars (GITHUB_APP_APP_ID, CLIENT_ID, PRIVATE_KEY, CLIENT_SECRET, WEBHOOK_URL, WEBHOOK_SECRET) with values from _${prefix}"
    GITHUB_APP_APP_ID="${!app_id_var}"
    GITHUB_APP_CLIENT_ID="${!client_id_var}"
    GITHUB_APP_PRIVATE_KEY="${!private_key_var}"
    GITHUB_APP_CLIENT_SECRET="${!client_secret_var}"
    GITHUB_APP_WEBHOOK_URL="${!webhook_url_var}"
    GITHUB_APP_WEBHOOK_SECRET="${!webhook_secret_var}"
    export GITHUB_APP_APP_ID GITHUB_APP_CLIENT_ID GITHUB_APP_PRIVATE_KEY GITHUB_APP_CLIENT_SECRET GITHUB_APP_WEBHOOK_URL GITHUB_APP_WEBHOOK_SECRET
  else
    log::info "Not overriding showcase GitHub App env vars with prefix ${prefix}: one or more of ${app_id_var}, ${client_id_var}, ${private_key_var}, ${client_secret_var}, ${webhook_url_var}, ${webhook_secret_var} is empty"
  fi

  if [[ -n "${!app_id_rbac_var:-}" ]] && [[ -n "${!client_id_rbac_var:-}" ]] \
    && [[ -n "${!private_key_rbac_var:-}" ]] && [[ -n "${!client_secret_rbac_var:-}" ]] \
    && [[ -n "${!webhook_url_rbac_var:-}" ]] && [[ -n "${!webhook_secret_rbac_var:-}" ]]; then
    log::info "Overriding RBAC env vars (GITHUB_APP_APP_ID_RBAC, CLIENT_ID_RBAC, PRIVATE_KEY_RBAC, CLIENT_SECRET_RBAC, WEBHOOK_URL_RBAC, WEBHOOK_SECRET_RBAC) with values from _RBAC_${prefix}"
    GITHUB_APP_APP_ID_RBAC="${!app_id_rbac_var}"
    GITHUB_APP_CLIENT_ID_RBAC="${!client_id_rbac_var}"
    GITHUB_APP_PRIVATE_KEY_RBAC="${!private_key_rbac_var}"
    GITHUB_APP_CLIENT_SECRET_RBAC="${!client_secret_rbac_var}"
    GITHUB_APP_WEBHOOK_URL_RBAC="${!webhook_url_rbac_var}"
    GITHUB_APP_WEBHOOK_SECRET_RBAC="${!webhook_secret_rbac_var}"
    export GITHUB_APP_APP_ID_RBAC GITHUB_APP_CLIENT_ID_RBAC GITHUB_APP_PRIVATE_KEY_RBAC GITHUB_APP_CLIENT_SECRET_RBAC GITHUB_APP_WEBHOOK_URL_RBAC GITHUB_APP_WEBHOOK_SECRET_RBAC
  else
    log::info "Not overriding RBAC GitHub App env vars with prefix ${prefix}: one or more of ${app_id_rbac_var}, ${client_id_rbac_var}, ${private_key_rbac_var}, ${client_secret_rbac_var}, ${webhook_url_rbac_var}, ${webhook_secret_rbac_var} is empty"
  fi
}

retrieve_pod_logs() {
  local pod_name=$1
  local container=$2
  local namespace=$3
  local log_timeout=${4:-5}
  local max_retries=${5:-3}
  local backoff=${6:-2}

  log::debug "Retrieving logs for container: $container"

  # Retry with backoff for transient kubectl failures
  local attempt
  for ((attempt = 1; attempt <= max_retries; attempt++)); do
    if timeout "${log_timeout}" kubectl logs "$pod_name" -c "$container" -n "$namespace" > "pod_logs/${pod_name}_${container}.log" 2> /dev/null; then
      break
    fi
    if ((attempt == max_retries)); then
      log::warn "logs for container $container not found or timed out after ${max_retries} attempts"
    else
      sleep $((backoff * attempt))
    fi
  done

  timeout "${log_timeout}" kubectl logs "$pod_name" -c "$container" -n "$namespace" --previous > "pod_logs/${pod_name}_${container}-previous.log" 2> /dev/null || {
    log::debug "Previous logs for container $container not found or timed out"
    rm -f "pod_logs/${pod_name}_${container}-previous.log"
  }
}

# Gather logs for a single pod (all init + regular containers).
# Designed to run as a background job for parallel collection.
_retrieve_all_logs_for_pod() {
  local pod_name=$1
  local namespace=$2
  log::debug "Retrieving logs for pod: $pod_name in namespace $namespace"

  local init_containers
  init_containers=$(kubectl get pod "$pod_name" -n "$namespace" -o jsonpath='{.spec.initContainers[*].name}' 2> /dev/null)
  for init_container in $init_containers; do
    retrieve_pod_logs "$pod_name" "$init_container" "$namespace"
  done

  local containers
  containers=$(kubectl get pod "$pod_name" -n "$namespace" -o jsonpath='{.spec.containers[*].name}' 2> /dev/null)
  for container in $containers; do
    retrieve_pod_logs "$pod_name" "$container" "$namespace"
  done
  return 0
}

save_all_pod_logs() {
  set +e
  local namespace=$1
  local artifacts_subdir="${2:-$namespace}"
  rm -rf pod_logs && mkdir -p pod_logs

  local pod_names
  if ! pod_names=$(kubectl get pods -n "$namespace" -o jsonpath='{.items[*].metadata.name}' 2> /dev/null); then
    log::warn "Failed to list pods in namespace $namespace — skipping pod log collection"
    set -e
    return 0
  fi

  # Gather logs from all pods in parallel
  local pids=()
  for pod_name in $pod_names; do
    _retrieve_all_logs_for_pod "$pod_name" "$namespace" &
    pids+=($!)
  done

  # Wait for all background log-gathering jobs
  for pid in "${pids[@]}"; do
    wait "$pid" 2> /dev/null || true
  done

  common::save_artifact "${artifacts_subdir}" "pod_logs/" "pod_logs" || true
  set -e
}

# Create the postgres-cred secret in a target namespace.
# Accepts key=value pairs as positional args for additional/override literals.
# Usage: create_postgres_cred_secret <namespace> <host> <password> [extra_key=value ...]
create_postgres_cred_secret() {
  local namespace=$1 host=$2 password=$3
  shift 3

  local -a extra_args=()
  for kv in "$@"; do
    extra_args+=(--from-literal="${kv}")
  done

  if ! oc create secret generic postgres-cred \
    --from-literal=POSTGRES_PASSWORD="${password}" \
    --from-literal=POSTGRES_PORT="5432" \
    --from-literal=POSTGRES_USER="rhdh" \
    --from-literal=POSTGRES_HOST="${host}" \
    --from-literal=PGSSLMODE="require" \
    --from-literal=NODE_EXTRA_CA_CERTS="/opt/app-root/src/postgres-crt.pem" \
    "${extra_args[@]}" \
    --dry-run=client -o yaml | oc apply -f - --namespace="${namespace}"; then
    log::error "Failed to apply PostgreSQL credentials to namespace ${namespace}"
    return 1
  fi
}

# Generate a CA and a server certificate for the external PostgreSQL Service.
# Usage: generate_external_postgres_certs <output_dir> <service_name> <namespace>
# Writes ca.crt, tls.crt and tls.key to output_dir.
generate_external_postgres_certs() {
  local out_dir=$1 service=$2 namespace=$3

  openssl ecparam -name prime256v1 -genkey -noout -out "${out_dir}/ca.key" || return 1
  openssl req -x509 -new -key "${out_dir}/ca.key" -sha256 -days 30 \
    -subj "/O=RHDH-CI/CN=RHDH CI external PostgreSQL CA" \
    -out "${out_dir}/ca.crt" || return 1

  openssl ecparam -name prime256v1 -genkey -noout -out "${out_dir}/tls.key" || return 1
  openssl req -new -key "${out_dir}/tls.key" -subj "/O=RHDH-CI/CN=${service}" \
    -out "${out_dir}/tls.csr" || return 1
  cat > "${out_dir}/tls_ext.cnf" << EOF
basicConstraints = CA:FALSE
keyUsage = critical, digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:${service}, DNS:${service}.${namespace}, DNS:${service}.${namespace}.svc, DNS:${service}.${namespace}.svc.cluster.local
EOF
  openssl x509 -req -in "${out_dir}/tls.csr" -CA "${out_dir}/ca.crt" -CAkey "${out_dir}/ca.key" \
    -CAcreateserial -days 30 -sha256 -extfile "${out_dir}/tls_ext.cnf" \
    -out "${out_dir}/tls.crt" || return 1
}

# Deploy the external PostgreSQL (registry.redhat.io/rhel9/postgresql-16) with TLS
# in NAME_SPACE_POSTGRES_DB and create the connection secrets in the given project.
configure_external_postgres_db() {
  local project=$1
  local db_name="postgress-external-db"
  local db_namespace="${NAME_SPACE_POSTGRES_DB}"
  local service="${db_name}-primary"
  local cert_secret="${db_name}-cluster-cert"
  local user_secret="${db_name}-pguser-rhdh"

  common::require_vars "NAME_SPACE_POSTGRES_DB" "REGISTRY_REDHAT_IO_SERVICE_ACCOUNT_DOCKERCONFIGJSON" || return 1

  local cert_dir
  cert_dir=$(mktemp -d)

  # The image is pulled from registry.redhat.io, which requires authentication.
  namespace::create_dockerconfigjson_secret "${db_namespace}" "rh-pull-secret" "${REGISTRY_REDHAT_IO_SERVICE_ACCOUNT_DOCKERCONFIGJSON}" || return 1

  # Reuse existing certificates and credentials so a second call in the same job
  # (release-1.10 reuses the database created for the RBAC instance when setting
  # up the runtime namespace) does not rotate the credentials of a running
  # database.
  if oc get secret "${cert_secret}" -n "${db_namespace}" &> /dev/null; then
    log::info "Reusing existing ${cert_secret} secret"
  else
    log::info "Generating TLS certificates for ${service}.${db_namespace}"
    if ! generate_external_postgres_certs "${cert_dir}" "${service}" "${db_namespace}"; then
      log::error "Failed to generate PostgreSQL TLS certificates"
      return 1
    fi
    if ! oc create secret generic "${cert_secret}" \
      --from-file=ca.crt="${cert_dir}/ca.crt" \
      --from-file=tls.crt="${cert_dir}/tls.crt" \
      --from-file=tls.key="${cert_dir}/tls.key" \
      --namespace="${db_namespace}"; then
      log::error "Failed to create ${cert_secret} secret"
      return 1
    fi
  fi

  if oc get secret "${user_secret}" -n "${db_namespace}" &> /dev/null; then
    log::info "Reusing existing ${user_secret} secret"
  elif ! oc create secret generic "${user_secret}" \
    --from-literal=user="rhdh" \
    --from-literal=password="$(openssl rand -hex 24)" \
    --from-literal=postgres-password="$(openssl rand -hex 24)" \
    --namespace="${db_namespace}"; then
    log::error "Failed to create ${user_secret} secret"
    return 1
  fi

  log::info "Deploying external PostgreSQL in namespace ${db_namespace}..."
  if ! oc apply -f "${DIR}/resources/postgres-db/postgres.yaml" --namespace="${db_namespace}"; then
    log::error "Failed to apply external PostgreSQL resources"
    return 1
  fi

  if ! oc rollout status "statefulset/${db_name}" -n "${db_namespace}" --timeout=10m; then
    log::error "External PostgreSQL did not become ready"
    oc get pods -n "${db_namespace}" -o wide || true
    oc describe pod "${db_name}-0" -n "${db_namespace}" || true
    oc logs "${db_name}-0" -n "${db_namespace}" --all-containers --tail=100 || true
    return 1
  fi

  # Copy the certificates to the RHDH namespace (mounted by the showcase-rbac Helm values)
  if ! oc extract "secret/${cert_secret}" -n "${db_namespace}" --to="${cert_dir}" --confirm > /dev/null; then
    log::error "Failed to extract certificates from ${cert_secret}"
    return 1
  fi

  if ! oc create secret generic "${cert_secret}" \
    --from-file=ca.crt="${cert_dir}/ca.crt" \
    --from-file=tls.crt="${cert_dir}/tls.crt" \
    --from-file=tls.key="${cert_dir}/tls.key" \
    --dry-run=client -o yaml | oc apply -f - --namespace="${project}"; then
    log::error "Failed to create cluster certificate secret"
    return 1
  fi

  # Create postgres-crt secret for Backstage deployment (Helm/Operator)
  # This secret is referenced by rhdh-start-runtime.yaml and values-showcase-postgres.yaml
  if ! oc create secret generic postgres-crt \
    --from-file=postgres-crt.pem="${cert_dir}/ca.crt" \
    --dry-run=client -o yaml | oc apply -f - --namespace="${project}"; then
    log::error "Failed to create postgres-crt secret"
    return 1
  fi
  rm -rf "${cert_dir}"

  local pg_password pg_host
  if ! pg_password=$(oc get secret "${user_secret}" -n "${db_namespace}" -o go-template='{{.data.password | base64decode}}') \
    || [[ -z "${pg_password}" ]]; then
    log::error "Failed to read the password from ${user_secret}"
    return 1
  fi
  pg_host="${service}.${db_namespace}.svc.cluster.local"

  create_postgres_cred_secret "${project}" "${pg_host}" "${pg_password}" || return 1

  log::success "External PostgreSQL database configured successfully!"
}

apply_yaml_files() {
  local dir=$1
  local project=$2
  local rhdh_base_url=$3
  log::info "Applying YAML files to namespace ${project}"

  # Create temporary directory for namespace-patched YAMLs (parallel-deployment safe)
  local tmpdir
  tmpdir=$(mktemp -d "${TMPDIR:-/tmp}/apply-yaml-${project}-XXXXXX")

  # Copy and patch YAML files that need namespace substitution
  local files=(
    "$dir/resources/service_account/service-account-rhdh.yaml"
    "$dir/resources/cluster_role_binding/cluster-role-binding-k8s.yaml"
    "$dir/resources/cluster_role/cluster-role-k8s.yaml"
  )

  for file in "${files[@]}"; do
    local basename
    basename=$(basename "$file")
    sed "s/namespace:.*/namespace: ${project}/g" "$file" > "${tmpdir}/${basename}"
  done

  DH_TARGET_URL=$(common::base64_encode "test-backstage-customization-provider-${project}.${K8S_CLUSTER_ROUTER_BASE}")
  RHDH_BASE_URL=$(common::base64_encode "$rhdh_base_url")
  RHDH_BASE_URL_HTTP=$(common::base64_encode "${rhdh_base_url/https/http}")
  export DH_TARGET_URL RHDH_BASE_URL RHDH_BASE_URL_HTTP

  # Apply YAMLs from tmpdir (patched) or original location (no patch needed)
  oc apply -f "${tmpdir}/service-account-rhdh.yaml" --namespace="${project}"
  oc apply -f "$dir/auth/service-account-rhdh-secret.yaml" --namespace="${project}"

  oc apply -f "${tmpdir}/cluster-role-k8s.yaml" --namespace="${project}"
  oc apply -f "${tmpdir}/cluster-role-binding-k8s.yaml" --namespace="${project}"

  envsubst < "${DIR}/auth/secrets-rhdh-secrets.yaml" | oc apply --namespace="${project}" -f -

  # Select the configuration file based on the namespace or job
  config_file=$(config::select_config_map_file "$project" "$dir")
  # Apply the ConfigMap with the correct file
  config::create_app_config_map "$config_file" "$project"

  common::create_configmap_from_file "dynamic-plugins-config" "$project" \
    "dynamic-plugins-config.yaml" "$dir/resources/config_map/dynamic-plugins-config.yaml"

  common::create_configmap_from_files "rbac-policy" "$project" \
    "rbac-policy.csv=$dir/resources/config_map/rbac-policy.csv" \
    "conditional-policies.yaml=$dir/resources/config_map/conditional-policies.yaml"

  rm -rf "${tmpdir}"
}

deploy_test_backstage_customization_provider() {
  local project=$1
  log::info "Deploying test-backstage-customization-provider in namespace ${project}"

  # Check if the buildconfig already exists
  if ! oc get buildconfig test-backstage-customization-provider -n "${project}" > /dev/null 2>&1; then
    # Get latest nodejs UBI9 tag from cluster, fallback to 18-ubi8
    local nodejs_tag
    nodejs_tag=$(oc get imagestream nodejs -n openshift -o jsonpath='{.spec.tags[*].name}' 2> /dev/null \
      | tr ' ' '\n' | grep -E '^[0-9]+-ubi9$' | sort -t'-' -k1 -n | tail -1)
    nodejs_tag="${nodejs_tag:-18-ubi8}"
    log::info "Creating new app for test-backstage-customization-provider using nodejs:${nodejs_tag}"
    oc new-app "openshift/nodejs:${nodejs_tag}~https://github.com/janus-qe/test-backstage-customization-provider" --namespace="${project}"
  else
    log::warn "BuildConfig for test-backstage-customization-provider already exists in ${project}. Skipping new-app creation."
  fi

  log::info "Exposing service for test-backstage-customization-provider"
  oc expose svc/test-backstage-customization-provider --namespace="${project}"
}

deploy_redis_cache() {
  local namespace=$1
  envsubst < "$DIR/resources/redis-cache/redis-secret.yaml" | oc apply --namespace="${namespace}" -f -
  oc apply -f "$DIR/resources/redis-cache/redis-deployment.yaml" --namespace="${namespace}"
}

# OLM Functions - Delegate to lib/operators.sh
install_olm() { operator::install_olm "$@"; }
uninstall_olm() { operator::uninstall_olm "$@"; }

# ==============================================================================
# Cluster Setup Functions
# These functions configure the cluster for different deployment types
# ==============================================================================

cluster_setup_ocp_helm() {
  operator::install_pipelines

  # Wait for OpenShift Pipelines to be ready before proceeding
  log::info "Waiting for OpenShift Pipelines to be ready..."
  k8s_wait::deployment "${OPERATOR_NAMESPACE}" "pipelines" 30 10 || return 1
  k8s_wait::endpoint "${PIPELINES_OPERATOR_WEBHOOK}" "openshift-pipelines" 1800 10 || return 1
}

cluster_setup_ocp_operator() {
  operator::install_pipelines

  # Wait for OpenShift Pipelines to be ready before proceeding
  log::info "Waiting for OpenShift Pipelines to be ready..."
  k8s_wait::deployment "${OPERATOR_NAMESPACE}" "pipelines" 30 10 || return 1
  k8s_wait::endpoint "${PIPELINES_OPERATOR_WEBHOOK}" "openshift-pipelines" 1800 10 || return 1
}

cluster_setup_k8s_operator() {
  operator::install_olm
  # Install Tekton Pipelines for K8s deployments (AKS/EKS/GKE) for topology tests to work
  operator::install_tekton
}

cluster_setup_k8s_helm() {
  # Install Tekton Pipelines for K8s deployments (AKS/EKS/GKE) for topology tests to work
  log::info "Installing Tekton Pipelines for K8s Helm deployment"
  # operator::install_olm
  operator::install_tekton
}

# ==============================================================================
# FUTURE MODULE: lib/deploy.sh (not to be confused with lib/test-run-tracker.sh)
# Functions: base_deployment, rbac_deployment, initiate_deployments,
#            base_deployment_osd_gcp, rbac_deployment_osd_gcp, initiate_deployments_osd_gcp,
#            initiate_upgrade_base_deployments, initiate_upgrade_deployments,
#            initiate_runtime_deployment, initiate_sanity_plugin_checks_deployment,
#            apply_yaml_files, deploy_test_backstage_customization_provider,
#            deploy_redis_cache, configure_external_postgres_db
# ==============================================================================

base_deployment() {
  common::require_vars "RELEASE_NAME" "TAG_NAME" "IMAGE_REGISTRY" "IMAGE_REPO" "K8S_CLUSTER_ROUTER_BASE" || return 1
  local artifacts_subdir=$1

  namespace::configure "${NAME_SPACE}"

  deploy_redis_cache "${NAME_SPACE}"

  cd "${DIR}"
  local rhdh_base_url="https://${RELEASE_NAME}-developer-hub-${NAME_SPACE}.${K8S_CLUSTER_ROUTER_BASE}"
  apply_yaml_files "${DIR}" "${NAME_SPACE}" "${rhdh_base_url}"
  log::info "Deploying image from repository: ${IMAGE_REGISTRY}/${IMAGE_REPO}, TAG_NAME: ${TAG_NAME}, in NAME_SPACE: ${NAME_SPACE}"
  helm::install "${RELEASE_NAME}" "${NAME_SPACE}" "${HELM_CHART_VALUE_FILE_NAME}"
}

rbac_deployment() {
  common::require_vars "RELEASE_NAME_RBAC" "TAG_NAME" "IMAGE_REGISTRY" "IMAGE_REPO" "K8S_CLUSTER_ROUTER_BASE" || return 1
  local artifacts_subdir=$1

  namespace::configure "${NAME_SPACE_POSTGRES_DB}"
  namespace::configure "${NAME_SPACE_RBAC}"
  # Waits for the StatefulSet rollout, so the RBAC instance can connect immediately
  configure_external_postgres_db "${NAME_SPACE_RBAC}" || return 1

  # Initiate rbac instance deployment.
  local rbac_rhdh_base_url="https://${RELEASE_NAME_RBAC}-developer-hub-${NAME_SPACE_RBAC}.${K8S_CLUSTER_ROUTER_BASE}"
  apply_yaml_files "${DIR}" "${NAME_SPACE_RBAC}" "${rbac_rhdh_base_url}"
  log::info "Deploying image from repository: ${IMAGE_REGISTRY}/${IMAGE_REPO}, TAG_NAME: ${TAG_NAME}, in NAME_SPACE: ${RELEASE_NAME_RBAC}"
  helm::install "${RELEASE_NAME_RBAC}" "${NAME_SPACE_RBAC}" "${HELM_CHART_RBAC_VALUE_FILE_NAME}"
}

# Run base_deployment and rbac_deployment in parallel.
# Both target disjoint namespaces (NAME_SPACE vs NAME_SPACE_RBAC + NAME_SPACE_POSTGRES_DB)
# so there is no resource conflict. Overlapping the two helm upgrades and their
# internal readiness waits saves ~3-5 min of wall-clock time on CI.
#
# Args:
#   $1 - base_fn: function name for the base deployment
#   $2 - base_arg: artifacts_subdir passed to base_fn
#   $3 - rbac_fn: function name for the RBAC deployment
#   $4 - rbac_arg: artifacts_subdir passed to rbac_fn
#
# Returns:
#   0 if both deployments succeed
#   1 if either (or both) fail — failures are always reported individually
#
# Requires:
#   NAME_SPACE and NAME_SPACE_RBAC must be different to avoid resource conflicts
_run_parallel_deployments() {
  local base_fn=$1
  local base_arg=$2
  local rbac_fn=$3
  local rbac_arg=$4

  # Validate that namespaces are disjoint to prevent race conditions
  if [[ "${NAME_SPACE:-}" == "${NAME_SPACE_RBAC:-}" ]] || [[ -z "${NAME_SPACE:-}" ]] || [[ -z "${NAME_SPACE_RBAC:-}" ]]; then
    log::error "NAME_SPACE ('${NAME_SPACE:-}') and NAME_SPACE_RBAC ('${NAME_SPACE_RBAC:-}') must be different and non-empty for parallel deployment"
    return 1
  fi

  log::section "Starting parallel deployments: base + RBAC"
  log::info "Base namespace: ${NAME_SPACE}, RBAC namespace: ${NAME_SPACE_RBAC}"

  "${base_fn}" "${base_arg}" &
  local base_pid=$!
  log::info "Base deployment started in background (PID: ${base_pid})"

  "${rbac_fn}" "${rbac_arg}" &
  local rbac_pid=$!
  log::info "RBAC deployment started in background (PID: ${rbac_pid})"

  local base_rc=0 rbac_rc=0
  wait "${base_pid}" || base_rc=$?
  wait "${rbac_pid}" || rbac_rc=$?
  log::section "Parallel deployments finished — evaluating results"

  if [[ ${base_rc} -eq 0 ]]; then
    log::success "Base deployment completed"
  else
    log::error "Base deployment failed (exit code: ${base_rc})"
  fi
  if [[ ${rbac_rc} -eq 0 ]]; then
    log::success "RBAC deployment completed"
  else
    log::error "RBAC deployment failed (exit code: ${rbac_rc})"
  fi

  if [[ ${base_rc} -ne 0 || ${rbac_rc} -ne 0 ]]; then
    return 1
  fi
  return 0
}

initiate_deployments() {
  local base_artifacts_subdir=$1
  local rbac_artifacts_subdir=$2

  cd "${DIR}"
  _run_parallel_deployments \
    base_deployment "${base_artifacts_subdir}" \
    rbac_deployment "${rbac_artifacts_subdir}"
}

# OSD-GCP specific deployment functions that merge diff files
base_deployment_osd_gcp() {
  common::require_vars "RELEASE_NAME" "TAG_NAME" "IMAGE_REGISTRY" "IMAGE_REPO" "K8S_CLUSTER_ROUTER_BASE" || return 1
  local artifacts_subdir=$1

  namespace::configure "${NAME_SPACE}"

  deploy_redis_cache "${NAME_SPACE}"

  cd "${DIR}"
  local rhdh_base_url="https://${RELEASE_NAME}-developer-hub-${NAME_SPACE}.${K8S_CLUSTER_ROUTER_BASE}"
  apply_yaml_files "${DIR}" "${NAME_SPACE}" "${rhdh_base_url}"

  log::info "Deploying image from repository: ${IMAGE_REGISTRY}/${IMAGE_REPO}, TAG_NAME: ${TAG_NAME}, in NAME_SPACE: ${NAME_SPACE}"

  helm::install "${RELEASE_NAME}" "${NAME_SPACE}" "${HELM_CHART_VALUE_FILE_NAME}"
}

rbac_deployment_osd_gcp() {
  common::require_vars "RELEASE_NAME_RBAC" "TAG_NAME" "IMAGE_REGISTRY" "IMAGE_REPO" "K8S_CLUSTER_ROUTER_BASE" || return 1
  local artifacts_subdir=$1

  namespace::configure "${NAME_SPACE_POSTGRES_DB}"
  namespace::configure "${NAME_SPACE_RBAC}"
  configure_external_postgres_db "${NAME_SPACE_RBAC}" || return 1

  # Initiate rbac instance deployment.
  local rbac_rhdh_base_url="https://${RELEASE_NAME_RBAC}-developer-hub-${NAME_SPACE_RBAC}.${K8S_CLUSTER_ROUTER_BASE}"
  apply_yaml_files "${DIR}" "${NAME_SPACE_RBAC}" "${rbac_rhdh_base_url}"

  log::info "Deploying image from repository: ${IMAGE_REGISTRY}/${IMAGE_REPO}, TAG_NAME: ${TAG_NAME}, in NAME_SPACE: ${RELEASE_NAME_RBAC}"

  helm::install "${RELEASE_NAME_RBAC}" "${NAME_SPACE_RBAC}" "${HELM_CHART_RBAC_VALUE_FILE_NAME}"
}

initiate_deployments_osd_gcp() {
  local base_artifacts_subdir=$1
  local rbac_artifacts_subdir=$2

  cd "${DIR}"
  _run_parallel_deployments \
    base_deployment_osd_gcp "${base_artifacts_subdir}" \
    rbac_deployment_osd_gcp "${rbac_artifacts_subdir}"
}

# install base RHDH deployment before upgrade
initiate_upgrade_base_deployments() {
  local release_name=$1
  local namespace=$2
  local url=$3

  log::info "Initiating base RHDH deployment before upgrade"

  test_run_tracker::register "$namespace"
  test_run_tracker::mark_deploy_success

  namespace::configure "${namespace}"

  deploy_redis_cache "${namespace}"

  cd "${DIR}" || return 1

  apply_yaml_files "${DIR}" "${namespace}" "${url}"
  log::info "Deploying image from base repository: ${IMAGE_REGISTRY}/${IMAGE_REPO_BASE}, TAG_NAME_BASE: ${TAG_NAME_BASE}, in NAME_SPACE: ${namespace}"

  # Get dynamic value file path based on previous release version
  local previous_release_value_file
  previous_release_value_file=$(helm::get_previous_release_values "showcase")
  echo "Using dynamic value file: ${previous_release_value_file}"

  # Disable orchestrator to prevent the chart's sonataflows.yaml template from
  # running a `lookup` for the SonataFlowPlatform CRD, which fails when the
  # SonataFlow operator is not installed on the cluster.
  helm upgrade -i "${release_name}" -n "${namespace}" \
    "${HELM_CHART_URL}" --version "${CHART_VERSION_BASE}" \
    -f "${previous_release_value_file}" \
    --set global.clusterRouterBase="${K8S_CLUSTER_ROUTER_BASE}" \
    --set upstream.backstage.image.registry="${IMAGE_REGISTRY}" \
    --set upstream.backstage.image.repository="${IMAGE_REPO_BASE}" \
    --set upstream.backstage.image.tag="${TAG_NAME_BASE}" \
    --set orchestrator.enabled=false
}

initiate_upgrade_deployments() {
  local _release_name=$1 # unused, kept for interface compatibility
  local namespace=$2
  local _url=$3 # unused, kept for interface compatibility
  local wait_upgrade="10m"

  log::info "Initiating upgrade deployment"
  cd "${DIR}" || return 1

  log::info "Deploying image from repository: ${IMAGE_REGISTRY}/${IMAGE_REPO}, TAG_NAME: ${TAG_NAME}, in NAME_SPACE: ${NAME_SPACE}"

  helm upgrade -i "${RELEASE_NAME}" -n "${NAME_SPACE}" \
    "${HELM_CHART_URL}" --version "${CHART_VERSION}" \
    -f "${DIR}/value_files/${HELM_CHART_VALUE_FILE_NAME}" \
    --set global.clusterRouterBase="${K8S_CLUSTER_ROUTER_BASE}" \
    --set upstream.backstage.image.registry="${IMAGE_REGISTRY}" \
    --set upstream.backstage.image.repository="${IMAGE_REPO}" \
    --set upstream.backstage.image.tag="${TAG_NAME}" \
    --wait --timeout=${wait_upgrade}

  oc get pods -n "${namespace}"
  save_all_pod_logs "$namespace"
}

initiate_runtime_deployment() {
  local release_name=$1
  local namespace=$2
  namespace::configure "${namespace}"
  helm::uninstall "${namespace}" "${release_name}"

  oc apply -f "$DIR/resources/postgres-db/dynamic-plugins-root-PVC.yaml" -n "${namespace}"

  # shellcheck disable=SC2046
  helm upgrade -i "${release_name}" -n "${namespace}" \
    "${HELM_CHART_URL}" --version "${CHART_VERSION}" \
    -f "$DIR/resources/postgres-db/values-showcase-postgres.yaml" \
    --set global.clusterRouterBase="${K8S_CLUSTER_ROUTER_BASE}" \
    $(helm::get_image_params)
}

initiate_sanity_plugin_checks_deployment() {
  local release_name=$1
  local name_space_sanity_plugins_check=$2
  local sanity_plugins_url=$3
  local artifacts_subdir=$4

  namespace::configure "${name_space_sanity_plugins_check}"
  helm::uninstall "${name_space_sanity_plugins_check}" "${release_name}"
  deploy_redis_cache "${name_space_sanity_plugins_check}"
  apply_yaml_files "${DIR}" "${name_space_sanity_plugins_check}" "${sanity_plugins_url}"
  helm::merge_values "overwrite" "${DIR}/value_files/${HELM_CHART_VALUE_FILE_NAME}" "${DIR}/value_files/${HELM_CHART_SANITY_PLUGINS_DIFF_VALUE_FILE_NAME}" "/tmp/${HELM_CHART_SANITY_PLUGINS_MERGED_VALUE_FILE_NAME}"
  common::save_artifact "${artifacts_subdir}" "/tmp/${HELM_CHART_SANITY_PLUGINS_MERGED_VALUE_FILE_NAME}" || true
  # shellcheck disable=SC2046
  helm upgrade -i "${release_name}" -n "${name_space_sanity_plugins_check}" \
    "${HELM_CHART_URL}" --version "${CHART_VERSION}" \
    -f "/tmp/${HELM_CHART_SANITY_PLUGINS_MERGED_VALUE_FILE_NAME}" \
    --set global.clusterRouterBase="${K8S_CLUSTER_ROUTER_BASE}" \
    $(helm::get_image_params)
}

# ==============================================================================
# Common Functions - Delegate to lib/common.sh
# ==============================================================================
is_openshift() {
  oc get routes.route.openshift.io &> /dev/null || kubectl get routes.route.openshift.io &> /dev/null
}

# Helper function to wait for backstage resource to exist in namespace
wait_for_backstage_resource() {
  local namespace=$1
  local max_attempts=40 # 40 attempts * 15 seconds = 10 minutes
  local sleep_interval=15

  log::info "Waiting for backstage resource to exist in namespace: $namespace"

  if ! common::poll_until \
    "[[ \$(oc get backstage -n '$namespace' -o json | jq '.items | length') -gt 0 ]]" \
    "$max_attempts" "$sleep_interval" \
    "Backstage resource found in namespace: $namespace"; then
    log::error "Error: No backstage resource found after 10 minutes"
    return 1
  fi
  return 0
}
