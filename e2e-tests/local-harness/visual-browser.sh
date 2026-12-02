#!/bin/bash
#
# Runs the cluster-free visual tests with the browser inside the Playwright
# image CI uses (RHIDP-16227), so screenshots match the committed baselines.
# The harness servers still run on the host; the browser reaches them through
# the Playwright client (connectOptions.exposeNetwork).
#
#   ./local-harness/visual-browser.sh                      # compare
#   ./local-harness/visual-browser.sh --update-snapshots   # refresh baselines
#
# Extra arguments go to `playwright test`. Requires Docker or Podman
# (CONTAINER_ENGINE=podman to pick Podman when both are installed).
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
# Docker rejects tag+digest references in some versions; keep the digest only.
IMAGE_REF="mcr.microsoft.com/playwright@${IMAGE##*@}"

ENGINE="${CONTAINER_ENGINE:-$(command -v docker || command -v podman || true)}"
if [[ -z "${ENGINE}" ]]; then
  echo "ERROR: Docker or Podman is required" >&2
  exit 1
fi

CONTAINER="rhdh-visual-browser-$$"
cleanup() { "${ENGINE}" rm -f "${CONTAINER}" > /dev/null 2>&1 || true; }
trap cleanup EXIT

echo "======= Starting Playwright ${PW_VERSION} browser server (${IMAGE_REF})"
# Native architecture: Chromium crashes under amd64 emulation on arm64 hosts.
case "$(uname -m)" in
  arm64 | aarch64) PLATFORM="linux/arm64" ;;
  *) PLATFORM="linux/amd64" ;;
esac
"${ENGINE}" run -d --rm --init --name "${CONTAINER}" --platform "${PLATFORM}" \
  -p "127.0.0.1:${PORT}:3000" --workdir /home/pwuser --user pwuser \
  "${IMAGE_REF}" \
  /bin/sh -c "npx -y playwright@${PW_VERSION} run-server --port 3000 --host 0.0.0.0" > /dev/null

for _ in $(seq 1 120); do
  if curl -s -o /dev/null "http://127.0.0.1:${PORT}/"; then
    break
  fi
  sleep 1
done

cd "${E2E_DIR}"
PW_TEST_CONNECT_WS_ENDPOINT="ws://127.0.0.1:${PORT}/" \
  yarn playwright test --config=playwright.local-visual.config.ts "$@"
