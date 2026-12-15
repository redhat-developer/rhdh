#!/bin/bash

if [[ -n "${OPERATOR_INSTALL_METHODS_SOURCED:-}" ]]; then
  return 0
fi
readonly OPERATOR_INSTALL_METHODS_SOURCED=1

# shellcheck source=.ci/pipelines/lib/log.sh
source "$DIR"/lib/log.sh
# shellcheck source=.ci/pipelines/utils.sh
source "$DIR"/utils.sh

# rhdh-operator ref the installer script is fetched from. Empty means the
# release branch head; set it to a commit only to verify an unmerged installer
# change. Pinned to the rhdh-operator#4329 commit, which resolves the arch-less
# multi-arch IIB tags that the operator jobs on every platform use.
: "${OPERATOR_INSTALLER_REF:=341f1c82842ce0d000a879a5575adfcc354d56ff}"

# The install script patches the cluster image registry to expose it and
# immediately reads the default-route, which OpenShift takes a few seconds to
# create — a known race (RHDHBUGS-3758). Expose the registry up front and wait
# for the route so the script's own read finds it. Warn-only on timeout: the
# install retry still gets its chance.
ensure_registry_default_route() {
  if [[ "${IS_OPENSHIFT}" != "true" ]]; then
    return 0
  fi
  # The installer also disables redirects, which rolls the registry Deployment.
  # Apply both settings before probing so its first login cannot hit that rollout.
  if ! oc patch configs.imageregistry.operator.openshift.io/cluster --type=merge -p '{"spec":{"defaultRoute":true,"disableRedirect":true}}'; then
    log::warn "Could not patch the image registry to expose the default route"
    return 0
  fi
  local registry_host=""
  for _ in $(seq 1 24); do
    registry_host=$(oc get route default-route -n openshift-image-registry -o jsonpath='{.spec.host}' 2> /dev/null || true)
    if [[ -n "$registry_host" ]]; then
      break
    fi
    sleep 5
  done
  if [[ -z "$registry_host" ]]; then
    log::warn "Image registry default-route did not appear within 120s; continuing"
    return 0
  fi
  # The Route object existing is not enough: right after creation the router/
  # registry data path can still refuse uploads (EOF on blob push,
  # RHDHBUGS-3759). Probe the registry API through the route until it answers.
  local code=""
  for _ in $(seq 1 24); do
    code=$(curl -ks -o /dev/null -w '%{http_code}' --max-time 10 "https://${registry_host}/v2/" || true)
    if [[ "$code" == "200" || "$code" == "401" ]]; then
      log::info "Image registry is serving through the default route"
      return 0
    fi
    sleep 5
  done
  log::warn "Image registry route is not serving yet (last HTTP status: ${code:-none}); continuing"
}

install_rhdh_operator() {
  local namespace=$1
  local max_attempts=$2

  namespace::configure "$namespace"

  if [[ -z "${IS_OPENSHIFT}" || "${IS_OPENSHIFT}" == "false" ]]; then
    namespace::setup_image_pull_secret "rhdh-operator" "rh-pull-secret" "${REGISTRY_REDHAT_IO_SERVICE_ACCOUNT_DOCKERCONFIGJSON}"
  fi
  # Note: The operator is always installed from quay.io/rhdh/iib regardless of IMAGE_REGISTRY.
  # The install-rhdh-catalog-source.sh script from the rhdh-operator repo has quay.io hardcoded
  # as the IIB image source. IMAGE_REGISTRY only affects the RHDH application image, not the operator.
  if [[ "${IMAGE_REGISTRY}" != "quay.io" ]]; then
    log::warn "IMAGE_REGISTRY is set to '${IMAGE_REGISTRY}', but the RHDH operator is always installed from quay.io/rhdh/iib"
  fi

  rm -f /tmp/install-rhdh-catalog-source.sh
  local installer_ref="${OPERATOR_INSTALLER_REF:-refs/heads/${RELEASE_BRANCH_NAME}}"
  log::info "Downloading install-rhdh-catalog-source.sh from rhdh-operator ref '${installer_ref}'"
  if ! curl -fL -o /tmp/install-rhdh-catalog-source.sh "https://raw.githubusercontent.com/redhat-developer/rhdh-operator/${installer_ref}/.rhdh/scripts/install-rhdh-catalog-source.sh"; then
    log::error "Failed to download install-rhdh-catalog-source.sh from rhdh-operator ref '${installer_ref}'"
    return 1
  fi
  chmod +x /tmp/install-rhdh-catalog-source.sh

  ensure_registry_default_route

  if [[ "$RELEASE_VERSION" == "next" ]]; then
    log::info "Installing RHDH operator with '--next' flag"
    # --olm-version v0: keep the CSV-based install path. On clusters that ship
    # the OLM v1 CRDs (OCP/OSD >= 4.18) the script would auto-detect v1 and
    # install via ClusterExtension, which has no CSV for
    # override_operator_backstage_image to patch — leaving the stale
    # RELATED_IMAGE_backstage digest in effect. OLM v1 coverage has its own
    # dedicated flows (e.g. the disconnected jobs).
    if ! common::retry "$max_attempts" 10 bash /tmp/install-rhdh-catalog-source.sh --olm-version v0 --next --install-operator rhdh; then
      log::error "Failed install RHDH Operator after ${max_attempts} attempts."
      return 1
    fi
  else
    log::info "Installing RHDH operator with '-v $RELEASE_VERSION' flag"
    if ! common::retry "$max_attempts" 10 bash /tmp/install-rhdh-catalog-source.sh --olm-version v0 -v "$RELEASE_VERSION" --install-operator rhdh; then
      log::error "Failed install RHDH Operator after ${max_attempts} attempts."
      return 1
    fi
  fi

  override_operator_backstage_image "$namespace"
}

# The operator bundle CSV pins RELATED_IMAGE_backstage to the hub image digest
# captured when the bundle was built, which can lag the floating tag by weeks.
# The operator applies that env to the install-dynamic-plugins init container
# even when the Backstage CR deployment.patch overrides the main container, so
# tests would exercise a stale installer image. Point the CSV at the image
# under test; OLM propagates the change to the operator deployment.
override_operator_backstage_image() {
  local namespace=$1
  local image="${IMAGE_REGISTRY}/${IMAGE_REPO}:${TAG_NAME}"
  local csv_name

  # OLM v1 installs (install-rhdh-catalog-source.sh auto-detects it and uses a
  # ClusterExtension) have no CSV to patch.
  if oc get clusterextension rhdh &> /dev/null; then
    log::info "RHDH installed via OLM v1 ClusterExtension; skipping CSV backstage image override"
    return 0
  fi

  # install-rhdh-catalog-source.sh returns right after creating the
  # Subscription, so the CSV may not exist yet — wait for it.
  if ! common::poll_until \
    "oc get csv -n '$namespace' -o name 2> /dev/null | grep -qE '/rhdh(-operator)?\\.'" \
    30 10 "RHDH CSV present in namespace '$namespace'"; then
    _operator_install_debug "$namespace"
    log::warn "No RHDH CSV appeared in namespace '$namespace'; skipping backstage image override"
    return 0
  fi
  # `|| true` guards: the script runs with `set -o errexit`, and an empty grep
  # or a missing resource must fall through to the guards, not abort.
  csv_name=$(oc get csv -n "$namespace" -o name 2> /dev/null | grep -E '/rhdh(-operator)?\.' | head -1 || true)
  if [[ -z "$csv_name" ]]; then
    log::warn "No RHDH CSV found in namespace '$namespace'; skipping backstage image override"
    return 0
  fi

  local csv_json
  csv_json=$(oc get "$csv_name" -n "$namespace" -o json 2> /dev/null || true)
  if [[ -z "$csv_json" ]]; then
    log::error "Failed to read ${csv_name} in namespace '$namespace'"
    return 1
  fi

  local patch
  patch=$(jq --arg img "$image" -c '
    [ .spec.install.spec.deployments as $ds
      | range(0; $ds | length) as $d
      | $ds[$d].spec.template.spec.containers as $cs
      | range(0; $cs | length) as $c
      | ($cs[$c].env // []) as $es
      | range(0; $es | length) as $e
      | select($es[$e].name == "RELATED_IMAGE_backstage")
      | { op: "replace",
          path: "/spec/install/spec/deployments/\($d)/spec/template/spec/containers/\($c)/env/\($e)/value",
          value: $img } ]' <<< "$csv_json" || true)
  if [[ -z "$patch" || "$patch" == "[]" ]]; then
    log::warn "RELATED_IMAGE_backstage not found in ${csv_name}; skipping backstage image override"
    return 0
  fi

  log::info "Overriding RELATED_IMAGE_backstage in ${csv_name} with '${image}'"
  if ! oc patch "$csv_name" -n "$namespace" --type=json -p "$patch"; then
    log::error "Failed to patch ${csv_name} with backstage image override"
    return 1
  fi

  # OLM reconciles the operator deployment from the CSV; wait for the new env
  # to land and for the operator pod to restart with it.
  local operator_deployment
  operator_deployment=$(oc get deployment -n "$namespace" -l control-plane=controller-manager -o jsonpath='{.items[0].metadata.name}' 2> /dev/null || true)
  if [[ -z "$operator_deployment" ]]; then
    log::warn "No operator deployment found in namespace '$namespace'; not waiting for image override rollout"
    return 0
  fi
  if ! common::poll_until \
    "oc get deployment '$operator_deployment' -n '$namespace' -o json | jq -e --arg img '$image' '[.spec.template.spec.containers[].env // [] | .[] | select(.name == \"RELATED_IMAGE_backstage\")] | any(.value == \$img)'" \
    30 5 "Operator deployment picked up backstage image override"; then
    log::error "Operator deployment did not pick up the backstage image override"
    return 1
  fi
  if ! oc rollout status "deployment/${operator_deployment}" -n "$namespace" --timeout=300s; then
    log::error "Operator deployment '${operator_deployment}' did not finish rolling out after the backstage image override"
    return 1
  fi
}

prepare_operator() {
  local retry_operator_installation="${1:-1}"
  namespace::configure "${OPERATOR_MANAGER}"
  install_rhdh_operator "${OPERATOR_MANAGER}" "$retry_operator_installation"

  # Wait for Backstage CRD to be available after operator installation
  if ! k8s_wait::crd "backstages.rhdh.redhat.com" 300 10; then
    _operator_install_debug "${OPERATOR_MANAGER}"
    return 1
  fi
}

deploy_rhdh_operator() {
  local namespace=$1
  local backstage_crd_path=$2
  local skip_db_wait=${3:-false}

  # Verify Backstage CRD is available
  k8s_wait::crd "backstages.rhdh.redhat.com" 60 5 || return 1

  rendered_yaml=$(envsubst < "$backstage_crd_path") || {
    log::error "Failed to render Backstage CR from $backstage_crd_path"
    return 1
  }
  if [[ -n "${CATALOG_INDEX_IMAGE:-}" ]]; then
    # Dynamically inject CATALOG_INDEX_IMAGE environment variable if specified
    rendered_yaml=$(echo "$rendered_yaml" | yq eval '.spec.application.extraEnvs.envs += [{"name": "CATALOG_INDEX_IMAGE", "value": "'"$CATALOG_INDEX_IMAGE"'", "containers": ["install-dynamic-plugins"]}]' -) || {
      log::error "Failed to inject CATALOG_INDEX_IMAGE into the Backstage CR"
      return 1
    }
  fi
  log::info "Applying Backstage CR from: $backstage_crd_path"
  log::debug "$rendered_yaml"
  echo "$rendered_yaml" | oc apply -f - -n "$namespace" || {
    log::error "Failed to apply Backstage CR from $backstage_crd_path in $namespace"
    return 1
  }

  # Wait for the operator to create the Backstage deployment (5 minutes max)
  if ! common::poll_until \
    "oc get deployment -n '$namespace' --no-headers 2>/dev/null | grep -q 'backstage-'" \
    60 5 "Backstage deployment created by operator"; then
    log::error "Backstage deployment not created after 5 minutes"
    _operator_debug_info "$namespace"
    return 1
  fi

  if [[ "$skip_db_wait" == "true" ]]; then
    log::info "Skipping database resource wait (enableLocalDb=false)"
    return 0
  fi

  # Wait for the operator to create the database StatefulSet (5 minutes max)
  if ! common::poll_until \
    "oc get statefulset -n '$namespace' --no-headers 2>/dev/null | grep -q 'backstage-psql'" \
    60 5 "Database resource created by operator"; then
    log::error "Database resource not created after 5 minutes"
    _operator_debug_info "$namespace"
    return 1
  fi

  return 0
}

# Helper function to collect operator debug information
_operator_debug_info() {
  local namespace=$1
  log::info "Checking Backstage CR status for errors..."
  oc get backstage rhdh -n "$namespace" -o yaml | grep -A 20 "status:" || true
  log::info "Checking operator logs..."
  oc logs -n "${OPERATOR_MANAGER:-rhdh-operator}" -l control-plane=controller-manager --tail=50 || true
  log::info "Checking for StatefulSet..."
  oc get statefulset -n "$namespace" || true
}

# Dump the OLM state that explains a missing CSV or Backstage CRD. The install
# log alone does not show whether the catalog pod started: the installer output
# is only logged at debug level.
# Args: $1 - namespace the operator was installed into
_operator_install_debug() {
  local namespace=$1
  local catalog_ns="olm"
  local cli="kubectl"
  if [[ "${IS_OPENSHIFT}" == "true" ]]; then
    catalog_ns="openshift-marketplace"
    cli="oc"
  fi

  log::warn "Collecting OLM diagnostics for '${namespace}' (catalog sources in '${catalog_ns}')"

  log::warn "Catalog sources (status.connectionState, spec.image, grpcPodConfig):"
  "$cli" get catalogsource -n "${catalog_ns}" -o yaml || true

  log::warn "Subscriptions, install plans and CSVs in '${namespace}':"
  "$cli" get subscription -n "${namespace}" -o yaml || true
  "$cli" get installplan -n "${namespace}" -o yaml || true
  "$cli" get csv -n "${namespace}" -o wide || true

  log::warn "Catalog pods in '${catalog_ns}':"
  "$cli" get pods -n "${catalog_ns}" -l olm.catalogSource -o wide || true
  "$cli" get pods -n "${catalog_ns}" -o wide || true
  local catalog_pods pod
  catalog_pods=$("$cli" get pods -n "${catalog_ns}" -l olm.catalogSource -o name 2> /dev/null || true)
  # shellcheck disable=SC2086 # word splitting is intended: one pod name per line
  for pod in ${catalog_pods}; do
    log::warn "Catalog pod ${pod}: describe and logs"
    "$cli" -n "${catalog_ns}" describe "${pod}" || true
    "$cli" -n "${catalog_ns}" logs "${pod}" --all-containers --tail=200 || true
    # A pod stuck in CrashLoopBackOff hides the real error in the previous run.
    "$cli" -n "${catalog_ns}" logs "${pod}" --all-containers --previous --tail=100 || true
  done

  log::warn "Pods not Running or Completed (all namespaces):"
  "$cli" get pods -A -o wide 2>&1 | grep -v -E 'Running|Completed' || true

  log::warn "Nodes and their architecture:"
  "$cli" get nodes -o wide -L kubernetes.io/arch || true

  log::warn "Events in '${catalog_ns}' and '${namespace}':"
  "$cli" get events -n "${catalog_ns}" --sort-by=.lastTimestamp || true
  "$cli" get events -n "${namespace}" --sort-by=.lastTimestamp || true
}

delete_rhdh_operator() {
  kubectl delete namespace "$OPERATOR_MANAGER" --ignore-not-found
}
