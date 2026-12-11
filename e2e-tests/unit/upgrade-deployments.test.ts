import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const pipelines = fileURLToPath(new URL("../../.ci/pipelines", import.meta.url));

// Runs a script against the real pipeline helpers, with helm stubbed to print
// its arguments unless the script redefines it.
function run(script: string, ...args: string[]) {
  return spawnSync(
    // bash from PATH: macOS /bin/bash 3.2 rejects empty arrays under nounset.
    "bash",
    [
      "--noprofile",
      "--norc",
      "-euc",
      `
source "$DIR/utils.sh"
source "$DIR/lib/postgres.sh"
helm() { printf '%s\\n' "$@"; }
oc() { :; }
${script}
`,
      "run",
      ...args,
    ],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        ARTIFACT_DIR: tmpdir(),
        SHARED_DIR: tmpdir(),
        DIR: pipelines,
        IMAGE_REGISTRY: "quay.io",
        IMAGE_REPO: "rhdh-community/rhdh",
        TAG_NAME: "next",
        HELM_CHART_URL: "oci://quay.io/rhdh/chart",
        CHART_VERSION: "2.2-1-CI",
        HELM_CHART_VALUE_FILE_NAME: "values_showcase.yaml",
        K8S_CLUSTER_ROUTER_BASE: "apps.example.test",
        POSTGRESQL_IMAGE_REGISTRY: "quay.io",
        POSTGRESQL_IMAGE_REPO: "fedora/postgresql-18",
        POSTGRESQL_IMAGE_TAG: "latest",
      },
    },
  );
}

function deploy(...options: string[]) {
  return run('initiate_upgrade_deployments rhdh showcase url "$@"', ...options);
}

// The --set values helm received, in order.
function sets(output: string) {
  const lines = output.split("\n");
  return lines.flatMap((line, index) => (line === "--set" ? [lines[index + 1]] : []));
}

const hubImage = [
  "image.registry=quay.io",
  "image.repository=rhdh-community/rhdh",
  "image.tag=next",
  "image.digest=",
];

describe("initiate_upgrade_deployments", () => {
  it("swaps in the CI PostgreSQL image by default", () => {
    const result = deploy();
    expect(result.status, result.stderr).toBe(0);
    expect(sets(result.stdout)).toEqual([
      "openshift.clusterRouterBase=apps.example.test",
      ...hubImage,
      "postgresql.image.registry=quay.io",
      "postgresql.image.repository=fedora/postgresql-18",
      "postgresql.image.tag=latest",
      "postgresql.image.digest=",
    ]);
  });

  it("keeps the chart's PostgreSQL image with --chart-postgresql", () => {
    const result = deploy("--chart-postgresql");
    expect(result.status, result.stderr).toBe(0);
    expect(sets(result.stdout)).toEqual([
      "openshift.clusterRouterBase=apps.example.test",
      ...hubImage,
    ]);
  });

  it("sets the hub replicas with --replicas", () => {
    const result = deploy("--replicas", "0");
    expect(result.status, result.stderr).toBe(0);
    expect(sets(result.stdout)).toContain("replicaCount=0");
  });

  it("rejects --replicas without a value", () => {
    const result = deploy("--replicas");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--replicas needs a value");
  });

  it("rejects an unknown option without calling helm", () => {
    const result = deploy("0");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("unknown option '0'");
    expect(result.stdout).not.toContain("upgrade");
  });
});

describe("helm::get_image_params", () => {
  it("adds an object pull secret for the 2.x chart and its PostgreSQL subchart", () => {
    const result = run(
      "helm::get_image_params --internal-postgresql-image --pull-secret rh-pull-secret",
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("global.imagePullSecrets[0].name=rh-pull-secret");
    expect(result.stdout).toContain("postgresql.image.registry=quay.io");
  });

  it("adds a string pull secret for the legacy 1.x chart", () => {
    const result = run(
      "CHART_VERSION=1.10-1-CI helm::get_image_params --internal-postgresql-image --pull-secret rh-pull-secret",
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("global.imagePullSecrets[0]=rh-pull-secret");
    expect(result.stdout).toContain("postgresql.image.registry=quay.io");
  });

  it("does not add a global pull secret by default", () => {
    const result = run("helm::get_image_params --internal-postgresql-image");

    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).not.toContain("global.imagePullSecrets");
  });
});

describe("postgres::chart_major", () => {
  it("reads the major from the chart's default PostgreSQL repository", () => {
    const result = run(`
helm() { printf 'postgresql:\\n  image:\\n    repository: rhel10/postgresql-19\\n'; }
postgres::chart_major oci://quay.io/rhdh/chart 2.3-1-CI`);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("19");
  });

  it("fails when the chart sets no PostgreSQL repository", () => {
    const result = run(`
helm() { printf 'image:\\n  tag: next\\n'; }
postgres::chart_major oci://quay.io/rhdh/chart 2.3-1-CI`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Cannot determine PostgreSQL major");
  });
});
