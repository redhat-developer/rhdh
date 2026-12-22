# CI Medic Guide

A practical guide for investigating test failures in RHDH Core (`redhat-developer/rhdh`) and overlay (`redhat-developer/rhdh-plugin-export-overlays`) nightly jobs and PR checks.

## Table of Contents

- [Overview](#overview)
- [How to Use This Guide](#how-to-use-this-guide)
- [Anatomy of a Prow Job](#anatomy-of-a-prow-job)
- [Where to Find Logs and Artifacts](#where-to-find-logs-and-artifacts)
- [Job Lifecycle and Failure Points](#job-lifecycle-and-failure-points)
- [Job Types Reference](#job-types-reference)
- [Identifying Failure Types](#identifying-failure-types)
- [Finding Past Failures](#finding-past-failures)
- [Overlay Nightly Failures (Fullsend)](#overlay-nightly-failures-fullsend)
- [Useful Links and Tools](#useful-links-and-tools)
- [AI Test Triager](#ai-test-triager-nightly-test-alerts)

---

## Overview

### What is a CI Medic?

The CI medic is a **weekly rotating role** responsible for maintaining the health of PR checks and nightly E2E test jobs. When your rotation starts, you'll receive a Slack message with your responsibilities as a reminder. The complete role description is described in [this Google Doc](https://docs.google.com/document/d/1CjqSQYA6g35-95OpHXobcJdWFRGS5yu-MV8-mfuDmQA/edit?usp=sharing)

### Core Responsibilities

1. **Monitor PR Checks**: Keep an eye on the status and the queue to ensure they remain passing.
2. **Monitor Nightly Jobs**: Watch the `#rhdh-e2e-alerts` Slack channel and dedicated release channels.
3. **Triage Failures**:
   - **RHDH Core** (`redhat-developer/rhdh`):
     - Use the **AI Test Triager** (`@Nightly Test Alerts` Slack app) as your starting point -- it automatically analyzes failed nightly jobs and provides root cause analysis, screenshot interpretation, and links to similar Jira issues. You can also invoke it manually by tagging `@Nightly Test Alerts` in Slack.
     - Check [Jira](https://redhat.atlassian.net/jira/dashboards/21388#v=1&d=21388&rf=acef7fac-ada0-4363-b3fb-9aad7ae021f0&static=f0579c09-f63e-45aa-87b9-05e042eee707&g=60993:view@0a7ec296-c2fd-4ddc-b7cb-64de0540e8ba) for existing issues with the **`ci-fail`** label.
     - If it's a **new issue**, create an **RHDHBUGS** Jira bug with the **`ci-fail`** label and assign it to the responsible team or person. The AI triager can also create Jira bugs directly.
     - If the failure **blocks PRs**, mark the test as skipped (`test.fixme`) until it is fixed.
   - **Overlay** (`redhat-developer/rhdh-plugin-export-overlays`): Open the **E2E AI Triage Summary** link in the Slack alert. Fullsend has already classified each workspace failure, reused or created GitHub issues, and opened fix PRs where it can. Your job is to validate that work and to **always create an RHDHBUGS Jira issue** for each failure, even when fullsend already filed a GitHub issue for it -- see [Overlay Nightly Failures (Fullsend)](#overlay-nightly-failures-fullsend).
4. **Monitor Infrastructure**: Watch `#announce-testplatform` for general OpenShift CI outages and issues. Get help at `#forum-ocp-testplatform`.
5. **Quality Cabal Call**: Attend the call and provide a status update of the CI.

### Where Do Alerts Come In?

- **Main branch**: `#rhdh-e2e-alerts` Slack channel
- **Release branches**: Dedicated channels like `#rhdh-e2e-alerts-1-9`, `#rhdh-e2e-alerts-1-10`, etc.
- **Infrastructure announcements**: `#announce-testplatform` (general OpenShift CI status)
- **Getting help**: `#forum-ocp-testplatform` (ask questions about CI platform issues, or see if others face similar issues)

Each alert includes links to the job logs, artifacts, and a summary of which deployments/tests passed or failed. Check the bookmarks/folders in the `#rhdh-e2e-alerts` channel for additional resources.

**Overlay nightly alerts** include an `:ai-generated: E2E AI Triage Summary` link. That is the overlay analysis -- a GitHub comment on the nightly trigger issue (titled `[fullsend] E2E nightly failure: <branch> (<date>)`). The **AI Test Triager** (`@Nightly Test Alerts`) is not configured for overlay; fullsend is the only automated triage for those jobs.

### Which repo is this alert from?

The same Slack channels receive both Core and overlay nightlies. Use the Prow job name and the alert body to tell them apart:

| | RHDH Core | Overlay |
|---|---|---|
| **Prow job name** | `periodic-ci-redhat-developer-rhdh-{BRANCH}-e2e-...` | `periodic-ci-redhat-developer-rhdh-plugin-export-overlays-{BRANCH}-e2e-...` |
| **Automated triage** | **AI Test Triager** (`@Nightly Test Alerts`) -- inline Slack analysis | **Fullsend only** -- the **E2E AI Triage Summary** GitHub comment in the alert. The AI Test Triager is not configured for overlay. |
| **Automated tracking** | Jira with the **`ci-fail`** label | GitHub issues titled `[fullsend] E2E: ...` |
| **Jira issue** | RHDHBUGS, **`ci-fail`** label | RHDHBUGS, **`ci-fail`** label -- **always**, even when fullsend already filed a GitHub issue |
| **Auto-fix** | No -- you file Jira and skip with `test.fixme` if the failure blocks PRs | Yes -- fullsend opens GitHub issues and PRs for `test_fix` and `product_bug` |

Fullsend's GitHub issues are the automated overlay tracker, but they do not replace Jira. **Always create an RHDHBUGS Jira issue** with the **`ci-fail`** label for an overlay failure, same as Core, even when fullsend has already filed or reused a GitHub issue for it. See [Jira tracking for overlay failures](#jira-tracking-for-overlay-failures).

### Two Types of CI Jobs

| | Nightly (Periodic) Jobs | PR Check (Presubmit) Jobs |
|---|---|---|
| **Trigger** | Scheduled (usually once per night) | On PR creation/update, or `/ok-to-test` |
| **Scope** | Full suite: showcase, RBAC, runtime, localization | Smaller scope: showcase + RBAC only |
| **Platforms** | OCP (multiple versions), AKS, EKS, GKE, OSD-GCP | OCP only (single version) |
| **Install methods** | Helm and Operator | Helm only |
| **Alert channel** | `#rhdh-e2e-alerts` / `#rhdh-e2e-alerts-{version}` | PR status checks on GitHub |

**Triggering jobs on a PR**: All nightly job variants can also be triggered on a PR by commenting `/test <job-name>`. Use `/test ?` to list all available jobs for that PR. This is useful for verifying a fix against a specific platform or install method before merging.

The table above describes **RHDH Core** jobs. Overlay nightlies (`e2e-ocp-helm-nightly` in `rhdh-plugin-export-overlays`) also post to the same Slack channels; triage for those is covered in [Overlay Nightly Failures (Fullsend)](#overlay-nightly-failures-fullsend).

---

## How to Use This Guide

This guide is a **reference**, not a textbook. You don't need to read it cover-to-cover before your rotation starts. Instead, use it as a companion that you come back to as situations arise during the week.

### Getting Started (Day 1)

When your rotation begins:

1. **Read the [Overview](#overview)** above to understand the role and where alerts come in.
2. **Familiarize yourself with the [Useful Links and Tools](#useful-links-and-tools)** section -- open the Prow dashboards, join the Slack channels, and make sure you have access.
3. **Review the [Internal Resources doc](https://docs.google.com/document/d/1yiMU-u2v8_rC-TBawcaJwV5jAvWcbTjhspuTe3KNcCo/edit?usp=sharing)** -- it covers Vault secrets, DevLake analytics, and how to unredact artifacts. These are internal tools you'll need during triage.
4. **Try the [AI Test Triager](#ai-test-triager-nightly-test-alerts)** on a recent **RHDH Core** failure in `#rhdh-e2e-alerts` to see how it works. It will handle most of the initial Core analysis for you.
5. **Open a recent overlay alert** and follow its **E2E AI Triage Summary** link. Skim the classification table so you know what fullsend produces before your first real overlay failure. See [Overlay Nightly Failures (Fullsend)](#overlay-nightly-failures-fullsend).

That's enough to start triaging.

### During Your Rotation

Use the rest of the guide on demand as you encounter specific situations:

| Situation | Section to consult |
|-----------|-------------------|
| A job failed and you need to find the logs | [Where to Find Logs and Artifacts](#where-to-find-logs-and-artifacts) |
| You can't tell *where* in the pipeline it broke | [Job Lifecycle and Failure Points](#job-lifecycle-and-failure-points) |
| You need to understand what a specific job does | [Job Types Reference](#job-types-reference) |
| You're unsure if it's infra, deployment, or a test bug | [Identifying Failure Types](#identifying-failure-types) |
| An overlay nightly failed in Slack | [Overlay Nightly Failures (Fullsend)](#overlay-nightly-failures-fullsend) |
| You disagree with a fullsend PR or want it changed | [Redirecting a fullsend PR (`/fs-fix`)](#redirecting-a-fullsend-pr-fs-fix) |
| You need to re-trigger a job or access a cluster | [Useful Links and Tools](#useful-links-and-tools) |

### Understanding the CI Scripts

The guide links heavily to scripts in `.ci/pipelines/`. You don't need to read those scripts upfront either. When you're investigating a failure and need to understand what a specific phase does, follow the links from the relevant [Job Lifecycle](#job-lifecycle-and-failure-points) or [Job Types](#job-types-reference) section to the source code.

Key entry points if you do want to explore:
- [`.ci/pipelines/openshift-ci-tests.sh`](../../.ci/pipelines/openshift-ci-tests.sh) -- the main dispatcher, start here to understand how jobs are routed
- [`.ci/pipelines/jobs/`](../../.ci/pipelines/jobs/) -- one handler per job type, each is self-contained
- [`.ci/pipelines/lib/testing.sh`](../../.ci/pipelines/lib/testing.sh) -- how tests are executed, health-checked, and artifacts collected

### Improving This Guide

This guide is a living document. When you finish your rotation:

- **Update outdated information** -- job names, namespaces, and platform details change over time.
- **Clarify anything that confused you** -- if you had to figure something out the hard way, save the next person the trouble.
- **Remove stale content** -- if a job type or failure mode no longer exists, remove it rather than leaving it to confuse future medics.

Small, incremental improvements after each rotation keep this guide accurate and useful.

---

## Anatomy of a Prow Job

### Job Naming Convention

OpenShift CI job names follow this pattern (see [Naming your CI Jobs](https://docs.ci.openshift.org/how-tos/naming-your-ci-jobs/)):

```
{JOB_TYPE}-ci-{ORG}-{REPO}-{BRANCH}-e2e-{PLATFORM}-{INSTALL_METHOD}[-{VARIANT}][-nightly]
```

After `periodic-ci-` or `pull-ci-`, the next two segments are the GitHub **org** and **repository**. That is how you tell Core jobs (`rhdh`) from overlay jobs (`rhdh-plugin-export-overlays`).

| Segment | Values | Meaning |
|---------|--------|---------|
| `{JOB_TYPE}` | `periodic`, `pull` | Nightly (periodic) vs PR check (presubmit) |
| `{ORG}` | `redhat-developer` | GitHub org |
| `{REPO}` | `rhdh`, `rhdh-plugin-export-overlays` | GitHub repository |
| `{BRANCH}` | `main`, `release-1.9`, `release-1.10` | Git branch being tested |
| `{PLATFORM}` | `ocp`, `ocp-v4-{VER}`, `aks`, `eks`, `gke`, `osd-gcp` | Target platform (OCP versions rotate as new releases come out) |
| `{INSTALL_METHOD}` | `helm`, `operator` | Installation method |
| `{VARIANT}` | `upgrade` | Optional -- specialized test scenario. Overlay nightlies typically have no variant: `e2e-ocp-helm-nightly` |

Examples -- Core (`rhdh`):

- `periodic-ci-redhat-developer-rhdh-main-e2e-ocp-helm-nightly` -- OCP nightly with Helm on main
- `periodic-ci-redhat-developer-rhdh-release-1.9-e2e-aks-helm-nightly` -- AKS nightly for release 1.9
- `periodic-ci-redhat-developer-rhdh-main-e2e-ocp-operator-nightly` -- OCP nightly with Operator
- `periodic-ci-redhat-developer-rhdh-main-e2e-ocp-helm-upgrade-nightly` -- Upgrade scenario tests

Examples -- Overlay (`rhdh-plugin-export-overlays`):

- `periodic-ci-redhat-developer-rhdh-plugin-export-overlays-main-e2e-ocp-helm-nightly` -- overlay OCP Helm nightly on main
- `periodic-ci-redhat-developer-rhdh-plugin-export-overlays-release-1.10-e2e-ocp-helm-nightly` -- overlay OCP Helm nightly on a release branch

PR check jobs use the `pull-ci-` prefix instead of `periodic-ci-` (and drop the `-nightly` suffix). Artifact layout is the same GCS/Prow pattern. For overlay failures, start triage from the Slack **E2E AI Triage Summary**, not from this section.

### How the Pipeline Works

[Prow](https://docs.ci.openshift.org/docs/architecture/) is the CI scheduler. It triggers [ci-operator](https://docs.ci.openshift.org/docs/architecture/ci-operator/), which orchestrates the entire workflow:

```
Prow (scheduler)
  └── ci-operator (orchestrator)                        ── openshift/release repo
        ├── 1. Claim/provision cluster:                 ──   (ci-operator config
        │        - OCP: ephemeral cluster from Hive     ──    + step registry)
        │        - AKS/EKS: provisioned on demand via Mapt
        │        - GKE: long-running shared cluster
        ├── 2. Clone rhdh repo & Wait for RHDH image (if it needs to be built) ── openshift/release repo
        ├── 3. Run test step in e2e-runner image        ── rhdh repo
        │     ├── a. Install operators (Tekton, etc.)   ──   (.ci/pipelines/
        │     ├── b. Deploy RHDH (Helm or Operator)     ──    openshift-ci-tests.sh)
        │     ├── c. Wait for deployment health check
        │     ├── d. Run Playwright tests
        │     └── e. Collect artifacts
        ├── 4. Run post-steps                           ── openshift/release repo
        │        (send Slack alert, collect must-gather) ──   (step registry)
        └── 5. Release cluster
```

the test step (2, 3) run inside the [`e2e-runner`](https://quay.io/repository/rhdh-community/rhdh-e2e-runner?tab=tags) image, which is built by a [GitHub Actions workflow](../../.github/workflows/push-e2e-runner.yaml) and mirrored into OpenShift CI.

Each phase can fail independently. Knowing *where* in this pipeline the failure occurred is the first step in triage.

---

## Where to Find Logs and Artifacts

### Navigating the Prow UI

When you click on a failed job (from Slack alert or Prow dashboard), you land on the **Spyglass** view. This page shows:

- **Job metadata**: branch, duration, result
- **Build log**: the top-level `build-log.txt` (ci-operator output)
- **JUnit results**: parsed test results if available (if Playwright ran and test cases failed)
- **Artifacts link**: link to the full GCS artifact tree

### Monitoring a Running PR Check in Real Time

While a PR check is running, you can monitor its live progress, logs, and system resource usage directly in the OpenShift CI cluster console.

**How to find the link:**

1. Open the Prow job page for the PR check (e.g., from the GitHub PR status check "Details" link). The URL looks like:
   ```
   https://prow.ci.openshift.org/view/gs/test-platform-results-public/pr-logs/pull/redhat-developer_rhdh/{PR_NUMBER}/{JOB_NAME}/{BUILD_ID}
   ```
2. In the **build log**, look for a line near the top like:
   ```
   Using namespace https://console.build08.ci.openshift.org/k8s/cluster/projects/ci-op-XXXXXXXX
   ```
3. Click that link to open the OpenShift console for the CI namespace where the job is running.

**What you can see in the CI namespace:**

- **Pods**: All pods running for the job (test container, sidecar containers, etc.)
- **Pod logs**: Live streaming logs from each container
- **Events**: Kubernetes events (scheduling, image pulls, failures)
- **Resource usage**: CPU and memory metrics for the running pods
- **Terminal**: You can open a terminal into a running pod for live debugging

This is especially useful when:
- A job is hanging and you want to see what it's doing right now
- You need to check pod resource consumption (OOM suspicion)
- You want to watch deployment progress in real time rather than waiting for artifacts

**Logging into the claimed cluster (OCP jobs):** While a job is executing, you can also log into the ephemeral OCP cluster using [`ocp-cluster-claim-login.sh`](../../.ci/pipelines/ocp-cluster-claim-login.sh). See [`.ci/pipelines/README.md`](../../.ci/pipelines/README.md) for prerequisites, access requirements, and usage.

**Prerequisite**: You must be a member of the `openshift` GitHub organization. Request access at [DevServices GitHub Access Request](https://devservices.dpp.openshift.com/support/github_access_request/).

### Artifact Directory Structure

```
artifacts/
├── ci-operator.log                          # ci-operator orchestration log
├── ci-operator-step-graph.json              # Step execution graph with timing
├── {TEST_NAME}/                             # e.g., e2e-ocp-helm-nightly/
│   ├── redhat-developer-rhdh-{STEP}/        # Main test step
│   │   ├── build-log.txt                    # Full output of openshift-ci-tests.sh
│   │   ├── finished.json                    # Exit code and timing
│   │   └── artifacts/                       # Test-generated artifacts
│   │       ├── reporting/                   # Status files consumed by the Slack reporter (`Nightly Test Alerts`)
│   │       ├── showcase/                    # Per-project artifacts
│   │       │   ├── junit-results-showcase.xml
│   │       │   ├── test-log.html            # Playwright output (colorized)
│   │       │   ├── playwright-report/       # Interactive HTML report
│   │       │   ├── test-results/            # Videos, traces per test
│   │       │   └── pod_logs/                # Logs from all pods
│   │       ├── showcase-rbac/               # Same structure as above
│   │       └── showcase-runtime/
│   ├── gather-must-gather/                  # Cluster diagnostics
│   └── redhat-developer-rhdh-send-alert/    # Slack notification step (`Nightly Test Alerts`)
├── build-resources/                         # Build pod info
│   ├── pods.json
│   └── events.json
└── clone-log.txt                            # Repo cloning output
```

### Key Files to Check (In Order)

1. **`build-log.txt`** (in test step) -- Full script output. Search for `❌` or `Error` to find failures.
2. **Playwright HTML report** -- Detailed test results with screenshots and videos.
3. **`pod_logs/`** -- Pod logs from the RHDH deployment (only collected on failure).

### How to View the Playwright HTML Report

The Playwright report is in `artifacts/{project}/`. To view it:

Open `index.html` in a browser from the GCS artifacts. The report contains per-test pass/fail status with duration, screenshots on failure, video recordings of each failed test, and [trace files](https://playwright.dev/docs/trace-viewer).

---

## Job Lifecycle and Failure Points

### Phase 1: Cluster Provisioning

**What happens**: ci-operator requests a cluster from a pool (OCP) or provisions one via cloud APIs (AKS/EKS/GKE).

**OCP cluster pools** (ephemeral, AWS us-east-2): RHDH uses dedicated Hive cluster pools with the `rhdh` prefix. You can find the current list by filtering for `rhdh` in the [existing cluster pools](https://docs.ci.openshift.org/how-tos/cluster-claim/#existing-cluster-pools) page. See also [`.ci/pipelines/README.md`](../../.ci/pipelines/README.md) for which pool is used by which job.

**What can go wrong**:
- Cluster pool exhausted (no available clusters)
- Cluster claim timeout
- Cluster in unhealthy state

**How to tell**:
- **OCP**: The job shows status `error` (not `failure`) in Prow. Check `build-log.txt` at the top level for cluster provisioning errors.
- **AKS/EKS**: Look for the `create` step in the Prow job artifacts — this is where Mapt provisions the cloud cluster. If it failed, the cluster was never created.

**Action**: Re-trigger the job. This is purely infrastructure.

### Phase 2: Repository Cloning and Test Runner Image

**What happens**: ci-operator clones the repo. The test runner image ([`quay.io/rhdh-community/rhdh-e2e-runner`](https://quay.io/repository/rhdh-community/rhdh-e2e-runner?tab=tags)) is mirrored into OpenShift CI and used to run all test steps starting from `openshift-ci-tests.sh`. The image is built by a [GitHub Actions workflow](../../.github/workflows/push-e2e-runner.yaml) from [`.ci/images/Dockerfile`](../../.ci/images/Dockerfile) and pushed to Quay on every push to `main` or `release-*` branches.

**What can go wrong**:
- Git clone failures (network/GitHub issues)
- Image mirror delay or failure (new image not yet available in CI)

**How to tell**: Check `clone-log.txt` for clone errors. Check `build-resources/builds.json` for image issues.

**Action**: Usually transient -- re-trigger. If the Dockerfile or GitHub Actions workflow changed recently, check the [workflow runs](https://github.com/redhat-developer/rhdh/actions/workflows/push-e2e-runner.yaml) to verify the image was built and pushed successfully.

### Phase 3: Cluster Setup (Prerequisites)

**What happens**: The [test script](../../.ci/pipelines/openshift-ci-tests.sh) prepares the cluster before deployment:
- OCP jobs need no cluster setup. The RHDH operator (operator jobs only) is installed later, in Phase 4
- AKS/EKS/GKE jobs install Tekton Pipelines for the topology tests (see [operators.sh](../../.ci/pipelines/lib/operators.sh))

**What can go wrong**:
- Tekton webhook deployment not ready (Kubernetes jobs only)

**How to tell**: Search `build-log.txt` for:
- `Tekton` or `pipeline` related errors early in the log

**Action**: Usually infrastructure -- re-trigger. If a recent change touched the operator installation, investigate compatibility.

### Phase 4: RHDH Deployment

**What happens**: RHDH is deployed via Helm chart or Operator CR. Health checks poll the Backstage URL.

**Helm deployment flow** (see [helm.sh](../../.ci/pipelines/lib/helm.sh)):
1. Create namespace, RBAC resources, ConfigMaps (see [config.sh](../../.ci/pipelines/lib/config.sh))
2. Deploy Redis cache
3. Deploy PostgreSQL (for RBAC namespace)
4. Deploy RHDH via `helm upgrade --install`
5. Poll health endpoint (up to 30 attempts, 30 seconds apart) via [testing.sh](../../.ci/pipelines/lib/testing.sh)

**Operator deployment flow** (see [operator.sh](../../.ci/pipelines/install-methods/operator.sh)):
1. Install RHDH Operator
2. Wait for `backstages.rhdh.redhat.com` CRD (300s timeout)
3. Create ConfigMaps for dynamic plugins
4. Apply Backstage CR ([`rhdh-start.yaml`](../../.ci/pipelines/resources/rhdh-operator/rhdh-start.yaml) or [`rhdh-start-rbac.yaml`](../../.ci/pipelines/resources/rhdh-operator/rhdh-start-rbac.yaml))
5. Poll health endpoint

**What can go wrong**:
- Helm chart errors (invalid values, missing CRDs)
- Pod stuck in `CrashLoopBackOff` (bad config, missing secrets, image pull failure)
- Health check timeout (`Failed to reach Backstage after N attempts`)
- External PostgreSQL for `showcase-rbac` not ready (image pull from `registry.redhat.io`, PVC, TLS secret)

**How to tell**: Search `build-log.txt` for:
- `CrashLoopBackOff` -- pod is crash-looping
- `Failed to reach Backstage` -- health check timeout
- `helm upgrade` failures
- `External PostgreSQL did not become ready` -- external PostgreSQL (`postgress-external-db` StatefulSet) setup issue
- Check `pod_logs/` for application-level errors

**Action**: Check pod logs and events in artifacts. May be a config issue (real bug) or transient infra (re-trigger).

### Phase 5: Test Execution

**What happens**: Playwright tests run inside the test container against the deployed RHDH instance (see [testing.sh](../../.ci/pipelines/lib/testing.sh)). For test configuration details (timeouts, retries, workers), see [`playwright.config.ts`](../../e2e-tests/playwright.config.ts). For project names, see [`projects.json`](../../e2e-tests/playwright/projects.json).

**What can go wrong**:
- Individual test failures (assertions, timeouts, element not found)
- Authentication/login failures (Keycloak issues)
- API timeouts (external service dependencies)
- Flaky tests (pass on retry but show up in JUnit XML as failures)

**How to tell**: This is the most common scenario. Look at:
- `junit-results-{project}.xml` -- which tests failed
- Playwright HTML report -- detailed failure info with screenshots/videos
- `test-log.html` -- full Playwright console output

**Important**: The Playwright exit code is the source of truth. Exit code `0` means all tests ultimately passed (even if some were retried). JUnit XML may still report initial failures for retried tests.

**Action**: Review the specific test failures. Check if the failure is:
- **Flaky**: Passed on retry -- file a flaky test ticket
- **Consistent**: Fails across retries -- real bug, investigate further
- **Broad**: Many tests fail in the same way -- likely a deployment/config issue, not individual test bugs

### Phase 6: Artifact Collection and Reporting

**What happens**: Test results, pod logs, screenshots, and videos are collected. Status files are written (see [reporting.sh](../../.ci/pipelines/reporting.sh) and [test-run-tracker.sh](../../.ci/pipelines/lib/test-run-tracker.sh)). A Slack alert is sent via the [send-alert step](https://github.com/openshift/release/tree/master/ci-operator/step-registry/redhat-developer/rhdh/send/alert).

**What can go wrong**: Rarely fails, but if it does, you may not get artifacts or Slack notification. Check the Prow UI directly.

---

## Job Types Reference

### OCP Nightly (`ocp-nightly`)

The most comprehensive nightly job. Runs on OpenShift using ephemeral cluster claims. See [`ocp-nightly.sh`](../../.ci/pipelines/jobs/ocp-nightly.sh).

**Namespaces**: `showcase`, `showcase-rbac`, `postgress-external-db`, plus `showcase-runtime` for the runtime tests

**Test suites run (in order)**:
1. **Standard deployment tests** (`showcase`, `showcase-rbac`) -- core functionality with and without RBAC
2. **Runtime config change tests** (`showcase-runtime`) -- tests that modify RHDH configuration at runtime

Localization tests run in their own job (`handle_ocp_localization`, `e2e-ocp-helm-localization-nightly`).

**OSD-GCP variant**: Nightly tests on OpenShift Dedicated on GCP. Uses the same handler.

### OCP Operator (`ocp-operator`)

Same as OCP nightly but deploys RHDH using the Operator instead of Helm. See [`ocp-operator.sh`](../../.ci/pipelines/jobs/ocp-operator.sh).

**Namespaces**: `showcase`, `showcase-rbac`, `showcase-runtime` (when runtime tests are enabled)

**Test suites**: `showcase-operator`, `showcase-operator-rbac`

**Key differences**:
- Installs RHDH Operator and waits for `backstages.rhdh.redhat.com` CRD (300s timeout)
- Uses Backstage CR (`rhdh-start.yaml`) instead of Helm release
- Runtime config tests enabled, including `pluginDivisionMode: schema` tests against the PostgreSQL the operator deploys in the runtime namespace (not the `showcase-rbac` external DB)

### OCP PR Check (`ocp-pull`)

Runs on every PR that modifies e2e test code. Smaller scope for faster feedback. See [`ocp-pull.sh`](../../.ci/pipelines/jobs/ocp-pull.sh).

**Namespaces**: `showcase`, `showcase-rbac`

**Test suites**: `showcase`, `showcase-rbac` only

**Key differences**:
- No runtime or localization tests
- Deploys test Backstage customization provider

### Upgrade (`upgrade`)

Tests upgrading RHDH from a previous version to the current one. See [`upgrade.sh`](../../.ci/pipelines/jobs/upgrade.sh).

**Namespace**: `showcase-upgrade-nightly`

**Flow**:
1. Dynamically determine the previous release version
2. Deploy RHDH at the previous version
3. Upgrade to the current version
4. Run upgrade-specific Playwright tests

**Common failures**: Version detection issues, database migration failures during upgrade, backward compatibility problems.

### AKS Helm / AKS Operator

Tests on Azure Kubernetes Service. See [`aks-helm.sh`](../../.ci/pipelines/jobs/aks-helm.sh) / [`aks-operator.sh`](../../.ci/pipelines/jobs/aks-operator.sh).

**Namespaces**: `showcase`, `showcase-rbac`

**Test suites**: `showcase-k8s`, `showcase-rbac-k8s`

**Access**: The clusters run in the team's Azure subscription. See [Microsoft Azure access](../../.ci/pipelines/README.md#microsoft-azure) for how to get access.

**Common failures**: Most failures are either [Mapt](https://github.com/redhat-developer/mapt) failing to create the cluster (check the `create` step in artifacts) or the cluster being slower than OCP, causing timeouts during deployment or networking setup. Re-trigger in both cases.

### EKS Helm / EKS Operator

Tests on AWS Elastic Kubernetes Service. See [`eks-helm.sh`](../../.ci/pipelines/jobs/eks-helm.sh) / [`eks-operator.sh`](../../.ci/pipelines/jobs/eks-operator.sh). AWS utilities in [`aws.sh`](../../.ci/pipelines/cluster/eks/aws.sh).

**Namespaces**: `showcase`, `showcase-rbac`

**Test suites**: `showcase-k8s`, `showcase-rbac-k8s`

**Platform specifics** (DNS/cert logic in [`aws.sh`](../../.ci/pipelines/cluster/eks/aws.sh)):
- **Dynamic DNS**: Generates domain names (`eks-ci-{N}.{region}.{parent-domain}`), tries up to 50 numbers
- **AWS Certificate Manager**: One wildcard certificate per region (`*.{region}.{parent-domain}`) shared by all slots. A new one is requested (DNS validation with Route53) when none stays valid for at least two more days, and expired or failed ones are deleted.
- **ALB ingress controller**: AWS Application Load Balancer with SSL redirect -- see [`eks-operator-ingress.yaml`](../../.ci/pipelines/cluster/eks/manifest/eks-operator-ingress.yaml)
- **External DNS**: Automatically creates Route53 records from ingress annotations

**Common failures**: Usually AWS resource limits (domain slots, certificates, Route53 throttling). If persistent, check the job handler for which resource is exhausted.

### GKE Helm / GKE Operator

Tests on Google Kubernetes Engine. See [`gke-helm.sh`](../../.ci/pipelines/jobs/gke-helm.sh) / [`gke-operator.sh`](../../.ci/pipelines/jobs/gke-operator.sh). GCP utilities in [`gcloud.sh`](../../.ci/pipelines/cluster/gke/gcloud.sh).

**Namespaces**: `showcase`, `showcase-rbac`

**Test suites**: `showcase-k8s`, `showcase-rbac-k8s`

**Platform specifics** (cert logic in [`gcloud.sh`](../../.ci/pipelines/cluster/gke/gcloud.sh)):
- Uses a **long-running cluster** (not ephemeral like OCP)
- Google-managed SSL certificates via `gcloud`
- GCE ingress class with FrontendConfig for SSL policy and HTTPS redirect -- see [`frontend-config.yaml`](../../.ci/pipelines/cluster/gke/manifest/frontend-config.yaml) and [`gke-operator-ingress.yaml`](../../.ci/pipelines/cluster/gke/manifest/gke-operator-ingress.yaml)

**Access**: The cluster runs in the `rhdh-qe` Google Cloud project. See [Google Cloud access](../../.ci/pipelines/README.md#google-cloud-rhdh-qe-project) for how to get access.

**Common failures**: Since GKE uses a long-running shared cluster, most issues stem from stale state -- a previous job exited without proper cleanup, or two jobs were triggered at the same time and collided on shared resources (namespaces, certificates, static IP). All GKE jobs run in the `rhdh-gke` Prow queue, so they cannot overlap: a queued job stays `triggered` with no pod until the running one finishes. If two jobs still collide, check the queue in the [Prow config](https://github.com/openshift/release/blob/main/core-services/prow/02_config/redhat-developer/rhdh/_prowconfig.yaml).

Ingresses on this cluster share the fixed IP `rhdh-static-ip`, and GCE gives it to one Ingress at a time. An Ingress left behind by an aborted or timed-out job (for example in `showcase-rbac`) therefore keeps serving `gke-ci.janus-idp.io`, and the next job's tests run against the old instance. Symptoms: the `/healthcheck` passes seconds after the Ingress is created while the RHDH pod is still starting, and guest sign-in shows no sidebar. Every GKE job deletes the other test namespace before its first deployment, and `wait_for_gke_ingress_ip` fails the job with the addresses it found if its own Ingress never gets the IP.

---

## Identifying Failure Types

### Infrastructure Failure

The job never got to run tests. Something went wrong with the CI platform itself.

**Indicators**:
- Prow shows the job as `error` (red circle) rather than `failure` (red X)
- Failure is in `build-log.txt` (top level), not in the test step
- `ci-operator.log` shows provisioning or setup errors
- No test artifacts for RHDH exist at all

**Where to look**:
- Top-level `build-log.txt`
- `ci-operator.log`
- `ci-operator-step-graph.json` -- shows which step failed

**Common causes**:
- Cluster pool exhaustion
- Cloud provider API failures (AKS/EKS/GKE auth, quota)
- Network/DNS issues at the CI level
- Image or the image registry unavailable

**Action**: Re-trigger the job. If it persists across multiple runs, escalate to CI platform team.

### Deployment Failure

The cluster was provisioned, but RHDH failed to deploy or start properly.

**Indicators**:
- `build-log.txt` (test step) shows deployment errors before any test execution
- `pod_logs/` contain application crash logs
- No JUnit XML or Playwright report exists for that namespace

**Where to look**:
- Test step `build-log.txt` -- search for `CrashLoopBackOff`, `Failed to reach Backstage`, `helm upgrade` errors
- `pod_logs/` -- check RHDH container logs for startup errors
- Kubernetes events -- look for `ImagePullBackOff`, `FailedScheduling`, etc.

**Common causes**:
- Bad configuration in ConfigMaps (see [`resources/config_map/`](../../.ci/pipelines/resources/config_map/)) or values files (see [`value_files/`](../../.ci/pipelines/value_files/))
- Image pull failures (wrong tag, registry auth, rate limiting)
- Resource constraints (OOM, CPU limits)
- Operator CRD not available in time

**Action**: Investigate the specific error. If it's a config change in a recent PR, that PR likely caused it. If it's transient (image pull timeout), re-trigger.

### Test Failure

RHDH deployed successfully, but one or more Playwright tests failed.

**Indicators**:
- JUnit XML and Playwright report exist with specific test failures

**Where to look**:
- Playwright HTML report -- screenshots, videos, error messages
- `test-log.html` -- full console output of the test run
- `pod_logs/` -- if the test failure suggests a backend issue

**Subcategories**:

| Pattern | Likely Cause | Action |
|---------|-------------|--------|
| Single test fails, passes on retry | Flaky test | File flaky test ticket |
| Single test fails consistently | Real test bug or app regression | Investigate, file bug |
| Many tests timeout | App slow or partially broken | Check pod logs, resource usage |
| All tests fail uniformly | Deployment issue not caught by health check | Treat as deployment failure |

---

## Finding Past Failures

Instead of maintaining a static cheat sheet that goes stale, use these sources to find how similar failures were investigated and resolved in the past:

### AI Test Triager (RHDH Core)

The **AI Test Triager** (`@Nightly Test Alerts` Slack app) is your first stop for **RHDH Core** failures. It automatically analyzes failed Core nightly jobs, provides root cause analysis, and searches Jira for similar existing issues. It is **not configured for overlay**. See [AI Test Triager](#ai-test-triager-nightly-test-alerts) for details.

### Overlay GitHub issues (fullsend)

Previous overlay nightly failures are tracked as GitHub issues on [`rhdh-plugin-export-overlays`](https://github.com/redhat-developer/rhdh-plugin-export-overlays/issues?q=is%3Aissue+%5Bfullsend%5D+E2E), titled `[fullsend] E2E: ...`. Search open and closed issues for the workspace name or a root-cause slug (for example `oidc-auth-module-disabled`) before assuming a failure is new. Fullsend already does this dedup -- if an issue already exists, today's **E2E AI Triage Summary** will point at it instead of opening a duplicate.

Comments on those issues matter. If a past analysis was wrong, a correction on the issue is what the next nightly's triage will read.

### Resolved Jira `ci-fail` Issues

Previously resolved CI failures are tracked in Jira with the **`ci-fail`** label. Search for resolved issues to find patterns, root causes, and fixes for failures you're seeing:

- [Resolved `ci-fail` issues (RHDHBUGS)](https://redhat.atlassian.net/issues/?jql=project%20%3D%20RHDHBUGS%20AND%20labels%20%3D%20ci-fail%20AND%20status%20in%20(Done%2C%20Closed)%20ORDER%20BY%20resolved%20DESC)

When investigating a failure, search these resolved issues for keywords from the error message (e.g., `CrashLoopBackOff`, `Failed to reach Backstage`, `ImagePullBackOff`). The resolution comments often describe exactly what was wrong and how it was fixed.

---

## Overlay Nightly Failures (Fullsend)

Overlay E2E lives in [`redhat-developer/rhdh-plugin-export-overlays`](https://github.com/redhat-developer/rhdh-plugin-export-overlays), not in this repo. Plugin source is not in that repository either -- only workspace metadata, overlays, patches, and `workspaces/<name>/e2e-tests/`.

When an overlay nightly fails, **fullsend** is the only automated triage. It analyzes the run, classifies each workspace, files or updates GitHub issues, and opens PRs for the categories it can act on. The Core **AI Test Triager** is not configured for overlay. Your medic job is to validate that fullsend output, merge or redirect the right PRs, and stop the same failures from alerting again the next night.

The rest of this guide (job anatomy, artifact layout, Core job types) still applies when you need to inspect overlay Prow artifacts by hand. Start with the Slack summary, not a from-scratch investigation.

### How a failed overlay nightly shows up

1. The overlay job fails (`periodic-ci-redhat-developer-rhdh-plugin-export-overlays-{BRANCH}-e2e-ocp-helm-nightly`).
2. `@Nightly Test Alerts` posts in `#rhdh-e2e-alerts` (main) or `#rhdh-e2e-alerts-1-10` (and similar release channels).
3. The alert includes an `:ai-generated: E2E AI Triage Summary` link. That is a GitHub comment on the trigger issue, for example [issue #3382](https://github.com/redhat-developer/rhdh-plugin-export-overlays/issues/3382#issuecomment-5406665655).
4. Fullsend then reuses existing `[fullsend] E2E: ...` issues or creates new ones, and the code agent opens PRs where the category allows it.

The trigger issue title is `[fullsend] E2E nightly failure: <branch> (<date>)`. Per-failure issues are titled `[fullsend] E2E: <workspace-or-slug> — <short description>`.

### What the E2E AI Triage Summary contains

Open that comment first. It is a table of the run, plus a short analysis:

| Column | What it tells you |
|--------|-------------------|
| **Workspace** | Overlay workspace (or a shared root-cause slug when many workspaces failed the same way) |
| **Category** | `test_fix`, `product_bug`, `environment`, or `infra_flake` |
| **Root Cause** | Short slug for the mechanism (for example `oidc-auth-module-disabled`) |
| **Tests** | How many tests failed for that row |
| **Issue** | GitHub issue fullsend reused or created. `—` means no issue (typical for `infra_flake`) |

If the same failure was already open, fullsend **comments on the existing issue** instead of duplicating it. If that issue has no open PR, it re-triggers the code agent. When three or more workspaces share a root cause, you get one umbrella issue and one PR rather than a pile of siblings.

### Classification → what you do

| Category | What fullsend does | What you do |
|----------|--------------------|-------------|
| `test_fix` | Files a GitHub issue (`e2e-failure` + `ready-to-code`) and the code agent opens a PR that changes test code or e2e config | Create an RHDHBUGS Jira issue. Validate the analysis and the PR. Merge obvious fixes yourself. Otherwise ping the workspace owners. Use `/fs-fix` if the approach is wrong. Close the GitHub issue and the Jira after merge. |
| `product_bug` | Files a GitHub issue and opens a PR that skips the test in nightly mode only (`test.skip(!!process.env.E2E_NIGHTLY_MODE, "...")`) | File an RHDHBUGS Jira bug for the product defect, get the skip PR merged so the next nightlies stay quiet, and leave the skip in place until the underlying bug is fixed. |
| `environment` | Files a GitHub issue **without** `ready-to-code` (no auto-PR) | Create an RHDHBUGS Jira issue, then do the human work: rotate expired credentials, restore missing secrets, or escalate. Example: Azure AD client keys expired. |
| `infra_flake` | Summary only -- no GitHub issue | Note it and move on. Re-trigger if the run never got to tests. Do not file test bugs. |

### Jira tracking for overlay failures

**Always create an RHDHBUGS Jira issue for an overlay failure, even when fullsend already filed a GitHub issue for it.** The GitHub issue is fullsend's working record. The Jira issue puts overlay failures on the same `ci-fail` dashboard as Core failures.

- **Project and label:** `RHDHBUGS`, label **`ci-fail`**, assigned to the owning team.
- **One Jira per GitHub issue:** an umbrella issue covering several workspaces gets one Jira. When fullsend reuses an existing GitHub issue, check whether it already links a Jira before you create a new one.
- **Link both ways:** add the GitHub issue and the fullsend PR to the Jira, and comment the Jira key on the GitHub issue so the next fullsend run sees it.
- **`infra_flake`** has no GitHub issue. Treat it like a Core infrastructure failure: re-trigger, and file a Jira only if it keeps recurring.

### Recommended workflow

When an overlay nightly fails:

1. **Open the Slack alert** in `#rhdh-e2e-alerts` or the matching release channel.
2. **Click E2E AI Triage Summary.** Read the table and the analysis. Confirm the categories look reasonable -- fullsend is a starting point, not an approved diagnosis.
3. **Open each linked GitHub issue.** Check the classification, failed tests, root cause, and remediation. Linked PRs show up on the issue.
4. **Create an RHDHBUGS Jira issue** for each GitHub issue that has none yet, and link the two. See [Jira tracking for overlay failures](#jira-tracking-for-overlay-failures).
5. **Act by category** using the table above (details in the subsections).
6. **Close the GitHub issues and their Jira issues** once the PR is merged or the environment/infra follow-up is done. Leave a comment if you are waiting on a Jira product bug.

#### `test_fix`

The PR changes files under `workspaces/<name>/e2e-tests/` (or shared e2e config). Bot PRs come from `fullsend-ai-coder` and often need `/ok-to-test` before OpenShift CI runs.

- **Genuine, obvious, and small** (wrong selector, missing plugin in `dynamic-plugins.yaml`, one-line timeout that matches existing patterns): **approve and merge it yourself.** You do not need to ping the workspace owner.
- **Larger, less obvious, or you are not sure:** look up the workspace in [`.github/CODEOWNERS`](https://github.com/redhat-developer/rhdh-plugin-export-overlays/blob/main/.github/CODEOWNERS) (`/workspaces/<name>`) and ask the owners to review. For an umbrella issue, ping every affected workspace's owners.
- **Wrong approach or you want a different implementation:** do not fight the existing diff by hand first -- use [`/fs-fix`](#redirecting-a-fullsend-pr-fs-fix) to have the fix agent update the PR.

Once the PR is merged, close the GitHub issue and its Jira.

#### `product_bug`

The bug is in plugin or product code, which the overlay repository does not contain. Fullsend will not "fix" the product; it skips the test in nightly mode so the suite stops failing for the same reason every night.

1. Review the skip PR. The skip should be gated on `E2E_NIGHTLY_MODE` so PR checks still exercise the test where that is useful.
2. **File an RHDHBUGS Jira bug** with the **`ci-fail`** label for the underlying product defect and assign it to the owning team. Link the Jira from the GitHub issue and the skip PR.
3. **Merge the skip PR** so upcoming overlay nightlies do not keep alerting on a known product bug.
4. Keep the GitHub issue open (or comment with the Jira key) until the product bug is fixed and the skip can come out.

#### `environment` and `infra_flake`

- **`environment`:** file an RHDHBUGS Jira **`ci-fail`** issue next to the GitHub issue, then fix the CI environment (GSM secrets, expired cloud keys, quota) or escalate. There will not be a useful test-code PR.
- **`infra_flake`:** transient cluster/DNS/network. A typical example is global setup failing with `EAI_AGAIN` and zero tests executed. Re-trigger if you want confirmation; do not open test issues.

### When the analysis is wrong

Treat fullsend's root cause as a **hypothesis**. If it is completely off:

1. Comment on the GitHub issue(s) it created or reused. Say what the actual mechanism is, and why the proposed remediation is wrong.
2. That comment is what the next similar run will see. Fullsend searches existing `[fullsend] E2E:` issues and their bodies/comments when it dedups -- a correction now gives the next occurrence the right context.
3. Close or recategorize the issue if it should not stay open as a test fix. Use `/fs-fix-stop` on a bad PR if you need the fix agent to leave it alone.

### Redirecting a fullsend PR (`/fs-fix`)

Slash commands on overlay issues and PRs are restricted to org members and collaborators.

| Command | Where | What it does |
|---------|-------|----------------|
| `/fs-fix <instruction>` | On the PR | Runs the fix agent on the existing PR branch. Your instruction takes precedence over the original remediation. |
| `/fs-fix-stop` | On the PR | Disables the fix agent (`fullsend-no-fix` label). Remove the label or comment `/fs-fix` to re-enable. |

Example:

```
/fs-fix Do not increase the timeout. Wait for the heading to be visible before asserting the table rows.
```

Use this when you agree a change is needed but disagree with *how* fullsend implemented it.

### Finding workspace owners

Owners of overlay e2e tests are the CODEOWNERS of that workspace:

- File: [`rhdh-plugin-export-overlays/.github/CODEOWNERS`](https://github.com/redhat-developer/rhdh-plugin-export-overlays/blob/main/.github/CODEOWNERS)
- Pattern: `/workspaces/<name>`

Ping them in Slack or on the PR when the `test_fix` is not an obvious one-liner. For `product_bug`, they (or the product team) own the Jira; you still own getting the skip merged.

### Agent configuration (optional)

You do not need this during a normal rotation. If you want to see how classification, issue filing, and `/fs-fix` are wired:

- [Overlay fullsend docs](https://github.com/redhat-developer/rhdh-plugin-export-overlays/blob/main/docs/fullsend.md)
- [E2E nightly fix conventions](https://github.com/redhat-developer/rhdh-plugin-export-overlays/blob/main/AGENTS.md) (what the code agent is allowed to change, and the `product_bug` skip pattern)

---

## Useful Links and Tools

### AI Test Triager (`@Nightly Test Alerts`)

The **AI Test Triager** is an automated analysis tool integrated into the `@Nightly Test Alerts` Slack app. It is configured for **RHDH Core** only. Overlay nightlies are not analyzed by this tool -- use fullsend's **E2E AI Triage Summary** instead. See [Overlay Nightly Failures (Fullsend)](#overlay-nightly-failures-fullsend).

**How it works** (RHDH Core):
- **Automatically triggered** on every failed **RHDH Core** nightly job -- the analysis appears alongside the failure alert in Slack.
- **Manually invoked** by tagging `@Nightly Test Alerts` in Slack when you want to analyze a specific **Core** failure.

**What it does**:

| Capability | Description |
|------------|-------------|
| **Artifact inspection** | Reads `build-log.txt`, locates JUnit results, screenshots, and pod logs |
| **JUnit parsing** | Extracts only failed test cases with clean error messages |
| **Screenshot analysis** | Uses AI vision to interpret failure screenshots and identify what went wrong on screen |
| **Root cause analysis** | Provides a concise 1-2 sentence diagnosis of each failure |
| **Duplicate detection** | Searches Jira for semantically similar existing issues to avoid duplicates |
| **Bug creation** | Can create or update Jira bug tickets with detailed findings |

**Recommended workflow** (RHDH Core):
1. A nightly job fails and the alert appears in Slack with the AI analysis.
2. Review the AI triager's root cause analysis and similar Jira issues.
3. If it's a known issue, confirm and move on.
4. If it's a new issue, use the triager's output to create a Jira bug (it can do this for you) or investigate further manually.

Do not use this workflow for overlay jobs (`rhdh-plugin-export-overlays`). The AI Test Triager is not configured for them. Use [Overlay Nightly Failures (Fullsend)](#overlay-nightly-failures-fullsend).

### Overlay fullsend (plugin-export-overlays)

| Link | Description |
|------|-------------|
| [Overlay nightly jobs](https://prow.ci.openshift.org/?type=periodic&job=periodic-ci-redhat-developer-rhdh-plugin-export-overlays-*-e2e-*) | Overlay periodic jobs |
| [Overlay nightly history (main Helm)](https://prow.ci.openshift.org/job-history/gs/test-platform-results-public/logs/periodic-ci-redhat-developer-rhdh-plugin-export-overlays-main-e2e-ocp-helm-nightly) | Historical overlay Helm nightlies on main |
| [Configured overlay jobs](https://prow.ci.openshift.org/configured-jobs/redhat-developer/rhdh-plugin-export-overlays) | All configured jobs for the overlay repo |
| [`[fullsend] E2E` issues](https://github.com/redhat-developer/rhdh-plugin-export-overlays/issues?q=is%3Aissue+%5Bfullsend%5D+E2E) | Trigger issues and per-failure issues |
| [PRs by `fullsend-ai-coder`](https://github.com/redhat-developer/rhdh-plugin-export-overlays/pulls?q=author%3Aapp%2Ffullsend-ai-coder) | Auto-opened test-fix and skip PRs |
| [Overlay CODEOWNERS](https://github.com/redhat-developer/rhdh-plugin-export-overlays/blob/main/.github/CODEOWNERS) | Workspace test owners |
| [Overlay fullsend docs](https://github.com/redhat-developer/rhdh-plugin-export-overlays/blob/main/docs/fullsend.md) | Agent triggers and slash commands |

### Prow Dashboard

| Link | Description |
|------|-------------|
| [Nightly Jobs (main)](https://prow.ci.openshift.org/?type=periodic&job=periodic-ci-redhat-developer-rhdh-main-e2e-*) | All main branch nightly jobs |
| [Nightly Jobs (all branches)](https://prow.ci.openshift.org/?type=periodic&job=periodic-ci-redhat-developer-rhdh-*-e2e-*) | All nightly jobs across branches |
| [PR Check Jobs](https://prow.ci.openshift.org/?type=presubmit&job=pull-ci-redhat-developer-rhdh-*-e2e-*) | PR presubmit jobs |
| [Configured Jobs](https://prow.ci.openshift.org/configured-jobs/redhat-developer/rhdh) | All configured jobs for the repo |
| [Job History (example)](https://prow.ci.openshift.org/job-history/gs/test-platform-results-public/logs/periodic-ci-redhat-developer-rhdh-main-e2e-ocp-helm-nightly) | Historical runs for a specific job |

### Accessing Artifacts Directly

Artifacts are stored in GCS. You can browse them via:

- **Spyglass** (Prow UI): Click on a job run, then navigate the artifacts tree
- **GCS Web**: `https://gcs.ci.openshift.org/gcs/test-platform-results-public/logs/{JOB_NAME}/{BUILD_ID}/`

### Cluster Access (OCP Jobs Only)

Use [`.ci/pipelines/ocp-cluster-claim-login.sh`](../../.ci/pipelines/ocp-cluster-claim-login.sh) to log into the ephemeral cluster of a running or recent OCP job. See [`.ci/pipelines/README.md`](../../.ci/pipelines/README.md) for prerequisites and usage.

### Re-triggering a Nightly Job

Use the [`rhdh-prow-trigger`](https://github.com/redhat-developer/rhdh-skills/tree/main/skills/ci/rhdh-prow-trigger) skill from [rhdh-skills](https://github.com/redhat-developer/rhdh-skills) to re-run a failed nightly job, or the `/trigger-nightly-job` AI command to trigger jobs interactively. The skill is not tied to this repository, so it is maintained there rather than here.

### Related Documentation

- [Internal Resources (Google Doc)](https://docs.google.com/document/d/1yiMU-u2v8_rC-TBawcaJwV5jAvWcbTjhspuTe3KNcCo/edit?usp=sharing) -- Vault secrets, DevLake, unredacting artifacts (Red Hat internal)
- [`.ci/pipelines/README.md`](../../.ci/pipelines/README.md) -- cluster pools, access requirements, development guidelines
- [`.ci/pipelines/lib/README.md`](../../.ci/pipelines/lib/README.md) -- full list of pipeline library modules and function signatures
- [`CI.md`](CI.md) -- CI testing processes, job definitions, openshift/release repo links
- [OpenShift CI Documentation](https://docs.ci.openshift.org/) -- Prow, ci-operator, cluster pools, artifacts
- [Overlay fullsend docs](https://github.com/redhat-developer/rhdh-plugin-export-overlays/blob/main/docs/fullsend.md) -- overlay E2E triage, code, and fix agents
- [Overlay AGENTS.md](https://github.com/redhat-developer/rhdh-plugin-export-overlays/blob/main/AGENTS.md) -- overlay repo conventions and E2E nightly fix rules
