import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const pipelines = fileURLToPath(new URL("../../.ci/pipelines", import.meta.url));
const target = "eks-ci-1.example.com";
const record = {
  Name: `${target}.`,
  Type: "CNAME",
  TTL: 60,
  ResourceRecords: [{ Value: "target-1.example.net." }],
};
let root: string;

const recordsFile = () => join(root, "records.json");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rhdh-eks-domain-"));
  mkdirSync(join(root, "bin"));
  writeFileSync(recordsFile(), JSON.stringify([record]));
  // Minimal Route53 stand-in: one hosted zone, a mutable record set, and a
  // change call that only accepts the values it currently holds.
  writeFileSync(
    join(root, "bin/aws"),
    `#!/bin/bash
case "$1 $2" in
  "route53 list-hosted-zones")
    printf '%s\\n' '{"HostedZones":[{"Name":"example.com.","Id":"/hostedzone/Z1"}]}'
    ;;
  "route53 list-resource-record-sets")
    cat "$STATE/records.json"
    ;;
  "route53 change-resource-record-sets")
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
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function bash(script: string) {
  return spawnSync(
    "/bin/bash",
    ["--noprofile", "--norc", "-ec", `source "$PIPELINES/lib/eks-domain.sh"\n${script}`],
    {
      env: {
        PATH: `${join(root, "bin")}:${process.env.PATH}`,
        HOME: root,
        PIPELINES: pipelines,
        STATE: root,
      },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
}

describe("Route53 slots", () => {
  it("prints the targets of an existing CNAME", () => {
    const result = bash(`eks_domain::record_targets example.com ${target}`);
    expect(result.stderr).toBe("");
    expect(result.stdout.trim()).toBe("target-1.example.net");
  });

  it("distinguishes an absent record from a read failure", () => {
    writeFileSync(recordsFile(), "[]");
    const result = bash(
      `rc=0; eks_domain::record_targets example.com ${target} || rc=$?; printf '%s\\n' "$rc"`,
    );
    expect(result.stdout.trim()).toBe("2");
  });

  it("deletes the verified record set from the snapshot", () => {
    const result = bash(`
snapshot=$(eks_domain::record_snapshot example.com ${target})
zone=$(printf '%s' "$snapshot" | cut -f1)
record=$(printf '%s' "$snapshot" | cut -f2-)
eks_domain::delete_snapshot "$zone" "$record"
`);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(readFileSync(recordsFile(), "utf8").trim()).toBe("[]");
  });

  it("refuses to delete a slot that changed hands after the snapshot", () => {
    writeFileSync(
      recordsFile(),
      JSON.stringify([{ ...record, ResourceRecords: [{ Value: "target-2.example.net." }] }]),
    );
    const result = bash(`
snapshot=$(eks_domain::record_snapshot example.com ${target})
zone=$(printf '%s' "$snapshot" | cut -f1)
record=$(printf '%s' "$snapshot" | cut -f2-)
printf '%s' "${JSON.stringify([{ ...record, ResourceRecords: [{ Value: "target-3.example.net." }] }])}" > "$STATE/records.json"
rc=0
eks_domain::delete_snapshot "$zone" "$record" || rc=$?
printf 'rc=%s\\n' "$rc"
`);
    expect(result.stdout.trim()).toBe("rc=1");
    expect(readFileSync(recordsFile(), "utf8")).toContain("target-3.example.net.");
  });
});
