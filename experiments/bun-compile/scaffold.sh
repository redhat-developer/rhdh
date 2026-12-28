#!/usr/bin/env bash
set -euo pipefail

# Scaffold the runtime-mounted dynamic plugins used by the container tests.
# This follows rhdh-local's install model: the same RHDH installer CLI, OCI
# plugin artifacts, and app-config.dynamic-plugins.yaml output.

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$repo_root"

node_bin="${NODE_BIN:-node}"
installer="$repo_root/node_modules/@red-hat-developer-hub/cli-module-install-dynamic-plugins/bin/install-dynamic-plugins"
if [[ ! -f "$installer" ]]; then
  echo "Missing $installer. Run 'yarn install' first." >&2
  exit 1
fi
if ! command -v skopeo >/dev/null 2>&1; then
  echo "skopeo is required to install the OCI test plugins." >&2
  exit 1
fi

work="$repo_root/experiments/bun-compile/dist/scaffold"
plugins="$repo_root/experiments/bun-compile/dist/test-plugins"
config="$repo_root/experiments/bun-compile/dist/container"
rm -rf "$work" "$plugins" "$config"
mkdir -p "$work" "$plugins" "$config"

cp experiments/bun-compile/dynamic-plugins.test.yaml "$work/dynamic-plugins.yaml"
(
  cd "$work"
  "$node_bin" "$installer" install "$plugins"
)

cp "$plugins/app-config.dynamic-plugins.yaml" "$config/app-config.dynamic-plugins.yaml"
cat > "$config/custom.yaml" <<'EOF'
app:
  title: RHDH Bun Experiment
  baseUrl: http://localhost:7100
organization:
  name: Experiment
backend:
  baseUrl: http://localhost:7100
  listen:
    port: 7100
  database:
    client: better-sqlite3
    connection: ':memory:'
auth:
  environment: development
  providers:
    guest:
      dangerouslyAllowOutsideDevelopment: true
catalog:
  locations: []
permission:
  enabled: false
dynamicPlugins:
  rootDirectory: /app/dynamic-plugins-root
EOF

echo "Dynamic plugins: $plugins"
echo "Container config: $config"
