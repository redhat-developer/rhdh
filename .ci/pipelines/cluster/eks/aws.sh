#!/usr/bin/env bash

# AWS utilities for EKS deployments: Route53 DNS, ACM certificates, ingress configuration
# Dependencies: aws, kubectl, jq, nslookup, lib/log.sh
# Expects $SHARED_DIR/kubeconfig file to exist (for parsing the cluster region)

if [[ -n "${AWS_EKS_SOURCED:-}" ]]; then
  return 0
fi
readonly AWS_EKS_SOURCED=1

# shellcheck source=.ci/pipelines/lib/log.sh
source "${DIR}/lib/log.sh"
# shellcheck source=.ci/pipelines/lib/eks-domain.sh
source "${DIR}/lib/eks-domain.sh"

# ==============================================================================
# Internal Helpers
# ==============================================================================

# Masking helper to avoid leaking sensitive values in logs
_aws::mask_value() {
  local value="$1"
  local visible_prefix="${2:-14}"
  local visible_suffix="${3:-0}"

  # Empty or short values -> redact fully
  if [[ -z "$value" ]]; then
    echo "***REDACTED***"
    return
  fi

  local length=${#value}
  if ((length <= visible_prefix + visible_suffix + 3)); then
    echo "***REDACTED***"
  else
    echo "${value:0:visible_prefix}...${value:length-visible_suffix:visible_suffix}"
  fi
}

# Validate that a required parameter is non-empty.
# Args: param_name, param_value [, usage_hint]
# Returns 1 with log::error if empty.
_aws::require_param() {
  local param_name="$1"
  local param_value="$2"
  local usage_hint="${3:-}"

  if [[ -z "${param_value}" ]]; then
    log::error "Missing required parameter: ${param_name}"
    [[ -n "${usage_hint}" ]] && log::info "Usage: ${usage_hint}"
    return 1
  fi
}

# Look up the Route53 hosted zone ID for AWS_EKS_PARENT_DOMAIN.
# Prints the bare zone ID (without /hostedzone/ prefix).
# Returns 1 if AWS_EKS_PARENT_DOMAIN is unset or zone is not found.
_aws::get_hosted_zone_id() {
  if [[ -z "${AWS_EKS_PARENT_DOMAIN:-}" ]]; then
    log::error "AWS_EKS_PARENT_DOMAIN environment variable is not set"
    return 1
  fi

  local hosted_zone_id
  hosted_zone_id=$(aws route53 list-hosted-zones \
    --query "HostedZones[?Name == '${AWS_EKS_PARENT_DOMAIN}.' || Name == '${AWS_EKS_PARENT_DOMAIN}'].Id" \
    --output text 2> /dev/null)

  if [[ -z "${hosted_zone_id}" ]]; then
    log::error "No hosted zone found for configured parent domain"
    return 1
  fi

  # Remove the '/hostedzone/' prefix
  hosted_zone_id="${hosted_zone_id#/hostedzone/}"
  log::debug "Found hosted zone for configured parent domain"
  echo "${hosted_zone_id}"
}

# Submit a Route53 change-resource-record-sets request and wait for propagation.
# Args: hosted_zone_id, change_batch_json (raw JSON string)
# Returns 1 on failure.
_aws::apply_route53_change() {
  local hosted_zone_id="$1"
  local change_batch_json="$2"

  local tmp_file
  tmp_file=$(mktemp "${TMPDIR:-/tmp}/dns-change-XXXXXX.json")

  printf '%s\n' "${change_batch_json}" > "${tmp_file}"

  log::info "Applying Route53 change..."
  local change_id
  change_id=$(aws route53 change-resource-record-sets \
    --hosted-zone-id "${hosted_zone_id}" \
    --change-batch "file://${tmp_file}" \
    --query 'ChangeInfo.Id' \
    --output text 2> /dev/null)

  local rc=$?
  rm -f "${tmp_file}"

  if [[ ${rc} -ne 0 || -z "${change_id}" ]]; then
    log::error "Failed to apply Route53 change"
    return 1
  fi

  log::success "Route53 change submitted successfully"

  log::info "Waiting for Route53 change to propagate..."
  if aws route53 wait resource-record-sets-changed --id "${change_id}"; then
    log::success "Route53 change has been propagated"
  else
    log::warn "Route53 change may still be propagating"
  fi
}

# ==============================================================================
# AWS Region Utilities
# ==============================================================================

# Get AWS region from EKS cluster endpoint URL.
# Usage: aws::get_cluster_region <cluster_url>
aws::get_cluster_region() {
  local cluster_url="${1:?Usage: aws::get_cluster_region <cluster_url>}"

  if [[ "${cluster_url}" =~ \.([a-z0-9-]+)\.eks\.amazonaws\.com ]]; then
    local region="${BASH_REMATCH[1]}"
    log::info "Region of the EKS cluster found: ${region}"
    echo "${region}"
    return 0
  else
    log::error "Region of the EKS cluster not found"
    return 1
  fi
}

# ==============================================================================
# Route53 DNS Management
# ==============================================================================

# Find an available domain number (eks-ci-N) in the parent hosted zone.
# Args: region
_aws::find_available_domain_number() {
  local region=$1
  local max_attempts=50

  _aws::require_param "region" "${region}" || return 1

  log::info "Finding available domain number for region: ${region}"
  log::debug "Using parent domain from AWS_EKS_PARENT_DOMAIN"

  local hosted_zone_id
  hosted_zone_id=$(_aws::get_hosted_zone_id) || return 1

  # Check existing DNS records to find used numbers
  log::debug "Checking existing DNS records in hosted zone..."
  log::debug "Looking for records containing 'eks-ci-' in configured parent domain"

  local existing_records
  existing_records=$(aws route53 list-resource-record-sets \
    --hosted-zone-id "${hosted_zone_id}" \
    --query "ResourceRecordSets[?contains(Name, 'eks-ci-')].Name" \
    --output json 2> /dev/null)

  # Extract used numbers from existing records
  local used_numbers=()
  local seen_numbers=()
  if [[ -n "${existing_records}" ]]; then
    while IFS= read -r record; do
      record=$(echo "${record}" | sed 's/^"//; s/"$//; s/,$//')
      if [[ "${record}" =~ eks-ci-([0-9]+)\.${region}\.${AWS_EKS_PARENT_DOMAIN} ]]; then
        local number="${BASH_REMATCH[1]}"
        local already_seen=false
        for seen_num in "${seen_numbers[@]}"; do
          if [[ "${seen_num}" == "${number}" ]]; then
            already_seen=true
            break
          fi
        done
        if [[ "${already_seen}" == false ]]; then
          used_numbers+=("${number}")
          seen_numbers+=("${number}")
          log::debug "Detected used domain slot: ${number}"
        fi
      fi
    done < <(echo "${existing_records}" | jq -r '.[]' 2> /dev/null || echo "${existing_records}" | grep -o '"[^"]*"' | sed 's/"//g')
  else
    log::debug "No existing records found with 'eks-ci-' pattern, will start with number 1"
  fi

  # Fallback: if no records found, try getting all records and filtering locally
  if [[ ${#used_numbers[@]} -eq 0 ]]; then
    log::debug "Trying fallback approach - getting all records and filtering locally..."
    local all_records
    all_records=$(aws route53 list-resource-record-sets \
      --hosted-zone-id "${hosted_zone_id}" \
      --query "ResourceRecordSets[].Name" \
      --output json 2> /dev/null)

    while IFS= read -r record; do
      record=$(echo "${record}" | sed 's/^"//; s/"$//; s/,$//')
      if [[ "${record}" =~ eks-ci-([0-9]+)\.${region}\.${AWS_EKS_PARENT_DOMAIN} ]]; then
        local number="${BASH_REMATCH[1]}"
        local already_seen=false
        for seen_num in "${seen_numbers[@]}"; do
          if [[ "${seen_num}" == "${number}" ]]; then
            already_seen=true
            break
          fi
        done
        if [[ "${already_seen}" == false ]]; then
          used_numbers+=("${number}")
          seen_numbers+=("${number}")
          log::debug "Detected used domain slot (fallback): ${number}"
        fi
      fi
    done < <(echo "${all_records}" | jq -r '.[]' 2> /dev/null || echo "${all_records}" | grep -o '"[^"]*"' | sed 's/"//g')
  fi

  log::info "Found ${#used_numbers[@]} existing domains"

  # Check each potential domain to find the first one that's actually not in use
  local number=1
  for ((i = 1; i <= max_attempts; i++)); do
    local test_domain="eks-ci-${number}.${region}.${AWS_EKS_PARENT_DOMAIN}"
    log::debug "Testing domain availability"
    local domain_exists
    domain_exists=$(aws route53 list-resource-record-sets \
      --hosted-zone-id "${hosted_zone_id}" \
      --query "ResourceRecordSets[?Name == '${test_domain}.'].{Name:Name,Type:Type}" \
      --output json 2> /dev/null)

    if [[ -z "${domain_exists}" ]] || [[ "${domain_exists}" == "[]" ]] || [[ "${domain_exists}" == "null" ]]; then
      log::success "Found available domain (not found in Route53)"
      echo "${number}"
      return 0
    else
      log::debug "Domain is in use in Route53, trying next number..."
    fi

    ((number++))
  done

  log::error "Could not find available domain number after ${max_attempts} attempts"
  return 1
}

# Create a placeholder DNS record (CNAME -> localhost) to reserve a domain number.
# Args: domain_name
_aws::create_placeholder_dns_record() {
  local domain_name=$1

  _aws::require_param "domain_name" "${domain_name}" || return 1

  local domain_prefix
  if [[ "${domain_name}" =~ ^(eks-ci-[0-9]+\.[a-z0-9-]+)\. ]]; then
    domain_prefix="${BASH_REMATCH[1]}"
  else
    domain_prefix="${domain_name}"
  fi

  log::info "Creating placeholder DNS record to reserve domain: ${domain_prefix}"

  local hosted_zone_id
  hosted_zone_id=$(_aws::get_hosted_zone_id) || return 1

  local change_batch
  change_batch=$(
    cat << ENDJSON
{
  "Changes": [
    {
      "Action": "UPSERT",
      "ResourceRecordSet": {
        "Name": "${domain_name}",
        "Type": "CNAME",
        "TTL": 300,
        "ResourceRecords": [
          {
            "Value": "localhost"
          }
        ]
      }
    }
  ]
}
ENDJSON
  )

  if _aws::apply_route53_change "${hosted_zone_id}" "${change_batch}"; then
    log::success "Placeholder DNS record created successfully"
    return 0
  else
    log::error "Failed to create placeholder DNS record"
    return 1
  fi
}

# Create or update a CNAME record in Route53.
# Args: domain_name, target_value
_aws::update_route53_dns_record() {
  local domain_name=$1
  local target_value=$2

  _aws::require_param "domain_name" "${domain_name}" || return 1
  _aws::require_param "target_value" "${target_value}" || return 1

  local masked_domain
  local masked_target
  masked_domain=$(_aws::mask_value "${domain_name}")
  masked_target=$(_aws::mask_value "${target_value}")
  log::info "Updating DNS record for domain ${masked_domain} -> target ${masked_target}"

  local hosted_zone_id
  hosted_zone_id=$(_aws::get_hosted_zone_id) || return 1

  local change_batch
  change_batch=$(
    cat << ENDJSON
{
  "Changes": [
    {
      "Action": "UPSERT",
      "ResourceRecordSet": {
        "Name": "${domain_name}",
        "Type": "CNAME",
        "TTL": 300,
        "ResourceRecords": [
          {
            "Value": "${target_value}"
          }
        ]
      }
    }
  ]
}
ENDJSON
  )

  _aws::apply_route53_change "${hosted_zone_id}" "${change_batch}"
}

# Verify that a DNS record resolves to a valid IP address.
# Args: domain_name, expected_target, max_attempts (default: 30), wait_seconds (default: 10)
_aws::verify_dns_resolution() {
  local domain_name=$1
  local expected_target=$2
  local max_attempts=${3:-30}
  local wait_seconds=${4:-10}

  _aws::require_param "domain_name" "${domain_name}" || return 1

  log::info "Verifying DNS resolution for configured domain"

  for ((i = 1; i <= max_attempts; i++)); do
    log::debug "Checking DNS resolution (attempt ${i}/${max_attempts})..."

    local resolved_target
    resolved_target=$(nslookup "${domain_name}" 2> /dev/null | grep -A1 "Name:" | tail -1 | awk '{print $2}')

    if [[ -n "${resolved_target}" && "${resolved_target}" != "NXDOMAIN" ]]; then
      log::success "DNS record found"

      if [[ -n "${expected_target}" ]]; then
        if [[ "${resolved_target}" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
          log::success "DNS record is resolving to a valid IP address"
          return 0
        else
          log::warn "DNS record target doesn't look like a valid IP address"
        fi
      else
        log::success "DNS record is resolving"
        return 0
      fi
    else
      log::debug "DNS record not found yet (attempt ${i}/${max_attempts})"
    fi

    if [[ $i -lt $max_attempts ]]; then
      log::debug "Waiting ${wait_seconds} seconds before next attempt..."
      sleep "${wait_seconds}"
    fi
  done

  log::error "DNS resolution verification failed after ${max_attempts} attempts"
  return 1
}

# Delete a DNS record from Route53 using the verified record snapshot.
# Args: domain_name
aws::cleanup_dns_record() {
  local domain_name=$1 snapshot zone_id record rc=0

  _aws::require_param "domain_name" "${domain_name}" "aws::cleanup_dns_record <domain_name>" || return 1
  _aws::require_param "AWS_EKS_PARENT_DOMAIN" "${AWS_EKS_PARENT_DOMAIN:-}" || return 1

  log::info "Cleaning up EKS DNS record"
  log::debug "Checking if DNS record exists"
  snapshot=$(eks_domain::record_snapshot "${AWS_EKS_PARENT_DOMAIN}" "${domain_name}") || rc=$?
  case "${rc}" in
    0) ;;
    2)
      log::success "DNS record does not exist, nothing to clean up"
      return 0
      ;;
    *)
      log::error "Cannot read the DNS record for ${domain_name}"
      return 1
      ;;
  esac

  log::debug "Found existing DNS record"
  zone_id=$(printf '%s' "${snapshot}" | cut -f1)
  record=$(printf '%s' "${snapshot}" | cut -f2-)
  log::info "Deleting DNS record..."
  if eks_domain::delete_snapshot "${zone_id}" "${record}"; then
    log::success "DNS record deleted"
    return 0
  fi
  log::error "Failed to delete DNS record"
  return 1
}

# ==============================================================================
# Domain Name Generation
# ==============================================================================

# Generate a dynamic domain name (eks-ci-N.region.parent_domain) and reserve it.
aws::generate_domain_name() {
  log::info "Generating dynamic domain name..."

  local region
  if ! region=$(aws::get_cluster_region "$K8S_CLUSTER_URL"); then
    log::error "Could not determine AWS region"
    return 1
  fi

  local number
  if ! number=$(_aws::find_available_domain_number "${region}"); then
    log::error "Could not find available domain number"
    return 1
  fi

  local domain_name="eks-ci-${number}.${region}.${AWS_EKS_PARENT_DOMAIN}"
  local domain_prefix="eks-ci-${number}.${region}"
  log::info "Generated dynamic domain name: ${domain_prefix}"

  # Reserve the domain number by creating a placeholder DNS record
  log::debug "Reserving domain number ${number} by creating placeholder DNS record..."
  if ! _aws::create_placeholder_dns_record "${domain_name}"; then
    log::error "Failed to create placeholder DNS record for domain: ${domain_prefix}"
    return 1
  fi

  log::success "Successfully reserved domain number ${number} with placeholder record"
  echo "${domain_name}"
}

# Kept local deployments must remember their Route53 hostname even when no ingress
# exists yet, so an interrupted suite switch can reclaim the slot instead of leaking
# it. The state lives in a dedicated namespace: a Keycloak rebuild or a suite switch
# cannot erase it, and local reruns start with a fresh work directory.
readonly _AWS_EKS_DOMAIN_NAMESPACE="rhdh-e2e-state"
readonly _AWS_EKS_DOMAIN_CONFIGMAP="rhdh-eks-domain"

# Print the remembered hostname state as JSON.
# Returns 1 when nothing has been remembered yet, 2 when the state cannot be read:
# a transient API error must not look like a released slot.
_aws::domain_state() {
  local state rc=0

  state=$(kubectl get configmap "${_AWS_EKS_DOMAIN_CONFIGMAP}" \
    --namespace="${_AWS_EKS_DOMAIN_NAMESPACE}" -o json 2>&1) || rc=$?
  if [[ ${rc} -ne 0 ]]; then
    # The namespace is created with the first state write, so a missing namespace
    # and a missing ConfigMap both mean that nothing was remembered.
    if [[ "${state}" == *NotFound* ]]; then
      return 1
    fi
    return 2
  fi
  printf '%s\n' "${state}"
}

_aws::ensure_domain_namespace() {
  local manifest
  manifest=$(kubectl create namespace "${_AWS_EKS_DOMAIN_NAMESPACE}" --dry-run=client -o yaml) || return 1
  printf '%s\n' "${manifest}" | kubectl apply -f - > /dev/null
}

# Print the load balancer hostnames of the ingresses in the given namespaces.
# Args: namespace...
_aws::ingress_lb_hosts() {
  local namespace host
  for namespace in "$@"; do
    while IFS= read -r host; do
      [[ -n "${host}" ]] && echo "${host}"
    done < <(kubectl get ingress --namespace="${namespace}" \
      -o jsonpath='{range .items[*]}{.status.loadBalancer.ingress[*].hostname}{"\n"}{end}' 2> /dev/null || true)
  done
}

# Remember the hostname of the deployment being prepared, the namespace that owns
# it and the Route53 target that proves the slot. For a reused slot this is the
# verified record target, so an interrupted switch can still prove ownership even
# when the previous best-effort load balancer patch did not run. For a fresh
# reservation it is "localhost", the placeholder this run created.
# Args: domain_name, owner_namespace, record_target
aws::remember_domain() {
  local domain_name=$1 owner_namespace=$2 record_target=$3 manifest

  _aws::require_param "domain_name" "${domain_name}" "aws::remember_domain <domain_name> <namespace> <target>" || return 1
  _aws::require_param "owner_namespace" "${owner_namespace}" "aws::remember_domain <domain_name> <namespace> <target>" || return 1
  _aws::require_param "record_target" "${record_target}" "aws::remember_domain <domain_name> <namespace> <target>" || return 1
  _aws::require_param "AWS_EKS_PARENT_DOMAIN" "${AWS_EKS_PARENT_DOMAIN:-}" || return 1
  _aws::require_param "K8S_CLUSTER_URL" "${K8S_CLUSTER_URL:-}" || return 1
  _aws::ensure_domain_namespace || return 1
  manifest=$(kubectl create configmap "${_AWS_EKS_DOMAIN_CONFIGMAP}" \
    --namespace="${_AWS_EKS_DOMAIN_NAMESPACE}" \
    --from-literal=domain="${domain_name}" \
    --from-literal=namespace="${owner_namespace}" \
    --from-literal=zone="${AWS_EKS_PARENT_DOMAIN}" \
    --from-literal=cluster="${K8S_CLUSTER_URL}" \
    --from-literal=lb="${record_target}" \
    --dry-run=client -o yaml) || return 1
  printf '%s\n' "${manifest}" | kubectl apply -f - > /dev/null
}

# Remember the load balancer the kept deployment's record points at, so a rerun can
# prove the slot is ours even after the namespace and its ingress are gone.
# Args: lb_hostname
aws::remember_domain_lb() {
  local lb_hostname=$1

  _aws::require_param "lb_hostname" "${lb_hostname}" "aws::remember_domain_lb <lb_hostname>" || return 1
  kubectl patch configmap "${_AWS_EKS_DOMAIN_CONFIGMAP}" \
    --namespace="${_AWS_EKS_DOMAIN_NAMESPACE}" --type merge \
    --patch "{\"data\":{\"lb\":\"${lb_hostname}\"}}" > /dev/null
}

# Print the host of a kept deployment and the Route53 target that proves ownership,
# separated by a tab. A slot counts as taken only while its Route53 record exists,
# so the remembered hostname is reused only when the record still belongs here: it
# holds the reservation placeholder, the load balancer remembered from the last run
# for a namespace requested here, or one that a requested namespace currently serves.
# A released slot can already belong to another cluster.
# Returns 1 when nothing is remembered or the record is gone, 2 when the remembered
# state or the record cannot be read.
# Args: namespace...
aws::find_existing_domain() {
  local remembered remembered_ns remembered_zone remembered_cluster remembered_lb
  local cluster_region record_targets target namespace host owned=false record_rc=0
  local remembered_requested=false matched="" state fields="" state_rc=0
  local -a hosts=() targets=()

  [[ -n "${AWS_EKS_PARENT_DOMAIN:-}" ]] || return 1
  cluster_region=$(aws::get_cluster_region "${K8S_CLUSTER_URL}" 2> /dev/null || true)
  [[ -n "${cluster_region}" ]] || return 1

  # A read error is not the same as a released slot: regenerating then would
  # overwrite the only state that identifies the kept record.
  state=$(_aws::domain_state) || state_rc=$?
  case "${state_rc}" in
    0) ;;
    1)
      log::debug "No remembered EKS hostname state"
      return 1
      ;;
    *)
      log::error "Cannot read the remembered EKS hostname state; refusing to replace it"
      return 2
      ;;
  esac

  # Join on a pipe, not a tab: read collapses empty tab-separated fields. None of
  # the state values can hold a pipe.
  if ! fields=$(printf '%s' "${state}" \
    | jq -r '[(.data.domain // ""), (.data.namespace // ""), (.data.zone // ""), (.data.cluster // ""), (.data.lb // "")] | join("|")'); then
    log::error "Cannot parse the remembered EKS hostname state; refusing to replace it"
    return 2
  fi
  IFS='|' read -r remembered remembered_ns remembered_zone remembered_cluster remembered_lb <<< "${fields}"
  [[ -n "${remembered}" ]] || return 1
  [[ "${remembered_cluster}" == "${K8S_CLUSTER_URL}" ]] || return 1
  [[ "${remembered_zone}" == "${AWS_EKS_PARENT_DOMAIN}" ]] || return 1
  eks_domain::hostname_is_slot "${remembered}" "${AWS_EKS_PARENT_DOMAIN}" "${cluster_region}" || return 1

  # A read error is not the same as a released slot: regenerating then would leak
  # the record and overwrite the only state that identifies it.
  record_targets=$(eks_domain::record_targets "${AWS_EKS_PARENT_DOMAIN}" "${remembered}" 2> /dev/null) || record_rc=$?
  case "${record_rc}" in
    0) ;;
    2)
      log::debug "Route53 record for the remembered EKS hostname is absent"
      return 1
      ;;
    *)
      log::error "Cannot read the Route53 record for the remembered EKS hostname; refusing to replace it"
      return 2
      ;;
  esac

  while IFS= read -r target; do
    [[ -n "${target}" ]] && targets+=("${target}")
  done <<< "${record_targets}"
  for namespace in "$@"; do
    [[ "${remembered_ns}" == "${namespace}" ]] || continue
    remembered_requested=true
    while IFS= read -r host; do
      [[ -n "${host}" ]] && hosts+=("${host}")
    done < <(_aws::ingress_lb_hosts "${namespace}")
  done

  for target in "${targets[@]}"; do
    if [[ "${target}" == "localhost" ]]; then
      matched="${target}"
      owned=true
      break
    fi
    if [[ "${remembered_requested}" == "true" && "${target}" == "${remembered_lb}" ]]; then
      matched="${target}"
      owned=true
      break
    fi
    for host in "${hosts[@]}"; do
      if [[ "${host}" == "${target}" ]]; then
        matched="${target}"
        owned=true
        break 2
      fi
    done
  done
  [[ "${owned}" == "true" ]] || return 1

  log::debug "Reusing the remembered EKS hostname"
  printf '%s\t%s\n' "${remembered}" "${matched}"
}

# ==============================================================================
# ACM Certificate Management
# ==============================================================================

# Must outlive the longest job using the certificate.
readonly _AWS_CERTIFICATE_MIN_VALIDITY_SECONDS=$((2 * 24 * 60 * 60))

# jq function: AWS CLI timestamp (UTC ISO 8601 or epoch) to epoch seconds.
readonly _AWS_JQ_EPOCH='def epoch: if type == "number" then . else sub("\\.[0-9]+"; "") | sub("(\\+00:00|Z)$"; "Z") | fromdateiso8601 end;'

# Print the AWS error code from AWS CLI stderr; the message itself can contain
# ARNs and domain names.
# Args: error_file
_aws::error_code() {
  local code
  code=$(sed -n 's/.*An error occurred (\([^)]*\)).*/\1/p' "$1" | head -n 1)
  echo "${code:-unknown error}"
}

# List the certificates in the given statuses as JSON.
# Args: region, status...
_aws::list_certificates() {
  local region=$1
  shift

  # The CLI prints timestamps in local time; jq can parse only UTC.
  if ! TZ=UTC aws acm list-certificates --region "${region}" \
    --certificate-statuses "$@" --output json 2> /dev/null; then
    log::error "Failed to list ACM certificates"
    return 1
  fi
}

# Print the ARN of the latest-expiring ISSUED certificate that is still valid
# for _AWS_CERTIFICATE_MIN_VALIDITY_SECONDS, if any.
# Args: region, domain_name
_aws::find_reusable_certificate() {
  local region=$1
  local domain_name=$2

  local min_not_after
  min_not_after=$(($(date +%s) + _AWS_CERTIFICATE_MIN_VALIDITY_SECONDS))

  local certificates
  certificates=$(_aws::list_certificates "${region}" ISSUED) || return 1

  echo "${certificates}" | jq -r --arg domain "${domain_name}" --argjson min "${min_not_after}" "${_AWS_JQ_EPOCH}"'
    [.CertificateSummaryList[]
      | select(.DomainName == $domain)
      | .expiry = (.NotAfter | epoch)
      | select(.expiry > $min)]
    | sort_by(.expiry) | last | .CertificateArn // empty'
}

# Print the ARN of the newest certificate pending validation, if any.
# Args: region, domain_name
_aws::find_pending_certificate() {
  local region=$1
  local domain_name=$2

  local certificates
  certificates=$(_aws::list_certificates "${region}" PENDING_VALIDATION) || return 1

  echo "${certificates}" | jq -r --arg domain "${domain_name}" "${_AWS_JQ_EPOCH}"'
    [.CertificateSummaryList[] | select(.DomainName == $domain)]
    | sort_by(.CreatedAt | epoch) | last | .CertificateArn // empty'
}

# Request a DNS-validated certificate and print its ARN.
# Args: region, domain_name
_aws::request_certificate() {
  local region=$1
  local domain_name=$2

  # Requests with the same token within an hour return the same certificate.
  local idempotency_token
  idempotency_token="rhdhekscert$(date -u +%Y%m%d%H)"

  log::info "Requesting a new certificate..."
  local certificate_arn request_error
  request_error=$(mktemp "${TMPDIR:-/tmp}/acm-request-XXXXXX")
  if ! certificate_arn=$(aws acm request-certificate \
    --region "${region}" \
    --domain-name "${domain_name}" \
    --validation-method DNS \
    --idempotency-token "${idempotency_token}" \
    --query 'CertificateArn' \
    --output text 2> "${request_error}") || [[ -z "${certificate_arn}" ]]; then
    log::error "Failed to request a new certificate: $(_aws::error_code "${request_error}")"
    rm -f "${request_error}"
    return 1
  fi
  rm -f "${request_error}"

  log::success "New certificate requested"
  echo "${certificate_arn}"
}

# Create the validation record of a pending certificate and wait until it is issued.
# Args: region, certificate_arn
_aws::wait_for_certificate() {
  local region=$1
  local certificate_arn=$2

  local max_attempts=60
  local wait_seconds=30
  # A new certificate cannot be read for a few seconds after the request.
  local max_read_failures=5
  local read_failures=0
  local validation_record_created=false
  local read_error
  read_error=$(mktemp "${TMPDIR:-/tmp}/acm-describe-XXXXXX")

  for ((i = 1; i <= max_attempts; i++)); do
    local certificate_details
    if ! certificate_details=$(aws acm describe-certificate --region "${region}" \
      --certificate-arn "${certificate_arn}" --output json 2> "${read_error}"); then
      read_failures=$((read_failures + 1))
      log::warn "Could not read the certificate status (${read_failures}/${max_read_failures}): $(_aws::error_code "${read_error}")"
      if ((read_failures >= max_read_failures)); then
        log::error "Giving up reading the certificate status"
        rm -f "${read_error}"
        return 1
      fi
    else
      read_failures=0

      local status
      status=$(echo "${certificate_details}" | jq -r '.Certificate.Status // empty')

      case "${status}" in
        ISSUED)
          log::success "Certificate has been issued"
          rm -f "${read_error}"
          return 0
          ;;
        PENDING_VALIDATION)
          # ACM fills in the validation record a few seconds after the request.
          if [[ "${validation_record_created}" == false ]]; then
            local validation_name validation_value
            validation_name=$(echo "${certificate_details}" | jq -r '.Certificate.DomainValidationOptions[0].ResourceRecord.Name // empty')
            validation_value=$(echo "${certificate_details}" | jq -r '.Certificate.DomainValidationOptions[0].ResourceRecord.Value // empty')

            if [[ -n "${validation_name}" && -n "${validation_value}" ]]; then
              log::info "Creating DNS validation record..."
              if _aws::update_route53_dns_record "${validation_name}" "${validation_value}"; then
                validation_record_created=true
              else
                log::warn "Failed to create DNS validation record, retrying"
              fi
            fi
          fi
          log::info "Certificate is pending validation (attempt ${i}/${max_attempts})"
          ;;
        *)
          log::error "Certificate validation ended with status: ${status:-unknown}"
          rm -f "${read_error}"
          return 1
          ;;
      esac
    fi

    if [[ $i -lt $max_attempts ]]; then
      sleep "${wait_seconds}"
    fi
  done

  rm -f "${read_error}"
  log::error "Certificate was not issued within $((max_attempts * wait_seconds / 60)) minutes"
  return 1
}

# Delete expired, failed and timed-out certificates for the domain (best effort).
# Args: region, domain_name
_aws::delete_unusable_certificates() {
  local region=$1
  local domain_name=$2

  local unusable_arns
  unusable_arns=$(aws acm list-certificates --region "${region}" \
    --certificate-statuses EXPIRED VALIDATION_TIMED_OUT FAILED \
    --query "CertificateSummaryList[?DomainName=='${domain_name}'].CertificateArn" \
    --output text 2> /dev/null) || return 0

  local arn
  for arn in ${unusable_arns}; do
    [[ "${arn}" == "None" ]] && continue
    if aws acm delete-certificate --region "${region}" --certificate-arn "${arn}" &> /dev/null; then
      log::info "Deleted an unusable certificate"
    else
      log::warn "Could not delete an unusable certificate"
    fi
  done
}

# Find or request the *.<region>.<parent> certificate shared by all slots in the
# region. ACM does not renew it while no load balancer uses it, so a new one is
# requested before it expires.
# Exports EKS_DOMAIN_NAME_CERTIFICATE_ARN on success.
# Args: domain_name
aws::get_certificate() {
  local domain_name=$1

  _aws::require_param "domain_name" "${domain_name}" "aws::get_certificate <domain_name>" || return 1

  if [[ "${domain_name}" != *.*.* ]]; then
    log::error "Domain name must have a slot, region and parent domain"
    return 1
  fi
  local wildcard_domain="*.${domain_name#*.}"

  log::info "Retrieving wildcard certificate for the configured domain"

  if ! command -v aws &> /dev/null; then
    log::error "AWS CLI is not installed or not in PATH"
    return 1
  fi

  if ! aws sts get-caller-identity &> /dev/null; then
    log::error "AWS credentials are not configured or invalid"
    return 1
  fi

  local region
  if ! region=$(aws::get_cluster_region "$K8S_CLUSTER_URL"); then
    log::error "Failed to get cluster AWS region"
    return 1
  fi
  log::info "Using region: ${region}"

  # Unusable certificates count against the ACM quota.
  _aws::delete_unusable_certificates "${region}" "${wildcard_domain}"

  log::info "Searching for a reusable certificate in AWS Certificate Manager..."
  local certificate_arn
  certificate_arn=$(_aws::find_reusable_certificate "${region}" "${wildcard_domain}") || return 1

  if [[ -n "${certificate_arn}" ]]; then
    log::success "Found a valid certificate"
  else
    log::info "No certificate is valid for at least $((_AWS_CERTIFICATE_MIN_VALIDITY_SECONDS / 3600)) more hours"

    certificate_arn=$(_aws::find_pending_certificate "${region}" "${wildcard_domain}") || return 1
    if [[ -n "${certificate_arn}" ]]; then
      log::info "Waiting for a certificate that is already pending validation"
    else
      certificate_arn=$(_aws::request_certificate "${region}" "${wildcard_domain}") || return 1
    fi

    _aws::wait_for_certificate "${region}" "${certificate_arn}" || return 1
  fi

  export EKS_DOMAIN_NAME_CERTIFICATE_ARN="${certificate_arn}"
  log::info "Certificate ARN exported as EKS_DOMAIN_NAME_CERTIFICATE_ARN"

  log::success "EKS certificate retrieval completed successfully"
}

# ==============================================================================
# Ingress Configuration
# ==============================================================================

# Set up EKS ingress hosts configuration and update Route53 DNS.
# Args: namespace, ingress_name, domain_name
aws::configure_ingress_and_dns() {
  local namespace=$1
  local ingress_name=$2
  local domain_name=${3:-${EKS_INSTANCE_DOMAIN_NAME:-}}

  _aws::require_param "namespace" "${namespace}" "aws::configure_ingress_and_dns <namespace> <ingress_name> [domain_name]" || return 1
  _aws::require_param "ingress_name" "${ingress_name}" "aws::configure_ingress_and_dns <namespace> <ingress_name> [domain_name]" || return 1

  log::info "Setting up EKS ingress hosts configuration..."

  log::debug "Waiting for ingress ${ingress_name} to be available in namespace ${namespace}..."
  local max_attempts=30
  local wait_seconds=10
  local ingress_address=""

  for ((i = 1; i <= max_attempts; i++)); do
    log::debug "Attempt ${i} of ${max_attempts} to get ingress address..."

    ingress_address=$(kubectl get ingress "${ingress_name}" -n "${namespace}" \
      -o jsonpath='{.status.loadBalancer.ingress[0].hostname}' 2> /dev/null)

    if [[ -n "${ingress_address}" ]]; then
      log::success "Successfully retrieved ingress address"
      break
    else
      log::debug "Ingress address not available yet, waiting ${wait_seconds} seconds..."
      sleep "${wait_seconds}"
    fi
  done

  if [[ -z "${ingress_address}" ]]; then
    log::error "Failed to get ingress address after ${max_attempts} attempts"
    return 1
  fi

  export EKS_INGRESS_HOSTNAME="${ingress_address}"
  # Only a Route53 change that was accepted is safe to persist as ownership
  # evidence: the record set is authoritative even while DNS propagates.
  # Callers in keep mode check this flag.
  export EKS_DNS_UPDATE_CONFIRMED=false

  log::success "EKS ingress hosts configuration completed successfully"

  # Update DNS record in Route53 if domain name is configured
  if [[ -n "${domain_name}" ]]; then
    local masked_domain
    local masked_target
    masked_domain=$(_aws::mask_value "${domain_name}")
    masked_target=$(_aws::mask_value "${ingress_address}")
    log::info "Updating DNS record for domain ${masked_domain} -> target ${masked_target}"

    if _aws::update_route53_dns_record "${domain_name}" "${ingress_address}"; then
      EKS_DNS_UPDATE_CONFIRMED=true
      log::success "DNS record updated successfully"

      if _aws::verify_dns_resolution "${domain_name}" "${ingress_address}" 30 15; then
        log::success "DNS resolution verified successfully"
      else
        log::warn "DNS resolution verification failed, but record was updated"
      fi
    else
      log::warn "Failed to update DNS record, but ingress is still functional"
    fi
  else
    log::debug "No domain name configured, skipping DNS update"
  fi
}
