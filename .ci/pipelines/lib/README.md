# Pipeline Library Modules

Utility functions organized by responsibility. See `../README.md` for development guidelines.

## Modules

### `log.sh`

Structured logging with ANSI colors.

Functions: `log::info`, `log::warn`, `log::error`, `log::success`, `log::debug`, `log::hr`

### `common.sh`

Common utilities.

Functions: `common::oc_login`, `common::sed_inplace`, `common::get_release_stream`,
`common::get_previous_release_version`

### `lifecycle.sh`

RHDH support windows from the Red Hat Product Life Cycles API. Support is computed from phase dates,
not phase names or the API's `type` field; only the EUS/LTS check matches phase names. The upgrade
job takes its baseline from here and falls back to `common::get_previous_release_version` when the
API is unreachable, returns an unparsable response, or lists no older supported version.
`LIFECYCLE_API_URL` and `LIFECYCLE_TODAY` (YYYY-MM-DD) override the endpoint and the run date.

Functions: `lifecycle::fetch`, `lifecycle::supported_versions`,
`lifecycle::extended_support_versions`, `lifecycle::upgrade_sources`,
`lifecycle::resolve_upgrade_source`

### `k8s-wait.sh`

Kubernetes wait/polling operations.

Functions: `k8s_wait::deployment`, `k8s_wait::job`, `k8s_wait::service`, `k8s_wait::endpoint`,
`k8s_wait::backstage_resource`

### `operators.sh`

Operator and OLM installations.

Functions: `operator::install_tekton`, `operator::install_olm`, `operator::uninstall_olm`

### `helm.sh`

Helm chart operations and value file manipulation.

Functions: `helm::merge_values`, `helm::get_previous_release_values`, `helm::get_chart_version`,
`helm::uninstall`, `helm::get_image_params`, `helm::install`

### `namespace.sh`

Namespace lifecycle management.

Functions: `namespace::configure`, `namespace::delete`, `namespace::force_delete`,
`namespace::remove_finalizers`, `namespace::setup_image_pull_secret`,
`namespace::create_dockerconfigjson_secret`, `namespace::add_pull_secret_to_sa`

### `config.sh`

Configuration management for ConfigMaps, dynamic plugins, and app configuration.

Functions: `config::create_app_config_map`, `config::select_config_map_file`,
`config::create_dynamic_plugins_config`, `config::prepare_operator_app_config`

### `testing.sh`

Testing utilities for CI pipelines including Playwright test execution and health checks.

Functions: `testing::run_tests`, `testing::check_backstage_running`, `testing::check_and_test`,
`testing::check_helm_upgrade`

### `keycloak.sh`

In-cluster Keycloak for the OIDC sign-in and `keycloakOrg` catalog tests (realm in
`resources/keycloak/`).

Functions: `keycloak::deploy`, `keycloak::delete`

### `postgres.sh`

PostgreSQL helpers for Helm-managed upgrade tests: readiness and version checks, application
quiescence, logical dump/restore, data-volume replacement, and migration verification.

Functions: `postgres::pod_name`, `postgres::wait_ready`, `postgres::server_major`,
`postgres::major_from_image_repository`, `postgres::seed_migration_proof`,
`postgres::verify_migration_proof`, `postgres::quiesce_application`, `postgres::dump_all`,
`postgres::remove_data_volume`, `postgres::restore_all`, `postgres::refresh_collation_versions`

## Creating New Modules

### Structure

```bash
#!/usr/bin/env bash

# Module: <module_name>
# Description: <brief description>
# Dependencies: <tools required>

# Function: namespace::function_name
# Arguments:
#   $1 - param: description
# Returns:
#   0 - Success
#   1 - Failure
namespace::function_name() {
  local param=$1

  if [[ -z "$param" ]]; then
    log::error "Missing parameter"
    return 1
  fi

  # Implementation
}
```

### Conventions

- **Files**: kebab-case (`k8s-wait.sh`)
- **Functions**: `namespace::function_name` (`k8s_wait::deployment`)
- **Private**: Underscore prefix (`_namespace::helper`)
- Validate inputs
- Log errors before returning

### Workflow

1. Create new file in `lib/`
2. Follow structure above
3. Add to `utils.sh` imports
4. Update call sites
5. Run linting:
   ```bash
   cd .ci
   yarn prettier:fix
   yarn shellcheck
   ```
