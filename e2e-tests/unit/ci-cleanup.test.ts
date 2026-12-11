import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const pipelines = fileURLToPath(new URL("../../.ci/pipelines", import.meta.url));
const eksJob = "periodic-ci-redhat-developer-rhdh-main-e2e-eks-operator-nightly";
let root: string;

const eventsFile = () => join(root, "events");
const disconnectedTmpdir = () => join(root, "disconnected");

function events() {
  return readFileSync(eventsFile(), "utf8");
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rhdh-ci-cleanup-"));
  for (const directory of ["artifacts", "shared", "disconnected"]) {
    mkdirSync(join(root, directory));
  }
  writeFileSync(eventsFile(), "");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function runCleanup(body: string) {
  return spawnSync(
    "/bin/bash",
    [
      "--noprofile",
      "--norc",
      "-ec",
      `source "$PIPELINES/cleanup.sh"
${body}`,
    ],
    {
      env: {
        PATH: process.env.PATH,
        HOME: root,
        PIPELINES: pipelines,
        DIR: pipelines,
        ARTIFACT_DIR: join(root, "artifacts"),
        SHARED_DIR: join(root, "shared"),
        DISCONNECTED_TMPDIR: disconnectedTmpdir(),
        EVENTS: eventsFile(),
        OPENSHIFT_CI: "true",
        JOB_NAME: eksJob,
        EKS_INSTANCE_DOMAIN_NAME: "eks-ci-1.eu-west-3.rhdh.click",
      },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
}

describe("CI cleanup trap", () => {
  it("still deletes Keycloak when the DNS cleanup fails", () => {
    const result = runCleanup(`
aws::cleanup_dns_record() {
  printf 'dns cleanup\\n' >> "$EVENTS"
  return 1
}
keycloak::delete() {
  printf 'keycloak delete\\n' >> "$EVENTS"
}
trap cleanup EXIT
exit 0
`);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("continuing teardown");
    expect(events()).toBe("dns cleanup\nkeycloak delete\n");
    expect(existsSync(disconnectedTmpdir())).toBe(false);
  });
});
