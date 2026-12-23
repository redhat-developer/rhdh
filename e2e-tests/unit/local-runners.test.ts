import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import { writeSecretStream } from "@red-hat-developer-hub/e2e-test-utils/secrets";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const repository = fileURLToPath(new URL("../../", import.meta.url));
const prow = "https://prow.ci.openshift.org/view/gs/test-platform-results-public/logs/test-job/123";
const runArgs = ["-R", "example.com", "-r", "rhdh", "-t", "test", "-s"];
const eksJob = "periodic-ci-redhat-developer-rhdh-main-e2e-eks-helm-nightly";
let root: string;
let env: NodeJS.ProcessEnv;

function mock(name: string, script: string) {
  writeFileSync(join(root, "bin", name), `#!/bin/bash\n${script}\n`, { mode: 0o700 });
}

function events() {
  return readFileSync(join(root, "events"), "utf8");
}

async function stream(entries: Array<{ name: string; value: string }>) {
  const chunks: Buffer[] = [];
  await writeSecretStream(
    new Writable({
      write(chunk: Uint8Array, _encoding, callback) {
        chunks.push(Buffer.from(chunk));
        callback();
      },
    }),
    entries,
  );
  writeFileSync(join(root, "stream"), Buffer.concat(chunks));
}

function run(path: string, args: string[] = [], overrides: NodeJS.ProcessEnv = {}, input?: string) {
  return spawnSync("/bin/bash", [join(root, path), ...args], {
    env: { ...env, ...overrides },
    encoding: "utf8",
    input,
    timeout: 10_000,
  });
}

const lastRunFile = () => join(root, "e2e-tests/.local-test/last-run.env");
const configFile = () => join(root, "e2e-tests/.local-test/run-config.env");
const workCopyFile = (path: string) => join(root, "e2e-tests/.local-test/rhdh/.local-test", path);

function writeLastRun(url: string, job = "previous-job") {
  mkdirSync(dirname(lastRunFile()), { recursive: true });
  writeFileSync(lastRunFile(), `JOB_NAME=${job}\nK8S_CLUSTER_URL=${url}\n`);
}

function writeSavedConfig(url: string, job = "previous-job") {
  mkdirSync(dirname(workCopyFile("config.env")), { recursive: true });
  writeFileSync(workCopyFile("config.env"), `JOB_NAME="${job}"\nK8S_CLUSTER_URL="${url}"\n`);
}

function writeSavedNamespaces(showcase: string, rbac: string) {
  mkdirSync(dirname(workCopyFile("artifact_dir/namespaces.env")), {
    recursive: true,
  });
  writeFileSync(
    workCopyFile("artifact_dir/namespaces.env"),
    `NAME_SPACE=${showcase}\nNAME_SPACE_RBAC=${rbac}\n`,
  );
}

// Builds a PATH with only the named tools, so a tool installed on the host
// cannot satisfy a prerequisite check that the test expects to fail.
function shimPath(tools: string[]) {
  const shim = join(root, "bin-shim");
  mkdirSync(shim, { recursive: true });
  for (const tool of tools) {
    const local = join(root, "bin", tool);
    const resolved = existsSync(local)
      ? local
      : spawnSync("/bin/sh", ["-c", `command -v '${tool}'`], {
          encoding: "utf8",
        }).stdout.trim();
    if (resolved) symlinkSync(resolved, join(shim, tool));
  }
  return shim;
}

function mockEksKubectl(server: string) {
  mock(
    "kubectl",
    `
printf 'kubectl %s\\n' "$*" >> "$EVENTS"
case "$*" in
  'cluster-info') exit 0 ;;
  'config view'*) printf '${server}\\n' ;;
  'create token '*) printf 'synthetic-token\\n' ;;
esac`,
  );
}

async function stopFixture(
  child: ReturnType<typeof spawn>,
  completed: Promise<unknown>,
  timeoutMs = 5_000,
) {
  writeFileSync(join(root, "release"), "");
  await Promise.race([
    completed,
    new Promise((resolve) => {
      setTimeout(resolve, timeoutMs).unref();
    }),
  ]);
  if (child.exitCode === null && child.pid !== undefined) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // The fixture may have exited between the check and the kill.
    }
    await completed;
  }
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "rhdh-local-runners-"));
  mkdirSync(join(root, "bin"));
  for (const path of [
    "e2e-tests/local-run.sh",
    "e2e-tests/local-run-container.sh",
    "e2e-tests/local-test.sh",
    "e2e-tests/local-test-secrets.ts",
    "e2e-tests/local-test-runtime.sh",
    "e2e-tests/local-secrets.sh",
    "e2e-tests/decode-secret-stream.ts",
    "e2e-tests/e2e-secrets.profile.json",
    "e2e-tests/ephemeral-cluster-secrets.profile.json",
    "e2e-tests/playwright/projects.json",
    ".ci/pipelines/lib/log.sh",
    ".ci/pipelines/lib/deployment-type.sh",
    ".ci/pipelines/lib/eks-domain.sh",
    ".ci/pipelines/ocp-cluster-claim-login.sh",
  ]) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(repository, path), target);
  }
  symlinkSync(join(repository, "e2e-tests/node_modules"), join(root, "e2e-tests/node_modules"));
  symlinkSync(process.execPath, join(root, "bin/node"));
  writeFileSync(join(root, "events"), "");
  await stream([
    { name: "EPHEMERAL_CLUSTER_ADMIN_USERNAME", value: "synthetic-user" },
    { name: "EPHEMERAL_CLUSTER_ADMIN_PASSWORD", value: "synthetic-password" },
    { name: "NAME_SPACE", value: "profile-namespace" },
    { name: "BASE_URL", value: "https://profile.test" },
    { name: "K8S_CLUSTER_TOKEN", value: "profile-token" },
    { name: "azure_db_certificates_pem", value: "azure-ca" },
  ]);
  env = {
    PATH: `${join(root, "bin")}:/usr/bin:/bin`,
    HOME: root,
    TMPDIR: `${root}/`,
    EVENTS: join(root, "events"),
    STATE: root,
    TEST_STREAM: join(root, "stream"),
    BW_SESSION: "synthetic-session",
    RHDH_E2E_SECRETS_BIN: join(root, "bin/secrets"),
    BASE_URL: "https://example.test",
    NAME_SPACE: "local-showcase",
    RELEASE: join(root, "release"),
  };
  mock(
    "secrets",
    `
if [[ "$1" == --help ]]; then printf '%s\\n' --stream-secrets; exit; fi
printf 'secrets\\n' >> "$EVENTS"
[[ "\${FAIL_SECRETS:-}" != 1 ]] || exit 7
while [[ "$1" != -- ]]; do shift; done
shift
export RHDH_E2E_SECRET_FD=3
# The real stream deletes every variable named after a profile secret, including
# the AWS credentials that the local EKS profile also carries.
unset BW_SESSION NAME_SPACE BASE_URL K8S_CLUSTER_TOKEN \\
  AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY
exec "$@" 3< "$TEST_STREAM"`,
  );
  mock("uname", "printf 'Linux\\n'");
  mock(
    "oc",
    `
printf 'oc %s\\n' "$*" >> "$EVENTS"
case "$*" in
  'whoami --show-server') printf 'https://cluster.test\\n' ;;
  'create token '*) printf 'synthetic-token\\n' ;;
esac`,
  );
  mock("kubectl", "exit 0");
  mock("jq", "printf '1\\n'");
  mock("rsync", "printf 'rsync\\n' >> \"$EVENTS\"");
  mock(
    "podman",
    `
printf 'podman %s\\n' "$1" >> "$EVENTS"
  if [[ "$1" == run ]]; then
  [[ "$*" == *type=tmpfs,destination=/tmp/secrets,tmpfs-mode=0700* ]] || exit 99
  cat >/dev/null
  exit "\${CONTAINER_STATUS:-0}"
fi`,
  );
  mock(
    "curl",
    `
printf 'curl\\n' >> "$EVENTS"
while [[ $# -gt 0 ]]; do
  if [[ "$1" == -o ]]; then printf 'current-aws-ca' > "$2"; exit 0; fi
  shift
done
printf 'The claimed cluster rhdh-4-20-us-east-2 is ready after 10 seconds\\n'`,
  );
  mock(
    "yarn",
    `
printf 'yarn namespace=%s\\n' "$NAME_SPACE" >> "$EVENTS"
[[ "$(< "$RDS_DB_CERTIFICATES_PATH")" == current-aws-ca ]]
[[ "$(< "$AZURE_DB_CERTIFICATES_PATH")" == azure-ca ]]`,
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("host runtime", () => {
  it("rejects a missing namespace before retrieving secrets", () => {
    const result = run("e2e-tests/local-test.sh", ["--", "--project=showcase"], {
      NAME_SPACE: "",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("NAME_SPACE is required");
    expect(events()).toBe("");
  });

  it.each(["showcase-rbac", "showcase-operator-rbac", "showcase-*"])(
    "validates RBAC namespaces for %s",
    (project) => {
      const result = run("e2e-tests/local-test.sh", ["--", "--project", project]);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("NAME_SPACE_RBAC is required");
      expect(events()).toBe("");
    },
  );

  it("validates every project in Playwright's multi-value option", () => {
    const result = run("e2e-tests/local-test.sh", ["--", "--project", "showcase", "showcase-rbac"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("NAME_SPACE_RBAC is required");
    expect(events()).toBe("");
  });

  it.each(["Invalid_Name", "-invalid", "a".repeat(64)])(
    "rejects an invalid namespace: %s",
    (namespace) => {
      const result = run("e2e-tests/local-test.sh", ["--", "--project=showcase"], {
        NAME_SPACE: namespace,
      });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("Invalid Kubernetes namespace");
      expect(events()).toBe("");
    },
  );

  it("preserves the caller namespace and downloads the current CA", () => {
    const result = run("e2e-tests/local-test.sh", ["--", "--project=showcase"]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(events()).toBe("secrets\ncurl\nyarn namespace=local-showcase\n");
    expect(readdirSync(join(root, "e2e-tests/.local-test"))).toEqual([]);
  });

  it("keeps multiline secrets as data and restores caller connection values", async () => {
    const password = `synthetic-"'\\\n$(touch "$HOME/executed")\n\n`;
    await stream([
      { name: "GITHUB_OAUTH_APP_SECRET", value: password },
      { name: "BASE_URL", value: "https://profile.test" },
      { name: "K8S_CLUSTER_TOKEN", value: "profile-token" },
      { name: "NAME_SPACE", value: "profile-namespace" },
      { name: "NODE_OPTIONS", value: "--require=untrusted.js" },
      { name: "EPHEMERAL_CLUSTER_ADMIN_PASSWORD", value: "synthetic-debug-password" },
    ]);
    writeFileSync(join(root, "expected-password"), password);
    mock(
      "yarn",
      `exec node -e '
      const assert = require("node:assert/strict");
      const fs = require("node:fs");
      assert.equal(process.env.GITHUB_OAUTH_APP_SECRET, fs.readFileSync(process.env.HOME + "/expected-password", "utf8"));
      assert.equal(process.env.BASE_URL, "https://example.test");
      assert.equal(process.env.K8S_CLUSTER_TOKEN, "caller-token");
      assert.equal(process.env.NAME_SPACE, "local-showcase");
      assert.equal(process.env.NODE_OPTIONS, undefined);
      assert.equal(process.env.EPHEMERAL_CLUSTER_ADMIN_PASSWORD, undefined);
      assert.equal(process.env.BW_SESSION, undefined);
      assert.equal(process.env.RHDH_E2E_SECRET_FD, undefined);
      assert.equal(process.env.REDIS_PASSWORD, "test123");
    '`,
    );
    const result = run("e2e-tests/local-test.sh", ["--", "--project=showcase"], {
      K8S_CLUSTER_TOKEN: "caller-token",
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(existsSync(join(root, "executed"))).toBe(false);
    expect(readdirSync(join(root, "e2e-tests/.local-test"))).toEqual([]);
  });

  it("keeps large certificates file-backed and propagates the test exit code", async () => {
    await stream([
      { name: "azure_db_certificates__dot__pem", value: "azure-ca".repeat(50_000) },
      { name: "rds_db_certificates_pem", value: "stale-rds-ca".repeat(50_000) },
    ]);
    mock(
      "yarn",
      `
[[ -z "\${azure_db_certificates__dot__pem+x}" && -z "\${rds_db_certificates_pem+x}" ]]
[[ $(wc -c < "$AZURE_DB_CERTIFICATES_PATH") -eq 400000 ]]
[[ "$(< "$RDS_DB_CERTIFICATES_PATH")" == current-aws-ca ]]
exit 23`,
    );
    const result = run("e2e-tests/local-test.sh", ["--", "--project=showcase"]);
    expect(result.status).toBe(23);
    expect(result.stderr).toBe("");
    expect(readdirSync(join(root, "e2e-tests/.local-test"))).toEqual([]);
  });

  it("rejects an invalid stream before downloading certificates or starting tests", () => {
    writeFileSync(join(root, "stream"), "invalid-stream");
    const result = run("e2e-tests/local-test.sh", ["--", "--project=showcase"]);
    expect(result.status).toBe(1);
    expect(events()).toBe("secrets\n");
    expect(result.stderr).toContain("Local test secret preparation");
  });

  it("rejects conflicting certificate names before starting tests", async () => {
    await stream([
      { name: "azure_db_certificates_pem", value: "one-ca" },
      { name: "azure_db_certificates__dot__pem", value: "other-ca" },
    ]);
    const result = run("e2e-tests/local-test.sh", ["--", "--project=showcase"]);
    expect(result.status).toBe(1);
    expect(events()).toBe("secrets\n");
    expect(result.stderr).not.toContain("other-ca");
  });

  it("cleans up certificates after cancellation", async () => {
    mock(
      "yarn",
      `
printf 'yarn started\\n' >> "$EVENTS"
trap 'exit 143' TERM
while true; do sleep 0.05; done`,
    );
    const child = spawn(
      "/bin/bash",
      [join(root, "e2e-tests/local-test.sh"), "--", "--project=showcase"],
      {
        env,
        stdio: "ignore",
      },
    );
    const completed = once(child, "exit");
    try {
      await expect.poll(events, { timeout: 10_000 }).toContain("yarn started");
      expect(readdirSync(join(root, "e2e-tests/.local-test"))).toHaveLength(1);
    } finally {
      child.kill("SIGTERM");
      await completed;
    }
    expect(child.exitCode).toBe(143);
    expect(readdirSync(join(root, "e2e-tests/.local-test"))).toEqual([]);
  }, 15_000);

  it("removes a failed CA download instead of falling back to stored certificates", () => {
    mock("curl", `while [[ "$1" != -o ]]; do shift; done; printf partial > "$2"; exit 22`);
    mock("yarn", `[[ ! -e "$RDS_DB_CERTIFICATES_PATH" && -z "\${rds_db_certificates_pem+x}" ]]`);
    const result = run("e2e-tests/local-test.sh", ["--", "--project=showcase"], {
      rds_db_certificates_pem: "stale-stored-ca",
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("RDS TLS tests will not run");
    expect(readdirSync(join(root, "e2e-tests/.local-test"))).toEqual([]);
  });
});

describe("container runner", () => {
  it.each(["helm-runtime", "operator-runtime", "helm-runtime-localization", "helm-localization"])(
    "rejects deploy-only %s CLI runs",
    (suite) => {
      const result = run("e2e-tests/local-run.sh", [
        ...runArgs,
        "-j",
        `periodic-ci-redhat-developer-rhdh-main-e2e-ocp-${suite}-nightly`,
      ]);
      expect(result.status).toBe(1);
      expect(result.stdout + result.stderr).toContain("Omit -s or select 'Deploy and run tests'");
      expect(events()).toBe("");
      expect(existsSync(configFile())).toBe(false);
      expect(existsSync(join(root, "e2e-tests/.local-test/run.lock"))).toBe(false);
    },
  );

  it.each([{ BW_SESSION: "" }, { FAIL_SECRETS: "1" }])(
    "does not mutate the cluster when secret loading fails: %j",
    (overrides) => {
      const result = run("e2e-tests/local-run.sh", runArgs, overrides);
      expect(result.status).not.toBe(0);
      expect(events()).not.toContain("oc ");
      expect(events()).not.toContain("rsync");
      expect(events()).not.toContain("podman run");
      expect(existsSync(join(root, "e2e-tests/.local-test/run.lock"))).toBe(false);
    },
  );

  it("retrieves secrets before provisioning and propagates container failure", () => {
    const result = run("e2e-tests/local-run.sh", runArgs, { CONTAINER_STATUS: "23" });
    expect(result.status).toBe(23);
    expect(events().indexOf("secrets\n")).toBeLessThan(events().indexOf("oc create"));
    expect(events()).toContain("podman run");
    expect(existsSync(join(root, "e2e-tests/.local-test/run.lock"))).toBe(false);
  });

  it("rejects a concurrent invocation without disturbing the active run", async () => {
    mock(
      "podman",
      `
printf 'podman %s\\n' "$1" >> "$EVENTS"
if [[ "$1" == run ]]; then
  while [[ ! -f "$RELEASE" ]]; do sleep 0.05; done
  cat >/dev/null
fi`,
    );
    const first = spawn("/bin/bash", [join(root, "e2e-tests/local-run.sh"), ...runArgs], {
      env,
      stdio: "ignore",
    });
    const completed = once(first, "exit");
    try {
      await expect.poll(events, { timeout: 10_000 }).toContain("podman run");
      const result = run("e2e-tests/local-run.sh", runArgs);
      expect(result.status).toBe(1);
      expect(result.stdout + result.stderr).toContain("Concurrent runs are not supported");
      expect(existsSync(join(root, "e2e-tests/.local-test/run.lock"))).toBe(true);
    } finally {
      writeFileSync(join(root, "release"), "");
      first.kill("SIGTERM");
      await completed;
    }
    expect(existsSync(join(root, "e2e-tests/.local-test/run.lock"))).toBe(false);
  }, 15_000);

  it.each([
    ["SIGTERM", 143],
    ["SIGINT", 130],
    ["SIGHUP", 129],
  ] as const)(
    "holds the lock until the runner stops after %s",
    async (signal, exitCode) => {
      mock(
        "podman",
        `
printf 'podman %s\\n' "$1" >> "$EVENTS"
if [[ "$1" == run ]]; then
  trap 'printf "stopping\\n" >> "$EVENTS"; while [[ ! -f "$RELEASE" ]]; do sleep 0.05; done; exit 143' TERM
  while true; do sleep 0.05; done
fi`,
      );
      const first = spawn("/bin/bash", [join(root, "e2e-tests/local-run.sh"), ...runArgs], {
        env,
        stdio: "ignore",
      });
      const completed = once(first, "exit");
      try {
        await expect.poll(events, { timeout: 10_000 }).toContain("podman run");
        first.kill(signal);
        await expect.poll(events).toContain("stopping");
        const result = run("e2e-tests/local-run.sh", runArgs);
        expect(result.status).toBe(1);
        expect(result.stdout + result.stderr).toContain("Concurrent runs are not supported");
      } finally {
        writeFileSync(join(root, "release"), "");
        first.kill("SIGTERM");
        await completed;
      }
      expect(first.exitCode).toBe(exitCode);
      expect(existsSync(join(root, "e2e-tests/.local-test/run.lock"))).toBe(false);
    },
    15_000,
  );

  it.each([
    ["SIGTERM", 143],
    ["SIGINT", 130],
    ["SIGHUP", 129],
  ] as const)("holds the lock when secrets are loading after %s", async (signal, exitCode) => {
    mock(
      "secrets",
      `
if [[ "$1" == --help ]]; then printf '%s\\n' --stream-secrets; exit; fi
printf 'secrets loading\\n' >> "$EVENTS"
trap 'printf "secrets stopping\\n" >> "$EVENTS"; while [[ ! -f "$RELEASE" ]]; do sleep 0.05; done; exit 143' TERM
while true; do sleep 0.05; done`,
    );
    const first = spawn("/bin/bash", [join(root, "e2e-tests/local-run.sh"), ...runArgs], {
      env,
      stdio: "ignore",
    });
    const completed = once(first, "exit");
    try {
      await expect.poll(events, { timeout: 10_000 }).toContain("secrets loading");
      first.kill(signal);
      await expect.poll(events).toContain("secrets stopping");
      expect(existsSync(join(root, "e2e-tests/.local-test/run.lock"))).toBe(true);
    } finally {
      writeFileSync(join(root, "release"), "");
      first.kill("SIGTERM");
      await completed;
    }
    expect(first.exitCode).toBe(exitCode);
    expect(events()).not.toContain("podman run");
    expect(existsSync(join(root, "e2e-tests/.local-test/run.lock"))).toBe(false);
  });

  it("keeps the caller's AWS credentials for host-side cluster setup", () => {
    mock(
      "kubectl",
      `
printf 'kubectl %s\\n' "$*" >> "$EVENTS"
case "$*" in
  'cluster-info')
    [[ "\${AWS_ACCESS_KEY_ID:-}" == "caller-aws-key" ]] || exit 1
    printf 'aws-secret=%s\\n' "\${AWS_SECRET_ACCESS_KEY-unset}" >> "$EVENTS"
    ;;
  'config view'*) printf 'https://eks.test\\n' ;;
  'create token '*) printf 'eks-token\\n' ;;
esac`,
    );
    const result = run(
      "e2e-tests/local-run.sh",
      [...runArgs, "-j", "periodic-ci-redhat-developer-rhdh-main-e2e-eks-helm-nightly"],
      { AWS_ACCESS_KEY_ID: "caller-aws-key" },
    );
    expect(result.status).toBe(0);
    expect(events()).toContain("aws-secret=unset");
    expect(events().indexOf("secrets\n")).toBeLessThan(events().indexOf("kubectl cluster-info"));
  });

  it("passes the cluster token on stdin ahead of the secret stream", () => {
    mock(
      "podman",
      `
printf 'podman %s\\n' "$1" >> "$EVENTS"
if [[ "$1" == run ]]; then
  printf '%s\\n' "$*" > "$EVENTS.args"
  env > "$EVENTS.env"
  IFS= read -r token
  printf '%s' "$token" > "$EVENTS.token"
  head -c 8 > "$EVENTS.header"
  cat > /dev/null
fi`,
    );
    const result = run("e2e-tests/local-run.sh", runArgs);
    expect(result.status).toBe(0);
    expect(readFileSync(join(root, "events.token"), "utf8")).toBe("synthetic-token");
    expect(readFileSync(join(root, "events.header"), "utf8")).toBe("RHDHSEC1");
    expect(readFileSync(join(root, "events.args"), "utf8")).not.toContain("TOKEN");
    expect(readFileSync(join(root, "events.env"), "utf8")).not.toContain("synthetic-token");
  });

  it("saves the configuration only after the run is valid", () => {
    const result = run("e2e-tests/local-run.sh", ["-d", "showcase"], {}, "1\n1\n1\n1\n");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("-d/--deployment is only supported for K8s jobs");
    expect(existsSync(configFile())).toBe(false);
  });

  it("saves the configuration of a valid interactive run", () => {
    const result = run("e2e-tests/local-run.sh", [], {}, "1\n1\n1\n1\n\n");
    expect(result.status).toBe(0);
    const config = readFileSync(configFile(), "utf8");
    expect(config).toContain('JOB_NAME="pull-ci-redhat-developer-rhdh-main-e2e-ocp-helm"');
    expect(config).toContain('DEPLOYMENT_TYPE="all"');
  });
});

describe("host test guidance", () => {
  it.each([
    ["periodic-ci-redhat-developer-rhdh-main-e2e-ocp-helm-nightly", "showcase", "showcase-rbac"],
    [
      "periodic-ci-redhat-developer-rhdh-main-e2e-ocp-operator-nightly",
      "showcase-operator",
      "showcase-operator-rbac",
    ],
    [
      "periodic-ci-redhat-developer-rhdh-main-e2e-ocp-helm-upgrade-nightly",
      "showcase-upgrade",
      "showcase-upgrade",
    ],
    [
      "periodic-ci-redhat-developer-rhdh-main-e2e-ocp-fips-helm-nightly",
      "showcase-fips",
      "showcase-fips",
    ],
    [
      "periodic-ci-redhat-developer-rhdh-main-e2e-ocp-disconnected-helm-nightly",
      "smoke-test",
      "smoke-test",
    ],
  ])("prints the projects of %s", (job, showcase, rbac) => {
    const result = run("e2e-tests/local-run.sh", [...runArgs, "-j", job]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`--project=${showcase} --headed`);
    expect(result.stdout).toContain(`--project=${rbac} --headed`);
  });

  it.each([
    ["showcase", ["showcase-k8s"]],
    ["showcase-rbac", ["showcase-rbac-k8s"]],
    ["all", ["showcase-k8s", "showcase-rbac-k8s"]],
  ])("reports the projects of deployment type %s", (type, projects) => {
    const result = run("e2e-tests/local-run.sh", [
      "-R",
      "example.com",
      "-r",
      "rhdh",
      "-t",
      "test",
      "-j",
      eksJob,
      "-d",
      type,
    ]);
    expect(result.status).toBe(0);
    for (const project of projects) {
      expect(result.stdout).toContain(`artifact_dir/${project}\n`);
      expect(result.stdout).toContain(`--project=${project} --headed`);
    }
    for (const project of ["showcase-k8s", "showcase-rbac-k8s"].filter(
      (candidate) => !projects.includes(candidate),
    )) {
      expect(result.stdout).not.toContain(`artifact_dir/${project}\n`);
      expect(result.stdout).not.toContain(`--project=${project} --headed`);
    }
  });
});

const recordsFile = () => join(root, "records.json");
const deletedFile = () => join(root, "deleted.json");
const domain = "eks-ci-1.eu-west-3.rhdh.click";
const realJq = spawnSync("/bin/sh", ["-c", "command -v jq"], { encoding: "utf8" }).stdout.trim();

function writeRecord(target: string) {
  writeFileSync(
    recordsFile(),
    JSON.stringify([
      { Name: `${domain}.`, Type: "CNAME", TTL: 60, ResourceRecords: [{ Value: `${target}.` }] },
    ]),
  );
}

// Route53 stand-in: one hosted zone, a mutable record set and a change call that
// only accepts the values the zone currently holds. The cleanup helpers parse the
// responses, so the mocked jq delegates to the real one.
function mockAws() {
  mock("jq", `exec '${realJq}' "$@"`);
  writeRecord("localhost");
  mock(
    "aws",
    `
printf 'aws %s\\n' "$*" >> "$EVENTS"
case "$1 $2" in
  "route53 list-hosted-zones")
    [[ ! -f "$STATE/fail-zones" ]] || exit 1
    printf '%s\\n' '{"HostedZones":[{"Name":"rhdh.click.","Id":"/hostedzone/Z1"}]}'
    ;;
  "route53 list-resource-record-sets")
    [[ ! -f "$STATE/fail-records" ]] || exit 1
    cat "$STATE/records.json"
    ;;
  "route53 change-resource-record-sets")
    batch=""
    while [[ $# -gt 0 ]]; do
      if [[ "$1" == --change-batch ]]; then batch="\${2#file://}"; fi
      shift
    done
    cp "$batch" "$STATE/deleted.json"
    printf '[]\\n' > "$STATE/records.json"
    ;;
esac`,
  );
}

function mockEksCleanup(options: { state?: string; error?: string } = {}) {
  const state =
    options.state ?? `${domain}\trhdh.click\thttps://cluster.test\ttarget-1.example.net`;
  const configmap =
    options.error === undefined
      ? `printf '%s\\n' '${state}'`
      : `printf '%s\\n' '${options.error}' >&2; exit 1`;
  mock(
    "kubectl",
    `
printf 'kubectl %s\\n' "$*" >> "$EVENTS"
case "$*" in
  'cluster-info') exit 0 ;;
  'config view'*) printf 'https://cluster.test\\n' ;;
  'auth whoami'*) printf 'arn:aws:iam::000000000000:user/local\\n' ;;
  'get configmap '*) ${configmap} ;;
  'get namespace '*) exit 0 ;;
  'get ingress '*) exit 0 ;;
esac`,
  );
}

// Sources the helpers instead of running a deployment: release_route53_record
// returns 0 deleted, 2 absent, 3 not ours, 1 on failure.
function releaseRoute53(allowed: string[] = []) {
  const args = [domain, "rhdh.click", ...allowed].map((arg) => `'${arg}'`).join(" ");
  return spawnSync(
    "/bin/bash",
    [
      "--noprofile",
      "--norc",
      "-ec",
      `source '${join(root, "e2e-tests/local-run.sh")}'
rc=0
local_run::release_route53_record ${args} || rc=$?
printf 'rc=%s\\n' "$rc"`,
    ],
    { env, encoding: "utf8", timeout: 10_000 },
  );
}

describe("Route53 release", () => {
  it.each([
    { label: "the reservation placeholder", target: "localhost", allowed: [] as string[] },
    {
      label: "an allowed load balancer",
      target: "target-1.example.net",
      allowed: ["target-1.example.net"],
    },
  ])("deletes a record that targets $label", ({ target, allowed }) => {
    mockAws();
    writeRecord(target);
    const result = releaseRoute53(allowed);
    expect(result.stderr).toBe("");
    expect(result.stdout.trim()).toBe("rc=0");
    expect(events()).toContain("route53 change-resource-record-sets");
    expect(JSON.parse(readFileSync(deletedFile(), "utf8"))).toEqual({
      Changes: [
        {
          Action: "DELETE",
          ResourceRecordSet: {
            Name: `${domain}.`,
            Type: "CNAME",
            TTL: 60,
            ResourceRecords: [{ Value: `${target}.` }],
          },
        },
      ],
    });
    expect(readFileSync(recordsFile(), "utf8").trim()).toBe("[]");
  });

  it("returns 3 for a record that targets a foreign load balancer", () => {
    mockAws();
    writeRecord("foreign-1.example.net");
    const result = releaseRoute53(["target-1.example.net"]);
    expect(result.stdout.trim()).toBe("rc=3");
    expect(events()).not.toContain("change-resource-record-sets");
    expect(readFileSync(recordsFile(), "utf8")).toContain("foreign-1.example.net.");
  });

  it("returns 2 when the record is already absent", () => {
    mockAws();
    writeFileSync(recordsFile(), "[]");
    const result = releaseRoute53();
    expect(result.stdout.trim()).toBe("rc=2");
    expect(events()).not.toContain("change-resource-record-sets");
  });

  it.each(["fail-zones", "fail-records"])("returns 1 when AWS fails on %s", (marker) => {
    mockAws();
    writeFileSync(join(root, marker), "");
    const result = releaseRoute53();
    expect(result.stdout.trim()).toBe("rc=1");
    expect(events()).not.toContain("change-resource-record-sets");
  });
});

describe("kept deployment cleanup", () => {
  it("refuses a kubeconfig that authenticates as the tester service account", () => {
    mock("aws", "exit 0");
    mock(
      "kubectl",
      `
printf 'kubectl %s\\n' "$*" >> "$EVENTS"
case "$*" in
  'cluster-info') exit 0 ;;
  'config view'*) printf 'https://cluster.test\\n' ;;
  'auth whoami'*) printf 'system:serviceaccount:rhdh-local-test:rhdh-local-tester\\n' ;;
esac`,
    );
    const result = run("e2e-tests/local-run.sh", ["--cleanup", "-j", eksJob]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("rhdh-local-tester service account");
    expect(events()).not.toContain("delete");
  });

  it("deletes the tester binding before the namespaces", () => {
    mock("aws", "exit 0");
    mock(
      "kubectl",
      `
printf 'kubectl %s\\n' "$*" >> "$EVENTS"
case "$*" in
  'cluster-info') exit 0 ;;
  'config view'*) printf 'https://cluster.test\\n' ;;
  'auth whoami'*) printf 'arn:aws:iam::000000000000:user/local\\n' ;;
  'get namespace '*) exit 0 ;;
  'get configmap '*) printf '%s\\n' 'Error from server (NotFound): configmaps "rhdh-eks-domain" not found' >&2; exit 1 ;;
esac`,
    );
    const result = run("e2e-tests/local-run.sh", ["--cleanup", "-j", eksJob]);
    expect(result.status).toBe(0);
    const log = events();
    expect(log).toContain("delete clusterrolebinding rhdh-local-tester-binding");
    expect(log.indexOf("delete clusterrolebinding")).toBeLessThan(log.indexOf("delete namespace"));
    expect(log).toContain("delete namespace rhdh-e2e-state");
  });

  it("warns when the current identity cannot be determined", () => {
    mock("aws", "exit 0");
    mock(
      "kubectl",
      `
printf 'kubectl %s\\n' "$*" >> "$EVENTS"
case "$*" in
  'cluster-info') exit 0 ;;
  'config view'*) printf 'https://cluster.test\\n' ;;
  'auth whoami'*) exit 1 ;;
  'get namespace '*) exit 0 ;;
  'get configmap '*) printf '%s\\n' 'Error from server (NotFound): configmaps "rhdh-eks-domain" not found' >&2; exit 1 ;;
  'get ingress '*) exit 0 ;;
esac`,
    );
    const result = run("e2e-tests/local-run.sh", ["--cleanup", "-j", eksJob]);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("Could not determine the current Kubernetes identity");
    expect(events()).toContain("delete clusterrolebinding rhdh-local-tester-binding");
  });

  it("ignores the saved run of a different job", () => {
    mockEksCleanup();
    mockAws();
    writeLastRun("https://stale.test");
    writeSavedConfig("https://stale.test");
    writeSavedNamespaces("saved-showcase", "saved-rbac");
    const result = run("e2e-tests/local-run.sh", ["--cleanup", "-j", eksJob]);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("The last recorded run was previous-job, not");
    expect(result.stderr).toContain("cannot verify the target cluster");
    expect(result.stderr).not.toContain("kubeconfig points to");
    expect(events()).toContain("delete namespace showcase --ignore-not-found");
    expect(events()).toContain("delete namespace showcase-rbac --ignore-not-found");
    expect(events()).not.toContain("saved-showcase");
  });

  it("verifies the cluster of the recorded job", () => {
    mock("aws", "exit 0");
    mockEksCleanup();
    writeLastRun("https://stale.test", eksJob);
    writeSavedConfig("https://stale.test", eksJob);
    const result = run("e2e-tests/local-run.sh", ["--cleanup", "-j", eksJob]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      `The current kubeconfig points to https://cluster.test, but the recorded run of ${eksJob} used https://stale.test.`,
    );
    expect(events()).not.toContain("delete");
  });

  it("uses the namespaces recorded by the same job", () => {
    mockEksCleanup();
    mockAws();
    writeLastRun("https://cluster.test", eksJob);
    writeSavedNamespaces("saved-showcase", "saved-rbac");
    const result = run("e2e-tests/local-run.sh", ["--cleanup", "-j", eksJob]);
    expect(result.status).toBe(0);
    expect(events()).toContain("delete namespace saved-showcase --ignore-not-found");
    expect(events()).toContain("delete namespace saved-rbac --ignore-not-found");
    expect(events()).not.toContain("delete namespace showcase --ignore-not-found");
  });

  it("cleans up the recorded job when -j is omitted", () => {
    mockEksCleanup();
    mockAws();
    writeLastRun("https://cluster.test", eksJob);
    const result = run("e2e-tests/local-run.sh", ["--cleanup"]);
    expect(result.status).toBe(0);
    expect(events()).toContain("delete namespace showcase --ignore-not-found");
  });

  it("reads the quoted job from the saved configuration", () => {
    mockEksCleanup();
    mockAws();
    mkdirSync(dirname(configFile()), { recursive: true });
    writeFileSync(configFile(), `JOB_NAME="${eksJob}"\nDEPLOYMENT_TYPE="showcase"\n`);
    const result = run("e2e-tests/local-run.sh", ["--cleanup"]);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain(`No run of ${eksJob} was recorded`);
    expect(result.stderr).not.toContain(`"${eksJob}"`);
  });

  it.each(["aws", "jq"])("names the missing %s for EKS cleanup", (missing) => {
    const present = missing === "aws" ? "jq" : "aws";
    if (present === "aws") mock("aws", "exit 0");
    const path = shimPath(["dirname", "mkdir", "rm", "rmdir", "date", "tr", present]);
    const result = run("e2e-tests/local-run.sh", ["--cleanup", "-j", eksJob], {
      PATH: path,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${missing} is required to release the Route53 record`);
    expect(events()).toBe("");
  });

  it("counts the released record and the state namespace as deletions", () => {
    mockAws();
    mock(
      "kubectl",
      `
printf 'kubectl %s\\n' "$*" >> "$EVENTS"
case "$*" in
  'cluster-info') exit 0 ;;
  'config view'*) printf 'https://cluster.test\\n' ;;
  'auth whoami'*) printf 'arn:aws:iam::000000000000:user/local\\n' ;;
  'get configmap '*) printf '${domain}\\trhdh.click\\thttps://cluster.test\\ttarget-1.example.net\\n' ;;
  'get namespace rhdh-e2e-state') exit 0 ;;
  'get namespace '*) printf 'Error from server (NotFound): namespaces "missing" not found\\n' >&2; exit 1 ;;
  'get ingress '*) exit 0 ;;
esac`,
    );
    const result = run("e2e-tests/local-run.sh", ["--cleanup", "-j", eksJob]);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("Deleted Route53 record");
    expect(result.stderr).not.toContain("Nothing to delete on this cluster.");
    expect(result.stderr).toContain("Kept K8s deployments removed");
  });

  it("reports a DNS cleanup failure in the exit status", () => {
    mock(
      "kubectl",
      `
printf 'kubectl %s\\n' "$*" >> "$EVENTS"
case "$*" in
  'cluster-info') exit 0 ;;
  'config view'*) printf 'https://cluster.test\\n' ;;
  'auth whoami'*) printf 'arn:aws:iam::000000000000:user/local\\n' ;;
  'get configmap '*) printf 'eks-ci-1.eu-west-3.rhdh.click\\trhdh.click\\thttps://cluster.test\\ttarget-1.example.net\\n' ;;
  'get namespace '*) exit 0 ;;
  'get ingress '*) exit 0 ;;
esac`,
    );
    mock("aws", "exit 1");
    const result = run("e2e-tests/local-run.sh", ["--cleanup", "-j", eksJob]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("could not be released");
    expect(events()).not.toContain("delete namespace rhdh-e2e-state");
  });

  it("keeps the state when the ConfigMap cannot be read", () => {
    mockEksCleanup({
      error: 'Error from server (Forbidden): configmaps "rhdh-eks-domain" is forbidden',
    });
    mockAws();
    const result = run("e2e-tests/local-run.sh", ["--cleanup", "-j", eksJob]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Cannot read the trusted EKS hostname state");
    expect(result.stderr).toContain("Keeping namespace rhdh-e2e-state");
    expect(events()).not.toContain("delete namespace rhdh-e2e-state");
    expect(events()).not.toContain("route53 ");
  });

  it.each([
    ["a different cluster", `${domain}\trhdh.click\thttps://other.test\ttarget-1.example.net`],
    [
      "a hostname that is not a slot",
      `rhdh.example.test\trhdh.click\thttps://cluster.test\ttarget-1.example.net`,
    ],
  ])("keeps the state when the recorded domain is not released: %s", (_label, state) => {
    mockEksCleanup({ state });
    mockAws();
    const result = run("e2e-tests/local-run.sh", ["--cleanup", "-j", eksJob]);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("was not released for this cluster");
    expect(result.stderr).toContain("Keeping namespace rhdh-e2e-state");
    expect(events()).not.toContain("delete namespace rhdh-e2e-state");
    expect(events()).not.toContain("route53 ");
  });

  it("keeps the state when the record points at a foreign load balancer", () => {
    mockEksCleanup();
    mockAws();
    writeRecord("foreign-1.example.net");
    const result = run("e2e-tests/local-run.sh", ["--cleanup", "-j", eksJob]);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("does not point at this deployment");
    expect(events()).toContain("route53 list-resource-record-sets");
    expect(events()).not.toContain("change-resource-record-sets");
    expect(events()).not.toContain("delete namespace rhdh-e2e-state");
  });

  it("deletes the released record and then the state namespace", () => {
    mockEksCleanup();
    mockAws();
    const result = run("e2e-tests/local-run.sh", ["--cleanup", "-j", eksJob]);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("Deleted Route53 record");
    expect(events()).toContain("delete namespace rhdh-e2e-state");
    expect(JSON.parse(readFileSync(deletedFile(), "utf8"))).toEqual({
      Changes: [
        {
          Action: "DELETE",
          ResourceRecordSet: {
            Name: `${domain}.`,
            Type: "CNAME",
            TTL: 60,
            ResourceRecords: [{ Value: "localhost." }],
          },
        },
      ],
    });
  });
});

describe("last run target", () => {
  it("keeps the previous target when the launch fails before the container", () => {
    mockEksKubectl("https://cluster-b.test");
    writeLastRun("https://cluster-a.test");
    mock(
      "podman",
      `
printf 'podman %s\\n' "$1" >> "$EVENTS"
[[ "$1" == pull ]] && exit 0
exit 9`,
    );
    const result = run("e2e-tests/local-run.sh", [...runArgs, "-j", eksJob]);
    expect(result.status).toBe(9);
    expect(readFileSync(lastRunFile(), "utf8")).toContain("https://cluster-a.test");
  });

  it("records the target after the container initialized", () => {
    mockEksKubectl("https://cluster-b.test");
    writeLastRun("https://cluster-a.test");
    mock(
      "podman",
      `
printf 'podman %s\\n' "$1" >> "$EVENTS"
if [[ "$1" == run ]]; then
  work=""
  for argument in "$@"; do
    case "$argument" in
      */rhdh:/tmp/rhdh) work="\${argument%%:*}" ;;
    esac
  done
  mkdir -p "$work/.local-test"
  printf 'K8S_CLUSTER_URL="https://cluster-b.test"\\n' > "$work/.local-test/config.env"
  cat > /dev/null
fi`,
    );
    const result = run("e2e-tests/local-run.sh", [...runArgs, "-j", eksJob]);
    expect(result.status).toBe(0);
    expect(readFileSync(lastRunFile(), "utf8")).toContain("https://cluster-b.test");
  });

  it("records the new target when the runner is interrupted after initialization", async () => {
    mockEksKubectl("https://cluster-b.test");
    writeLastRun("https://cluster-a.test");
    mock(
      "podman",
      `
printf 'podman %s\\n' "$1" >> "$EVENTS"
if [[ "$1" == run ]]; then
  work=""
  for argument in "$@"; do
    case "$argument" in
      */rhdh:/tmp/rhdh) work="\${argument%%:*}" ;;
    esac
  done
  mkdir -p "$work/.local-test"
  printf 'K8S_CLUSTER_URL="https://cluster-b.test"\\n' > "$work/.local-test/config.env"
  trap 'printf "stopping\\n" >> "$EVENTS"; while [[ ! -f "$RELEASE" ]]; do sleep 0.05; done; exit 143' TERM
  printf 'ready\\n' >> "$EVENTS"
  while true; do sleep 0.05; done
fi`,
    );
    const first = spawn(
      "/bin/bash",
      [join(root, "e2e-tests/local-run.sh"), ...runArgs, "-j", eksJob],
      { env, stdio: "ignore", detached: true },
    );
    const completed = once(first, "exit");
    try {
      await expect.poll(events, { timeout: 10_000 }).toContain("ready");
      first.kill("SIGTERM");
      await expect.poll(events).toContain("stopping");
      expect(readFileSync(lastRunFile(), "utf8")).toContain("https://cluster-a.test");
    } finally {
      await stopFixture(first, completed);
    }
    expect(first.exitCode).toBe(143);
    expect(readFileSync(lastRunFile(), "utf8")).toContain("https://cluster-b.test");
  }, 15_000);

  it("keeps the previous target when interrupted before initialization", async () => {
    mockEksKubectl("https://cluster-b.test");
    writeLastRun("https://cluster-a.test");
    mock(
      "podman",
      `
printf 'podman %s\\n' "$1" >> "$EVENTS"
if [[ "$1" == run ]]; then
  trap 'printf "stopping\\n" >> "$EVENTS"; while [[ ! -f "$RELEASE" ]]; do sleep 0.05; done; exit 143' TERM
  printf 'ready\\n' >> "$EVENTS"
  while true; do sleep 0.05; done
fi`,
    );
    const first = spawn(
      "/bin/bash",
      [join(root, "e2e-tests/local-run.sh"), ...runArgs, "-j", eksJob],
      { env, stdio: "ignore", detached: true },
    );
    const completed = once(first, "exit");
    try {
      await expect.poll(events, { timeout: 10_000 }).toContain("ready");
      first.kill("SIGTERM");
      await expect.poll(events).toContain("stopping");
    } finally {
      await stopFixture(first, completed);
    }
    expect(first.exitCode).toBe(143);
    expect(readFileSync(lastRunFile(), "utf8")).toContain("https://cluster-a.test");
  }, 15_000);
});

describe("cluster claim login", () => {
  it("rejects an invalid URL before fetching logs or secrets", () => {
    const result = run(".ci/pipelines/ocp-cluster-claim-login.sh", ["https://example.test"]);
    expect(result.status).toBe(2);
    expect(events()).toBe("");
  });

  it.each([
    ["exit 22", "HTTP or network failure"],
    ["printf 'no claim\\n'", "Cluster claim not found"],
    [
      "printf 'The claimed cluster rhdh-4-20-us-east-2-extra is ready after 1s\\n'",
      "Namespace must match",
    ],
  ])("fails before secret loading on invalid lookup: %s", (script, message) => {
    mock("curl", script);
    const result = run(".ci/pipelines/ocp-cluster-claim-login.sh", [prow]);
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain(message);
    expect(events()).toBe("");
  });

  it("rejects ambiguous cluster claims before loading credentials", () => {
    mock(
      "curl",
      `printf '%s\\n' \
      'The claimed cluster rhdh-4-20-us-east-2 is ready after 1s' \
      'The claimed cluster rhdh-4-21-us-east-2 is ready after 1s'`,
    );
    const result = run(".ci/pipelines/ocp-cluster-claim-login.sh", [prow]);
    expect(result.status).toBe(1);
    expect(result.stdout + result.stderr).toContain("Multiple cluster claims");
    expect(events()).toBe("");
  });

  it("treats clipboard and browser failures as warnings after successful login", () => {
    mock("pbcopy", "cat >/dev/null; exit 1");
    mock("xdg-open", "exit 1");
    mock("sleep", "exit 0");
    const result = run(".ci/pipelines/ocp-cluster-claim-login.sh", [prow, "--open-console"]);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("Unable to copy password");
    expect(result.stderr).toContain("Unable to open browser");
    expect(result.stderr).not.toContain("synthetic-password");
  });

  it("bounds the login request and keeps the password off the command line", () => {
    mock(
      "oc",
      `
printf 'oc %s\\n' "$*" >> "$EVENTS"
[[ "$1" != login ]] || cat > "$EVENTS.stdin"`,
    );
    const result = run(".ci/pipelines/ocp-cluster-claim-login.sh", [prow, "--no-console"]);
    expect(result.status).toBe(0);
    expect(events()).toContain("--request-timeout=30s");
    expect(events()).not.toContain("synthetic-password");
    expect(readFileSync(join(root, "events.stdin"), "utf8")).toBe("synthetic-password\n");
  });

  it.each([prow, `${prow}/`, `${prow}?focus=claim#logs`])(
    "fetches the claim once and succeeds non-interactively: %s",
    (url) => {
      const result = run(".ci/pipelines/ocp-cluster-claim-login.sh", [url]);
      expect(result.status).toBe(0);
      expect(events()).toMatch(/^curl\nsecrets\noc login /u);
      expect(result.stdout + result.stderr).toContain("Web console not opened");
    },
  );
});
