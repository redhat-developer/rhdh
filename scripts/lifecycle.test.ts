import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  activeBranches,
  isEol,
  parseBranchStreams,
  parseReleases,
  previousYStream,
} from "./lifecycle.ts";

const script = fileURLToPath(new URL("lifecycle.ts", import.meta.url));

// API responses are built here instead of recorded: only the fields the
// script reads, in the shape the live API returns.
function version(name: string, ...phases: Record<string, string>[]) {
  return { name, type: "Full Support", phases };
}

function phase(name: string, start: string, end: string) {
  return { name, start_date: `${start}T00:00:00.000Z`, end_date: `${end}T00:00:00.000Z` };
}

function supported(name: string, ga: string, fullEnd: string, maintenanceEnd: string) {
  return version(
    name,
    phase("General availability", ga, ga),
    phase("Full support", ga, fullEnd),
    phase("Maintenance support", fullEnd, maintenanceEnd),
  );
}

function response(...versions: unknown[]) {
  return { data: [{ name: "Red Hat Developer Hub", versions }] };
}

const lineup = response(
  supported("2.1", "2026-11-10", "2027-03-10", "2027-09-10"),
  supported("1.10", "2026-06-10", "2026-11-03", "2027-03-09"),
  supported("1.9", "2026-03-04", "2026-07-03", "2026-11-09"),
);
const releases = parseReleases(lineup);

describe("parseReleases", () => {
  it("keeps X.Y versions with the end of their last phase", () => {
    assert.deepEqual(releases, [
      { name: "2.1", end: "2027-09-10" },
      { name: "1.10", end: "2027-03-09" },
      { name: "1.9", end: "2026-11-09" },
    ]);
  });

  it("skips N/A and undated phases and names that are not X.Y", () => {
    const parsed = parseReleases(
      response(
        version("2.2", { name: "Extended update support", start_date: "N/A", end_date: "N/A" }),
        version("1.10.1", phase("Full support", "2026-06-10", "2026-11-03")),
        version("1.10", phase("Full support", "2026-06-10", "2026-11-03"), {
          name: "Extended update support",
          end_date: "N/A",
        }),
      ),
    );
    assert.deepEqual(parsed, [
      { name: "2.2", end: undefined },
      { name: "1.10", end: "2026-11-03" },
    ]);
  });

  it("takes the latest end date whatever the phase order", () => {
    const parsed = parseReleases(
      response(
        version(
          "1.9",
          phase("Maintenance support", "2026-07-03", "2026-11-09"),
          phase("Full support", "2026-03-04", "2026-07-03"),
        ),
      ),
    );
    assert.deepEqual(parsed, [{ name: "1.9", end: "2026-11-09" }]);
  });

  it("rejects a response without versions", () => {
    assert.throws(() => parseReleases({ data: [] }), /no RHDH versions/u);
    assert.throws(() => parseReleases("<html>"), /no RHDH versions/u);
  });
});

describe("isEol", () => {
  it("is EOL only after the last phase ends", () => {
    assert.equal(isEol("1.9", releases, "2026-11-10"), true);
    assert.equal(isEol("1.9", releases, "2026-11-09"), false);
  });

  it("does not call an EUS-extended version EOL at its maintenance end", () => {
    const extended = parseReleases(
      response(
        version(
          "1.10",
          phase("Maintenance support", "2026-11-03", "2027-03-09"),
          phase("Extended update support", "2027-03-09", "2028-03-09"),
        ),
      ),
    );
    assert.equal(isEol("1.10", extended, "2027-06-01"), false);
  });

  it("treats unlisted and undated versions as supported", () => {
    assert.equal(isEol("2.2", releases, "2030-01-01"), false);
    assert.equal(isEol("2.2", [{ name: "2.2", end: undefined }], "2030-01-01"), false);
  });
});

describe("previousYStream", () => {
  const listed = releases.map((release) => release.name);

  it("orders streams numerically, so 1.10 follows 1.9", () => {
    assert.equal(previousYStream("2.1", listed), "1.10");
    assert.equal(previousYStream("1.10", listed), "1.9");
  });

  it("takes a cut but unreleased branch over the last GA, so it never skips a stream", () => {
    // release-2.2 is cut, 2.2 is not in the API yet, main is on 2.3.
    assert.equal(previousYStream("2.3", [...listed, "1.10", "2.1", "2.2"]), "2.2");
  });

  it("follows a skipped stream (2.1 after 1.10, no 2.0)", () => {
    assert.equal(previousYStream("2.1", ["1.9", "1.10", "2.1"]), "1.10");
  });

  it("returns undefined when nothing is older", () => {
    assert.equal(previousYStream("1.9", listed), undefined);
  });
});

describe("activeBranches", () => {
  it("drops EOL branches, keeps unlisted ones, oldest first, then main", () => {
    assert.deepEqual(activeBranches(["2.2", "1.10", "1.9", "2.1", "2.1"], releases, "2026-12-03"), [
      "release-1.10",
      "release-2.1",
      "release-2.2",
      "main",
    ]);
  });

  it("keeps every branch without API data", () => {
    assert.deepEqual(activeBranches(["1.9"], [], "2030-01-01"), ["release-1.9", "main"]);
  });
});

describe("parseBranchStreams", () => {
  it("reads release-X.Y heads only", () => {
    const refs = [
      "a1\trefs/heads/release-1.9",
      "a2\trefs/heads/release-1.10-hotfix",
      "a3\trefs/heads/release-2.1",
      "a4\trefs/heads/main",
    ].join("\n");
    assert.deepEqual(parseBranchStreams(refs), ["1.9", "2.1"]);
  });
});

// Serves the given statuses in turn, then 200 with `body`; counts requests.
async function serve(statuses: number[], body = JSON.stringify(lineup)) {
  let requests = 0;
  const server = createServer((_request, reply) => {
    const status = statuses[requests++] ?? 200;
    reply.writeHead(status, { "content-type": "application/json" });
    reply.end(status === 200 ? body : "{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return {
    url: `http://127.0.0.1:${address.port}/`,
    requests: () => requests,
    close: async () => {
      server.close();
      await once(server, "close");
    },
  };
}

async function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  let text = "";
  for await (const chunk of stream) {
    text += String(chunk);
  }
  return text;
}

describe("CLI", () => {
  let repo: string;

  before(() => {
    // A real repository, so git ls-remote runs as it does in CI.
    repo = mkdtempSync(join(tmpdir(), "rhdh-lifecycle-"));
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", repo, "-c", "commit.gpgsign=false", ...args], {
        stdio: "ignore",
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
      });
    git("init", "-q", "-b", "main");
    git(
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "init",
    );
    for (const branch of [
      "release-1.9",
      "release-1.10",
      "release-1.10-hotfix",
      "release-2.1",
      "release-2.2",
    ]) {
      git("branch", branch);
    }
  });

  after(() => {
    rmSync(repo, { recursive: true, force: true });
  });

  type RunOptions = {
    api?: unknown;
    apiUrl?: string;
    repoUrl?: string;
    today?: string;
    path?: string;
  };

  // Async, so an HTTP server in this process can answer the child.
  async function run(args: string[], options: RunOptions = {}) {
    const { api = lineup, repoUrl = repo, today = "2026-12-03", path = script } = options;
    const apiUrl =
      options.apiUrl ?? `data:application/json,${encodeURIComponent(JSON.stringify(api))}`;
    const child = spawn(process.execPath, [path, ...args], {
      env: {
        PATH: process.env.PATH,
        LIFECYCLE_API_URL: apiUrl,
        LIFECYCLE_REPO_URL: repoUrl,
        LIFECYCLE_TODAY: today,
      },
    });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    const exit = new Promise<number | null>((done) => {
      child.on("close", done);
    });
    const [stdout, stderr, status] = await Promise.all([
      readAll(child.stdout),
      readAll(child.stderr),
      exit,
    ]);
    return { status, stdout, stderr };
  }

  it("prints the previous stream from the API and the branches", async () => {
    const result = await run(["previous-y-stream", "2.3"]);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "2.2\n");
  });

  it("falls back to the branches when the API is unusable", async () => {
    const result = await run(["previous-y-stream", "2.1"], { api: { error: "maintenance" } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "1.10\n");
    assert.match(result.stderr, /returned no RHDH versions/u);
  });

  it("takes a stream from the API whose branch is gone", async () => {
    const api = response(supported("1.8", "2025-11-11", "2026-03-11", "2026-06-10"));
    const result = await run(["previous-y-stream", "1.9"], { api });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "1.8\n");
  });

  it("fails previous-y-stream when git fails, so a cut stream cannot be skipped", async () => {
    const result = await run(["previous-y-stream", "2.3"], { repoUrl: join(repo, "missing") });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /cannot list release branches/u);
  });

  it("fails active-branches when git fails", async () => {
    assert.equal((await run(["active-branches"], { repoUrl: join(repo, "missing") })).status, 1);
  });

  it("fails when no source knows an older stream", async () => {
    const result = await run(["previous-y-stream", "1.9"]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /before 1\.9/u);
  });

  it("lists active branches and reports EOL through the exit code", async () => {
    assert.equal(
      (await run(["active-branches"])).stdout,
      "release-1.10 release-2.1 release-2.2 main\n",
    );
    assert.equal((await run(["is-eol", "1.9"])).status, 0);
    assert.equal((await run(["is-eol", "2.1"])).status, 1);
  });

  it("keeps every branch, and calls nothing EOL, without the API", async () => {
    const api = { error: "maintenance" };
    const branches = await run(["active-branches"], { api });
    assert.equal(branches.status, 0, branches.stderr);
    assert.equal(branches.stdout, "release-1.9 release-1.10 release-2.1 release-2.2 main\n");
    assert.match(branches.stderr, /keeping every release branch/u);
    assert.equal((await run(["is-eol", "1.9"], { api })).status, 1);
  });

  it("retries a 503 from the API", async () => {
    const server = await serve([503]);
    try {
      assert.equal((await run(["is-eol", "1.9"], { apiUrl: server.url })).status, 0);
      assert.equal(server.requests(), 2);
    } finally {
      await server.close();
    }
  });

  it("does not retry a 404", async () => {
    const server = await serve([404]);
    try {
      const result = await run(["is-eol", "1.9"], { apiUrl: server.url });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /HTTP 404/u);
      assert.equal(server.requests(), 1);
    } finally {
      await server.close();
    }
  });

  it("gives up after 3 attempts, retrying 429 and 5xx", async () => {
    const server = await serve([429, 503, 503]);
    try {
      const result = await run(["is-eol", "1.9"], { apiUrl: server.url });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /HTTP 503/u);
      assert.equal(server.requests(), 3);
    } finally {
      await server.close();
    }
  });

  it("does not retry a payload that is not JSON", async () => {
    const server = await serve([], "<html>");
    try {
      assert.equal((await run(["is-eol", "1.9"], { apiUrl: server.url })).status, 1);
      assert.equal(server.requests(), 1);
    } finally {
      await server.close();
    }
  });

  it("runs through a symlink", async () => {
    const directory = mkdtempSync(join(tmpdir(), "rhdh-lifecycle-link-"));
    try {
      const link = join(directory, "lifecycle.ts");
      symlinkSync(script, link);
      const result = await run(["previous-y-stream", "2.3"], { path: link });
      assert.equal(result.stdout, "2.2\n", result.stderr);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("uses today's date when LIFECYCLE_TODAY is empty", async () => {
    const api = response(supported("1.9", "1999-01-01", "1999-06-01", "2000-01-01"));
    assert.equal((await run(["is-eol", "1.9"], { api, today: "" })).status, 0);
  });

  it("exits 2 on bad input", async () => {
    assert.equal((await run(["is-eol", "1.9.1"])).status, 2);
    assert.equal((await run(["is-eol", "1.9"], { today: "12/03/2026" })).status, 2);
    assert.equal((await run(["is-eol", "1.9"], { today: "2026-12-03T00:00" })).status, 2);
    assert.equal((await run(["is-eol"])).status, 2);
    assert.equal((await run(["nope"])).status, 2);
  });
});
