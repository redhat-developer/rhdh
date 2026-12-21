import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const pipelines = fileURLToPath(new URL("../../.ci/pipelines", import.meta.url));
const cluster = "https://ABC.gr7.eu-west-3.eks.amazonaws.com";
const zone = "rhdh.click";
const domain = "eks-ci-1.eu-west-3.rhdh.click";
let root: string;

const recordsFile = () => join(root, "records.json");
const eventsFile = () => join(root, "events");

function events() {
  return readFileSync(eventsFile(), "utf8");
}

function records(...targets: string[]) {
  return JSON.stringify([
    {
      Name: `${domain}.`,
      Type: "CNAME",
      TTL: 60,
      ResourceRecords: targets.map((value) => ({ Value: value })),
    },
  ]);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rhdh-eks-slot-state-"));
  mkdirSync(join(root, "bin"));
  writeFileSync(recordsFile(), records("old.example.net."));
  writeFileSync(eventsFile(), "");
  writeFileSync(
    join(root, "bin/aws"),
    `#!/bin/bash
case "$1 $2" in
  "route53 list-hosted-zones")
    printf '%s\\n' '{"HostedZones":[{"Name":"${zone}.","Id":"/hostedzone/Z1"}]}'
    ;;
  "route53 list-resource-record-sets")
    [[ ! -f "$STATE/fail-list" ]] || exit 1
    cat "$STATE/records.json" || exit 1
    ;;
  "route53 change-resource-record-sets")
    printf 'change\\n' >> "$EVENTS"
    batch=""
    while [[ $# -gt 0 ]]; do
      if [[ "$1" == --change-batch ]]; then batch="\${2#file://}"; fi
      shift
    done
    if diff <(jq -S '.[0]' "$STATE/records.json") <(jq -S '.Changes[0].ResourceRecordSet' "$batch") > /dev/null; then
      printf '[]\\n' > "$STATE/records.json"
      exit 0
    fi
    exit 1
    ;;
esac
exit 0
`,
    { mode: 0o700 },
  );
  writeFileSync(
    join(root, "bin/kubectl"),
    `#!/bin/bash
if [[ "$1 $2" == "get configmap" ]]; then
  printf 'configmap\\n' >> "$STATE/kubectl-calls"
  if [[ -f "$STATE/state-not-found" ]]; then
    printf 'Error from server (NotFound): configmaps "rhdh-eks-domain" not found\\n' >&2
    exit 1
  fi
  if [[ -f "$STATE/state-unreadable" ]]; then
    printf 'Unable to connect to the server: dial tcp 10.0.0.1:443: i/o timeout\\n' >&2
    exit 1
  fi
  printf '{"data":{"domain":"%s","namespace":"%s","zone":"%s","cluster":"%s","lb":"%s"}}\\n' \\
    "$REMEMBERED_DOMAIN" "$REMEMBERED_NAMESPACE" "$REMEMBERED_ZONE" "$REMEMBERED_CLUSTER" "$REMEMBERED_LB"
  exit 0
fi
if [[ "$1 $2" == "get ingress" ]]; then
  case "$*" in
    *'--namespace=showcase-rbac -o'*) printf '%s\\n' "$INGRESS_RBAC" ;;
    *'--namespace=showcase -o'*) printf '%s\\n' "$INGRESS_SHOWCASE" ;;
  esac
  exit 0
fi
exit 0
`,
    { mode: 0o700 },
  );
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function bash(script: string, overrides: Record<string, string> = {}) {
  return spawnSync(
    "/bin/bash",
    [
      "--noprofile",
      "--norc",
      "-ec",
      `source "$PIPELINES/lib/log.sh"
source "$PIPELINES/lib/eks-domain.sh"
source "$PIPELINES/cluster/eks/aws.sh"
source "$PIPELINES/lib/deployment-type.sh"
${script}`,
    ],
    {
      env: {
        PATH: `${join(root, "bin")}:${process.env.PATH}`,
        HOME: root,
        PIPELINES: pipelines,
        DIR: pipelines,
        STATE: root,
        EVENTS: eventsFile(),
        AWS_EKS_PARENT_DOMAIN: zone,
        K8S_CLUSTER_URL: cluster,
        REMEMBERED_DOMAIN: domain,
        REMEMBERED_NAMESPACE: "showcase",
        REMEMBERED_ZONE: zone,
        REMEMBERED_CLUSTER: cluster,
        REMEMBERED_LB: "old.example.net",
        INGRESS_SHOWCASE: "",
        INGRESS_RBAC: "",
        ...overrides,
      },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
}

describe("reusable EKS slot", () => {
  it("prints the remembered domain and the target that proved it", () => {
    const result = bash(`
rc=0
resolved=$(aws::find_existing_domain showcase showcase-rbac) || rc=$?
printf 'rc=%s\\n%s\\n' "$rc" "$resolved"
`);
    expect(result.stderr).not.toContain("error");
    expect(result.stdout).toBe(`rc=0\n${domain}\told.example.net\n`);
  });

  it("rejects the remembered load balancer outside the requested namespaces", () => {
    const result = bash(
      `
rc=0
aws::find_existing_domain showcase showcase-rbac > /dev/null || rc=$?
printf '%s' "$rc"
`,
      { REMEMBERED_NAMESPACE: "other" },
    );
    expect(result.stdout).toBe("1");
  });

  it("still accepts the reservation placeholder from another namespace pair", () => {
    writeFileSync(recordsFile(), records("localhost."));
    const result = bash(
      `
rc=0
resolved=$(aws::find_existing_domain showcase showcase-rbac) || rc=$?
printf 'rc=%s %s\\n' "$rc" "$resolved"
`,
      { REMEMBERED_NAMESPACE: "other" },
    );
    expect(result.stdout).toBe(`rc=0 ${domain}\tlocalhost\n`);
  });

  it("falls back to a live ingress when the remembered namespace matches", () => {
    writeFileSync(recordsFile(), records("new.example.net."));
    const result = bash(
      `
resolved=$(aws::find_existing_domain showcase showcase-rbac)
printf '%s\\n' "$resolved"
`,
      { REMEMBERED_LB: "old.example.net", INGRESS_SHOWCASE: "new.example.net" },
    );
    expect(result.stdout).toBe(`${domain}\tnew.example.net\n`);
  });

  it("treats a missing remembered state as nothing to reuse", () => {
    writeFileSync(join(root, "state-not-found"), "");
    const result = bash(`
rc=0
aws::find_existing_domain showcase showcase-rbac || rc=$?
printf 'rc=%s\\n' "$rc"
`);
    expect(result.stdout).toBe("rc=1\n");
  });

  it("refuses to replace the state when it cannot be read", () => {
    writeFileSync(join(root, "state-unreadable"), "");
    const result = bash(`
rc=0
aws::find_existing_domain showcase showcase-rbac || rc=$?
printf 'rc=%s\\n' "$rc"
`);
    expect(result.stdout).toBe("rc=2\n");
    expect(result.stderr).toContain("Cannot read the remembered EKS hostname state");
  });

  it("reserves no fresh slot when the remembered state cannot be read", () => {
    writeFileSync(join(root, "state-unreadable"), "");
    const result = bash(`
rc=0
DEPLOYMENT_TYPE=showcase deployment::resolve_eks_domain showcase showcase-rbac || rc=$?
printf 'rc=%s\\n' "$rc"
`);
    expect(result.stdout).toBe("rc=2\n");
    expect(result.stderr).toContain("Cannot read the remembered EKS hostname state");
    expect(events()).not.toContain("change");
  });

  it("never reads the remembered state in all mode", () => {
    const result = bash(`
aws::generate_domain_name() { printf 'eks-ci-9.eu-west-3.rhdh.click\\n'; }
DEPLOYMENT_TYPE=all deployment::resolve_eks_domain showcase showcase-rbac
`);
    expect(result.status).toBe(0);
    expect(existsSync(join(root, "kubectl-calls"))).toBe(false);
  });
});

describe("reserved EKS placeholder", () => {
  it("deletes a placeholder reserved by this run", () => {
    writeFileSync(recordsFile(), records("localhost."));
    const result = bash(`deployment::release_reserved_domain "${domain}"`);
    expect(result.status).toBe(0);
    expect(readFileSync(recordsFile(), "utf8").trim()).toBe("[]");
  });

  it("never deletes a record that points at a load balancer", () => {
    writeFileSync(recordsFile(), records("live.example.net."));
    const result = bash(`deployment::release_reserved_domain "${domain}"`);
    expect(result.status).toBe(0);
    expect(readFileSync(recordsFile(), "utf8")).toContain("live.example.net.");
  });
});

describe("CI DNS cleanup", () => {
  it("treats an absent record as already cleaned", () => {
    writeFileSync(recordsFile(), "[]");
    const result = bash(`
aws::cleanup_dns_record "${domain}"
printf 'cleaned\\n'
`);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("cleaned");
    expect(events()).not.toContain("change");
  });

  it("fails closed when the record cannot be read", () => {
    writeFileSync(join(root, "fail-list"), "");
    const result = bash(`
rc=0
aws::cleanup_dns_record "${domain}" || rc=$?
printf 'rc=%s\\n' "$rc"
`);
    expect(result.stdout.trim()).toBe("rc=1");
    expect(events()).not.toContain("change");
    expect(readFileSync(recordsFile(), "utf8")).toContain("old.example.net.");
  });
});
