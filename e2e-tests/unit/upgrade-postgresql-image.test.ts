import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const pipelines = fileURLToPath(new URL("../../.ci/pipelines/", import.meta.url));

// Sources the real pipeline libraries with helm stubbed to print its arguments.
function bash(script: string) {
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
    ],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        ARTIFACT_DIR: tmpdir(),
        SHARED_DIR: tmpdir(),
        DIR: pipelines.replace(/\/$/u, ""),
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

function postgresqlFlags(output: string) {
  return output.split("\n").filter((line) => line.startsWith("postgresql.image."));
}

describe("helm::postgresql_image_params", () => {
  it.each([
    [
      "registry.redhat.io/rhel10/postgresql-18@sha256:abc",
      "registry.redhat.io",
      "rhel10/postgresql-18",
      "",
      "sha256:abc",
    ],
    ["quay.io/fedora/postgresql-18:latest", "quay.io", "fedora/postgresql-18", "latest", ""],
    ["quay.io/fedora/postgresql-18", "quay.io", "fedora/postgresql-18", "latest", ""],
    ["localhost:5000/mirror/postgresql-18:18", "localhost:5000", "mirror/postgresql-18", "18", ""],
  ])("splits %s", (image, registry, repository, tag, digest) => {
    const result = bash(`helm::postgresql_image_params "${image}"`);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(
      `--set postgresql.image.registry=${registry} --set postgresql.image.repository=${repository} ` +
        `--set postgresql.image.tag=${tag} --set postgresql.image.digest=${digest}`,
    );
  });

  it("rejects a reference without a registry", () => {
    const result = bash(`helm::postgresql_image_params postgresql-18`);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("expected registry/repository");
  });
});

describe("initiate_upgrade_deployments", () => {
  it("pins the given PostgreSQL image instead of the CI one", () => {
    const result = bash(
      `initiate_upgrade_deployments rhdh showcase url "" registry.redhat.io/rhel10/postgresql-18@sha256:abc`,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(postgresqlFlags(result.stdout)).toEqual([
      "postgresql.image.registry=registry.redhat.io",
      "postgresql.image.repository=rhel10/postgresql-18",
      "postgresql.image.tag=",
      "postgresql.image.digest=sha256:abc",
    ]);
    expect(result.stdout).toContain("image.tag=next");
  });

  it("uses the CI PostgreSQL image without one", () => {
    const result = bash(`initiate_upgrade_deployments rhdh showcase url`);
    expect(result.status, result.stderr).toBe(0);
    expect(postgresqlFlags(result.stdout)).toEqual([
      "postgresql.image.registry=quay.io",
      "postgresql.image.repository=fedora/postgresql-18",
      "postgresql.image.tag=latest",
      "postgresql.image.digest=",
    ]);
  });
});

describe("postgres::image", () => {
  it("reads the postgresql container of the release's StatefulSet", () => {
    const result = bash(`
oc() { printf '%s\\n' "$@"; }
postgres::image showcase rhdh`);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("statefulset/rhdh-postgresql");
    expect(result.stdout).toContain('containers[?(@.name=="postgresql")].image');
  });
});
