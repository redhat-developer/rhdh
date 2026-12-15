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
// Records of the same name and another slot: only the CNAME of the requested name
// may reach the snapshot.
const otherRecords = [
  { Name: `${target}.`, Type: "A", TTL: 60, ResourceRecords: [{ Value: "192.0.2.10" }] },
  { Name: `${target}.`, Type: "TXT", TTL: 60, ResourceRecords: [{ Value: '"v=spf1 -all"' }] },
  {
    Name: "eks-ci-2.example.com.",
    Type: "CNAME",
    TTL: 60,
    ResourceRecords: [{ Value: "target-9.example.net." }],
  },
];
let root: string;

const zoneFile = () => join(root, "zone.json");
const batchesFile = () => join(root, "batches");
const scratchDir = () => join(root, "tmp");

function writeZone(...records: object[]) {
  writeFileSync(zoneFile(), JSON.stringify(records));
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rhdh-eks-domain-"));
  mkdirSync(join(root, "bin"));
  mkdirSync(scratchDir());
  writeFileSync(batchesFile(), "");
  writeZone(...otherRecords, record);
  // BSD mktemp expands only a trailing run of Xs and otherwise creates the literal
  // template name, so the pipeline has to work with that. Emulate it instead of the
  // permissive GNU mktemp on the developer machine.
  writeFileSync(
    join(root, "bin/mktemp"),
    `#!/bin/bash
template=\${!#}
if [[ "$template" == *X* && "$template" != *X ]]; then
  if [[ -e "$template" ]]; then
    printf 'mktemp: mkstemp failed on %s: File exists\\n' "$template" >&2
    exit 1
  fi
  : > "$template"
  printf '%s\\n' "$template"
  exit 0
fi
exec /usr/bin/mktemp "$@"
`,
    { mode: 0o700 },
  );
  // Route53 stand-in: one hosted zone and a full record set. The list call applies
  // the same Name/Type filter as the real --query, and the change call only accepts
  // the values the zone currently holds.
  writeFileSync(
    join(root, "bin/aws"),
    `#!/bin/bash
case "$1 $2" in
  "route53 list-hosted-zones")
    [[ ! -f "$STATE/fail-zones" ]] || exit 1
    printf '%s\\n' '{"HostedZones":[{"Name":"example.com.","Id":"/hostedzone/Z1"}]}'
    ;;
  "route53 list-resource-record-sets")
    [[ ! -f "$STATE/fail-records" ]] || exit 1
    query=""
    while [[ $# -gt 0 ]]; do
      [[ "$1" != --query ]] || query="$2"
      shift
    done
    name=$(printf '%s' "$query" | sed -n "s/.*Name == '\\([^']*\\)'.*/\\1/p")
    type=$(printf '%s' "$query" | sed -n "s/.*Type == '\\([^']*\\)'.*/\\1/p")
    jq -c --arg name "$name" --arg type "$type" \\
      '[.[] | select(.Name == $name and ($type == "" or .Type == $type))]' "$STATE/zone.json"
    ;;
  "route53 change-resource-record-sets")
    batch=""
    while [[ $# -gt 0 ]]; do
      [[ "$1" != --change-batch ]] || batch="\${2#file://}"
      shift
    done
    printf '%s\\n' "\${batch##*/}" >> "$STATE/batches"
    name=$(jq -r '.Changes[0].ResourceRecordSet.Name' "$batch")
    current=$(jq -S --arg name "$name" '[.[] | select(.Name == $name and .Type == "CNAME")][0]' "$STATE/zone.json")
    if [[ "$current" == "$(jq -S '.Changes[0].ResourceRecordSet' "$batch")" ]]; then
      jq --arg name "$name" '[.[] | select(.Name != $name or .Type != "CNAME")]' "$STATE/zone.json" > "$STATE/zone.tmp"
      mv "$STATE/zone.tmp" "$STATE/zone.json"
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
        TMPDIR: scratchDir(),
      },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
}

// Delete the snapshot record through the same two-step flow the pipelines use.
function deleteRecord() {
  return bash(`
snapshot=$(eks_domain::record_snapshot example.com ${target})
zone=$(printf '%s' "$snapshot" | cut -f1)
record=$(printf '%s' "$snapshot" | cut -f2-)
eks_domain::delete_snapshot "$zone" "$record"
`);
}

describe("Route53 slots", () => {
  it("prints the targets of the matching CNAME", () => {
    const result = bash(`eks_domain::record_targets example.com ${target}`);
    expect(result.stderr).toBe("");
    expect(result.stdout.trim()).toBe("target-1.example.net");
  });

  it("reports an absent record instead of a read failure", () => {
    writeZone();
    const result = bash(
      `rc=0; eks_domain::record_targets example.com ${target} || rc=$?; printf '%s\\n' "$rc"`,
    );
    expect(result.stdout.trim()).toBe("2");
  });

  it("reports a slot without a CNAME as absent", () => {
    writeZone(otherRecords[0]);
    const result = bash(
      `rc=0; eks_domain::record_targets example.com ${target} || rc=$?; printf '%s\\n' "$rc"`,
    );
    expect(result.stdout.trim()).toBe("2");
  });

  it.each(["fail-zones", "fail-records"])("reports a read failure on %s", (marker) => {
    writeFileSync(join(root, marker), "");
    const result = bash(
      `rc=0; eks_domain::record_targets example.com ${target} || rc=$?; printf '%s\\n' "$rc"`,
    );
    expect(result.stdout.trim()).toBe("1");
  });

  it("deletes the verified record set from the snapshot", () => {
    const result = deleteRecord();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const zone: unknown = JSON.parse(readFileSync(zoneFile(), "utf8"));
    expect(zone).toEqual(otherRecords);
  });

  it("refuses to delete a slot that changed hands after the snapshot", () => {
    writeZone(...otherRecords, {
      ...record,
      ResourceRecords: [{ Value: "target-2.example.net." }],
    });
    writeFileSync(
      join(root, "changed.json"),
      JSON.stringify([
        ...otherRecords,
        { ...record, ResourceRecords: [{ Value: "target-3.example.net." }] },
      ]),
    );
    const result = bash(`
snapshot=$(eks_domain::record_snapshot example.com ${target})
zone=$(printf '%s' "$snapshot" | cut -f1)
record=$(printf '%s' "$snapshot" | cut -f2-)
cp "$STATE/changed.json" "$STATE/zone.json"
rc=0
eks_domain::delete_snapshot "$zone" "$record" || rc=$?
printf 'rc=%s\\n' "$rc"
`);
    expect(result.stdout.trim()).toBe("rc=1");
    expect(readFileSync(zoneFile(), "utf8")).toContain("target-3.example.net.");
  });
});

describe("Route53 change batch file", () => {
  it("writes the batch to a unique file instead of the literal template name", () => {
    const result = deleteRecord();
    expect(result.status).toBe(0);
    expect(readFileSync(batchesFile(), "utf8").trim()).toMatch(/^route53-[A-Za-z0-9]{6}$/u);
  });

  it("is not blocked by a file left under the literal template name", () => {
    writeFileSync(join(scratchDir(), "route53-XXXXXX.json"), "");
    const result = deleteRecord();
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    const zone: unknown = JSON.parse(readFileSync(zoneFile(), "utf8"));
    expect(zone).toEqual(otherRecords);
  });
});
