# Pipeline Library Modules

Utility functions organized by responsibility. See `../README.md` for development guidelines.

## Modules

### `log.sh`

Structured logging with ANSI colors.

Functions: `log::info`, `log::warn`, `log::error`, `log::success`, `log::debug`, `log::hr`

### `deployment-type.sh`

Deployment type selection for the K8s (AKS, EKS, GKE) job handlers. `DEPLOYMENT_TYPE` is `all` (CI
default), `showcase` or `showcase-rbac`; a single type is kept after the run for local debugging.

Functions: `deployment::type`, `deployment::validate`, `deployment::includes`, `deployment::keep`,
`deployment::ensure_namespace_absent`, `deployment::notice_kept`,
`deployment::notice_kept_dns_record`, `deployment::resolve_eks_domain`,
`deployment::remember_domain`, `deployment::release_reserved_domain`,
`deployment::remember_domain_lb`

### `eks-domain.sh`

EKS Route53 slots (`eks-ci-N`) shared by the pipeline scripts and
`e2e-tests/local-run.sh --cleanup`. Only `aws` and `jq` are required; the caller passes the parent
zone.

Functions: `eks_domain::hostname_is_slot`, `eks_domain::zone_id`, `eks_domain::record_snapshot`,
`eks_domain::delete_snapshot`, `eks_domain::record_targets`, `eks_domain::delete_record`

### `common.sh`

Common utilities.

Functions: `common::oc_login`, `common::sed_inplace`, `common::get_release_stream`

The previous Y-stream of a release comes from `previous-y-stream` in
[`scripts/lifecycle.ts`](../../../scripts/lifecycle.ts).

`common::oc_login` and `common::kubectl_login` end with the architecture guard from `arch.sh`.

### `arch.sh`

Architecture-variant support. `arch::expected` reads the architecture a job asks for from
`EXPECTED_ARCH` (derived in `env_variables.sh` from the `-arm64-` cluster variant in `JOB_NAME`), or
from `JOB_NAME` when only this module is sourced; every other job is a no-op.

Functions: `arch::expected`, `arch::assert_cluster`, `arch::log_pod_node_arch`

`arch::assert_cluster` runs after cluster login and fails when a node that can run workloads
(schedulable, no `NoSchedule`/`NoExecute` taint) reports another `kubernetes.io/arch`, logging the
node architectures it found. `arch::log_pod_node_arch` logs the node running the RHDH pod once the
deployment is up.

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
