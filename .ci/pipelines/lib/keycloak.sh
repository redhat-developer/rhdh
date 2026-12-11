#!/usr/bin/env bash

# Module: keycloak
# Description: Deploys the in-cluster Keycloak used by the OIDC sign-in and keycloakOrg catalog tests
# Dependencies: oc, curl, openssl, lib/log.sh, lib/common.sh, lib/namespace.sh

if [[ -n "${KEYCLOAK_LIB_SOURCED:-}" ]]; then
  return 0
fi
readonly KEYCLOAK_LIB_SOURCED=1

# shellcheck source=.ci/pipelines/lib/log.sh
source "${DIR}/lib/log.sh"
# shellcheck source=.ci/pipelines/lib/common.sh
source "${DIR}/lib/common.sh"
# shellcheck source=.ci/pipelines/lib/namespace.sh
source "${DIR}/lib/namespace.sh"

readonly KEYCLOAK_NAMESPACE="rhdh-keycloak"
readonly KEYCLOAK_REALM="rhdh-login-test"
readonly KEYCLOAK_CLIENT_ID="rhdh"

# Realm usernames. Plain values, not secrets; they default to the users defined in
# resources/keycloak/realm.json. Exported because the sign-in specs log in with them.
KEYCLOAK_USER="${KEYCLOAK_USER:-rhdh-qe}"
KEYCLOAK_USER2="${KEYCLOAK_USER2:-rhdh-qe-2}"
export KEYCLOAK_USER KEYCLOAK_USER2

# Function: keycloak::deploy
# Description: Deploys Keycloak with the test realm (users KEYCLOAK_USER and KEYCLOAK_USER2)
#   and exports the base64-encoded KEYCLOAK_AUTH_* variables that secrets-rhdh-secrets.yaml
#   renders. The user passwords come from the KEYCLOAK_USER_PASS and KEYCLOAK_USER2_PASS
#   secrets. Exposed through a Route on OpenShift, a LoadBalancer Service elsewhere.
#   Call once per cluster, before the first apply_yaml_files.
#   Local runs reuse a healthy deployment so the namespace, its load balancer and the
#   client secret survive between runs. The realm is re-imported automatically when the
#   users, passwords or realm.json change; FORCE_KEYCLOAK_REDEPLOY=1 forces a clean
#   redeploy. CI always recreates it.
# Returns:
#   0 - Keycloak serves the realm on its external URL
#   1 - Failure
keycloak::deploy() {
  common::require_vars "KEYCLOAK_USER_PASS" "KEYCLOAK_USER2_PASS" || return 1

  if _keycloak::reuse; then
    return 0
  fi

  local ns="${KEYCLOAK_NAMESPACE}"
  local resources="${DIR}/resources/keycloak"
  local client_secret
  client_secret=$(openssl rand -hex 24) || return 1

  log::section "Deploying Keycloak in namespace ${ns}"
  namespace::configure "${ns}"

  oc create secret generic keycloak-env --namespace="${ns}" \
    --from-literal=KC_BOOTSTRAP_ADMIN_USERNAME=admin \
    --from-literal=KC_BOOTSTRAP_ADMIN_PASSWORD="$(openssl rand -hex 16)" \
    --from-literal=RHDH_CLIENT_SECRET="${client_secret}" \
    --from-literal=KEYCLOAK_USER="${KEYCLOAK_USER}" \
    --from-literal=KEYCLOAK_USER2="${KEYCLOAK_USER2}" \
    --from-literal=KEYCLOAK_USER_PASS="${KEYCLOAK_USER_PASS}" \
    --from-literal=KEYCLOAK_USER2_PASS="${KEYCLOAK_USER2_PASS}" > /dev/null || return 1
  local realm_checksum
  realm_checksum=$(_keycloak::realm_checksum) || return 1
  oc annotate secret keycloak-env --namespace="${ns}" --overwrite \
    "rhdh.test/realm-checksum=${realm_checksum}" > /dev/null || return 1
  common::create_configmap_from_file "keycloak-realm" "${ns}" "realm.json" "${resources}/realm.json" || return 1
  oc apply --namespace="${ns}" -f "${resources}/keycloak.yaml" || return 1

  local base_url
  if [[ "${IS_OPENSHIFT}" == "true" ]]; then
    oc apply --namespace="${ns}" -f "${resources}/keycloak-route.yaml" || return 1
    local host
    host=$(oc get route keycloak --namespace="${ns}" -o jsonpath='{.spec.host}') || return 1
    base_url="https://${host}"
  else
    oc apply --namespace="${ns}" -f "${resources}/keycloak-lb.yaml" || return 1
    if ! common::poll_until \
      "[[ -n \"\$(_keycloak::lb_address '${ns}')\" ]]" 60 10 \
      "Keycloak load balancer has an address"; then
      oc describe service keycloak-lb --namespace="${ns}" || true
      return 1
    fi
    base_url="http://$(_keycloak::lb_address "${ns}")"
  fi

  if ! oc rollout status deployment/keycloak --namespace="${ns}" --timeout=10m; then
    log::error "Keycloak did not become ready"
    oc get pods --namespace="${ns}" -o wide || true
    oc logs deployment/keycloak --namespace="${ns}" --tail=50 || true
    return 1
  fi

  # The load balancer address can take a few minutes to resolve. The timeouts keep a
  # stalled connection from blocking the retry loop.
  common::poll_until \
    "curl -ksSf --connect-timeout 5 --max-time 10 '${base_url}/auth/realms/${KEYCLOAK_REALM}/.well-known/openid-configuration'" 60 10 \
    "Keycloak realm ${KEYCLOAK_REALM} is reachable at ${base_url}" || return 1

  _keycloak::export_auth "${base_url}" "${client_secret}"
}

# Function: keycloak::delete
# Description: Removes the Keycloak namespace (for long-lived clusters)
keycloak::delete() {
  namespace::delete "${KEYCLOAK_NAMESPACE}"
}

# Reuses a healthy Keycloak on local runs so the namespace, its load balancer and the
# client secret survive between runs. A rerun then only re-applies RHDH. The realm is
# re-imported when the users, passwords or realm.json changed. CI keeps the clean
# delete/recreate flow, and FORCE_KEYCLOAK_REDEPLOY=1 opts out (forced clean slate).
# Returns:
#   0 - Existing Keycloak reused and KEYCLOAK_AUTH_* exported
#   1 - No reusable deployment (missing, stale or unhealthy); the caller deploys a fresh one
_keycloak::reuse() {
  if [[ "${OPENSHIFT_CI:-false}" == "true" ]]; then
    return 1
  fi
  if [[ "${FORCE_KEYCLOAK_REDEPLOY:-}" == "1" || "${FORCE_KEYCLOAK_REDEPLOY:-}" == "true" ]]; then
    log::info "FORCE_KEYCLOAK_REDEPLOY=${FORCE_KEYCLOAK_REDEPLOY} recreates Keycloak"
    return 1
  fi

  local ns="${KEYCLOAK_NAMESPACE}"
  if ! oc get namespace "${ns}" > /dev/null 2>&1; then
    return 1
  fi

  local encoded_secret client_secret base_url
  encoded_secret=$(oc get secret keycloak-env --namespace="${ns}" \
    -o jsonpath='{.data.RHDH_CLIENT_SECRET}' 2> /dev/null) || return 1
  client_secret=$(printf '%s' "${encoded_secret}" | base64 -d 2> /dev/null) || return 1
  base_url=$(_keycloak::existing_base_url "${ns}") || return 1

  if [[ -z "${client_secret}" || -z "${base_url}" ]]; then
    log::warn "Existing Keycloak in namespace ${ns} is incomplete; recreating it"
    return 1
  fi
  if ! _keycloak::realm_inputs_match "${ns}"; then
    log::warn "Keycloak realm inputs changed (users, passwords or realm.json); recreating it"
    return 1
  fi
  # Give a cold load balancer or a restarting pod time to answer: falling back to a
  # recreate costs the namespace, the load balancer and a new URL.
  if ! common::poll_until \
    "curl -ksSf --connect-timeout 5 --max-time 10 '${base_url}/auth/realms/${KEYCLOAK_REALM}/.well-known/openid-configuration'" 12 10 \
    "Existing Keycloak realm ${KEYCLOAK_REALM} is reachable at ${base_url}"; then
    log::warn "Existing Keycloak in namespace ${ns} is not reachable; recreating it"
    return 1
  fi

  log::section "Reusing Keycloak in namespace ${ns}"
  log::info "Keycloak serves realm ${KEYCLOAK_REALM} at ${base_url}; reusing its client secret."
  log::info "Set FORCE_KEYCLOAK_REDEPLOY=1 to force a clean redeploy."
  _keycloak::export_auth "${base_url}" "${client_secret}"
}

# Returns 0 when the running Keycloak was deployed with the current realm inputs:
# the users and passwords in keycloak-env and the checksum of the realm, deployment
# and exposure manifests. A mismatch means the imported realm or the exposure is
# stale and the deployment has to be recreated.
# Args:
#   $1 - namespace
_keycloak::realm_inputs_match() {
  local ns=$1
  local secret_json key value current_checksum recorded_checksum
  secret_json=$(oc get secret keycloak-env --namespace="${ns}" -o json 2> /dev/null) || return 1

  for key in KEYCLOAK_USER KEYCLOAK_USER2 KEYCLOAK_USER_PASS KEYCLOAK_USER2_PASS; do
    value=$(printf '%s' "${secret_json}" \
      | jq -r --arg key "${key}" '.data[$key] // empty' | base64 -d 2> /dev/null) || return 1
    if [[ "${value}" != "${!key}" ]]; then
      log::debug "Keycloak secret ${key} differs from the current value"
      return 1
    fi
  done

  current_checksum=$(_keycloak::realm_checksum) || return 1
  recorded_checksum=$(printf '%s' "${secret_json}" \
    | jq -r '.metadata.annotations["rhdh.test/realm-checksum"] // empty')
  [[ -n "${current_checksum}" && -n "${recorded_checksum}" && "${recorded_checksum}" == "${current_checksum}" ]]
}

# Prints the sha256 of the manifests used for the current checkout: the realm
# import, the Keycloak deployment and the platform exposure manifest, so an image,
# config or exposure change redeploys too.
# Fails when a file cannot be read or the digest is not a sha256.
_keycloak::realm_checksum() {
  local resources="${DIR}/resources/keycloak"
  local exposure checksum

  if [[ "${IS_OPENSHIFT}" == "true" ]]; then
    exposure="${resources}/keycloak-route.yaml"
  else
    exposure="${resources}/keycloak-lb.yaml"
  fi
  [[ -r "${resources}/realm.json" && -r "${resources}/keycloak.yaml" && -r "${exposure}" ]] || return 1
  checksum=$(cat "${resources}/keycloak.yaml" "${resources}/realm.json" "${exposure}" \
    | openssl dgst -sha256 2> /dev/null | awk '{print $NF}') || return 1
  [[ "${checksum}" =~ ^[0-9a-f]{64}$ ]] || return 1
  echo "${checksum}"
}

# Exports the base64-encoded values secrets-rhdh-secrets.yaml renders.
# Args:
#   $1 - base_url
#   $2 - client_secret
_keycloak::export_auth() {
  local base_url=$1
  local client_secret=$2

  KEYCLOAK_AUTH_BASE_URL=$(common::base64_encode "${base_url}")
  KEYCLOAK_AUTH_CLIENTID=$(common::base64_encode "${KEYCLOAK_CLIENT_ID}")
  KEYCLOAK_AUTH_CLIENT_SECRET=$(common::base64_encode "${client_secret}")
  KEYCLOAK_AUTH_LOGIN_REALM=$(common::base64_encode "${KEYCLOAK_REALM}")
  KEYCLOAK_AUTH_REALM=$(common::base64_encode "${KEYCLOAK_REALM}")
  export KEYCLOAK_AUTH_BASE_URL KEYCLOAK_AUTH_CLIENTID KEYCLOAK_AUTH_CLIENT_SECRET \
    KEYCLOAK_AUTH_LOGIN_REALM KEYCLOAK_AUTH_REALM
}

# Prints the external base URL of an existing Keycloak, empty when unavailable.
# Args:
#   $1 - namespace
_keycloak::existing_base_url() {
  local ns=$1

  if [[ "${IS_OPENSHIFT}" == "true" ]]; then
    local host
    host=$(oc get route keycloak --namespace="${ns}" -o jsonpath='{.spec.host}' 2> /dev/null) || return 1
    [[ -n "${host}" ]] || return 1
    echo "https://${host}"
    return 0
  fi

  local address
  address=$(_keycloak::lb_address "${ns}" 2> /dev/null) || return 1
  [[ -n "${address}" ]] || return 1
  echo "http://${address}"
}

# Prints the load balancer hostname (AWS) or IP (Azure, GCP), empty until assigned.
_keycloak::lb_address() {
  local ns=$1
  oc get service keycloak-lb --namespace="${ns}" \
    -o jsonpath='{.status.loadBalancer.ingress[0].hostname}{.status.loadBalancer.ingress[0].ip}'
}
