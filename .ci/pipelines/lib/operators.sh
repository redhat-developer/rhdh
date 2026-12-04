#!/usr/bin/env bash

# Operator and OLM installation utilities
# Dependencies: oc, kubectl, operator-sdk

# Prevent re-sourcing
if [[ -n "${OPERATORS_LIB_SOURCED:-}" ]]; then
  return 0
fi
readonly OPERATORS_LIB_SOURCED=1

# Constants
readonly OPERATOR_NAMESPACE="openshift-operators"
readonly TEKTON_RELEASE_URL="https://storage.googleapis.com/tekton-releases/pipeline/latest/release.yaml"

# Create OpenShift Operator subscription
# Args: name, namespace, channel, package, source_name, source_namespace
operator::install_subscription() {
  local name=$1
  local namespace=$2
  local channel=$3
  local package=$4
  local source_name=$5
  local source_namespace=$6

  oc apply -f - << EOD
apiVersion: operators.coreos.com/v1alpha1
kind: Subscription
metadata:
  name: $name
  namespace: $namespace
spec:
  channel: $channel
  installPlanApproval: Automatic
  name: $package
  source: $source_name
  sourceNamespace: $source_namespace
EOD
  return $?
}

# Install Red Hat OpenShift Pipelines operator if not present
operator::install_pipelines() {
  local display_name="Red Hat OpenShift Pipelines"

  if oc get csv -n "${OPERATOR_NAMESPACE}" | grep -q "${display_name}"; then
    log::info "Red Hat OpenShift Pipelines operator is already installed."
    return 0
  fi

  log::info "Red Hat OpenShift Pipelines operator is not installed. Installing..."
  operator::install_subscription openshift-pipelines-operator "${OPERATOR_NAMESPACE}" latest openshift-pipelines-operator-rh redhat-operators openshift-marketplace

  # Wait for Tekton Pipelines CRDs to be available
  log::info "Waiting for Tekton Pipelines CRDs to be created..."
  k8s_wait::crd "tasks.tekton.dev" 300 10 || return 1
  k8s_wait::crd "pipelines.tekton.dev" 300 10 || return 1

  # Note: Calling script should still wait for deployment readiness:
  # k8s_wait::deployment "openshift-operators" "pipelines" 30 10
  # k8s_wait::endpoint "tekton-pipelines-webhook" "openshift-pipelines" 30 10
  return 0
}

# Install Tekton Pipelines (alternative to OpenShift Pipelines for Kubernetes)
operator::install_tekton() {
  local display_name="tekton-pipelines-webhook"
  local ns="tekton-pipelines"

  if ! kubectl get namespace "${ns}" &> /dev/null; then
    log::info "Tekton Pipelines is not installed. Installing..."
    kubectl apply -f "${TEKTON_RELEASE_URL}"
  else
    log::info "Tekton Pipelines namespace exists; ensuring webhook is ready before continuing."
  fi

  log::info "Waiting for Tekton Pipeline CRD and webhook (required before applying Pipeline manifests)..."
  k8s_wait::crd "pipelines.tekton.dev" 120 5 || return 1
  k8s_wait::deployment "${ns}" "${display_name}" 30 10 || return 1
  k8s_wait::endpoint "${display_name}" "${ns}" 1800 10 || return 1
  return 0
}

# `operator-sdk olm status` fetches the release manifests and fails on a partial
# installation, which used to leave the shared GKE cluster unusable.
# `operator-sdk olm uninstall` deletes the CRDs before the deployments, so an
# interrupted uninstall leaves the deployments Available without OLM's APIs.
operator::olm_healthy() {
  kubectl wait deployment/olm-operator deployment/catalog-operator deployment/packageserver \
    --namespace=olm --for=condition=Available --timeout=120s > /dev/null 2>&1 || return 1
  kubectl wait crd/catalogsources.operators.coreos.com crd/clusterserviceversions.operators.coreos.com \
    crd/installplans.operators.coreos.com crd/operatorgroups.operators.coreos.com \
    crd/subscriptions.operators.coreos.com --for=condition=Established --timeout=30s > /dev/null 2>&1 || return 1
  kubectl wait apiservice/v1.packages.operators.coreos.com \
    --for=condition=Available --timeout=60s > /dev/null 2>&1
}

# `operator-sdk olm uninstall` resolves resources from its manifest and leftovers
# of a partial installation break it, so OLM's cluster-scoped resources are
# removed by name instead.
operator::uninstall_olm() {
  if [[ "${IS_OPENSHIFT:-}" == "true" ]]; then
    log::warn "OLM is managed by the platform on OpenShift; not removing it."
    return 0
  fi

  log::info "Removing OLM resources"
  # Stop the operators first, otherwise they recreate the APIService after it is deleted.
  kubectl delete deployment olm-operator catalog-operator packageserver \
    --namespace=olm --ignore-not-found --cascade=foreground --timeout=120s || return 1
  kubectl delete apiservice v1.packages.operators.coreos.com --ignore-not-found || return 1
  # olm-operator is gone, so nothing else removes the finalizer it puts on every CSV.
  kubectl get csv --all-namespaces \
    -o jsonpath='{range .items[*]}{.metadata.namespace}{" "}{.metadata.name}{"\n"}{end}' 2> /dev/null \
    | while read -r ns name; do
      kubectl patch csv "${name}" --namespace="${ns}" --type=merge -p '{"metadata":{"finalizers":null}}'
    done
  # The cluster-scoped resources that finalizer deletes for its CSV.
  kubectl delete clusterrole,clusterrolebinding,mutatingwebhookconfiguration,validatingwebhookconfiguration \
    -l olm.owner.kind=ClusterServiceVersion --ignore-not-found || return 1
  kubectl get crd -o name | grep '\.operators\.coreos\.com$' | xargs -r kubectl delete --timeout=120s || return 1
  kubectl delete clusterrolebinding olm-operator-binding-olm --ignore-not-found || return 1
  kubectl delete clusterrole aggregate-olm-edit aggregate-olm-view \
    system:controller:operator-lifecycle-manager --ignore-not-found || return 1
  kubectl delete namespace olm operators --ignore-not-found --timeout=300s
}

# `operator-sdk olm install` refuses to run over resources left by a failed attempt.
operator::reinstall_olm() {
  operator::uninstall_olm \
    && operator-sdk olm install --timeout=5m
}

operator::install_olm() {
  if operator::olm_healthy; then
    log::info "OLM is already installed."
    return 0
  fi

  log::info "Installing OLM..."
  common::retry 3 30 operator::reinstall_olm
}
