import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const pipelines = fileURLToPath(new URL("../../.ci/pipelines", import.meta.url));
let root: string;

const eventsFile = () => join(root, "events");
const sequenceFile = () => join(root, "gets");

function events() {
  return readFileSync(eventsFile(), "utf8");
}

// The fake oc answers every namespace read from this sequence and repeats the
// last entry afterwards, so a test states only the transitions it cares about.
function sequence(...steps: string[]) {
  writeFileSync(sequenceFile(), `${steps.join("\n")}\n`);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rhdh-deployment-type-"));
  mkdirSync(join(root, "bin"));
  writeFileSync(eventsFile(), "");
  sequence("present");
  writeFileSync(
    join(root, "bin/oc"),
    `#!/bin/bash
if [[ "$1 $2" == "delete namespace" ]]; then
  printf 'delete\\n' >> "$EVENTS"
  exit 0
fi
reads=$(($(cat "$STATE/reads" 2> /dev/null || echo 0) + 1))
printf '%s\\n' "$reads" > "$STATE/reads"
step=$(sed -n "\${reads}p" "$STATE/gets")
[[ -n "$step" ]] || step=$(tail -n 1 "$STATE/gets")
printf 'read %s\\n' "$step" >> "$EVENTS"
case "$step" in
  notfound)
    printf 'Error from server (NotFound): namespaces "%s" not found\\n' "$3" >&2
    exit 1
    ;;
  present) printf 'Active\\n' ;;
  *)
    printf 'Unable to connect to the server: dial tcp 10.0.0.1:443: i/o timeout\\n' >&2
    exit 1
    ;;
esac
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
    [
      "--noprofile",
      "--norc",
      "-euc",
      `source "$PIPELINES/lib/log.sh"
source "$PIPELINES/lib/namespace.sh"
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
      },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
}

describe("namespace pre-delete guard", () => {
  it("returns 0 once the deleted namespace is gone", () => {
    sequence("present", "present", "notfound");
    const result = bash(`deployment::ensure_namespace_absent showcase-rbac`);
    expect(result.stderr).toContain("Attempting to delete");
    expect(result.status).toBe(0);
    expect(events()).toContain("delete");
  });

  it("returns 0 when the namespace does not exist", () => {
    sequence("notfound");
    const result = bash(`deployment::ensure_namespace_absent showcase-rbac`);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(events()).not.toContain("delete");
  });

  it("fails when the namespace stays", () => {
    const result = bash(`
rc=0
deployment::ensure_namespace_absent showcase-rbac 0 || rc=$?
printf 'rc=%s\\n' "$rc"
`);
    expect(result.stdout.trim()).toBe("rc=1");
    expect(result.stderr).toContain("is not gone after 0s");
  });

  it("retries a transient read error", () => {
    sequence("present", "present", "error", "notfound");
    const result = bash(`deployment::ensure_namespace_absent showcase-rbac 10`);
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("Cannot verify the deletion of namespace 'showcase-rbac'");
  });

  it("fails when the namespace cannot be read until the timeout", () => {
    sequence("error");
    const result = bash(`
rc=0
deployment::ensure_namespace_absent showcase-rbac 0 || rc=$?
printf 'rc=%s\\n' "$rc"
`);
    expect(result.stdout.trim()).toBe("rc=1");
    expect(result.stderr).toContain("Cannot verify the deletion of namespace 'showcase-rbac'");
  });
});
