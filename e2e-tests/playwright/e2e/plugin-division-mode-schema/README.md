# Plugin Division Mode: Schema E2E Tests

E2E tests for `pluginDivisionMode: schema` on OpenShift (OCP).

## What They Test

These tests verify that RHDH can successfully start and operate with `pluginDivisionMode: schema` enabled:

1. **Database user restrictions** - The configured database user has restricted permissions (NOCREATEDB), matching production managed database environments where schema mode is required.
2. **Schema mode configuration** - RHDH is configured for schema mode, including proper database connection settings and plugin division mode enabled.
3. **RHDH accessibility** - After applying schema mode configuration and restarting the deployment, RHDH becomes accessible and serves pages successfully.

Schema mode is verified indirectly through RHDH accessibility: if RHDH starts successfully and serves pages, the plugins have accessed the database and created their schemas as expected with lazy schema creation.

## Opt-In Behavior

Schema-mode tests are opt-in. The dedicated runtime jobs discover the required `SCHEMA_MODE_*` values; against an existing deployment the spec attempts the same discovery before deciding whether to skip.

### When Tests Run

Discovery or caller-provided configuration must supply:

- `SCHEMA_MODE_DB_ADMIN_PASSWORD` - PostgreSQL admin password
- `SCHEMA_MODE_DB_PASSWORD` - Test user password
- Either:
  - `SCHEMA_MODE_PORT_FORWARD_NAMESPACE` + `SCHEMA_MODE_PORT_FORWARD_RESOURCE` (automatic port-forward), or
  - `SCHEMA_MODE_DB_HOST` (manual port-forward or direct access)

### When Tests Skip

Tests skip when the required credentials or connection metadata are still missing after discovery, for example when PostgreSQL is not available in the runtime namespace.

### CI Behavior

- **Combined Helm runtime and localization job** (`e2e-ocp-helm-localization-nightly`, renamed to `e2e-ocp-helm-runtime-localization-nightly` later): runs these tests in `showcase-runtime` before the localization projects.
- **Operator runtime job** (`e2e-ocp-operator-runtime-nightly`): runs `showcase-runtime` with the `operator` install method.
- **Regular OCP Helm and Operator nightlies, PR jobs, and non-OCP jobs (AKS, EKS, GKE)**: do not run this spec.

## CI Integration

[`configureSchemaMode`](schema-mode-db.ts) discovers the PostgreSQL Service and admin password in the runtime namespace and sets `SCHEMA_MODE_*` variables, including `SCHEMA_MODE_PORT_FORWARD_NAMESPACE` and `SCHEMA_MODE_PORT_FORWARD_RESOURCE` (`svc/...`). [`runtime-deploy.ts`](../../utils/runtime-deploy.ts) calls it after deploying the internal database, and the spec retries discovery in `beforeAll` when the variables are missing.

The test spec starts `oc port-forward` in `beforeAll` (similar to [`verify-redis-cache.spec.ts`](../../verify-redis-cache.spec.ts)) and stops it in `afterAll`. A port-forward or database connection failure after setup begins fails the test.

Discovery checks `<RELEASE_NAME>-postgresql` for Helm and `backstage-psql-<RELEASE_NAME>` for Operator first, then the other name. The admin password comes from the matching database Secret. Discovery targets the internal PostgreSQL in the runtime namespace; it does not fall back to the external PostgreSQL StatefulSet in `NAME_SPACE_POSTGRES_DB` (see [`postgres.yaml`](../../../../.ci/pipelines/resources/postgres-db/postgres.yaml)).

Set `DEBUG_SCHEMA_MODE_PF=1` to log port-forward output.

Tests run in the `showcase-runtime` Playwright project together with `config-map.spec.ts` and the external database specs (see [`playwright.config.ts`](../../../playwright.config.ts)).

**Pipeline entrypoint**: [`.ci/pipelines/openshift-ci-tests.sh`](../../../../.ci/pipelines/openshift-ci-tests.sh) → `jobs/ocp-runtime.sh`

**Environment baseline**: [`.ci/pipelines/env_variables.sh`](../../../../.ci/pipelines/env_variables.sh)

## Connection Retry Logic

The tests include built-in retry logic to handle transient port-forward instability in CI environments:

- Automatic retry with exponential backoff for transient connection failures
- Automatic port-forward restart when connection is refused (port-forward crashed)
- SSL fallback for PostgreSQL servers requiring encrypted connections (the external PostgreSQL requires TLS for every network connection)

## Local / ClusterBot Runs

For deployment and the full suite, use the [dedicated runtime local-run commands](../../../../docs/e2e-tests/CI.md#runtime-tests) without `-s`.

For ad-hoc runs against an existing cluster, the spec discovers the internal PostgreSQL itself. Set required environment variables:

- `NAME_SPACE_RUNTIME`
- `RELEASE_NAME`
- `INSTALL_METHOD` (`helm` or `operator`; defaults to Helm unless `JOB_NAME` contains `operator`)

Alternatively, manually port-forward and set `SCHEMA_MODE_DB_HOST=localhost` plus `SCHEMA_MODE_DB_ADMIN_PASSWORD` and `SCHEMA_MODE_DB_PASSWORD`.

`K8S_CLUSTER_URL` and `K8S_CLUSTER_TOKEN` are only needed if the tests must talk to the API from your machine; OpenShift CI already sets them in jobs.

```bash
cd e2e-tests
yarn install
yarn playwright install chromium
yarn playwright test playwright/e2e/plugin-division-mode-schema/verify-schema-mode.spec.ts --project=showcase-runtime
yarn playwright show-report
```
