#!/usr/bin/env node
/**
 * Visual regression results on the pull request (RHIDP-19954).
 *
 *   node local-harness/visual-report.ts collect <test-results> <out-dir>
 *
 * `collect` runs in E2E Cluster-free: it copies each failed screenshot's expected,
 * actual and diff PNG to <out-dir>/<screen>-<kind>.png and prints the screens as
 * a JSON array, which the workflow uploads as one unzipped artifact per image.
 *
 * `postVisualComment` runs in the workflow_run commenter through actions/github-script.
 * It reads that run's artifacts as data only, so it is safe for fork pull requests.
 *
 * No package imports: the commenter loads this file from a sparse checkout.
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const COMMENT_MARKER = "<!-- e2e-visual-regression -->";
type Kind = "expected" | "actual" | "diff";

function isKind(value: string | undefined): value is Kind {
  return value === "expected" || value === "actual" || value === "diff";
}
const IMAGE = /^([a-z0-9][a-z0-9-]*)-(expected|actual|diff)\.png$/u;
const REPORT_MAX_BYTES = 1024;

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? filesUnder(path) : [path];
  });
}

/** Copies the failed screenshots' images to `outDir`; returns the screens, sorted. */
export function collectVisualDiffs(testResults: string, outDir: string): string[] {
  if (!existsSync(testResults)) {
    return [];
  }
  mkdirSync(outDir, { recursive: true });
  const screens = new Set<string>();
  for (const file of filesUnder(testResults)) {
    const name = file.split("/").at(-1) ?? "";
    const match = IMAGE.exec(name);
    if (match === null) {
      continue;
    }
    copyFileSync(file, join(outDir, name));
    screens.add(match[1] ?? "");
  }
  return [...screens].toSorted();
}

export type VisualReport = { pr: number; outcome: "success" | "failure" };

/** The run's visual result, validated: it comes from a pull request's run. */
export function parseVisualReport(text: string): VisualReport {
  if (text.length > REPORT_MAX_BYTES) {
    throw new Error("visual-report.json is too large");
  }
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null) {
    throw new Error("visual-report.json is not an object");
  }
  const pr = "pr" in value ? value.pr : undefined;
  const outcome = "outcome" in value ? value.outcome : undefined;
  if (typeof pr !== "number" || !Number.isSafeInteger(pr) || pr <= 0) {
    throw new Error(`Invalid pull request number: ${String(pr)}`);
  }
  if (outcome !== "success" && outcome !== "failure") {
    throw new Error(`Invalid visual outcome: ${String(outcome)}`);
  }
  return { pr, outcome };
}

export type Artifact = { id: number; name: string };
type ScreenImages = Partial<Record<Kind, number>>;

/** Groups the per-image artifacts by screen; names that do not match are ignored. */
export function screensFromArtifacts(artifacts: Artifact[]): Map<string, ScreenImages> {
  const screens = new Map<string, ScreenImages>();
  for (const artifact of artifacts) {
    const match = IMAGE.exec(artifact.name);
    const screen = match?.[1];
    const kind = match?.[2];
    if (screen === undefined || !isKind(kind)) {
      continue;
    }
    screens.set(screen, { ...screens.get(screen), [kind]: artifact.id });
  }
  return new Map([...screens].toSorted(([a], [b]) => a.localeCompare(b)));
}

export type CommentInput = {
  outcome: VisualReport["outcome"];
  artifacts: Artifact[];
  /** The run's page. */
  runUrl: string;
  /** The page of one artifact of the run. */
  artifactUrl: (id: number) => string;
  sha: string;
  readmeUrl: string;
};

function link(label: string, id: number | undefined, input: CommentInput): string {
  return id === undefined ? "none" : `[${label}](${input.artifactUrl(id)})`;
}

/** The comment body for the run's visual result. */
export function buildVisualComment(input: CommentInput): string {
  const short = input.sha.slice(0, 7);
  if (input.outcome === "success") {
    return [
      COMMENT_MARKER,
      "### Visual regression check passes",
      "",
      `Passed on \`${short}\` ([run](${input.runUrl})).`,
    ].join("\n");
  }

  const byName = new Map(input.artifacts.map((artifact) => [artifact.name, artifact.id]));
  const screens = screensFromArtifacts(input.artifacts);
  const lines = [
    COMMENT_MARKER,
    "### Visual regression check failed",
    "",
    `Failed on \`${short}\` ([run](${input.runUrl})). The links open the images from the run's artifacts, kept for 7 days.`,
    "",
  ];
  if (screens.size === 0) {
    lines.push("No screenshot differs: the check failed for another reason. See the report.");
  } else {
    lines.push("| Screen | Expected | Actual | Diff |", "|---|---|---|---|");
    for (const [screen, images] of screens) {
      lines.push(
        `| \`${screen}\` | ${link("expected", images.expected, input)} | ${link("actual", images.actual, input)} | ${link("diff", images.diff, input)} |`,
      );
    }
    lines.push("", "A screen with no expected image has no baseline yet.");
  }
  const report = byName.get("playwright-report-local-visual");
  const baselines = byName.get("visual-baselines");
  lines.push("");
  if (report !== undefined) {
    lines.push(`Full report: ${link("playwright-report-local-visual", report, input)}.`);
  }
  if (baselines !== undefined) {
    lines.push(
      `If the change is intended, replace the baselines with ${link("visual-baselines", baselines, input)} as described in [Refreshing baselines](${input.readmeUrl}).`,
    );
  }
  return lines.join("\n");
}

/** The subset of actions/github-script's context this module uses. */
export type ScriptContext = {
  github: {
    paginate: (route: unknown, params: Record<string, unknown>) => Promise<unknown[]>;
    rest: {
      actions: { listWorkflowRunArtifacts: unknown };
      issues: {
        listComments: unknown;
        createComment: (params: Record<string, unknown>) => Promise<unknown>;
        updateComment: (params: Record<string, unknown>) => Promise<unknown>;
      };
      pulls: {
        get: (params: Record<string, unknown>) => Promise<{ data: { head: { sha: string } } }>;
      };
    };
  };
  context: {
    repo: { owner: string; repo: string };
    serverUrl: string;
    payload: { workflow_run: { id: number; head_sha: string; html_url: string } };
  };
  core: { info: (message: string) => void };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** A REST item's numeric id, or undefined. */
function idOf(item: unknown): number | undefined {
  return isRecord(item) && typeof item.id === "number" ? item.id : undefined;
}

/** Whether `item` is a bot comment carrying the marker. */
function isOurComment(item: unknown): boolean {
  return (
    isRecord(item) &&
    isRecord(item.user) &&
    item.user.type === "Bot" &&
    typeof item.body === "string" &&
    item.body.includes(COMMENT_MARKER)
  );
}

function toArtifact(item: unknown): Artifact[] {
  const id = idOf(item);
  return id !== undefined && isRecord(item) && typeof item.name === "string"
    ? [{ id, name: item.name }]
    : [];
}

/** The id of the comment this workflow left on the pull request, if any. */
async function findOurComment(
  { github, context }: ScriptContext,
  pr: number,
): Promise<number | undefined> {
  const comments = await github.paginate(github.rest.issues.listComments, {
    ...context.repo,
    issue_number: pr,
    per_page: 100,
  });
  return idOf(comments.find((comment) => isOurComment(comment)));
}

/** Creates or updates the pull request's visual regression comment. */
export async function postVisualComment(
  { github, context, core }: ScriptContext,
  reportFile: string,
): Promise<void> {
  if (!existsSync(reportFile)) {
    core.info("The run has no visual result; nothing to comment.");
    return;
  }
  const report = parseVisualReport(readFileSync(reportFile, "utf8"));
  const run = context.payload.workflow_run;
  const { owner, repo } = context.repo;

  // The PR number comes from the run's own artifact: only comment when that PR's
  // head is the commit the run tested, so a run cannot target another PR.
  const { data: pull } = await github.rest.pulls.get({ owner, repo, pull_number: report.pr });
  if (pull.head.sha !== run.head_sha) {
    core.info(`PR #${report.pr} head is not ${run.head_sha}; the run is stale or not its own.`);
    return;
  }

  const existing = await findOurComment({ github, context, core }, report.pr);
  if (report.outcome === "success" && existing === undefined) {
    core.info("The visual check passes and never failed on this PR; nothing to comment.");
    return;
  }

  const artifacts = await github.paginate(github.rest.actions.listWorkflowRunArtifacts, {
    owner,
    repo,
    run_id: run.id,
    per_page: 100,
  });
  const body = buildVisualComment({
    outcome: report.outcome,
    artifacts: artifacts.flatMap((item) => toArtifact(item)),
    runUrl: run.html_url,
    artifactUrl: (id) => `${run.html_url}/artifacts/${id}`,
    sha: run.head_sha,
    readmeUrl: `${context.serverUrl}/${owner}/${repo}/blob/main/e2e-tests/README.md#refreshing-baselines-after-an-intended-ui-change`,
  });
  if (existing === undefined) {
    await github.rest.issues.createComment({ owner, repo, issue_number: report.pr, body });
  } else {
    await github.rest.issues.updateComment({ owner, repo, comment_id: existing, body });
  }
  core.info(`Visual ${report.outcome} reported on PR #${report.pr}.`);
}

if (process.argv[1] !== undefined && import.meta.filename === process.argv[1]) {
  const [command, testResults, outDir] = process.argv.slice(2);
  if (command !== "collect" || testResults === undefined || outDir === undefined) {
    console.error("Usage: node visual-report.ts collect <test-results> <out-dir>");
    process.exit(2);
  }
  console.log(JSON.stringify(collectVisualDiffs(testResults, outDir)));
}
