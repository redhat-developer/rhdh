#!/bin/bash
#
# Runs the visual tests with the browser in the CI Playwright image; the harness
# servers stay on the host. Extra arguments go to `playwright test`.
# Requires Docker or Podman (CONTAINER_ENGINE=podman to force Podman).
set -euo pipefail

HARNESS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
E2E_DIR="$(cd "${HARNESS_DIR}/.." && pwd)"
WORKFLOW="${E2E_DIR}/../.github/workflows/e2e-cluster-free.yaml"
PORT="${PW_VISUAL_SERVER_PORT:-3333}"

# Single source of truth: the image the CI job runs in.
IMAGE="$(sed -n 's|^[[:space:]]*image:[[:space:]]*\(mcr.microsoft.com/playwright:[^[:space:]]*\).*|\1|p' "${WORKFLOW}" | head -n 1)"
if [[ -z "${IMAGE}" ]]; then
  echo "ERROR: no Playwright image found in ${WORKFLOW}" >&2
  exit 1
fi
# The client and the server must run the same Playwright version.
PW_VERSION="$(sed -n 's|.*mcr.microsoft.com/playwright:v\([0-9.]*\)-.*|\1|p' <<< "${IMAGE}")"
if [[ -z "${PW_VERSION}" ]]; then
  echo "ERROR: cannot read the Playwright version from ${IMAGE}" >&2
  exit 1
fi
# Docker rejects tag+digest references in some versions; keep the digest only.
if [[ "${IMAGE}" != *@sha256:* ]]; then
  echo "ERROR: ${IMAGE} in ${WORKFLOW} is not pinned by digest" >&2
  exit 1
fi
IMAGE_REF="mcr.microsoft.com/playwright@${IMAGE##*@}"

ENGINE="${CONTAINER_ENGINE:-$(command -v docker || command -v podman || true)}"
if [[ -z "${ENGINE}" ]]; then
  echo "ERROR: Docker or Podman is required" >&2
  exit 1
fi

CONTAINER="rhdh-visual-browser-$$"
cleanup() { "${ENGINE}" rm -f "${CONTAINER}" > /dev/null 2>&1 || true; }
trap cleanup EXIT

# Native architecture: Chromium crashes under amd64 emulation on arm64 hosts.
case "$(uname -m)" in
  arm64 | aarch64) PLATFORM="linux/arm64" ;;
  *) PLATFORM="linux/amd64" ;;
esac
# Baselines carry no platform suffix and CI renders on amd64.
if [[ "${PLATFORM}" != linux/amd64 && ( " $* " == *" --update-snapshots"* || " $* " == *" -u "* ) ]]; then
  echo "ERROR: ${PLATFORM} renders may differ from CI (amd64); take baselines from the CI artifact (README)" >&2
  exit 1
fi
echo "======= Starting Playwright ${PW_VERSION} browser server (${IMAGE_REF})"
"${ENGINE}" run -d --init --name "${CONTAINER}" --platform "${PLATFORM}" \
  -p "127.0.0.1:${PORT}:3000" --workdir /home/pwuser --user pwuser \
  "${IMAGE_REF}" \
  /bin/sh -c "npx -y playwright@${PW_VERSION} run-server --port 3000 --host 0.0.0.0" > /dev/null

ready=false
for _ in $(seq 1 120); do
  if curl -s -o /dev/null "http://127.0.0.1:${PORT}/"; then
    ready=true
    break
  fi
  sleep 1
done
if [[ "${ready}" != true ]]; then
  echo "ERROR: browser server did not answer on port ${PORT} within 120s" >&2
  "${ENGINE}" logs "${CONTAINER}" >&2 || true
  exit 1
fi

cd "${E2E_DIR}"
PW_TEST_CONNECT_WS_ENDPOINT="ws://127.0.0.1:${PORT}/" \
  yarn playwright test --config=playwright.local-visual.config.ts "$@"
