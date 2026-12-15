#!/usr/bin/env bash
# Pre-script: resolve issue/PR and Dependabot alerts snapshot for RHDH core.
# Runs on the trusted runner before the sandbox starts. Writes the raw
# GitHub list-alerts JSON for --alerts-json (no token in the sandbox).
#
# Scope: product root yarn.lock only (package.json / packages/* / plugins/*).
# e2e-tests/ and .ci/ are never included.
#
# Dependabot alerts (priority order):
#   1. CVE schedule — plan job uploads cve-schedule-alerts/product.json;
#      pre-script downloads that artifact.
#   2. Legacy — dependabot_alerts embedded in event-payload.json (deprecated).
#   3. Fallback — RHDH_SECURITY_BOT_TOKEN or GH_TOKEN API fetch (local / legacy).
#
# Tokens:
#   REVIEW_TOKEN / GH_TOKEN — issue/PR metadata and commenting (minted)
set -euo pipefail

WORKSPACE_DIR="/tmp/workspace"
mkdir -p "${WORKSPACE_DIR}"

_TOKEN="${REVIEW_TOKEN:-${GH_TOKEN:-}}"
if [[ -n "${_TOKEN}" ]]; then
  echo "::add-mask::${_TOKEN}"
  export GH_TOKEN="${_TOKEN}"
fi

if [[ -n "${RHDH_SECURITY_BOT_TOKEN:-}" ]]; then
  echo "::add-mask::${RHDH_SECURITY_BOT_TOKEN}"
fi

EVENT_FILE=".fullsend/dispatch/event-payload.json"

ISSUE_URL="${ISSUE_URL:-${GITHUB_PR_URL:-${GITHUB_ISSUE_URL:-}}}"
REPO_FULL_NAME="${REPO_FULL_NAME:-}"
ISSUE_NUMBER="${ISSUE_NUMBER:-${PR_NUMBER:-}}"
DEPENDABOT_REPO=""
ALERTS_FILE="product.json"

if [[ -f "${EVENT_FILE}" ]]; then
  if [[ -z "${REPO_FULL_NAME}" ]]; then
    REPO_FULL_NAME="$(jq -r '.repository.full_name // empty' "${EVENT_FILE}")"
  fi
  if [[ -z "${ISSUE_NUMBER}" ]]; then
    ISSUE_NUMBER="$(jq -r '.issue.number // .pull_request.number // empty' "${EVENT_FILE}")"
  fi
  if [[ -z "${ISSUE_URL}" ]]; then
    ISSUE_URL="$(jq -r '.issue.html_url // .pull_request.html_url // empty' "${EVENT_FILE}")"
  fi
  DEPENDABOT_REPO="$(jq -r '.cve_schedule.dependabot_repo // empty' "${EVENT_FILE}" 2>/dev/null || true)"
  ALERTS_FILE="$(jq -r '.cve_schedule.alerts_file // "product.json"' "${EVENT_FILE}" 2>/dev/null || true)"
  if [[ -z "${ALERTS_FILE}" ]]; then
    ALERTS_FILE="product.json"
  fi
fi

if [[ -z "${ISSUE_URL}" && -n "${REPO_FULL_NAME}" && -n "${ISSUE_NUMBER}" ]]; then
  ISSUE_URL="https://github.com/${REPO_FULL_NAME}/issues/${ISSUE_NUMBER}"
fi

if [[ -z "${ISSUE_URL}" ]]; then
  echo "::error::ISSUE_URL (or ISSUE_NUMBER+REPO_FULL_NAME) is required"
  exit 1
fi

if [[ "${ISSUE_URL}" =~ ^https://github\.com/([A-Za-z0-9._-]+/[A-Za-z0-9._-]+)/(pull|issues)/([0-9]+)([?#].*)?$ ]]; then
  URL_REPO="${BASH_REMATCH[1]}"
  URL_NUMBER="${BASH_REMATCH[3]}"
else
  echo "::error::ISSUE_URL is not a GitHub issue or pull request URL: ${ISSUE_URL}"
  exit 1
fi

if [[ -z "${REPO_FULL_NAME}" ]]; then
  REPO_FULL_NAME="${URL_REPO}"
elif [[ "${REPO_FULL_NAME}" != "${URL_REPO}" ]]; then
  echo "::error::REPO_FULL_NAME (${REPO_FULL_NAME}) does not match URL repo (${URL_REPO})"
  exit 1
fi

if [[ -z "${ISSUE_NUMBER}" ]]; then
  ISSUE_NUMBER="${URL_NUMBER}"
elif [[ "${ISSUE_NUMBER}" != "${URL_NUMBER}" ]]; then
  echo "::error::ISSUE_NUMBER (${ISSUE_NUMBER}) does not match URL number (${URL_NUMBER})"
  exit 1
fi

if [[ ! "${ISSUE_NUMBER}" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::ISSUE_NUMBER must be a positive integer, got: '${ISSUE_NUMBER}'"
  exit 1
fi

if [[ -z "${GH_TOKEN:-}" ]]; then
  echo "::error::GH_TOKEN or REVIEW_TOKEN is required"
  exit 1
fi

if [[ -z "${DEPENDABOT_REPO}" ]]; then
  DEPENDABOT_REPO="${CVE_DEPENDABOT_REPO:-${REPO_FULL_NAME}}"
fi

# Skill CLI token for the product lockfile (not a plugins workspace name).
SKILL_TOKEN="rhdh"

CHECKOUT=""
for candidate in target-repo .; do
  if [[ -f "${candidate}/yarn.lock" && -d "${candidate}/packages" ]]; then
    CHECKOUT="${candidate}"
    break
  fi
done

load_alerts_from_artifact() {
  local run_id artifact dest_dir file
  if [[ ! -f "${EVENT_FILE}" ]]; then
    return 1
  fi
  run_id="$(jq -r '.cve_schedule.alerts_run_id // empty' "${EVENT_FILE}" 2>/dev/null || true)"
  artifact="$(jq -r '.cve_schedule.alerts_artifact // "cve-schedule-alerts"' "${EVENT_FILE}" 2>/dev/null || true)"
  if [[ -z "${run_id}" || -z "${ALERTS_FILE}" || ! "${ALERTS_FILE}" =~ ^[A-Za-z0-9._-]+$ ]]; then
    return 1
  fi
  if [[ -z "${REPO_FULL_NAME}" || -z "${GH_TOKEN:-}" ]]; then
    return 1
  fi
  dest_dir="$(mktemp -d)"
  if ! gh run download "${run_id}" --repo "${REPO_FULL_NAME}" \
    --name "${artifact}" --dir "${dest_dir}" 2>/dev/null; then
    rm -rf "${dest_dir}"
    return 1
  fi
  for file in "${dest_dir}/${ALERTS_FILE}" "${dest_dir}/cve-schedule-alerts/${ALERTS_FILE}"; do
    if [[ -f "${file}" ]]; then
      jq -c '.' "${file}" > "${WORKSPACE_DIR}/dependabot-alerts.json"
      rm -rf "${dest_dir}"
      return 0
    fi
  done
  rm -rf "${dest_dir}"
  return 1
}

filter_product_alerts() {
  # Keep only product root lockfile manifests.
  local src="$1" dest="$2"
  jq -c '
    (if type == "array" then . else [] end) as $alerts
    | def product:
        (.dependency.manifest_path // "") as $m
        | ($m == "yarn.lock" or $m == "package.json"
           or ($m | startswith("packages/"))
           or ($m | startswith("plugins/")))
          and ($m | startswith("e2e-tests/") | not)
          and ($m | startswith(".ci/") | not)
          and ($m | startswith("dynamic-plugins/") | not)
          and ($m | startswith("scripts/") | not)
          and ($m | startswith("workspaces/") | not);
    [$alerts[] | select(product)]
  ' "${src}" > "${dest}"
}

log_dropped_product_alerts() {
  local src="$1" kept="$2"
  jq -r '
    def alert_key:
      [(.number // ""), (.dependency.package.name // ""), (.dependency.manifest_path // "")] | join("::");
    (if (input | type) == "array" then input else [] end) as $kept
    | (if type == "array" then . else [] end)
    | map(select(($kept | map(alert_key) | index(alert_key)) | not))
    | .[]
    | "::notice::dropped alert #\((.number // "(no-alert-number)")) package=\((.dependency.package.name // "(unknown-package)")) manifest_path=\((.dependency.manifest_path // "(no-manifest-path)"))"
  ' "${src}" "${kept}" || true
}

DEPENDABOT_STATUS="skipped"
DEPENDABOT_SOURCE="none"
printf '%s\n' '[]' > "${WORKSPACE_DIR}/dependabot-alerts.json"
if load_alerts_from_artifact; then
  DEPENDABOT_STATUS="embedded"
  DEPENDABOT_SOURCE="artifact"
elif [[ -f "${EVENT_FILE}" ]] \
  && jq -e '.dependabot_alerts | type == "array"' "${EVENT_FILE}" >/dev/null 2>&1; then
  jq -c '.dependabot_alerts' "${EVENT_FILE}" > "${WORKSPACE_DIR}/dependabot-alerts.raw.json"
  filter_product_alerts "${WORKSPACE_DIR}/dependabot-alerts.raw.json" \
    "${WORKSPACE_DIR}/dependabot-alerts.json"
  log_dropped_product_alerts "${WORKSPACE_DIR}/dependabot-alerts.raw.json" \
    "${WORKSPACE_DIR}/dependabot-alerts.json"
  rm -f "${WORKSPACE_DIR}/dependabot-alerts.raw.json"
  DEPENDABOT_STATUS="embedded"
  DEPENDABOT_SOURCE="embedded"
else
  _ALERT_TOKEN="${RHDH_SECURITY_BOT_TOKEN:-${GH_TOKEN:-}}"
  if [[ -z "${_ALERT_TOKEN}" ]]; then
    DEPENDABOT_STATUS="missing_token"
    echo "::warning::No CVE schedule alert artifact, embedded dependabot_alerts, or RHDH_SECURITY_BOT_TOKEN/GH_TOKEN for API fetch."
  else
    ERRFILE="$(mktemp)"
    if ALERTS_RAW="$(GH_TOKEN="${_ALERT_TOKEN}" gh api --paginate \
      "repos/${DEPENDABOT_REPO}/dependabot/alerts?state=open" 2>"${ERRFILE}")"; then
      printf '%s\n' "${ALERTS_RAW}" > "${WORKSPACE_DIR}/dependabot-alerts.raw.json"
      # Normalize gh --paginate output into one flat array, then keep product manifests only.
      jq -c '
        reduce inputs as $item ([.];
          if ($item | type) == "array" then . + $item
          elif ($item | type) == "object" then . + [$item]
          else .
          end
        )
      ' "${WORKSPACE_DIR}/dependabot-alerts.raw.json" \
        > "${WORKSPACE_DIR}/dependabot-alerts.flat.json"
      filter_product_alerts "${WORKSPACE_DIR}/dependabot-alerts.flat.json" \
        "${WORKSPACE_DIR}/dependabot-alerts.json"
      log_dropped_product_alerts "${WORKSPACE_DIR}/dependabot-alerts.flat.json" \
        "${WORKSPACE_DIR}/dependabot-alerts.json"
      rm -f "${WORKSPACE_DIR}/dependabot-alerts.raw.json" \
        "${WORKSPACE_DIR}/dependabot-alerts.flat.json"
      DEPENDABOT_STATUS="ok"
      DEPENDABOT_SOURCE="api"
    else
      DEPENDABOT_STATUS="forbidden"
      echo "::warning::Dependabot alerts fetch failed: $(tr '\n' ' ' < "${ERRFILE}")"
    fi
    rm -f "${ERRFILE}"
  fi
fi

PACKAGES_FROM_ALERTS="$(jq -c '
  (if type == "array" then . else [] end)
  | [.[] | .dependency.package.name // empty]
  | unique | sort
' "${WORKSPACE_DIR}/dependabot-alerts.json")"
ALERT_COUNT="$(jq -c 'if type == "array" then length else 0 end' \
  "${WORKSPACE_DIR}/dependabot-alerts.json")"

CONTEXT_JSON="$(jq -n \
  --arg repo "${REPO_FULL_NAME}" \
  --arg dependabot_repo "${DEPENDABOT_REPO}" \
  --argjson number "${ISSUE_NUMBER}" \
  --arg url "${ISSUE_URL}" \
  --arg skill_token "${SKILL_TOKEN}" \
  --arg scope "product" \
  --arg layout "rhdh-core" \
  --arg dependabot_fetch "${DEPENDABOT_STATUS}" \
  --arg dependabot_source "${DEPENDABOT_SOURCE}" \
  --arg checkout "${CHECKOUT}" \
  --arg alerts_json "/sandbox/workspace/dependabot-alerts.json" \
  --argjson packages_from_alerts "${PACKAGES_FROM_ALERTS}" \
  --argjson alert_count "${ALERT_COUNT}" \
  '{
    repo: $repo,
    dependabot_repo: $dependabot_repo,
    issue_number: $number,
    issue_url: $url,
    skill_token: $skill_token,
    scope: $scope,
    layout: $layout,
    dependabot_fetch: $dependabot_fetch,
    dependabot_source: $dependabot_source,
    checkout: $checkout,
    alerts_json: $alerts_json,
    packages: $packages_from_alerts,
    alert_count: $alert_count
  }')"

printf '%s\n' "${CONTEXT_JSON}" > "${WORKSPACE_DIR}/package-impact-context.json"

if [[ -n "${GITHUB_ENV:-}" ]]; then
  {
    echo "ISSUE_URL=${ISSUE_URL}"
    echo "GITHUB_ISSUE_URL=${ISSUE_URL}"
    echo "REPO_FULL_NAME=${REPO_FULL_NAME}"
    echo "ISSUE_NUMBER=${ISSUE_NUMBER}"
    echo "PR_NUMBER=${ISSUE_NUMBER}"
    echo "CVE_DEPENDABOT_REPO=${DEPENDABOT_REPO}"
    echo "CVE_SKILL_TOKEN=${SKILL_TOKEN}"
  } >> "${GITHUB_ENV}"
fi

echo "::notice::package-impact target=${ISSUE_URL} scope=product skill_token=${SKILL_TOKEN} alerts_repo=${DEPENDABOT_REPO} dependabot=${DEPENDABOT_STATUS} source=${DEPENDABOT_SOURCE} alerts=${ALERT_COUNT}"
echo "ISSUE_URL=${ISSUE_URL}"
echo "REPO_FULL_NAME=${REPO_FULL_NAME}"
echo "SCOPE=product"
