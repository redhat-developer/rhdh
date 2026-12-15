# OCP Ephemeral Environment

## Overview

The RHDH deployment for end-to-end (e2e) tests in CI uses **ephemeral clusters** on OpenShift
Container Platform (OCP).

### Key Details

- Ephemeral OCP clusters are provisioned using the **OpenShift CI cluster claim** on AWS via the
  RHDH-QE account in the `us-east-2` region.
- Used for OCP nightly jobs (multiple OCP versions) and PR checks on the main branch.
- Non-OCP platforms (AKS, EKS) use ephemeral clusters provisioned by
  [Mapt](https://github.com/redhat-developer/mapt). GKE uses a long-running shared cluster.
- Architecture variants (`*-arm64-*` in `JOB_NAME`) run on arm64 clusters; `lib/arch.sh` verifies
  the node architecture after login.

### Runtime and Localization Jobs

Runtime tests deploy RHDH from Playwright (`RUNTIME_AUTO_DEPLOY=true`, namespace
`showcase-runtime`), so they run in dedicated jobs instead of the regular OCP Helm and Operator
nightlies. The combined Helm job (`e2e-ocp-helm-localization-nightly`, and
`e2e-ocp-helm-runtime-localization-nightly` once configured in openshift/release) runs runtime
first, then the five localization projects against a separate Helm showcase deployment in
`NAME_SPACE` (`showcase`). Operator runtime jobs run runtime only.

Handlers live in [`jobs/ocp-runtime.sh`](jobs/ocp-runtime.sh) and
[`jobs/ocp-localization.sh`](jobs/ocp-localization.sh). See the
[runtime CI guide](../../docs/e2e-tests/CI.md#runtime-tests) for the flow, artifacts, and local
commands.

---

## Access Requirements

### OpenShift CI ephemeral clusters

To access ephemeral clusters, you must:

1. Be a **Cluster Pool Admin**.
2. Join the **Rover Group**:
   [rhdh-pool-admins](https://rover.redhat.com/groups/group/rhdh-pool-admins).

### Microsoft Azure

The team's Azure subscription hosts, among others:

- the AKS clusters provisioned by Mapt
- the Test Day cluster
- the external Azure Database for PostgreSQL used by the external database tests
- clusters for manual verification on ARO, for example the
  [disconnected ARO setup](../manual/aro-disconnected/README.md)

To get access, ask `psrna` to give you the rights, as he is the Subscription Operator. See the
[Microsoft Azure Subscription Operator Guide](https://source.redhat.com/departments/products_and_global_engineering/red_hat_public_cloud_services/public_cloud_services_wiki/microosoft_azure_subscription_operator_guide)
for how subscription access works.

### Google Cloud (`rhdh-qe` project)

The long-running GKE cluster and the OSD-GCP clusters run in the `rhdh-qe` Google Cloud project.
Access to the project is managed only through the
[rhdh-qe-gcp](https://rover.redhat.com/groups/group/rhdh-qe-gcp) Rover group, which is synced to a
Google Group that has the Owner role on the project. Do not grant project access to individual
users.

To get access, ask one of the group owners listed in Rover to add you. Once the membership syncs,
sign in with your Red Hat Google account at
<https://console.cloud.google.com/welcome?project=rhdh-qe>.

---

## Cluster Pools

RHDH uses dedicated Hive cluster pools with the `rhdh` prefix. Pool versions rotate as new OCP
releases come out.

To find the current list of available pools, filter for `rhdh` in the
[existing cluster pools](https://docs.ci.openshift.org/how-tos/cluster-claim/#existing-cluster-pools)
page.

---

## Using Cluster Claims in OpenShift CI Jobs

Ephemeral clusters can be utilized in CI jobs by defining a `cluster_claim` stanza with values
matching the labels on the pool.  
Additionally, include the workflow: `generic-claim` for setup and cleanup.

### Example Configuration

```yaml
- as: e2e-tests-nightly
  cluster_claim:
    architecture: amd64
    cloud: aws
    labels:
      region: us-east-2
    owner: rhdh
    product: ocp
    timeout: 1h0m0s
    version: "4.17"
  cron: 0 7 * * *
  steps:
    test:
      - ref: redhat-developer-rhdh-ocp-helm-nightly
    workflow: generic-claim
```

## Secret Sourcing

OpenShift CI supplies the `rhdh` credentials bundle as individual files under `/tmp/secrets`, as
declared in the step's `credentials` stanza. `env_variables.sh` retains its explicit file reads,
aliases, and encoded values. Credential-file contents are read as data, never executed as shell
code.

Local container runs retrieve the `e2e-secrets.profile.json` Bitwarden profile on the host and
stream it through FD 3. `container-init.sh` validates and decodes it into a private tmpfs mounted at
the same `/tmp/secrets` path, then invokes the existing CI entrypoint. Both supported Azure
certificate spellings are normalized to `azure-db-certificates.pem`; conflicting aliases fail before
files are written. The generated service-account token remains caller-provided.

Host tests use `e2e-tests/local-test-secrets.ts` to prepare the Playwright child environment without
sourcing the CI setup. Certificate files live in a private temporary directory and are removed after
the test process exits. The cluster-login helper reads its two explicit credentials from a separate
Bitwarden profile.

Both paths download the current public AWS RDS CA bundle. A failed download removes the partial
file, allowing the RDS suite's existing skip behavior; it never uses a stored RDS bundle instead.
Keep tracing off for secret-bearing commands, and never dump the test environment. Runtime secret
files must stay outside flat `SHARED_DIR` cross-step state and public `ARTIFACT_DIR` artifacts.

Store each CI credential as its own raw GSM field so Prow knows the values to censor in public logs
and artifacts. A secret-stored shell script or compound configuration is not a replacement for those
raw fields. See
[OpenShift CI secret protection guidance](https://docs.ci.openshift.org/how-tos/adding-a-new-secret-to-ci-gsm/#protecting-secrets-from-leaking)
and
[cross-step data requirements](https://docs.ci.openshift.org/architecture/step-registry/#sharing-data-between-steps).

Secret names, entry points, and handling rules are collected in
[Managing E2E Secrets](../../docs/e2e-tests/managing-e2e-secrets.md).

## Debugging

Any RHDH team member can use the
[.ci/pipelines/ocp-cluster-claim-login.sh](ocp-cluster-claim-login.sh) script to log in to an
ephemeral cluster claimed by a CI job for investigation.

### Prerequisites

- `bw`, `oc`, `curl`, and `node` CLIs installed, E2E dependencies installed, and an unlocked
  Bitwarden session — see
  [Managing E2E Secrets](../../docs/e2e-tests/managing-e2e-secrets.md#running-with-secrets)
- Access to the `ephemeral_cluster/` items in the Bitwarden `rhdh-qe` collection (request access in
  [#rhdh-e2e-tests](https://redhat-internal.slack.com/archives/rhdh-e2e-tests) if needed)
- For **PR-triggered jobs**: add `[debug]` to your PR title to enable the HTPasswd identity
  provider, then re-trigger the job with `/test e2e-ocp-helm`

### Steps:

1. Run the script:
   ```bash
   .ci/pipelines/ocp-cluster-claim-login.sh
   ```
2. Provide the Prow log URL when prompted, for example:
   `https://prow.ci.openshift.org/view/gs/test-platform-results-public/logs/periodic-ci-redhat-developer-rhdh-main-e2e-ocp-helm-nightly/<BUILD_ID>`
3. The script will:
   - Validate the Prow URL and fetch its cluster claim before loading credentials.
   - Load cluster credentials through the `ephemeral-cluster-secrets.profile.json` Bitwarden
     profile.
   - Log in directly to the ephemeral cluster API.
   - Prompt to open the OCP web console in the browser (password copied to clipboard). With
     non-interactive stdin, the prompt is skipped. Use `--open-console` to request the console
     explicitly or `--no-console` to suppress the prompt. Clipboard and browser failures are
     warnings and do not invalidate a successful login.
4. Note:
   - The ephemeral cluster is deleted as soon as the CI job terminates.
   - To retain the cluster for a longer duration, add a sleep command in the
     [openshift-ci-tests.sh](openshift-ci-tests.sh) script, e.g.:
     ```bash
     ...
     echo "Main script completed with result: ${OVERALL_RESULT}"
     sleep 60*60
     exit "${OVERALL_RESULT}"
     ...
     ```

### For detailed documentation, refer to: [Openshift-ci cluster claim docs](https://docs.ci.openshift.org/docs/how-tos/cluster-claim/)

## Keycloak Authentication for Tests

- The OIDC sign-in and the `keycloakOrg` catalog provider use a Keycloak deployed into the test
  cluster by `keycloak::deploy` ([lib/keycloak.sh](lib/keycloak.sh)), in the `rhdh-keycloak`
  namespace.
- The realm `rhdh-login-test` is imported from
  [resources/keycloak/realm.json](resources/keycloak/realm.json). It contains the users
  `KEYCLOAK_USER` and `KEYCLOAK_USER2` (`rhdh-qe` and `rhdh-qe-2`, the latter a member of
  `rhdh-qe-2-team`), whose passwords come from the dedicated `KEYCLOAK_USER_PASS` and
  `KEYCLOAK_USER2_PASS` secrets (not the GitHub account passwords). The client secret and admin
  password are generated when Keycloak is deployed; CI regenerates them per run, local runs reuse
  the existing client secret.
- Keycloak is exposed through a Route on OpenShift and a plain-HTTP LoadBalancer Service on AKS,
  EKS, and GKE. `keycloak::deploy` exports the `KEYCLOAK_AUTH_*` variables used by
  `auth/secrets-rhdh-secrets.yaml`.
- The EKS load balancer is annotated `internet-facing`, because the AWS Load Balancer Controller
  creates an internal NLB by default. On the long-lived GKE and EKS clusters the `rhdh-keycloak`
  namespace is deleted in cleanup, which releases the load balancer.
- Kept EKS deployments remember their Route53 hostname in the `rhdh-e2e-state` namespace (ConfigMap
  `rhdh-eks-domain`), together with the owning suite namespace, parent zone, cluster and the load
  balancer the record points at. A slot counts as taken only while its record exists, so the
  hostname is reused only when the record still belongs to this cluster: it holds the reservation
  placeholder, the remembered load balancer or one that a suite namespace currently serves. An
  unreadable record aborts the run instead of replacing (and leaking) the slot. `all` mode (CI)
  never reads or writes the state. `local-run.sh --cleanup` applies the same check before deleting
  the CNAME and then removes the state; a deletion that fails or cannot prove ownership keeps the
  state for a retry.
- Local runs (`OPENSHIFT_CI != true`) reuse a healthy Keycloak instead of recreating it, so the
  namespace, its load balancer and the client secret survive between runs and reruns skip the load
  balancer provisioning. The realm is re-imported automatically when the users, passwords or
  `realm.json` change (a checksum annotation on `keycloak-env`). Set `FORCE_KEYCLOAK_REDEPLOY=1` to
  force a clean redeploy. `local-run.sh --cleanup` removes the kept K8s namespaces, `rhdh-keycloak`
  and the tester service account when the work is done; CI always recreates Keycloak.

---

## Development Guidelines

### Code Quality

The `.ci` directory contains linting and formatting tools for pipeline scripts.

Install dependencies:

```bash
cd .ci
yarn install
```

Available commands:

- `yarn shellcheck` - Lint shell scripts (must pass with zero warnings)
- `yarn prettier:check` - Check file formatting
- `yarn prettier:fix` - Auto-format files

Before submitting a PR:

```bash
cd .ci
yarn prettier:fix
yarn shellcheck
```

### Modular Architecture

Pipeline utilities are organized into modules in `.ci/pipelines/lib/`. See
[`lib/README.md`](lib/README.md) for the full list of modules, function signatures, and conventions.

For detailed triage and failure investigation, see the
[CI Medic Guide](../../docs/e2e-tests/CI-medic-guide.md).
