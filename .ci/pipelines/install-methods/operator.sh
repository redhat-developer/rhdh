#!/bin/bash

if [[ -n "${OPERATOR_INSTALL_METHODS_SOURCED:-}" ]]; then
  return 0
fi
readonly OPERATOR_INSTALL_METHODS_SOURCED=1
# An image reference as printed by install-rhdh-catalog-source.sh.
readonly _IMAGE_REF_PATTERN='[A-Za-z0-9][A-Za-z0-9._/:@-]*'

# shellcheck source=.ci/pipelines/lib/log.sh
source "$DIR"/lib/log.sh
# shellcheck source=.ci/pipelines/utils.sh
source "$DIR"/utils.sh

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
  if ! curl -fL -o /tmp/install-rhdh-catalog-source.sh "https://raw.githubusercontent.com/redhat-developer/rhdh-operator/refs/heads/${RELEASE_BRANCH_NAME}/.rhdh/scripts/install-rhdh-catalog-source.sh"; then
    log::error "Failed to download install-rhdh-catalog-source.sh from branch ${RELEASE_BRANCH_NAME}"
    return 1
  fi
  chmod +x /tmp/install-rhdh-catalog-source.sh

  # The installer output is the only place that names the IIB image the operator
  # is installed from, so keep it for log_operator_install_images to read back.
  local installer_log="/tmp/install-rhdh-catalog-source.log"
  rm -f "$installer_log"

  ensure_registry_default_route

  if [[ "$RELEASE_VERSION" == "next" ]]; then
    log::info "Installing RHDH operator with '--next' flag"
    # --olm-version v0: keep the CSV-based install path. On clusters that ship
    # the OLM v1 CRDs (OCP/OSD >= 4.18) the script would auto-detect v1 and
    # install via ClusterExtension, which has no CSV for
    # override_operator_backstage_image to patch — leaving the stale
    # RELATED_IMAGE_backstage digest in effect. OLM v1 coverage has its own
    # dedicated flows (e.g. the disconnected jobs).
    if ! common::retry "$max_attempts" 10 _run_catalog_source_installer "$installer_log" /tmp/install-rhdh-catalog-source.sh --olm-version v0 --next --install-operator rhdh; then
      log::error "Failed install RHDH Operator after ${max_attempts} attempts."
      return 1
    fi
  else
    log::info "Installing RHDH operator with '-v $RELEASE_VERSION' flag"
    if ! common::retry "$max_attempts" 10 _run_catalog_source_installer "$installer_log" /tmp/install-rhdh-catalog-source.sh --olm-version v0 -v "$RELEASE_VERSION" --install-operator rhdh; then
      log::error "Failed install RHDH Operator after ${max_attempts} attempts."
      return 1
    fi
  fi

  override_operator_backstage_image "$namespace"
  log_operator_install_images "$namespace" "$installer_log"
}

# Run install-rhdh-catalog-source.sh through tee so its output is also kept in a
# log file. common::retry captures stdout and only prints it on failure or at
# debug level, which would drop the "Using IIB from image ..." line on success.
# Only the installer's own status is returned: a broken log file must not turn a
# successful install into a failed one.
# Args: log_file, installer path and arguments
_run_catalog_source_installer() {
  local log_file=$1
  shift
  (
    bash "$@" 2>&1 | _annotate_iib_digest | tee "$log_file"
    exit "${PIPESTATUS[0]}"
  )
}

# Pass the installer output through and, right after its `Using IIB from image
# <ref>` line, add `Resolved IIB image <ref>@<digest>`. The IIB tags float, so
# this is the pick-time half of a bracket: log_operator_install_images resolves
# the tag again after the install, and matching digests make it very likely the
# installer's own render saw that build (the installer does not wait for this
# lookup). Best-effort: a failed lookup adds nothing, and the loop keeps reading
# so the installer never hits a closed pipe.
_annotate_iib_digest() {
  local line ref digest
  while IFS= read -r line || [[ -n "$line" ]]; do
    printf '%s\n' "$line"
    if [[ "$line" =~ Using\ IIB\ from\ image\ (${_IMAGE_REF_PATTERN}) ]]; then
      ref=${BASH_REMATCH[1]}
      if [[ "$ref" == *"@"* ]] || ! command -v skopeo &> /dev/null; then
        continue
      fi
      digest=$(skopeo --command-timeout=60s inspect --format '{{.Digest}}' "docker://${ref}" < /dev/null 2> /dev/null || true)
      if [[ "$digest" == sha256:* ]]; then
        printf 'Resolved IIB image %s@%s\n' "$ref" "$digest"
      fi
    fi
  done
}

# Print the CSV the RHDH Subscription installed. A replaced or failed CSV can
# sit next to the installed one, so listing CSVs is not enough. installedCSV is
# set a little after the CSV appears, so wait for it briefly; prints nothing if
# it never shows up. The wait is a wall-clock deadline, so stalled requests
# cannot stretch it past the deadline plus one request and one poll interval.
# Args: namespace
_rhdh_installed_csv() {
  local namespace=$1
  local csv="" attempt=0
  local deadline=$((SECONDS + 150))
  # The attempt cap only keeps unit tests, which stub sleep, from spinning
  # until the real clock catches up; a normal run is bounded by the deadline.
  while ((attempt < 30 && SECONDS < deadline)); do
    attempt=$((attempt + 1))
    csv=$(oc get subscriptions.operators.coreos.com rhdh -n "$namespace" -o jsonpath='{.status.installedCSV}' --request-timeout=15s 2> /dev/null || true)
    if [[ -n "$csv" ]]; then
      break
    fi
    if ((attempt == 1)); then
      log::info "Waiting up to 150s for Subscription 'rhdh' in namespace '$namespace' to report its installed CSV"
    fi
    sleep 5
  done
  printf '%s' "$csv"
}

# Print one `RHDH operator install: <key>=<value>` line. Release tooling parses
# these with `RHDH operator install: (csv|operator|bundle|iib)=(\S+)`, so the
# value is squeezed onto one space-free token and never left empty.
# log::emit_line drops INFO lines when LOG_LEVEL is above INFO, and these lines
# are a parse contract, so the INFO line is built from the same helpers directly
# instead of going through log::info.
# Args: key, value
_log_operator_install_image() {
  local key=$1
  local value=${2:-}
  value="${value//[[:cntrl:][:space:]]/}"
  printf '%s[%s] %s RHDH operator install: %s=%s%s\n' \
    "$(log::color_for_level INFO)" "$(log::timestamp)" "$(log::icon_for_level INFO)" \
    "${key}" "${value:-unknown}" "$(log::reset_code)" >&2
}

# Report the operator build that was actually installed: the CSV, the operator
# image from the CSV, the bundle OLM resolved and the upstream IIB the installer
# started from. The in-cluster rebuilt single-architecture IIB the CatalogSource
# ends up serving is intentionally not reported: it is derived from that
# upstream IIB on every run, so it says nothing about the build under test. RC
# verification compares these with the digests in the RC announcement.
# Every lookup is best-effort: an undeterminable value logs `unknown` and never
# fails the job.
# Args: namespace, installer_log (optional path to the installer output)
log_operator_install_images() {
  local namespace=$1
  local installer_log=${2:-}
  local csv csv_json bundle_path

  # OLM v1 (ClusterExtension) installs have neither a CSV nor an install plan.
  if oc get clusterextension rhdh --request-timeout=15s &> /dev/null; then
    log::info "RHDH installed via OLM v1 ClusterExtension; operator, bundle and IIB images are not reported"
    return 0
  fi

  csv=$(_rhdh_installed_csv "$namespace")
  if [[ -z "$csv" ]]; then
    log::warn "Subscription 'rhdh' in namespace '$namespace' reports no installed CSV; reporting csv, operator and bundle as unknown"
  fi

  # `|| true` guards: the script runs with `set -o errexit`, and a missing
  # resource must fall through to the `unknown` defaults.
  local operator_image="unknown"
  if [[ -n "$csv" ]]; then
    csv_json=$(oc get "clusterserviceversion.operators.coreos.com/${csv}" -n "$namespace" -o json --request-timeout=15s 2> /dev/null || true)
    # Prefer the manager/operator container; skip the kube-rbac-proxy sidecar
    # before falling back to the first container image.
    operator_image=$(jq -r '
      [ .spec.install.spec.deployments[].spec.template.spec.containers[]?
        | select((.image // "") != "") ] as $containers
      | ([ $containers[] | select(.name == "manager" or .name == "operator") ] | .[0].image)
        // ([ $containers[] | select((.name // "") | test("kube-rbac-proxy") | not) ] | .[0].image)
        // $containers[0].image
        // "unknown"' <<< "$csv_json" 2> /dev/null || true)
  fi

  # The installer re-pushes every bundle into the in-cluster registry tagged
  # with the original bundle digest, so a 64-hex tag is the published bundle's
  # digest and can be reported against its upstream reference. Only Complete
  # install plans that list the installed CSV count: a failed or unrelated plan
  # left behind by an earlier attempt must not win. Only the newest matching
  # plan is read, so an older plan's bundle cannot stand in when the newest one
  # has no lookup for the installed CSV.
  local bundle_image="unknown"
  if [[ -n "$csv" ]]; then
    bundle_path=$(oc get installplans.operators.coreos.com -n "$namespace" -o json --request-timeout=15s 2> /dev/null | jq -r --arg csv "$csv" '
      [ .items[]?
        | select((.status.phase // "") == "Complete")
        | select(any(.spec.clusterServiceVersionNames[]?; . == $csv)) ]
      | sort_by(.metadata.creationTimestamp // "")
      | last // empty
      | [ .status.bundleLookups[]?
          | select((.identifier // $csv) == $csv)
          | (.path // "") | select(test("rhdh-operator-bundle")) ]
      | last // ""' 2> /dev/null || true)
    if [[ "$bundle_path" =~ ^(.+)-bundle:([0-9a-f]{64})$ ]]; then
      bundle_image="quay.io/rhdh/rhdh-operator-bundle@sha256:${BASH_REMATCH[2]}"
    elif [[ -n "$bundle_path" ]]; then
      bundle_image="$bundle_path"
    fi
  fi

  # The installer names the floating IIB tag it picks, and _annotate_iib_digest
  # records the digest at that moment. Resolve the tag again now that the
  # install is done: the two lookups bracket the installer's own `opm render`,
  # so matching digests make it very likely the render saw that build. A tag
  # that moved (or a lookup that now fails) is reported bare, since the rendered
  # build is then unknown. Refs that already pin a digest are reported as named.
  local iib_image="" resolved_iib="" picked_digest="" post_digest=""
  if [[ -n "$installer_log" && -f "$installer_log" ]]; then
    iib_image=$(grep -oE "Using IIB from image ${_IMAGE_REF_PATTERN}" "$installer_log" | tail -1 | sed 's/.*from image //' || true)
    resolved_iib=$(grep -oE "Resolved IIB image ${_IMAGE_REF_PATTERN}" "$installer_log" | tail -1 | sed 's/.*IIB image //' || true)
  fi
  if [[ -z "$iib_image" ]]; then
    log::warn "No IIB image found in the installer output; reporting iib=unknown"
    iib_image="unknown"
  elif [[ "$resolved_iib" == "${iib_image}@sha256:"* ]]; then
    picked_digest=${resolved_iib#"${iib_image}@"}
    if command -v skopeo &> /dev/null; then
      post_digest=$(skopeo --command-timeout=60s inspect --format '{{.Digest}}' "docker://${iib_image}" < /dev/null 2> /dev/null || true)
    fi
    if [[ "$post_digest" == "$picked_digest" ]]; then
      iib_image="$resolved_iib"
    elif [[ "$post_digest" == sha256:* ]]; then
      log::warn "IIB tag '${iib_image}' moved during the install (was ${picked_digest}, now ${post_digest}); reporting the tag without a digest"
    else
      log::warn "Could not confirm IIB image '${iib_image}' still resolves to ${picked_digest} after the install; reporting the tag without a digest"
    fi
  elif [[ "$iib_image" != *"@"* ]]; then
    log::warn "The digest of IIB image '${iib_image}' was not resolved during the install; reporting the ref as installed"
  fi

  _log_operator_install_image csv "$csv"
  _log_operator_install_image operator "$operator_image"
  _log_operator_install_image bundle "$bundle_image"
  _log_operator_install_image iib "$iib_image"
}

# The operator bundle CSV pins RELATED_IMAGE_backstage to the hub image digest
# captured when the bundle was built, which can lag the floating tag by weeks.
# The operator applies that env to the install-dynamic-plugins init container
# even when the Backstage CR deployment.patch overrides the main container, so
# tests would exercise a stale installer image. Point the CSV at the image
# under test; OLM propagates the change to the operator deployment.
override_operator_backstage_image() {
  local namespace=$1
  local image_version="${IMAGE_DIGEST:-${TAG_NAME}}"
  if [[ -n "${IMAGE_DIGEST:-}" && ! "${IMAGE_DIGEST}" =~ ^sha256:[a-f0-9]{64}$ ]]; then
    log::error "IMAGE_DIGEST must be a complete SHA-256 image digest"
    return 1
  fi
  local image="${IMAGE_REGISTRY}/${IMAGE_REPO}:${image_version}"
  if [[ "${image_version}" == sha256:* ]]; then
    image="${IMAGE_REGISTRY}/${IMAGE_REPO}@${image_version}"
  fi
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
  k8s_wait::crd "backstages.rhdh.redhat.com" 300 10 || return 1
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

delete_rhdh_operator() {
  kubectl delete namespace "$OPERATOR_MANAGER" --ignore-not-found
}
