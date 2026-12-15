# Continuous Integration Testing Processes

This document provides a comprehensive overview of our Continuous Integration (CI) testing processes. It explains when and how different test jobs are triggered, where to monitor them, and details about the environments hosting these tests, along with guidance on how to access them.

## GitHub Pull Requests

When a new Pull Request (PR) is opened at [rhdh](https://github.com/redhat-developer/rhdh), tests are triggered based on the nature of the changes and the contributor's role.

### How PRs Are Tested and Merged

`e2e-ocp-helm` claims an ephemeral OpenShift cluster, so it does not run on push. On every branch, the OpenShift CI [pipeline controller](https://docs.ci.openshift.org/docs/how-tos/creating-a-pipeline/) starts it when a PR gets `lgtm`, and it must pass before Tide (`openshift-merge-bot`) merges the PR.

1. **Push:** fast checks run; `e2e-ocp-helm` does not. To get e2e results early, comment `/test e2e-ocp-helm`.
2. **Approval (`lgtm`):** the controller comments `/test e2e-ocp-helm` and publishes the required `ci/pipeline-gate` check. It skips the run if the job already ran on this commit, or if every changed file matches the job's `pipeline_skip_if_only_changed` pattern (docs, tooling, CI for other platforms and so on).
3. **Merge:** Tide merges once `ci/pipeline-gate` is green and `e2e-ocp-helm` has passed, if it ran.
4. **New push:** removes `lgtm`, so the next approval runs e2e on the new commit.

#### Bot PRs

[`auto-approve-bot-prs.yaml`](../../.github/workflows/auto-approve-bot-prs.yaml) approves same-repository, bot-triggered PRs from `rhdh-bot` and `rhdh-gh-app[bot]` on `chore/automated-*` branches by adding `lgtm` and `approved`. Repository rules must restrict pushes to those branches to the bots; PR authorship alone does not prove who pushed every commit.

On `main`, if an eligible PR's title contains `[skip-e2e]` and every commit is attributed to `rhdh-bot`, the bot first posts `/override ci/prow/e2e-ocp-helm` (allowed through the `rhdh-ci-overriders` team), so the controller starts nothing. On release branches, or if Prow has not confirmed the override after three minutes, the workflow adds `lgtm`; without an override, e2e starts and exits early on `[skip-e2e]` (a cluster is still claimed). A failed override command blocks auto-approval. Prow's `/override` records the `main` job, which the controller does not match to release-branch jobs.

The workflow runs from the PR's base branch, so changes to it must be backported to `release-*` branches.

#### Commands and Troubleshooting

| Situation                                      | What to do                                                                   |
| ---------------------------------------------- | ---------------------------------------------------------------------------- |
| Want e2e results, or retry a flake             | `/test e2e-ocp-helm`                                                         |
| Approved, but `ci/pipeline-gate` never appears | `/pipeline remaining`                                                        |
| Everything green, nothing merges               | Check for a blocking label (`do-not-merge/*`, `jira/invalid-bug`) or `/hold` |

#### Where This Is Configured

All in [openshift/release](https://github.com/openshift/release) except the workflow:

- `ci-operator/config/redhat-developer/rhdh/`: the `e2e-ocp-helm` job and its skip pattern
- `core-services/pipeline-controller/lgtm-config.yaml`: pipeline controller enrolment
- `core-services/prow/02_config/redhat-developer/rhdh/`: Tide, required checks, controller plugin registration
- `core-services/prow/02_config/_plugins.yaml`: who may `/override` (`rhdh-ci-overriders`)
- `.github/workflows/auto-approve-bot-prs.yaml` (this repo): bot PR approval and the `[skip-e2e]` override

### Manual Triggering of Tests

For scenarios where tests are not automatically triggered, or when you need to manually initiate tests (e.g., for draft PRs or external contributions), you can use the following commands:

1. **Commenting `/ok-to-test`:**
   - **Purpose:** This command is used to validate a PR for testing, especially important for external contributors or when tests are not automatically triggered.
   - **Who Can Use It:** Only members of both the [openshift](https://github.com/openshift) and [redhat-developer](https://github.com/redhat-developer) GitHub organizations can mark the PR with this comment.
   - **Use Cases:**
     - **External Contributors:** For PRs from contributors outside the organization, a member needs to comment `/ok-to-test` to initiate tests.
   - **More Details:** For additional information about `/ok-to-test`, please refer to the [Kubernetes Community Pull Requests Guide](https://github.com/kubernetes/community/blob/master/contributors/guide/pull-requests.md#more-about-ok-to-test).

2. **Triggering Tests Post-Validation:**
   - After an `openshift` and `redhat-developer` org member has validated the PR with `/ok-to-test`, anyone can trigger tests using the following commands:
     - `/test ?` to get a list of all available jobs
     - `/test e2e-ocp-helm` for mandatory PR checks
   - **Note:** Avoid using `/test all` as it may trigger unnecessary jobs and consume CI resources. Instead, use `/test ?` to see available options and trigger only the specific tests you need.
3. **Triggering Optional Nightly Job Execution on Pull Requests:**
   The following optional nightly jobs can be manually triggered on PRs targeting the `main` branch and `release-*` branches. These jobs help validate changes across various deployment environments by commenting the trigger command on PR.

   **Job Name Format:** Jobs follow the naming scheme `e2e-<platform>[-<cluster-variant>]-<install-method>[-<test-variant>]-nightly` where:
   - `<platform>`: The target platform (e.g., `ocp`, `ocp-v4-18`, `aks`, `eks`, `gke`, `osd-gcp`)
   - `<cluster-variant>`: Optional cluster flavor (e.g., `fips`, `disconnected`, `arm64`), placed before the install method
   - `<install-method>`: The deployment method (e.g., `helm`, `operator`)
   - `<test-variant>`: Optional special test type (e.g., `upgrade`, `localization`)

   Use `/test ?` to see the complete list of available jobs for your specific branch and PR context.

These interactions are picked up by the OpenShift-CI service, which sets up a test environment. The configurations and steps for setting up this environment are defined in the `openshift-ci-tests.sh` script. For more details, see the [High-Level Overview of `openshift-ci-tests.sh`](#high-level-overview-of-openshift-ci-testssh).

### Retrying Tests

If the initial automatically triggered tests fail, OpenShift-CI will add a comment to the PR with information on how to retrigger the tests.

### CI Job Definitions

#### Pull Request Test Job

- **Purpose:** Validate new PRs for code quality, functionality, and integration.
- **Trigger:**
  - **Automatic:** When the PR gets `lgtm`, the pipeline controller triggers `e2e-ocp-helm`, unless every changed file matches its `pipeline_skip_if_only_changed` pattern.
  - **Manual:** When `/ok-to-test` is commented by an `openshift` and `redhat-developer` org member for external contributors or when `/test`, `/test images`, or `/test e2e-ocp-helm` is commented after validation.
- **Environment:** Runs on ephemeral OpenShift clusters managed by Hive. Kubernetes jobs use ephemeral EKS and AKS clusters on spot instances managed by [Mapt](https://github.com/redhat-developer/mapt). GKE uses a long-running cluster.
- **Configurations:**
  - Tests are executed on both **RBAC** (Role-Based Access Control) and **non-RBAC** namespaces. Different sets of tests are executed for both the **non-RBAC RHDH instance** and the **RBAC RHDH instance**, each deployed in separate namespaces.
- **Access:** In order to access the environment, you can run the bash at `.ci/pipelines/ocp-cluster-claim-login.sh`. You will be prompted for the Prow URL (the URL from the OpenShift agent, which looks like https://prow.ci.openshift.org/...). Once you have claimed a cluster, this script will forward the cluster web console URL along with the credentials.
- **Steps:**
  1. **Detection:** OpenShift-CI detects the PR event.
  2. **Environment Setup:** The test environment is set up using the `openshift-ci-tests.sh` script (see the [High-Level Overview](#high-level-overview-of-openshift-ci-testssh)).
     - **Cluster Configuration:** Sets up the required namespaces and applies necessary configurations and secrets.
     - **Application Deployment:** Deploys the RHDH instances using Helm charts, tailored to the specific test scenarios.
  3. **Test Execution:**
     - **Running Tests:** Executes test suites using `yarn playwright test --project=<project-name>` directly.
     - **Retry Logic:** Individual tests are retried up to 2 times as specified in the Playwright configuration.
     - **Note:** Orchestrator infra setup and subsequent associated tests are excluded from the mandatory PR job (`/test e2e-ocp-helm`) and run in nightly jobs instead.
  4. **Artifact Collection:**
     - Collects test artifacts (logs, screenshots, recordings).
     - Stores artifacts in the designated `ARTIFACT_DIR` for a retention period of **6 months**.
  5. **Reporting:**
     - Reports status back to the PR checks.
     - Generates and uploads HTML reports.

- **Artifacts:** Test reports, logs, screenshots, accessible via PR details under **Artifacts**.
- **Notifications:** Status updates posted on the PR.

### GitHub PR Testing Diagram

![GitHub PR Testing Diagram](../images/github_diagram.svg)

## Nightly Tests

Nightly tests are run to ensure the stability and reliability of our codebase over time. These tests are executed on different clusters to cover various environments, including both **RBAC** and **non-RBAC**.

### Nightly Test Environments

- **OCP Nightly Tests:** Run on ephemeral OpenShift clusters provisioned via Hive cluster pools on AWS. Multiple OCP versions are tested.
- **OCP Operator Nightly Tests:** Same as OCP nightly but deploy RHDH using the Operator instead of Helm.
- **OCP Runtime and Localization Nightly Tests:** Dedicated jobs run `showcase-runtime` with Helm or the Operator; the Helm job also runs the localization projects. See [Runtime Tests](#runtime-tests).
- **AKS Nightly Tests:** Nightly tests on Azure Kubernetes Service (AKS) using ephemeral clusters provisioned by [Mapt](https://github.com/redhat-developer/mapt). AKS is exclusively used for nightly runs (no PR checks).
- **EKS Nightly Tests:** Nightly tests on AWS Elastic Kubernetes Service (EKS) using ephemeral clusters provisioned by Mapt.
- **GKE Nightly Tests:** Nightly tests on Google Kubernetes Engine using a long-running shared cluster.
- **OSD-GCP Nightly Tests:** Nightly tests on OpenShift Dedicated on GCP.
- **ARM64 Nightly Tests:** OCP and EKS variants run on arm64 clusters; see
  [ARM64 Nightly Jobs](#arm64-nightly-jobs).

### Additional Nightly Jobs for Main Branch

The nightly job for the `main` branch also runs against three OpenShift Container Platform (OCP) versions to ensure compatibility and stability across multiple versions. We maintain testing on the three most recent OCP versions. As new OCP versions are released, we will update our testing pipeline to include the latest versions and drop support for older ones accordingly.

> **Note:** The output of the nightly runs, including test results and any relevant notifications, is posted on the Slack channel **`#rhdh-e2e-alerts`**.

### Localization Tests

Localization tests verify that the RHDH UI displays correctly translated strings for supported languages. They run after the runtime suite in the combined Helm flow described in [Runtime Tests](#runtime-tests), against a separate Helm showcase deployment in `NAME_SPACE` (`showcase`).

- **Supported Languages:** German (de), Spanish (es), French (fr), Italian (it), and Japanese (ja)
- **When They Run:** After runtime in the combined Helm runtime and localization nightly job.
- **Playwright Projects:** `showcase-localization-de`, `showcase-localization-es`, `showcase-localization-fr`, `showcase-localization-it`, `showcase-localization-ja`

The localization implementation is in `.ci/pipelines/jobs/ocp-localization.sh` (`run_ocp_localization_suite()` and `run_localization_tests()`). Each locale is a separate Playwright invocation with its own artifacts directory; a failure in runtime or in one locale is recorded without preventing the remaining suites from running.

Those projects seed `localStorage.language` and keep deploy `defaultLanguage: en`. Coverage for a non-English `defaultLanguage` (no stored language) lives in the cluster-free harness — see [default-language.md](./default-language.md).

### Runtime Tests

Runtime tests deploy RHDH from the Playwright process (`RUNTIME_AUTO_DEPLOY=true`) into `NAME_SPACE_RUNTIME` (`showcase-runtime`) with internal PostgreSQL, so they run in dedicated jobs rather than the regular OCP Helm and Operator nightlies:

| Job                                                                                                                            | Handler                                | Playwright projects (in order)                          |
| ------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------- | ------------------------------------------------------- |
| `e2e-ocp-helm-localization-nightly` (current; the future `e2e-ocp-helm-runtime-localization-nightly` selects the same handler) | `handle_ocp_helm_runtime_localization` | `showcase-runtime`, then the five localization projects |
| `e2e-ocp-helm-runtime-nightly` (not configured; kept for a future split from localization)                                     | `handle_ocp_helm_runtime`              | `showcase-runtime`                                      |
| `e2e-ocp-operator-runtime-nightly`                                                                                             | `handle_ocp_operator_runtime`          | `showcase-runtime`                                      |

The dispatcher matches localization job names before the runtime-only pattern, so both combined Helm names select the same handler. The handlers are in [`.ci/pipelines/jobs/ocp-runtime.sh`](../../.ci/pipelines/jobs/ocp-runtime.sh).

The runtime handler logs in, exports `RUNTIME_AUTO_DEPLOY`, and invokes Playwright without a `BASE_URL`; the global setup deploys the instance and its internal PostgreSQL once, and later specs reuse it (one worker, no retries). The project covers ConfigMap changes and `pluginDivisionMode: schema` against that deployment, plus RDS, Azure, and Cloud SQL TLS and persistence specs that each deploy their own database target. Operator runtime jobs run `prepare_operator` first.

The combined Helm handler then clears `RUNTIME_AUTO_DEPLOY` and runs `run_ocp_localization_suite()`: Keycloak, a Helm showcase deployment in `NAME_SPACE` (`showcase`), and the five localization projects. Runtime and localization failures all aggregate into the job result. Runtime runs share the external database hosts across jobs and branches; each run retires only databases older than `RUNTIME_RUN_MAX_AGE_MS`, so overlapping runs are tolerated.

The standard Helm and Operator nightlies, including version-specific OCP, OSD-GCP, and ARM64 variants, no longer run `showcase-runtime`; they run only `showcase`/`showcase-rbac` (`showcase-operator`/`showcase-operator-rbac`). Runtime coverage is therefore no longer repeated across the full OCP version matrix.

To run either job locally, run the full flow from `e2e-tests` and omit `-s`: the runner rejects deploy-only runs for these jobs because Playwright creates the runtime deployment. See [Managing E2E Secrets](./managing-e2e-secrets.md#running-with-secrets).

```bash
./local-run.sh -j periodic-ci-redhat-developer-rhdh-main-e2e-ocp-helm-runtime-localization-nightly -r rhdh-community/rhdh -t next
./local-run.sh -j periodic-ci-redhat-developer-rhdh-main-e2e-ocp-operator-runtime-nightly -r rhdh-community/rhdh -t next
```

### ARM64 Nightly Jobs

The same test suites also run on arm64 clusters:

- `e2e-ocp-arm64-helm-nightly`: all-arm64 OCP cluster from the RHDH arm64 Hive pool (m6g Graviton nodes).
- `e2e-eks-arm64-helm-nightly`: EKS cluster provisioned by [Mapt](https://github.com/redhat-developer/mapt) with arm64 workers.
- `e2e-ocp-arm64-operator-nightly` and `e2e-eks-arm64-operator-nightly`: the same clusters with the Operator. These are **defined but not runnable** until a multi-arch IIB is published under arch-less tags and an operator installer resolves those tags; they stay on demand only (no cron).

Architecture is a cluster variant in the job name, placed before the install method like `fips` and `disconnected`. After cluster login, [`.ci/pipelines/lib/arch.sh`](../../.ci/pipelines/lib/arch.sh) fails the job when a node that can run workloads does not report the requested `kubernetes.io/arch`. Helm jobs use the multi-arch `registry.redhat.io/rhel10/postgresql-18`, because the default `quay.io/fedora/postgresql-18` is amd64-only. The amd64-only Extensions catalog index (`quay.io/rhdh/plugin-catalog-index`) needs no override: the pinned `install-dynamic-plugins` CLI copies the catalog index and plugin images with `--override-arch=amd64`.

### CI Job Definitions

#### Nightly Test Job

- **Purpose:** Ensure ongoing stability and detect regressions in different environments.
- **Trigger:** Scheduled to run every night.
- **Environments:**
  - **OCP:** Ephemeral clusters from Hive pools (multiple OCP versions).
  - **AKS/EKS:** Ephemeral clusters provisioned by [Mapt](https://github.com/redhat-developer/mapt).
  - **GKE:** Long-running shared cluster.
  - **OSD-GCP:** OpenShift Dedicated on GCP.
- **Configurations:**
  - Tests are executed on both **RBAC** (Role-Based Access Control) and **non-RBAC** namespaces.
- **Steps:**
  1. **Triggering:** Nightly job is triggered on schedule.
  2. **Environment Setup:** Uses the `openshift-ci-tests.sh` script for setting up the environment (see the [High-Level Overview](#high-level-overview-of-openshift-ci-testssh) for more information).
     - **Cluster Selection:** Chooses the appropriate cluster and OCP version based on the job configuration.
     - **Resource Configuration:** Sets up namespaces and configures resources.
     - **Deployment:** Deploys the Red Hat Developer Hub (RHDH) instance and necessary services.
  3. **Test Execution:**
     - Runs full test suites using `yarn playwright test --project=<project-name>` directly.
     - Tests are executed similarly to the PR tests but may include additional suites.
     - **Retry Logic:** Individual tests are retried up to 2 times as specified in the Playwright configuration.
  4. **Artifact Collection:**
     - Collects and aggregates results.
     - Stores artifacts for later review for a retention period of **6 months**.
  5. **Reporting:**
     - Posts outputs to Slack channel `#rhdh-e2e-alerts`.
     - Generates report.
- **Artifacts:** Comprehensive test reports, logs, screenshots.
- **Notifications:** Results posted on Slack.

> **Note:** The nightly testing diagram below is a simplified overview. For detailed job types, failure investigation, and triage workflows, see the [CI Medic Guide](CI-medic-guide.md).

### Nightly Testing Diagram

![Nightly Testing Diagram](../images/nightly_diagram.svg)

## Configuration and Installation of Testing Environments

### Automation Processes

- **Script Used:**
  - **`openshift-ci-tests.sh`**: Automates the setup of the test environment, deployment of RHDH instances, and execution of tests. For more details, refer to the [High-Level Overview of `openshift-ci-tests.sh`](#high-level-overview-of-openshift-ci-testssh).

### High-Level Overview of `openshift-ci-tests.sh`

The `openshift-ci-tests.sh` script (located at [`.ci/pipelines/openshift-ci-tests.sh`](../../.ci/pipelines/openshift-ci-tests.sh)) orchestrates the deployment and testing workflow for both PR and nightly jobs. The configuration for the Red Hat Developer Hub instance is managed using `yaml` config files for the application itself and the plugins in use. Those files are located in `.ci/pipelines/resources`. These files define essential setup details and configurations specific to each test instance, ultimately determining the precise environment for the RHDH deployment.

Additionally, a **test runner** based on a custom Docker image (defined in [this Dockerfile](https://github.com/redhat-developer/rhdh/blob/main/.ci/images/Dockerfile)) is set up as part of the environment. This runner helps standardize the testing environment and provides the necessary dependencies for test execution.

The OpenShift CI definitions for PR checks and nightly runs, as well as execution of `openshift-ci-tests.sh`, are managed here:

- [PR checks and nightly job definitions](https://github.com/openshift/release/tree/master/ci-operator/jobs/redhat-developer/rhdh)
- [Configuration definitions](https://github.com/openshift/release/tree/master/ci-operator/config/redhat-developer/rhdh)
- [Step registry for job execution](https://github.com/openshift/release/tree/master/ci-operator/step-registry/redhat-developer/rhdh)

- **Environment Preparation:** Sets up clusters and namespaces based on job requirements.
- **Deployment:** Deploys RHDH instances using Helm charts.
- **Testing:** Runs end-to-end tests with Playwright.
- **Cleanup and Reporting:** Cleans up resources and collects artifacts after testing.

Detailed steps on how the tests and reports are managed can be found in the `testing::run_tests()` and `testing::check_and_test()` functions in `.ci/pipelines/lib/testing.sh`. The CI pipeline executes tests directly using Playwright's `--project` flag (e.g., `yarn playwright test --project=showcase`) rather than yarn script aliases. These functions accept an explicit Playwright project argument, decoupling the namespace from the test project name for more flexible reuse.

### Playwright Project Names (Single Source of Truth)

All Playwright project names are defined in a single JSON file: [`e2e-tests/playwright/projects.json`](../../e2e-tests/playwright/projects.json). This file serves as the single source of truth for:

- **TypeScript** (`playwright.config.ts`): Imports via `e2e-tests/playwright/projects.ts`
- **CI/CD Scripts**: Loaded via `.ci/pipelines/playwright-projects.sh` as `$PW_PROJECT_*` environment variables

When adding or modifying Playwright projects, update `projects.json` first. The project names are automatically available as:

| JSON Key        | Shell Variable              | Value           |
| --------------- | --------------------------- | --------------- |
| `SHOWCASE`      | `$PW_PROJECT_SHOWCASE`      | `showcase`      |
| `SHOWCASE_RBAC` | `$PW_PROJECT_SHOWCASE_RBAC` | `showcase-rbac` |
| `SHOWCASE_K8S`  | `$PW_PROJECT_SHOWCASE_K8S`  | `showcase-k8s`  |
| ...             | ...                         | ...             |

When the test run is complete, the status will be reported under your PR checks.

> **Important:** The environment in which the PR tests are executed is shared and ephemeral. All PR tests queue for the same environment, which is destroyed and recreated for each PR. Test outputs (screenshots, recordings, walkthroughs, etc.) are stored for a retention period of **6 months** and can be accessed by checking the **Details -> Artifacts** of the test check on the PR.

### Automated Steps

- **Environment Setup:**
  - **PR Tests:** Ephemeral environments are automatically created and destroyed per test run.
  - **Nightly Tests:** Use long-running clusters with automated updates, including multiple OCP versions (usually the current and the previous two).
- **Deployment:**
  - RHDH instances are deployed using automated scripts and Helm charts.
- **Test Execution:**
  - Tests are executed using `yarn playwright test --project=<project-name>` directly in CI. Yarn scripts are available for local development.
- **Cleanup:**
  - The script cleans up all temporary resources after tests.
- **Reporting:**
  - Generates reports and stores artifacts for **6 months**.
  - Nightly test results are posted to Slack channel `#rhdh-e2e-alerts`.

### Configuration Details

- **Environment Variables and Secrets:**
  Stored securely in the **OpenShift-CI Vault** and accessed during runtime. Members of the organization can ask its peers for details about where and how to access this information.
- **Cluster Credentials:**
  The script sets cluster URLs, tokens, and selects the appropriate OCP version based on job requirements.
- **Namespace and Resource Management:**
  Handles creation and deletion of namespaces and applies necessary Kubernetes resources.
- **Dependency Management:**
  Installs required tools like `oc`, `kubectl`, and `helm` if not already available.
