import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  type Artifact,
  buildVisualComment,
  collectVisualDiffs,
  COMMENT_MARKER,
  parseVisualReport,
  postVisualComment,
  type ScriptContext,
  screensFromArtifacts,
} from "../local-harness/visual-report";

const cli = fileURLToPath(new URL("../local-harness/visual-report.ts", import.meta.url));
let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "visual-report-"));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function touch(path: string): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "png");
}

describe("collectVisualDiffs", () => {
  it("copies each failed screen's images flat and lists the screens", () => {
    const results = join(root, "test-results");
    touch(join(results, "app-shell-sidebar-expanded/sidebar-expanded-dark-expected.png"));
    touch(join(results, "app-shell-sidebar-expanded/sidebar-expanded-dark-actual.png"));
    touch(join(results, "app-shell-sidebar-expanded/sidebar-expanded-dark-diff.png"));
    touch(join(results, "app-shell-404/not-found-light-actual.png"));
    touch(join(results, "app-shell-404/trace.zip"));
    touch(join(results, "app-shell-404/test-failed-1.png"));

    const out = join(root, "out");
    expect(collectVisualDiffs(results, out)).toEqual(["not-found-light", "sidebar-expanded-dark"]);
    expect(readdirSync(out).toSorted()).toEqual([
      "not-found-light-actual.png",
      "sidebar-expanded-dark-actual.png",
      "sidebar-expanded-dark-diff.png",
      "sidebar-expanded-dark-expected.png",
    ]);
  });

  it("returns no screens when the run left no results", () => {
    expect(collectVisualDiffs(join(root, "missing"), join(root, "out"))).toEqual([]);
  });

  it("prints the screens as JSON from the command line", () => {
    touch(join(root, "test-results/t/home-dark-diff.png"));
    const run = spawnSync(
      process.execPath,
      [cli, "collect", join(root, "test-results"), join(root, "out")],
      {
        encoding: "utf8",
      },
    );
    expect(run.status).toBe(0);
    expect(JSON.parse(run.stdout)).toEqual(["home-dark"]);
  });
});

describe("parseVisualReport", () => {
  it("accepts a pull request number and an outcome", () => {
    expect(parseVisualReport('{"pr":12,"outcome":"failure"}')).toEqual({
      pr: 12,
      outcome: "failure",
    });
  });

  it.each([
    ['{"pr":"12","outcome":"failure"}', /pull request number/u],
    ['{"pr":0,"outcome":"failure"}', /pull request number/u],
    ['{"pr":1.5,"outcome":"failure"}', /pull request number/u],
    ['{"pr":12,"outcome":"skipped"}', /outcome/u],
    ["[]", /outcome|number/u],
    ["null", /not an object/u],
    [`{"pr":12,"outcome":"failure","x":"${"a".repeat(2000)}"}`, /too large/u],
  ])("rejects %s", (text, error) => {
    expect(() => parseVisualReport(text)).toThrow(error);
  });
});

const artifacts: Artifact[] = [
  { id: 1, name: "sidebar-expanded-dark-expected.png" },
  { id: 2, name: "sidebar-expanded-dark-actual.png" },
  { id: 3, name: "sidebar-expanded-dark-diff.png" },
  { id: 4, name: "not-found-light-actual.png" },
  { id: 5, name: "playwright-report-local-visual" },
  { id: 6, name: "visual-baselines" },
  { id: 7, name: "Evil|name-diff.png" },
];

describe("screensFromArtifacts", () => {
  it("groups the image artifacts by screen and ignores other names", () => {
    expect([...screensFromArtifacts(artifacts)]).toEqual([
      ["not-found-light", { actual: 4 }],
      ["sidebar-expanded-dark", { expected: 1, actual: 2, diff: 3 }],
    ]);
  });
});

const input = {
  artifacts,
  runUrl: "https://github.com/o/r/actions/runs/9",
  artifactUrl: (id: number) => `https://github.com/o/r/actions/runs/9/artifacts/${id}`,
  sha: "abcdef1234567",
  readmeUrl:
    "https://github.com/o/r/blob/main/e2e-tests/README.md#refreshing-baselines-after-an-intended-ui-change",
};

describe("buildVisualComment", () => {
  it("lists each failed screen with its image links", () => {
    const body = buildVisualComment({ ...input, outcome: "failure" });
    expect(body.startsWith(COMMENT_MARKER)).toBe(true);
    expect(body).toContain("Failed on `abcdef1`");
    expect(body).toContain(
      "| `sidebar-expanded-dark` | [expected](https://github.com/o/r/actions/runs/9/artifacts/1) | [actual](https://github.com/o/r/actions/runs/9/artifacts/2) | [diff](https://github.com/o/r/actions/runs/9/artifacts/3) |",
    );
    expect(body).toContain(
      "| `not-found-light` | none | [actual](https://github.com/o/r/actions/runs/9/artifacts/4) | none |",
    );
    expect(body).toContain(
      "[playwright-report-local-visual](https://github.com/o/r/actions/runs/9/artifacts/5)",
    );
    expect(body).toContain("[visual-baselines](https://github.com/o/r/actions/runs/9/artifacts/6)");
    expect(body).toContain(input.readmeUrl);
    expect(body).not.toContain("Evil");
  });

  it("says when the check failed without a screenshot difference", () => {
    const body = buildVisualComment({ ...input, artifacts: [], outcome: "failure" });
    expect(body).toContain("No screenshot differs");
    expect(body).not.toContain("| Screen |");
    expect(body).not.toContain("visual-baselines");
  });

  it("reports a pass", () => {
    const body = buildVisualComment({ ...input, outcome: "success" });
    expect(body).toContain("Visual regression check passes");
    expect(body).not.toContain("| Screen |");
  });
});

type Call = { method: string; params: Record<string, unknown> };

function scriptContext(options: { headSha?: string; comments?: unknown[] } = {}) {
  const calls: Call[] = [];
  const messages: string[] = [];
  const listComments = Symbol("listComments");
  const listArtifacts = Symbol("listArtifacts");
  const record = (method: string) => (params: Record<string, unknown>) => {
    calls.push({ method, params });
    return Promise.resolve({});
  };
  const ctx: ScriptContext = {
    github: {
      paginate: (route: unknown) =>
        Promise.resolve(route === listComments ? (options.comments ?? []) : artifacts),
      rest: {
        actions: { listWorkflowRunArtifacts: listArtifacts },
        issues: {
          listComments,
          createComment: record("create"),
          updateComment: record("update"),
        },
        pulls: {
          get: () =>
            Promise.resolve({ data: { head: { sha: options.headSha ?? "abcdef1234567" } } }),
        },
      },
    },
    context: {
      repo: { owner: "o", repo: "r" },
      serverUrl: "https://github.com",
      payload: {
        workflow_run: {
          id: 9,
          head_sha: "abcdef1234567",
          html_url: "https://github.com/o/r/actions/runs/9",
        },
      },
    },
    core: {
      info: (message) => {
        messages.push(message);
      },
    },
  };
  return { ctx, calls, messages };
}

function report(outcome: string): string {
  const file = join(root, "visual-report.json");
  writeFileSync(file, JSON.stringify({ pr: 12, outcome }));
  return file;
}

const ours = { id: 77, body: `${COMMENT_MARKER}\nold`, user: { type: "Bot" } };

describe("postVisualComment", () => {
  it("creates the comment on a first failure", async () => {
    const { ctx, calls } = scriptContext();
    await postVisualComment(ctx, report("failure"));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("create");
    expect(calls[0]?.params).toMatchObject({ owner: "o", repo: "r", issue_number: 12 });
    expect(String(calls[0]?.params.body)).toContain("sidebar-expanded-dark");
  });

  it("updates its own comment instead of adding one", async () => {
    const human = { id: 5, body: `quoting ${COMMENT_MARKER}`, user: { type: "User" } };
    const { ctx, calls } = scriptContext({ comments: [human, ours] });
    await postVisualComment(ctx, report("failure"));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("update");
    expect(calls[0]?.params.comment_id).toBe(77);
  });

  it("marks its comment passing once the check passes again", async () => {
    const { ctx, calls } = scriptContext({ comments: [ours] });
    await postVisualComment(ctx, report("success"));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe("update");
    expect(String(calls[0]?.params.body)).toContain("passes");
  });

  it("stays silent on a pass when it never commented", async () => {
    const { ctx, calls } = scriptContext();
    await postVisualComment(ctx, report("success"));
    expect(calls).toEqual([]);
  });

  it("does not comment when the PR head is not the commit the run tested", async () => {
    const { ctx, calls, messages } = scriptContext({ headSha: "0000000" });
    await postVisualComment(ctx, report("failure"));
    expect(calls).toEqual([]);
    expect(messages.join("\n")).toContain("stale");
  });

  it("does nothing when the run has no visual result", async () => {
    const { ctx, calls } = scriptContext();
    await postVisualComment(ctx, join(root, "missing.json"));
    expect(calls).toEqual([]);
  });
});
