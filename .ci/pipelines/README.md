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
      - ref: janus-idp-backstage-showcase-nightly
    workflow: generic-claim
```

## Debugging

If you are a member of the `rhdh-pool-admins` group, you can use the
[.ci/pipelines/ocp-cluster-claim-login.sh](ocp-cluster-claim-login.sh) script to log in and retrieve
ephemeral environment credentials.

### Steps:

1. Run the script:
   ```bash
   .ci/pipelines/ocp-cluster-claim-login.sh
   ```
2. Provide the Prow log URL when prompted, for example:
   `https://prow.ci.openshift.org/view/gs/test-platform-results/logs/periodic-ci-redhat-developer-rhdh-main-e2e-ocp-helm-nightly/<BUILD_ID>`
3. The script will:
   - Log in to the hosted-mgmt cluster, which manages ephemeral cluster creation.
   - Retrieve admin credentials and log in to the ephemeral cluster.
   - Prompt to open the OCP web console directly in the browser.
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
  password are generated per run.
- Keycloak is exposed through a Route on OpenShift and a plain-HTTP LoadBalancer Service on AKS,
  EKS, and GKE. `keycloak::deploy` exports the `KEYCLOAK_AUTH_*` variables used by
  `auth/secrets-rhdh-secrets.yaml`.
- The EKS load balancer is annotated `internet-facing`, because the AWS Load Balancer Controller
  creates an internal NLB by default. On the long-lived GKE and EKS clusters the `rhdh-keycloak`
  namespace is deleted in cleanup, which releases the load balancer.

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
