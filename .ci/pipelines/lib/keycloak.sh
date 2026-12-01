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
# Returns:
#   0 - Keycloak serves the realm on its external URL
#   1 - Failure
keycloak::deploy() {
  common::require_vars "KEYCLOAK_USER_PASS" "KEYCLOAK_USER2_PASS" || return 1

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
    --from-literal=RHDH_QE_USERNAME="${KEYCLOAK_USER}" \
    --from-literal=RHDH_QE_2_USERNAME="${KEYCLOAK_USER2}" \
    --from-literal=RHDH_QE_PASSWORD="${KEYCLOAK_USER_PASS}" \
    --from-literal=RHDH_QE_2_PASSWORD="${KEYCLOAK_USER2_PASS}" > /dev/null || return 1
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

  KEYCLOAK_AUTH_BASE_URL=$(common::base64_encode "${base_url}")
  KEYCLOAK_AUTH_CLIENTID=$(common::base64_encode "${KEYCLOAK_CLIENT_ID}")
  KEYCLOAK_AUTH_CLIENT_SECRET=$(common::base64_encode "${client_secret}")
  KEYCLOAK_AUTH_LOGIN_REALM=$(common::base64_encode "${KEYCLOAK_REALM}")
  KEYCLOAK_AUTH_REALM=$(common::base64_encode "${KEYCLOAK_REALM}")
  export KEYCLOAK_AUTH_BASE_URL KEYCLOAK_AUTH_CLIENTID KEYCLOAK_AUTH_CLIENT_SECRET \
    KEYCLOAK_AUTH_LOGIN_REALM KEYCLOAK_AUTH_REALM
}

# Function: keycloak::delete
# Description: Removes the Keycloak namespace (for long-lived clusters)
keycloak::delete() {
  namespace::delete "${KEYCLOAK_NAMESPACE}"
}

# Prints the load balancer hostname (AWS) or IP (Azure, GCP), empty until assigned.
_keycloak::lb_address() {
  local ns=$1
  oc get service keycloak-lb --namespace="${ns}" \
    -o jsonpath='{.status.loadBalancer.ingress[0].hostname}{.status.loadBalancer.ingress[0].ip}'
}
