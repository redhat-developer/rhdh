import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const pipelines = fileURLToPath(new URL("../../.ci/pipelines", import.meta.url));

interface Node {
  name: string;
  arch?: string;
  taints?: string[];
  unschedulable?: boolean;
}

function nodesJson(...entries: Node[]) {
  return JSON.stringify({
    items: entries.map(({ name, arch, taints = [], unschedulable }) => ({
      metadata: {
        name,
        labels: arch === undefined ? {} : { "kubernetes.io/arch": arch },
      },
      spec: {
        ...(unschedulable === undefined ? {} : { unschedulable }),
        taints: taints.map((effect) => ({ key: "node-role.kubernetes.io/control-plane", effect })),
      },
    })),
  });
}

// Runs the guard against a stubbed kubectl, so no cluster is needed.
function run(nodes: string, env: Record<string, string> = {}) {
  return spawnSync(
    "bash",
    [
      "--noprofile",
      "--norc",
      "-euc",
      `
source "$DIR/lib/common.sh"
kubectl() { printf '%s\\n' "$NODES_JSON"; }
arch::assert_cluster
`,
      "run",
    ],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        DIR: pipelines,
        NODES_JSON: nodes,
        ...env,
      },
    },
  );
}

const arm64Job = "periodic-ci-redhat-developer-rhdh-main-e2e-ocp-arm64-helm-nightly";
const amd64Job = "periodic-ci-redhat-developer-rhdh-main-e2e-ocp-helm-nightly";

interface Pod {
  name: string;
  image: string;
  node?: string;
  ready?: boolean;
}

function podsJson(...entries: Pod[]) {
  return JSON.stringify({
    items: entries.map(({ name, image, node, ready = true }) => ({
      metadata: { name },
      spec: {
        nodeName: node ?? "",
        containers: [{ image }],
      },
      status: { conditions: [{ type: "Ready", status: ready ? "True" : "False" }] },
    })),
  });
}

// Runs the node logger against stubbed pods/nodes, so no cluster is needed.
function runPodLog(pods: string, env: Record<string, string> = {}) {
  return spawnSync(
    "bash",
    [
      "--noprofile",
      "--norc",
      "-euc",
      `
source "$DIR/lib/common.sh"
kubectl() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --request-timeout=*) shift ;;
      get) shift; break ;;
      *) shift ;;
    esac
  done
  case "$1" in
    pods) printf '%s\\n' "$PODS_JSON" ;;
    node) printf '%s\\n' "$NODE_JSON" ;;
    *) return 1 ;;
  esac
}
arch::log_pod_node_arch showcase
`,
      "run",
    ],
    {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        DIR: pipelines,
        PODS_JSON: pods,
        NODE_JSON: JSON.stringify({
          metadata: { labels: { "kubernetes.io/arch": "arm64" } },
        }),
        JOB_NAME: arm64Job,
        IMAGE_REGISTRY: "quay.io",
        IMAGE_REPO: "rhdh-community/rhdh",
        ...env,
      },
    },
  );
}

describe("arch::assert_cluster", () => {
  it("does nothing for a job without an architecture cluster variant", () => {
    const result = run(nodesJson({ name: "worker-0", arch: "amd64" }), { JOB_NAME: amd64Job });

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
  });

  it("passes when every workload node matches the requested architecture", () => {
    const result = run(
      nodesJson(
        { name: "master-0", arch: "arm64", taints: ["NoSchedule"] },
        { name: "worker-0", arch: "arm64" },
      ),
      { JOB_NAME: arm64Job },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("Node architectures: worker-0=arm64");
    expect(result.stderr).toContain("All workload nodes run arm64");
  });

  it("ignores control-plane nodes of another architecture", () => {
    const result = run(
      nodesJson(
        { name: "master-0", arch: "amd64", taints: ["NoSchedule"] },
        { name: "master-1", arch: "amd64", taints: ["NoExecute"] },
        { name: "worker-0", arch: "arm64" },
      ),
      { JOB_NAME: arm64Job },
    );

    expect(result.status, result.stderr).toBe(0);
  });

  it("fails when a workload node has another architecture", () => {
    const result = run(
      nodesJson({ name: "worker-0", arch: "arm64" }, { name: "worker-1", arch: "amd64" }),
      { JOB_NAME: arm64Job },
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("worker-1=amd64");
  });

  it("fails when no node can run workloads", () => {
    const result = run(nodesJson({ name: "master-0", arch: "arm64", taints: ["NoSchedule"] }), {
      JOB_NAME: arm64Job,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("no node can run workloads");
  });

  it("honours EXPECTED_ARCH over JOB_NAME", () => {
    const result = run(nodesJson({ name: "worker-0", arch: "amd64" }), {
      JOB_NAME: amd64Job,
      EXPECTED_ARCH: "arm64",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("worker-0=amd64");
  });
});

describe("arch::log_pod_node_arch", () => {
  it("logs the ready pod's node, not a pending replacement", () => {
    const result = runPodLog(
      podsJson(
        {
          name: "rhdh-pending",
          image: "quay.io/rhdh-community/rhdh:next",
          node: "worker-1",
          ready: false,
        },
        { name: "rhdh-ready", image: "quay.io/rhdh-community/rhdh:next", node: "worker-0" },
      ),
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("RHDH pod rhdh-ready runs on node worker-0");
    expect(result.stderr).not.toContain("rhdh-pending");
  });

  it("matches the baseline repository during an upgrade", () => {
    const result = runPodLog(
      podsJson({
        name: "rhdh-baseline",
        image: "quay.io/rhdh-community/rhdh-baseline:1.9.0",
        node: "worker-0",
      }),
      { IMAGE_REPO_BASE: "rhdh-community/rhdh-baseline" },
    );

    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("RHDH pod rhdh-baseline runs on node worker-0");
  });
});
