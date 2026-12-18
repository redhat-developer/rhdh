import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const pipelines = fileURLToPath(new URL("../../.ci/pipelines", import.meta.url));
const bundleDigest = "a".repeat(64);
const bundleRef = (digest: string) =>
  `image-registry.openshift-image-registry.svc:5000/rhdh/rhdh-operator-bundle:${digest}`;
const bundlePath = bundleRef(bundleDigest);
let root: string;

function writeExecutable(name: string, body: string) {
  writeFileSync(join(root, "bin", name), `#!/bin/bash\n${body}`, {
    mode: 0o700,
  });
}

const installedCsv = "rhdh-operator.v2.1.1";

type InstallPlan = {
  name: string;
  phase: string;
  created: string;
  bundle: string;
  csvs?: string[];
  lookups?: { identifier: string; path: string }[];
};

function writeInstallPlans(plans: InstallPlan[]) {
  writeFileSync(
    join(root, "installplan.json"),
    JSON.stringify({
      items: plans.map((plan) => {
        const csvs = plan.csvs ?? [installedCsv];
        return {
          metadata: { name: plan.name, creationTimestamp: plan.created },
          spec: { clusterServiceVersionNames: csvs },
          status: {
            phase: plan.phase,
            bundleLookups: plan.lookups ?? [{ identifier: csvs[0], path: plan.bundle }],
          },
        };
      }),
    }),
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rhdh-operator-install-images-"));
  mkdirSync(join(root, "bin"));
  writeFileSync(
    join(root, "installer.log"),
    [
      "[INFO] Probing",
      "[INFO] Using IIB from image quay.io/rhdh/iib:2.1-v4.18",
      "Resolved IIB image quay.io/rhdh/iib:2.1-v4.18@sha256:iib",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(root, "csv.json"),
    JSON.stringify({
      spec: {
        install: {
          spec: {
            deployments: [
              {
                spec: {
                  template: {
                    spec: {
                      containers: [
                        {
                          name: "kube-rbac-proxy",
                          image: "registry.redhat.io/openshift4/ose-kube-rbac-proxy@sha256:proxy",
                        },
                        {
                          name: "manager",
                          image: "registry.redhat.io/rhdh/rhdh-rhel10-operator@sha256:operator",
                        },
                      ],
                    },
                  },
                },
              },
            ],
          },
        },
      },
    }),
  );
  writeInstallPlans([
    {
      name: "install-other",
      phase: "Complete",
      created: "2026-12-01T10:00:00Z",
      bundle: "quay.io/rhdh/other-bundle@sha256:other",
      csvs: ["other-operator.v1.0.0"],
    },
    {
      name: "install-rhdh",
      phase: "Complete",
      created: "2026-12-01T10:05:00Z",
      bundle: bundlePath,
    },
  ]);
  writeExecutable(
    "oc",
    `case "$*" in
  "get clusterextension rhdh") [[ -f "$STATE/olm-v1" ]] && exit 0 || exit 1 ;;
  "get subscriptions.operators.coreos.com rhdh -n showcase -o jsonpath={.status.installedCSV}")
    [[ -f "$STATE/no-csv" ]] && exit 0
    # csv-delay holds how many more lookups report no installed CSV yet.
    if [[ -f "$STATE/csv-delay" ]]; then
      delay=$(< "$STATE/csv-delay")
      if ((delay > 0)); then
        echo $((delay - 1)) > "$STATE/csv-delay"
        exit 0
      fi
    fi
    printf 'rhdh-operator.v2.1.1'
    ;;
  "get clusterserviceversion.operators.coreos.com/rhdh-operator.v2.1.1 -n showcase -o json")
    cat "$STATE/csv.json"
    ;;
  "get installplans.operators.coreos.com -n showcase -o json")
    cat "$STATE/installplan.json"
    ;;
  *)
    echo "unexpected oc call: $*" >&2
    exit 1
    ;;
esac
`,
  );
  writeExecutable(
    "skopeo",
    `echo "$*" >> "$STATE/skopeo-calls"
if [[ " $* " == *" inspect "* ]]; then
  echo "sha256:iib"
  exit 0
fi
exit 1
`,
  );
  writeExecutable("sleep", "exit 0\n");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function bash(script: string, env: Record<string, string> = {}) {
  return spawnSync(
    "/bin/bash",
    [
      "--noprofile",
      "--norc",
      "-euc",
      `source "$PIPELINES/install-methods/operator.sh"
${script}`,
    ],
    {
      env: {
        PATH: `${join(root, "bin")}:${process.env.PATH}`,
        HOME: root,
        PIPELINES: pipelines,
        DIR: pipelines,
        STATE: root,
        ARTIFACT_DIR: join(root, "artifacts"),
        LOG_NO_COLOR: "true",
        OPENSHIFT_CI: "false",
        JOB_NAME: "unit",
        RELEASE_BRANCH_NAME: "main",
        ...env,
      },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
}

const expectedLines = [
  "RHDH operator install: csv=rhdh-operator.v2.1.1",
  "RHDH operator install: operator=registry.redhat.io/rhdh/rhdh-rhel10-operator@sha256:operator",
  `RHDH operator install: bundle=quay.io/rhdh/rhdh-operator-bundle@sha256:${bundleDigest}`,
  "RHDH operator install: iib=quay.io/rhdh/iib:2.1-v4.18@sha256:iib",
];

// The release tooling parses these lines with
// `RHDH operator install: (csv|operator|bundle|iib)=(\S+)`.
function reportedImages(stderr: string) {
  return stderr
    .split("\n")
    .filter((line) => line.includes("RHDH operator install: "))
    .map((line) => line.slice(line.indexOf("RHDH operator install: ")));
}

describe("operator install image log", () => {
  it("reports the CSV, operator, bundle and IIB images of an OLM v0 install", () => {
    const result = bash(`log_operator_install_images showcase "$STATE/installer.log"`);

    expect(result.status).toBe(0);
    expect(reportedImages(result.stderr)).toEqual(expectedLines);
  });

  it("reports the same lines when LOG_LEVEL filters INFO out", () => {
    const result = bash(`log_operator_install_images showcase "$STATE/installer.log"`, {
      LOG_LEVEL: "ERROR",
    });

    expect(result.status).toBe(0);
    expect(reportedImages(result.stderr)).toEqual(expectedLines);
    // Still shaped like a log::info line: [timestamp] icon message.
    expect(result.stderr).toMatch(/^\[\d{4}-\d{2}-\d{2}T[\d:]+Z\] ℹ RHDH operator install: csv=/mu);
  });

  it("reports the bare IIB tag when its digest was not resolved during the install", () => {
    writeFileSync(
      join(root, "installer.log"),
      "[INFO] Using IIB from image quay.io/rhdh/iib:2.1-v4.18\n",
    );

    const result = bash(`log_operator_install_images showcase "$STATE/installer.log"`);

    expect(result.status).toBe(0);
    expect(reportedImages(result.stderr)).toContain(
      "RHDH operator install: iib=quay.io/rhdh/iib:2.1-v4.18",
    );
    expect(result.stderr).toContain("was not resolved during the install");
  });

  it("never resolves the IIB digest after the install", () => {
    writeFileSync(
      join(root, "installer.log"),
      "[INFO] Using IIB from image quay.io/rhdh/iib:2.1-v4.18\n",
    );

    bash(`log_operator_install_images showcase "$STATE/installer.log"`);

    expect(existsSync(join(root, "skopeo-calls"))).toBe(false);
  });

  it("ignores a resolved digest that belongs to another IIB reference", () => {
    writeFileSync(
      join(root, "installer.log"),
      [
        "[INFO] Using IIB from image quay.io/rhdh/iib:2.1-v4.18",
        "Resolved IIB image quay.io/rhdh/iib:2.1-v4.180@sha256:other",
        "",
      ].join("\n"),
    );

    const result = bash(`log_operator_install_images showcase "$STATE/installer.log"`);

    expect(reportedImages(result.stderr)).toContain(
      "RHDH operator install: iib=quay.io/rhdh/iib:2.1-v4.18",
    );
  });

  it("reports an IIB reference that already has a digest as is", () => {
    writeFileSync(
      join(root, "installer.log"),
      "[INFO] Using IIB from image quay.io/rhdh/iib@sha256:already\n",
    );

    const result = bash(`log_operator_install_images showcase "$STATE/installer.log"`);

    expect(reportedImages(result.stderr)).toContain(
      "RHDH operator install: iib=quay.io/rhdh/iib@sha256:already",
    );
    expect(result.stderr).not.toContain("was not resolved");
  });

  it("reports unknown instead of failing when nothing can be determined", () => {
    writeFileSync(join(root, "no-csv"), "");
    rmSync(join(root, "installer.log"));

    const result = bash(`log_operator_install_images showcase "$STATE/installer.log"`);

    expect(result.status).toBe(0);
    expect(reportedImages(result.stderr)).toEqual([
      "RHDH operator install: csv=unknown",
      "RHDH operator install: operator=unknown",
      "RHDH operator install: bundle=unknown",
      "RHDH operator install: iib=unknown",
    ]);
    expect(result.stderr).toContain("reports no installed CSV");
  });

  it("waits for the Subscription to report its installed CSV", () => {
    writeFileSync(join(root, "csv-delay"), "3");

    const result = bash(`log_operator_install_images showcase "$STATE/installer.log"`);

    expect(result.status).toBe(0);
    expect(reportedImages(result.stderr)).toEqual(expectedLines);
    expect(result.stderr).toContain("Waiting up to 150s for Subscription 'rhdh'");
  });

  it("reports nothing for an OLM v1 install", () => {
    writeFileSync(join(root, "olm-v1"), "");

    const result = bash(`log_operator_install_images showcase "$STATE/installer.log"`);

    expect(result.status).toBe(0);
    expect(reportedImages(result.stderr)).toEqual([]);
    expect(result.stderr).toContain("images are not reported");
  });

  it("reports a bundle path that carries no digest tag verbatim", () => {
    writeInstallPlans([
      {
        name: "install-rhdh",
        phase: "Complete",
        created: "2026-12-01T10:00:00Z",
        bundle: "quay.io/rhdh/rhdh-operator-bundle:v2.1.1",
      },
    ]);

    const result = bash(`log_operator_install_images showcase "$STATE/installer.log"`);

    expect(reportedImages(result.stderr)).toContain(
      "RHDH operator install: bundle=quay.io/rhdh/rhdh-operator-bundle:v2.1.1",
    );
  });

  it("prefers the completed install plan over a newer failed one", () => {
    const completeDigest = "b".repeat(64);
    writeInstallPlans([
      {
        name: "install-complete",
        phase: "Complete",
        created: "2026-12-01T10:00:00Z",
        bundle: bundleRef(completeDigest),
      },
      {
        name: "install-failed",
        phase: "Failed",
        created: "2026-12-01T11:00:00Z",
        bundle: bundleRef("c".repeat(64)),
      },
    ]);

    const result = bash(`log_operator_install_images showcase "$STATE/installer.log"`);

    expect(reportedImages(result.stderr)).toContain(
      `RHDH operator install: bundle=quay.io/rhdh/rhdh-operator-bundle@sha256:${completeDigest}`,
    );
  });

  it("reports bundle=unknown when no completed install plan lists the installed CSV", () => {
    writeInstallPlans([
      {
        name: "install-pending",
        phase: "Installing",
        created: "2026-12-01T10:00:00Z",
        bundle: bundleRef("b".repeat(64)),
      },
    ]);

    const result = bash(`log_operator_install_images showcase "$STATE/installer.log"`);

    expect(reportedImages(result.stderr)).toContain("RHDH operator install: bundle=unknown");
  });

  it("ignores a newer completed install plan for another CSV", () => {
    writeInstallPlans([
      {
        name: "install-rhdh",
        phase: "Complete",
        created: "2026-12-01T10:00:00Z",
        bundle: bundlePath,
      },
      {
        name: "install-older-build",
        phase: "Complete",
        created: "2026-12-01T11:00:00Z",
        bundle: bundleRef("f".repeat(64)),
        csvs: ["rhdh-operator.v2.1.0"],
      },
    ]);

    const result = bash(`log_operator_install_images showcase "$STATE/installer.log"`);

    expect(reportedImages(result.stderr)).toContain(
      `RHDH operator install: bundle=quay.io/rhdh/rhdh-operator-bundle@sha256:${bundleDigest}`,
    );
  });

  it("reports bundle=unknown when the only completed install plan is for another CSV", () => {
    writeInstallPlans([
      {
        name: "install-older-build",
        phase: "Complete",
        created: "2026-12-01T10:00:00Z",
        bundle: bundleRef("f".repeat(64)),
        csvs: ["rhdh-operator.v2.1.0"],
      },
    ]);

    const result = bash(`log_operator_install_images showcase "$STATE/installer.log"`);

    expect(reportedImages(result.stderr)).toContain("RHDH operator install: bundle=unknown");
  });

  it("reports the installed CSV's bundle from a plan that resolves several CSVs", () => {
    writeInstallPlans([
      {
        name: "install-upgrade",
        phase: "Complete",
        created: "2026-12-01T10:00:00Z",
        bundle: "",
        csvs: ["rhdh-operator.v2.1.0", installedCsv],
        lookups: [
          { identifier: installedCsv, path: bundlePath },
          { identifier: "rhdh-operator.v2.1.0", path: bundleRef("f".repeat(64)) },
        ],
      },
    ]);

    const result = bash(`log_operator_install_images showcase "$STATE/installer.log"`);

    expect(reportedImages(result.stderr)).toContain(
      `RHDH operator install: bundle=quay.io/rhdh/rhdh-operator-bundle@sha256:${bundleDigest}`,
    );
  });

  it("reports the newest completed install plan", () => {
    const newestDigest = "d".repeat(64);
    writeInstallPlans([
      {
        name: "install-old",
        phase: "Complete",
        created: "2026-12-01T10:00:00Z",
        bundle: bundleRef("e".repeat(64)),
      },
      {
        name: "install-new",
        phase: "Complete",
        created: "2026-12-01T10:00:30Z",
        bundle: bundleRef(newestDigest),
      },
    ]);

    const result = bash(`log_operator_install_images showcase "$STATE/installer.log"`);

    expect(reportedImages(result.stderr)).toContain(
      `RHDH operator install: bundle=quay.io/rhdh/rhdh-operator-bundle@sha256:${newestDigest}`,
    );
  });

  it("squeezes control characters out of a value", () => {
    const result = bash(`_log_operator_install_image bundle "$(printf 'a\\tb c\\n')"`);

    expect(reportedImages(result.stderr)).toEqual(["RHDH operator install: bundle=abc"]);
  });
});

describe("catalog source installer wrapper", () => {
  it("keeps the installer output in the log file", () => {
    const installer = join(root, "installer.sh");
    writeFileSync(
      installer,
      '#!/bin/bash\necho "[INFO] Using IIB from image quay.io/rhdh/iib:next-v4.21"\n',
      { mode: 0o700 },
    );

    const result = bash(`
log_file="$STATE/wrapper.log"
_run_catalog_source_installer "$log_file" "$STATE/installer.sh"
cat "$log_file"
`);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Using IIB from image quay.io/rhdh/iib:next-v4.21");
  });

  it("records the IIB digest right after the installer names the IIB", () => {
    const installer = join(root, "installer.sh");
    writeFileSync(
      installer,
      [
        "#!/bin/bash",
        'echo "[INFO] Using IIB from image quay.io/rhdh/iib:next-v4.21"',
        'echo "[INFO] Installing"',
        "printf 'no trailing newline'",
        "",
      ].join("\n"),
      { mode: 0o700 },
    );
    // A lookup that reads stdin must not swallow the rest of the installer output.
    writeExecutable("skopeo", 'cat > /dev/null\necho "sha256:iib"\n');

    const result = bash(`
_run_catalog_source_installer "$STATE/wrapper.log" "$STATE/installer.sh" > /dev/null
cat "$STATE/wrapper.log"
`);

    expect(result.status).toBe(0);
    expect(result.stdout.split("\n")).toEqual([
      "[INFO] Using IIB from image quay.io/rhdh/iib:next-v4.21",
      "Resolved IIB image quay.io/rhdh/iib:next-v4.21@sha256:iib",
      "[INFO] Installing",
      "no trailing newline",
      "",
    ]);
  });

  it.each([
    ["fails", "exit 1\n"],
    ["prints no digest", 'echo "time=error msg=unauthorized"\n'],
  ])("adds no digest line when the IIB lookup %s", (_case, skopeo) => {
    const installer = join(root, "installer.sh");
    writeFileSync(
      installer,
      '#!/bin/bash\necho "[INFO] Using IIB from image quay.io/rhdh/iib:next-v4.21"\n',
      { mode: 0o700 },
    );
    writeExecutable("skopeo", skopeo);

    const result = bash(`
_run_catalog_source_installer "$STATE/wrapper.log" "$STATE/installer.sh" > /dev/null
cat "$STATE/wrapper.log"
`);

    expect(result.status).toBe(0);
    expect(result.stdout).not.toContain("Resolved IIB image");
  });

  it("does not look up an IIB reference that already has a digest", () => {
    const installer = join(root, "installer.sh");
    writeFileSync(
      installer,
      '#!/bin/bash\necho "[INFO] Using IIB from image quay.io/rhdh/iib@sha256:already"\n',
      { mode: 0o700 },
    );

    const result = bash(`_run_catalog_source_installer "$STATE/wrapper.log" "$STATE/installer.sh"`);

    expect(result.status).toBe(0);
    expect(existsSync(join(root, "skopeo-calls"))).toBe(false);
  });

  it("propagates a failing installer so the retry can act on it", () => {
    const installer = join(root, "failing.sh");
    writeFileSync(installer, '#!/bin/bash\necho "[ERROR] boom"\nexit 7\n', {
      mode: 0o700,
    });

    const result = bash(`
rc=0
_run_catalog_source_installer "$STATE/wrapper.log" "$STATE/failing.sh" || rc=$?
printf 'rc=%s\\n' "$rc"
`);

    expect(result.status).toBe(0);
    // tee keeps the installer output visible while the wrapper reports its code.
    expect(result.stdout).toContain("[ERROR] boom");
    expect(result.stdout.trim().endsWith("rc=7")).toBe(true);
  });

  it("does not fail the install when only tee fails", () => {
    const installer = join(root, "ok.sh");
    writeFileSync(installer, '#!/bin/bash\necho "[INFO] installed"\n', {
      mode: 0o700,
    });
    writeExecutable("tee", "cat\nexit 1\n");

    const result = bash(`
rc=0
_run_catalog_source_installer "$STATE/wrapper.log" "$STATE/ok.sh" || rc=$?
printf 'rc=%s\\n' "$rc"
`);

    expect(result.stdout).toContain("[INFO] installed");
    expect(result.stdout.trim().endsWith("rc=0")).toBe(true);
  });
});
