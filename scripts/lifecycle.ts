#!/usr/bin/env node
/**
 * RHDH support windows from the Red Hat Product Life Cycles API, the data behind
 * https://access.redhat.com/support/policy/updates/developerhub. Only phase dates
 * are read, never phase names or the lagging "type" field.
 *
 *   node scripts/lifecycle.ts active-branches        # release-1.10 release-2.1 main
 *   node scripts/lifecycle.ts previous-y-stream 2.1  # 1.10
 *   node scripts/lifecycle.ts is-eol 1.9             # exit 0 when EOL
 *
 * Requires Node 22.18+ and git, no packages. LIFECYCLE_API_URL, LIFECYCLE_REPO_URL
 * and LIFECYCLE_TODAY (YYYY-MM-DD) override the endpoint, the repository whose
 * release-* branches are read (default: redhat-developer/rhdh), and the date.
 */
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export const DEFAULT_API_URL =
  "https://access.redhat.com/product-life-cycles/api/v1/products?name=Red%20Hat%20Developer%20Hub";
export const DEFAULT_REPO_URL = "https://github.com/redhat-developer/rhdh";

const STREAM = /^\d+\.\d+$/u;
const DAY = /^\d{4}-\d{2}-\d{2}$/u;
const FETCH_ATTEMPTS = 3;
const FETCH_TIMEOUT_MS = 30_000;
const RETRY_DELAY_MS = 2000;

/** A listed X.Y version and the day its last support phase ends ("" when undated). */
export type Release = { name: string; end: string };

export class UsageError extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function toDay(value: unknown): string | undefined {
  const date = typeof value === "string" ? value.slice(0, 10) : "";
  return DAY.test(date) ? date : undefined;
}

function setting(value: string | undefined, fallback: string): string {
  return value === undefined || value === "" ? fallback : value;
}

function warn(message: string): void {
  console.error(`lifecycle: ${message}`);
}

export function compareStreams(a: string, b: string): number {
  const [aMajor = 0, aMinor = 0] = a.split(".").map(Number);
  const [bMajor = 0, bMinor = 0] = b.split(".").map(Number);
  return aMajor - bMajor || aMinor - bMinor;
}

export function requireStream(stream: string | undefined): string {
  if (stream === undefined || !STREAM.test(stream)) {
    throw new UsageError(`expected an X.Y stream, got '${stream ?? ""}'`);
  }
  return stream;
}

export function today(override = process.env.LIFECYCLE_TODAY): string {
  if (override === undefined || override === "") {
    return new Date().toISOString().slice(0, 10);
  }
  if (!DAY.test(override)) {
    throw new UsageError(`LIFECYCLE_TODAY must be YYYY-MM-DD, got '${override}'`);
  }
  return override;
}

/** Reads the X.Y versions from an API response. "N/A" and undated phases are skipped. */
export function parseReleases(body: unknown): Release[] {
  const data: unknown = isRecord(body) ? body.data : undefined;
  const product: unknown = Array.isArray(data) ? data[0] : undefined;
  if (!isRecord(product) || !Array.isArray(product.versions)) {
    throw new Error("the Product Life Cycles API returned no RHDH versions");
  }
  return product.versions.flatMap((version: unknown) => {
    if (!isRecord(version) || typeof version.name !== "string" || !STREAM.test(version.name)) {
      return [];
    }
    const phases: unknown[] = Array.isArray(version.phases) ? version.phases : [];
    const ends = phases
      .map((phase) => (isRecord(phase) ? toDay(phase.end_date) : undefined))
      .filter((end) => end !== undefined)
      .toSorted();
    return [{ name: version.name, end: ends.at(-1) ?? "" }];
  });
}

/** The stream names in `git ls-remote` output, from release-X.Y branches only. */
export function parseBranchStreams(lsRemote: string): string[] {
  return lsRemote
    .split("\n")
    .map((line) => /refs\/heads\/release-(\d+\.\d+)$/u.exec(line.trim())?.[1])
    .filter((stream) => stream !== undefined);
}

/** True once the last support phase of `stream` has ended. Unlisted or undated is not EOL. */
export function isEol(stream: string, releases: Release[], day: string): boolean {
  const end = releases.find((release) => release.name === stream)?.end;
  return end !== undefined && end !== "" && end < day;
}

/**
 * The newest stream below `stream` that the API or a release-* branch knows,
 * released or not. Between a branch cut and its GA the API does not list the
 * new stream yet, and skipping it would test an unsupported n to n+2 upgrade.
 */
export function previousYStream(stream: string, known: Iterable<string>): string | undefined {
  return [...new Set(known)]
    .filter((candidate) => compareStreams(candidate, stream) < 0)
    .toSorted(compareStreams)
    .at(-1);
}

/** The release-X.Y branches that are not EOL, oldest first, then main. */
export function activeBranches(
  branchStreams: string[],
  releases: Release[],
  day: string,
): string[] {
  return [...new Set(branchStreams)]
    .toSorted(compareStreams)
    .filter((stream) => !isEol(stream, releases, day))
    .map((stream) => `release-${stream}`)
    .concat("main");
}

/** The API's releases, or undefined (with a warning) when it is unreachable or malformed. */
export async function fetchReleases(url: string): Promise<Release[] | undefined> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (response.status >= 500 && attempt < FETCH_ATTEMPTS) {
        await sleep(RETRY_DELAY_MS);
        continue;
      }
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      return parseReleases(await response.json());
    } catch (error) {
      warn(
        `Product Life Cycles API unavailable (${url}): ${error instanceof Error ? error.message : String(error)}`,
      );
      return undefined;
    }
  }
}

/** The release-X.Y streams in `repo`, or undefined (with a warning) when git fails. */
export function listBranchStreams(repo: string): string[] | undefined {
  // Run outside the checkout: git refuses some CI workspaces as "dubious ownership".
  const result = spawnSync("git", ["ls-remote", "--heads", repo, "refs/heads/release-*"], {
    cwd: tmpdir(),
    encoding: "utf8",
  });
  if (result.status !== 0) {
    warn(
      `cannot list release branches of ${repo}: ${result.error?.message ?? result.stderr.trim()}`,
    );
    return undefined;
  }
  return parseBranchStreams(result.stdout);
}

type Sources = { apiUrl: string; repoUrl: string; day: () => string };

async function runIsEol(stream: string, { apiUrl, day }: Sources): Promise<number> {
  const when = day();
  const releases = await fetchReleases(apiUrl);
  return releases !== undefined && isEol(stream, releases, when) ? 0 : 1;
}

async function runPreviousYStream(stream: string, { apiUrl, repoUrl }: Sources): Promise<number> {
  const releases = await fetchReleases(apiUrl);
  const branches = listBranchStreams(repoUrl);
  const previous = previousYStream(stream, [
    ...(releases ?? []).map((release) => release.name),
    ...(branches ?? []),
  ]);
  if (previous === undefined) {
    warn(`neither the API nor the release-* branches list a stream before ${stream}`);
    return 1;
  }
  console.log(previous);
  return 0;
}

async function runActiveBranches({ apiUrl, repoUrl, day }: Sources): Promise<number> {
  const when = day();
  const branches = listBranchStreams(repoUrl);
  if (branches === undefined) {
    return 1;
  }
  const releases = await fetchReleases(apiUrl);
  if (releases === undefined) {
    warn("keeping every release branch");
  }
  console.log(activeBranches(branches, releases ?? [], when).join(" "));
  return 0;
}

/** Runs one CLI command and returns its exit code: 2 for bad input. */
export async function main(args: string[], env = process.env): Promise<number> {
  const sources: Sources = {
    apiUrl: setting(env.LIFECYCLE_API_URL, DEFAULT_API_URL),
    repoUrl: setting(env.LIFECYCLE_REPO_URL, DEFAULT_REPO_URL),
    day: () => today(env.LIFECYCLE_TODAY),
  };
  const [command, argument] = args;
  try {
    switch (command) {
      case "is-eol":
        return await runIsEol(requireStream(argument), sources);
      case "previous-y-stream":
        return await runPreviousYStream(requireStream(argument), sources);
      case "active-branches":
        return await runActiveBranches(sources);
      default:
        throw new UsageError(
          "usage: lifecycle.ts active-branches | previous-y-stream X.Y | is-eol X.Y",
        );
    }
  } catch (error) {
    if (error instanceof UsageError) {
      warn(error.message);
      return 2;
    }
    throw error;
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === import.meta.filename) {
  process.exitCode = await main(process.argv.slice(2));
}
