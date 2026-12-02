import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ci = fileURLToPath(new URL("../../.ci/pipelines", import.meta.url));
let root: string;
let served = 0;

type Phase = { name: string; start_date: string; end_date: string };
type Version = { name: string; phases: Phase[] | null };

const at = (day: string) => (day === "N/A" ? day : `${day}T00:00:00.000Z`);
const phase = (name: string, start: string, end: string): Phase => ({
  name,
  start_date: at(start),
  end_date: at(end),
});

// One version in the API's shape: a GA point, then full and maintenance support.
function release(name: string, ga: string, fullEnd: string, maintenanceEnd: string): Version {
  return {
    name,
    phases: [
      phase("General availability", "N/A", ga),
      phase("Full support", ga, fullEnd),
      phase("Maintenance support", fullEnd, maintenanceEnd),
    ],
  };
}

function withPhase(version: Version, extra: Phase): Version {
  return { ...version, phases: [...(version.phases ?? []), extra] };
}

// The RHDH lineup as the API published it on 2026-12-02.
const lineup: Version[] = [
  release("2.1", "2026-11-10", "2027-03-09", "2027-09-10"),
  release("1.10", "2026-06-10", "2026-11-09", "2027-03-09"),
  release("1.9", "2026-03-04", "2026-06-10", "2026-11-09"),
  release("1.8", "2025-11-11", "2026-03-04", "2026-06-10"),
];
// An unreleased 2.2 and an extended update support phase on 1.10.
const lineupWithEus: Version[] = [
  release("2.2", "2027-03-09", "2027-07-09", "2028-01-09"),
  ...lineup.map((version) =>
    version.name === "1.10"
      ? withPhase(version, phase("Extended update support", "2027-03-10", "2028-03-09"))
      : version,
  ),
];

// Serves `versions` as an API response over file:// and returns its URL.
function serve(versions: unknown[]): string {
  const path = join(root, `lifecycle-${(served += 1)}.json`);
  writeFileSync(path, JSON.stringify({ data: [{ name: "Red Hat Developer Hub", versions }] }));
  return `file://${path}`;
}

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
  it("lists supported versions and drops end-of-life ones (1.8, 1.9)", () => {
    const result = run(`${json(serve(lineup))}; lifecycle::supported_versions "$json" 2026-12-02`);
    expect(result.status).toBe(0);
    expect(result.lines).toEqual(["1.10", "2.1"]);
  });

  it("orders by version, not as text (1.9 before 1.10)", () => {
    const result = run(`${json(serve(lineup))}; lifecycle::supported_versions "$json" 2026-08-01`);
    expect(result.lines).toEqual(["1.9", "1.10"]);
  });

  it("ignores entries whose name is not X.Y", () => {
    const window = (name: string) => release(name, "2026-01-01", "2026-06-01", "2027-06-01");
    const url = serve([window("1.10.1"), window("Tech Preview"), ...lineup]);
    const supported = run(`${json(url)}; lifecycle::supported_versions "$json" 2026-12-02`);
    expect(supported.lines).toEqual(["1.10", "2.1"]);
  });

  it("does not count a version without any dated phase", () => {
    const url = serve([
      { name: "3.0", phases: [phase("General availability", "N/A", "N/A")] },
      ...lineup,
    ]);
    const result = run(`${json(url)}; lifecycle::supported_versions "$json" 2026-12-02`);
    expect(result.lines).toEqual(["1.10", "2.1"]);
  });

  it("drops a version on the day after its maintenance ends, whatever its type says", () => {
    // The API labels lagging versions; 1.10 still says "Full Support" here.
    const labelled = serve(lineup.map((version) => ({ ...version, type: "Full Support" })));
    const lastDay = run(`${json(labelled)}; lifecycle::supported_versions "$json" 2027-03-09`);
    const dayAfter = run(`${json(labelled)}; lifecycle::supported_versions "$json" 2027-03-10`);
    expect(lastDay.lines).toEqual(["1.10", "2.1"]);
    expect(dayAfter.lines).toEqual(["2.1"]);
  });

  it("excludes a listed version that has not reached GA yet", () => {
    const before = run(
      `${json(serve(lineupWithEus))}; lifecycle::supported_versions "$json" 2026-12-02`,
    );
    const after = run(
      `${json(serve(lineupWithEus))}; lifecycle::supported_versions "$json" 2027-03-09`,
    );
    expect(before.lines).not.toContain("2.2");
    expect(after.lines).toContain("2.2");
  });

  it("keeps a version supported while an extended phase runs", () => {
    const result = run(
      `${json(serve(lineupWithEus))}; lifecycle::supported_versions "$json" 2027-06-01`,
    );
    expect(result.lines).toEqual(["1.10", "2.1", "2.2"]);
  });
});

describe("undated phases", () => {
  // OpenShift publishes "N/A" for EUS phases a version does not get.
  const undated = (): string =>
    serve([
      {
        name: "3.0",
        phases: [
          phase("General availability", "N/A", "N/A"),
          phase("Full support", "N/A", "2028-01-01"),
        ],
      },
      ...lineup.map((version) =>
        withPhase(version, phase("Extended update support", "N/A", "N/A")),
      ),
    ]);

  it("does not treat an N/A extended phase as active", () => {
    const result = run(
      `${json(undated())}; lifecycle::extended_support_versions "$json" 2026-12-02`,
    );
    expect(result.status).toBe(0);
    expect(result.lines).toEqual([]);
  });

  it("skips N/A dates when deciding whether a version is released", () => {
    const result = run(`${json(undated())}; lifecycle::supported_versions "$json" 2026-12-02`);
    expect(result.lines).toEqual(["1.10", "2.1"]);
  });
});

describe("lifecycle::extended_support_versions", () => {
  it("is empty while no RHDH version has an extended phase", () => {
    const result = run(
      `${json(serve(lineup))}; lifecycle::extended_support_versions "$json" 2026-12-02`,
    );
    expect(result.status).toBe(0);
    expect(result.lines).toEqual([]);
  });

  it.each(["Extended update support", "EUS Term 1", "Long-term support", "LTS"])(
    "recognizes the %s phase name",
    (name) => {
      const url = serve([withPhase(lineup[1], phase(name, "2027-03-10", "2028-03-09")), lineup[0]]);
      const result = run(`${json(url)}; lifecycle::extended_support_versions "$json" 2027-06-01`);
      expect(result.lines).toEqual(["1.10"]);
    },
  );

  it("reports a version with an active extended update support phase", () => {
    const result = run(
      `${json(serve(lineupWithEus))}; lifecycle::extended_support_versions "$json" 2027-06-01`,
    );
    expect(result.lines).toEqual(["1.10"]);
  });
});

describe("lifecycle::upgrade_sources", () => {
  it("reads release and support from dates, not phase names", () => {
    const url = serve([
      { name: "2.0", phases: [phase("Renamed phase", "2026-08-01", "2027-01-01")] },
      { name: "1.11", phases: [phase("Renamed phase", "2027-01-01", "2027-06-01")] },
      ...lineup,
    ]);
    const result = run(`${json(url)}; lifecycle::upgrade_sources "$json" 2.2 2026-12-02`);
    expect(result.lines).toEqual(["1.10", "2.0", "2.1"]);
  });

  it("fails instead of returning a partial list when a version is malformed", () => {
    const url = serve([...lineup, { name: "1.0", phases: null }]);
    const result = run(
      `${json(url)}; lifecycle::upgrade_sources "$json" 2.2 2026-12-02 || echo failed`,
    );
    expect(result.lines).toEqual(["failed"]);
  });

  it("returns supported versions below a stream the API does not list yet", () => {
    const result = run(`${json(serve(lineup))}; lifecycle::upgrade_sources "$json" 2.2 2026-12-02`);
    expect(result.lines).toEqual(["1.10", "2.1"]);
  });

  it("compares minors as numbers (1.9 is older than 1.10)", () => {
    const result = run(`${json(serve(lineup))}; lifecycle::upgrade_sources "$json" 2.1 2026-08-01`);
    expect(result.lines).toEqual(["1.9", "1.10"]);
  });

  it("never returns the current stream or a newer one", () => {
    const result = run(`${json(serve(lineup))}; lifecycle::upgrade_sources "$json" 2.1 2026-12-02`);
    expect(result.lines).toEqual(["1.10"]);
  });
});

describe("lifecycle::resolve_upgrade_source", () => {
  it("takes the newest supported older version from the API and logs the source", () => {
    const result = run(`lifecycle::resolve_upgrade_source 2.2`, {
      LIFECYCLE_API_URL: serve(lineup),
      LIFECYCLE_TODAY: "2026-12-02",
    });
    expect(result.status).toBe(0);
    expect(result.lines).toEqual(["2.1"]);
    expect(result.stderr).toContain("Upgrade source 2.1 from the Product Life Cycles API");
    expect(result.stderr).toContain("chained hops): 1.10");
  });

  it("logs no older or direct hops when the baseline is the only source", () => {
    const result = run(`lifecycle::resolve_upgrade_source 2.1`, {
      LIFECYCLE_API_URL: serve(lineupWithEus),
      LIFECYCLE_TODAY: "2027-06-01",
    });
    expect(result.lines).toEqual(["1.10"]);
    expect(result.stderr).not.toContain("chained hops");
    expect(result.stderr).not.toContain("direct hops");
  });

  it("logs extended-support versions for a direct hop", () => {
    const result = run(`lifecycle::resolve_upgrade_source 2.3`, {
      LIFECYCLE_API_URL: serve(lineupWithEus),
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
      LIFECYCLE_API_URL: serve(lineup),
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("must be X.Y, got 'main'");
  });

  it("falls back when a version in the response is malformed", () => {
    const url = serve([...lineup, { name: "1.0", phases: null }]);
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
      LIFECYCLE_API_URL: serve(lineup),
      LIFECYCLE_TODAY: "2026/12/02",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("must be YYYY-MM-DD");
  });

  it("fails when the API is unreachable and no release branch is older", () => {
    const result = run(
      `common::get_previous_release_version() { return 1; }
lifecycle::resolve_upgrade_source 2.2 || echo failed`,
      { LIFECYCLE_API_URL: "file:///nonexistent/lifecycle.json" },
    );
    expect(result.lines).toEqual(["failed"]);
  });

  it("falls back when the API lists nothing older than the current stream", () => {
    const result = run(`lifecycle::resolve_upgrade_source 1.10`, {
      LIFECYCLE_API_URL: serve(lineup),
      LIFECYCLE_TODAY: "2026-12-02",
    });
    expect(result.lines).toEqual(["branch-fallback-for-1.10"]);
    expect(result.stderr).toContain("lists no supported version older than 1.10");
  });
});
