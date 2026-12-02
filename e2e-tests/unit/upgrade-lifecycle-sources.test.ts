import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ci = fileURLToPath(new URL("../../.ci/pipelines", import.meta.url));
const fixtures = fileURLToPath(new URL("./fixtures/lifecycle", import.meta.url));
// Recorded from the Product Life Cycles API on 2026-12-02.
const recorded = `file://${join(fixtures, "rhdh.json")}`;
// Same data plus an unreleased 2.2 and an extended update support phase on 1.10.
const withEus = `file://${join(fixtures, "rhdh-eus.json")}`;
// "N/A" end dates, as OpenShift publishes for EUS phases a version does not get.
const undated = `file://${join(fixtures, "rhdh-undated.json")}`;

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rhdh-lifecycle-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

// Source the real library under openshift-ci-tests.sh's errexit and nounset;
// only the release-branch fallback is stubbed.
function run(script: string, env: Record<string, string> = {}) {
  const result = spawnSync(
    "/bin/bash",
    [
      "--noprofile",
      "--norc",
      "-euc",
      `
source "$DIR/lib/lifecycle.sh"
common::get_previous_release_version() { echo "branch-fallback-for-$1"; }
${script}
`,
    ],
    {
      env: { PATH: process.env.PATH, HOME: root, DIR: ci, ...env },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  return { ...result, lines: result.stdout.split("\n").filter(Boolean) };
}

const json = (url: string) => `json=$(LIFECYCLE_API_URL='${url}' lifecycle::fetch)`;

describe("lifecycle::supported_versions", () => {
  it("lists versions whose last phase still runs, oldest first", () => {
    const result = run(`${json(recorded)}; lifecycle::supported_versions "$json" 2026-12-02`);
    expect(result.status).toBe(0);
    expect(result.lines).toEqual(["1.10", "2.1"]);
  });

  it("drops a version on the day after its maintenance ends, whatever its type says", () => {
    // The fixture still labels 1.10 "Maintenance Support"; its window ends on 2027-03-09.
    const lastDay = run(`${json(recorded)}; lifecycle::supported_versions "$json" 2027-03-09`);
    const dayAfter = run(`${json(recorded)}; lifecycle::supported_versions "$json" 2027-03-10`);
    expect(lastDay.lines).toEqual(["1.10", "2.1"]);
    expect(dayAfter.lines).toEqual(["2.1"]);
  });

  it("excludes end-of-life versions", () => {
    const result = run(`${json(recorded)}; lifecycle::supported_versions "$json" 2026-12-02`);
    expect(result.lines).not.toContain("1.9");
    expect(result.lines).not.toContain("1.8");
  });

  it("excludes a listed version that has not reached GA yet", () => {
    const before = run(`${json(withEus)}; lifecycle::supported_versions "$json" 2026-12-02`);
    const after = run(`${json(withEus)}; lifecycle::supported_versions "$json" 2027-03-09`);
    expect(before.lines).not.toContain("2.2");
    expect(after.lines).toContain("2.2");
  });

  it("keeps a version supported while an extended phase runs", () => {
    const result = run(`${json(withEus)}; lifecycle::supported_versions "$json" 2027-06-01`);
    expect(result.lines).toEqual(["1.10", "2.1", "2.2"]);
  });
});

describe("undated phases", () => {
  it("does not treat an N/A extended phase as active", () => {
    const result = run(`${json(undated)}; lifecycle::extended_support_versions "$json" 2026-12-02`);
    expect(result.status).toBe(0);
    expect(result.lines).toEqual([]);
  });

  it("treats a version with an N/A GA date as not released", () => {
    const result = run(`${json(undated)}; lifecycle::supported_versions "$json" 2026-12-02`);
    expect(result.lines).toEqual(["1.10", "2.1"]);
  });
});

describe("lifecycle::extended_support_versions", () => {
  it("is empty while no RHDH version has an extended phase", () => {
    const result = run(
      `${json(recorded)}; lifecycle::extended_support_versions "$json" 2026-12-02`,
    );
    expect(result.status).toBe(0);
    expect(result.lines).toEqual([]);
  });

  it("reports a version with an active extended update support phase", () => {
    const result = run(`${json(withEus)}; lifecycle::extended_support_versions "$json" 2027-06-01`);
    expect(result.lines).toEqual(["1.10"]);
  });
});

function recordedVersions(): unknown[] {
  const document: unknown = JSON.parse(readFileSync(join(fixtures, "rhdh.json"), "utf8"));
  if (
    typeof document === "object" &&
    document !== null &&
    "data" in document &&
    Array.isArray(document.data)
  ) {
    const product: unknown = document.data.at(0);
    if (
      typeof product === "object" &&
      product !== null &&
      "versions" in product &&
      Array.isArray(product.versions)
    ) {
      return product.versions;
    }
  }
  throw new Error("rhdh.json no longer has data[0].versions");
}

// Writes the recorded response with `edit` applied to its version list.
function variant(edit: (versions: unknown[]) => unknown[]): string {
  const path = join(root, "variant.json");
  writeFileSync(path, JSON.stringify({ data: [{ versions: edit(recordedVersions()) }] }));
  return `file://${path}`;
}

describe("lifecycle::upgrade_sources", () => {
  it("reads release and support from dates, not phase names", () => {
    const url = variant((versions) => [
      {
        name: "2.0",
        phases: [
          {
            name: "Renamed phase",
            start_date: "2026-08-01T00:00:00.000Z",
            end_date: "2027-01-01T00:00:00.000Z",
          },
        ],
      },
      {
        name: "1.11",
        phases: [
          {
            name: "Renamed phase",
            start_date: "2027-01-01T00:00:00.000Z",
            end_date: "2027-06-01T00:00:00.000Z",
          },
        ],
      },
      ...versions,
    ]);
    const result = run(`${json(url)}; lifecycle::upgrade_sources "$json" 2.2 2026-12-02`);
    expect(result.lines).toEqual(["1.10", "2.0", "2.1"]);
  });

  it("fails instead of returning a partial list when a version is malformed", () => {
    const url = variant((versions) => [...versions, { name: "1.0", phases: null }]);
    const result = run(
      `${json(url)}; lifecycle::upgrade_sources "$json" 2.2 2026-12-02 || echo failed`,
    );
    expect(result.lines).toEqual(["failed"]);
  });

  it("returns supported versions below a stream the API does not list yet", () => {
    const result = run(`${json(recorded)}; lifecycle::upgrade_sources "$json" 2.2 2026-12-02`);
    expect(result.lines).toEqual(["1.10", "2.1"]);
  });

  it("never returns the current stream or a newer one", () => {
    const result = run(`${json(recorded)}; lifecycle::upgrade_sources "$json" 2.1 2026-12-02`);
    expect(result.lines).toEqual(["1.10"]);
  });
});

describe("lifecycle::resolve_upgrade_source", () => {
  it("takes the newest supported older version from the API and logs the source", () => {
    const result = run(`lifecycle::resolve_upgrade_source 2.2`, {
      LIFECYCLE_API_URL: recorded,
      LIFECYCLE_TODAY: "2026-12-02",
    });
    expect(result.status).toBe(0);
    expect(result.lines).toEqual(["2.1"]);
    expect(result.stderr).toContain("Upgrade source 2.1 from the Product Life Cycles API");
    expect(result.stderr).toContain("chained hops): 1.10");
  });

  it("logs no older or direct hops when the baseline is the only source", () => {
    const result = run(`lifecycle::resolve_upgrade_source 2.1`, {
      LIFECYCLE_API_URL: withEus,
      LIFECYCLE_TODAY: "2027-06-01",
    });
    expect(result.lines).toEqual(["1.10"]);
    expect(result.stderr).not.toContain("chained hops");
    expect(result.stderr).not.toContain("direct hops");
  });

  it("logs extended-support versions for a direct hop", () => {
    const result = run(`lifecycle::resolve_upgrade_source 2.3`, {
      LIFECYCLE_API_URL: withEus,
      LIFECYCLE_TODAY: "2027-06-01",
    });
    expect(result.lines).toEqual(["2.2"]);
    expect(result.stderr).toContain("extended support phase (direct hops): 1.10");
  });

  it("falls back to release branches when the API is unreachable", () => {
    const result = run(`lifecycle::resolve_upgrade_source 2.2`, {
      LIFECYCLE_API_URL: "file:///nonexistent/lifecycle.json",
    });
    expect(result.status).toBe(0);
    expect(result.lines).toEqual(["branch-fallback-for-2.2"]);
    expect(result.stderr).toContain("API unreachable");
    expect(result.stderr).toContain("from release-* branches (fallback)");
  });

  it("falls back to release branches when the API returns no versions", () => {
    writeFileSync(join(root, "bad.json"), "<html>maintenance</html>");
    const result = run(`lifecycle::resolve_upgrade_source 2.2`, {
      LIFECYCLE_API_URL: `file://${join(root, "bad.json")}`,
    });
    expect(result.status).toBe(0);
    expect(result.lines).toEqual(["branch-fallback-for-2.2"]);
    expect(result.stderr).toContain("returned no RHDH versions");
  });

  it("rejects a current stream that is not X.Y", () => {
    const result = run(`lifecycle::resolve_upgrade_source main`, {
      LIFECYCLE_API_URL: recorded,
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("must be X.Y, got 'main'");
  });

  it("falls back when a version in the response is malformed", () => {
    const url = variant((versions) => [...versions, { name: "1.0", phases: null }]);
    const result = run(`lifecycle::resolve_upgrade_source 2.2`, {
      LIFECYCLE_API_URL: url,
      LIFECYCLE_TODAY: "2026-12-02",
    });
    expect(result.status).toBe(0);
    expect(result.lines).toEqual(["branch-fallback-for-2.2"]);
    expect(result.stderr).toContain("Could not parse");
  });

  it("rejects a LIFECYCLE_TODAY that is not YYYY-MM-DD", () => {
    const result = run(`lifecycle::resolve_upgrade_source 2.2`, {
      LIFECYCLE_API_URL: recorded,
      LIFECYCLE_TODAY: "2026/12/02",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("must be YYYY-MM-DD");
  });

  it("falls back when the API lists nothing older than the current stream", () => {
    const result = run(`lifecycle::resolve_upgrade_source 1.10`, {
      LIFECYCLE_API_URL: recorded,
      LIFECYCLE_TODAY: "2026-12-02",
    });
    expect(result.lines).toEqual(["branch-fallback-for-1.10"]);
    expect(result.stderr).toContain("lists no supported version older than 1.10");
  });
});
