import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../../scripts/lifecycle.sh", import.meta.url));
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
// A released 2.2 is not listed yet; this lineup adds it as announced but unreleased.
const withUnreleased: Version[] = [
  release("2.2", "2027-03-09", "2027-07-09", "2028-01-09"),
  ...lineup,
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

const branches = ["release-1.8", "release-1.9", "release-1.10", "release-2.1", "release-2.2"];

// Sources the real script under errexit and nounset, like the CI entrypoint.
// `git ls-remote` is stubbed with `branches`; everything else is real.
function run(command: string, { api = serve(lineup), today = "2026-12-02" } = {}) {
  const refs = branches.map((branch) => `0\trefs/heads/${branch}`).join("\\n");
  const result = spawnSync(
    "/bin/bash",
    [
      "--noprofile",
      "--norc",
      "-euc",
      `source "$SCRIPT"
git() { printf '${refs}\\n'; }
${command}`,
    ],
    {
      env: {
        PATH: process.env.PATH,
        HOME: root,
        SCRIPT: script,
        LIFECYCLE_API_URL: api,
        LIFECYCLE_TODAY: today,
      },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  return { ...result, lines: result.stdout.split("\n").filter(Boolean) };
}

const unreachable = "file:///nonexistent/lifecycle.json";
const previous = (stream: string) => `lifecycle::previous_y_stream ${stream}`;
const eol = (stream: string) => `lifecycle::is_eol ${stream} && echo eol || echo "supported:$?"`;

describe("lifecycle::is_eol", () => {
  it("is true once the last support phase has ended", () => {
    expect(run(eol("1.9")).lines).toEqual(["eol"]);
    expect(run(eol("1.10")).lines).toEqual(["supported:1"]);
  });

  it("flips the day after maintenance ends, whatever the type label says", () => {
    // The API labels lagging versions; 1.10 still says "Full Support" here.
    const api = serve(lineup.map((version) => ({ ...version, type: "Full Support" })));
    expect(run(eol("1.10"), { api, today: "2027-03-09" }).lines).toEqual(["supported:1"]);
    expect(run(eol("1.10"), { api, today: "2027-03-10" }).lines).toEqual(["eol"]);
  });

  it("treats a version the API does not list yet as supported", () => {
    expect(run(eol("2.2")).lines).toEqual(["supported:1"]);
  });

  it("treats an unreachable API as supported", () => {
    const result = run(eol("1.9"), { api: unreachable });
    expect(result.lines).toEqual(["supported:1"]);
    expect(result.stderr).toContain("API unreachable");
  });

  it("ignores N/A end dates, as OpenShift publishes for unused EUS phases", () => {
    const api = serve(
      lineup.map((version) => withPhase(version, phase("Extended update support", "N/A", "N/A"))),
    );
    expect(run(eol("1.9"), { api }).lines).toEqual(["eol"]);
  });

  it("fails instead of guessing when a version in the response is malformed", () => {
    const result = run(eol("1.9"), { api: serve([...lineup, { name: "1.0", phases: null }]) });
    expect(result.lines).toEqual(["supported:1"]);
    expect(result.stderr).toContain("could not parse");
  });

  it("rejects a stream that is not X.Y", () => {
    expect(run(eol("main")).lines).toEqual(["supported:2"]);
  });
});

describe("lifecycle::previous_y_stream", () => {
  it("returns the newest stream below one the API does not list yet", () => {
    expect(run(previous("2.2")).lines).toEqual(["2.1"]);
  });

  it("compares minors as numbers (2.1 -> 1.10, not 1.9)", () => {
    expect(run(previous("2.1")).lines).toEqual(["1.10"]);
  });

  it("returns an end-of-life predecessor too", () => {
    expect(run(previous("1.10")).lines).toEqual(["1.9"]);
  });

  it("skips a listed stream that has not reached GA", () => {
    expect(run(previous("2.3"), { api: serve(withUnreleased) }).lines).toEqual(["2.1"]);
  });

  it("reads release from dates, not phase names, and ignores names that are not X.Y", () => {
    const window = (name: string): Version => ({
      name,
      phases: [phase("Renamed phase", "2026-12-01", "2027-06-01")],
    });
    const api = serve([window("2.0.1"), window("Tech Preview"), window("2.0"), ...lineup]);
    expect(run(previous("2.1"), { api }).lines).toEqual(["2.0"]);
  });

  it("does not count a version without any dated phase as released", () => {
    const api = serve([
      { name: "2.0", phases: [phase("General availability", "N/A", "N/A")] },
      ...lineup,
    ]);
    expect(run(previous("2.1"), { api }).lines).toEqual(["1.10"]);
  });

  it.each([
    ["the API lists nothing older", "1.8", {}, "no released stream before 1.8"],
    ["the API is unreachable", "2.1", { api: unreachable }, "API unreachable"],
    ["LIFECYCLE_TODAY is not YYYY-MM-DD", "2.1", { today: "2026/12/02" }, "must be YYYY-MM-DD"],
    ["the stream is not X.Y", "main", {}, "expected an X.Y stream"],
  ])("fails when %s", (_, stream, options, message) => {
    const result = run(`${previous(stream)} || echo failed`, options);
    expect(result.lines).toEqual(["failed"]);
    expect(result.stderr).toContain(message);
  });
});

describe("lifecycle::active_branches", () => {
  it("lists release branches that are not EOL, oldest first, then main", () => {
    expect(run("lifecycle::active_branches").lines).toEqual([
      "release-1.10 release-2.1 release-2.2 main",
    ]);
  });

  it("keeps every branch, asking the API once, when it is unreachable", () => {
    const result = run("lifecycle::active_branches", { api: unreachable });
    expect(result.lines).toEqual([
      "release-1.8 release-1.9 release-1.10 release-2.1 release-2.2 main",
    ]);
    expect(result.stderr.match(/API unreachable/gu)).toHaveLength(1);
  });

  it("fails when the branches cannot be listed", () => {
    const result = run("git() { return 128; }; lifecycle::active_branches || echo failed");
    expect(result.lines).toEqual(["failed"]);
  });
});

describe("command line", () => {
  function cli(...args: string[]) {
    return spawnSync("/bin/bash", [script, ...args], {
      env: {
        PATH: process.env.PATH,
        HOME: root,
        LIFECYCLE_API_URL: serve(lineup),
        LIFECYCLE_TODAY: "2026-12-02",
      },
      encoding: "utf8",
      timeout: 10_000,
    });
  }

  it("runs previous-y-stream and is-eol", () => {
    expect(cli("previous-y-stream", "2.1").stdout).toBe("1.10\n");
    expect(cli("is-eol", "1.9").status).toBe(0);
    expect(cli("is-eol", "1.10").status).toBe(1);
  });

  it("prints usage for an unknown command", () => {
    const result = cli("upgrade");
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("usage:");
  });
});
