import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("../local-harness/visual-browser.sh", import.meta.url));
const pinned =
  "mcr.microsoft.com/playwright:v1.62.1-noble@sha256:dcc5531e97840b9b5e794f2814476b21571c5124a3fca2267d73041f56e7580e";
let root: string;

// Mirrors the repository layout the script resolves its workflow from.
function workflow(image: string) {
  writeFileSync(
    join(root, ".github/workflows/e2e-cluster-free.yaml"),
    `jobs:\n  e2e:\n    container:\n      image: ${image}\n`,
  );
}

function stub(name: string, body: string) {
  writeFileSync(join(root, "bin", name), `#!/bin/bash\n${body}\n`, { mode: 0o700 });
}

function events(): string[] {
  try {
    return readFileSync(join(root, "events"), "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

function run(args: string[], { arch = "x86_64", serverUp = true } = {}) {
  stub("uname", `echo ${arch}`);
  stub("curl", serverUp ? "exit 0" : "exit 7");
  return spawnSync(
    "/bin/bash",
    [join(root, "e2e-tests/local-harness/visual-browser.sh"), ...args],
    {
      env: {
        PATH: `${join(root, "bin")}:${process.env.PATH}`,
        HOME: root,
        CONTAINER_ENGINE: join(root, "bin", "engine"),
        EVENTS: join(root, "events"),
      },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "rhdh-visual-browser-"));
  for (const directory of ["bin", ".github/workflows", "e2e-tests/local-harness"]) {
    mkdirSync(join(root, directory), { recursive: true });
  }
  copyFileSync(script, join(root, "e2e-tests/local-harness/visual-browser.sh"));
  stub("engine", 'echo "engine $*" >> "$EVENTS"');
  stub("yarn", 'echo "yarn $* endpoint=$PW_TEST_CONNECT_WS_ENDPOINT" >> "$EVENTS"');
  stub("sleep", ":");
  workflow(pinned);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("visual-browser.sh", () => {
  it("serves the browser from the workflow's pinned image and runs the visual config", () => {
    const result = run(["--grep", "404"]);
    expect(result.status).toBe(0);
    const [start, test, cleanup] = events();
    expect(start).toContain("--platform linux/amd64");
    expect(start).toContain(`mcr.microsoft.com/playwright@${pinned.split("@")[1]}`);
    expect(start).toContain("npx -y playwright@1.62.1 run-server");
    expect(test).toBe(
      "yarn playwright test --config=playwright.local-visual.config.ts --grep 404 endpoint=ws://127.0.0.1:3333/",
    );
    expect(cleanup).toMatch(/^engine rm -f rhdh-visual-browser-/u);
  });

  it.each([["--update-snapshots"], ["--update-snapshots=changed"], ["-u"]])(
    "refuses %s on arm64, whose renders may differ from CI",
    (flag) => {
      const result = run([flag], { arch: "arm64" });
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("take baselines from the CI artifact");
      expect(events().filter((line) => line.includes(" run "))).toEqual([]);
    },
  );

  it("allows a refresh on amd64 and compares on arm64", () => {
    expect(run(["--update-snapshots"]).status).toBe(0);
    expect(run([], { arch: "arm64" }).status).toBe(0);
  });

  it("rejects an image that is not pinned by digest", () => {
    workflow("mcr.microsoft.com/playwright:v1.62.1-noble");
    const result = run([]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("is not pinned by digest");
    expect(events()).toEqual([]);
  });

  it("rejects an image tag without a Playwright version", () => {
    workflow(`mcr.microsoft.com/playwright:latest@${pinned.split("@")[1]}`);
    const result = run([]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("cannot read the Playwright version");
  });

  it("fails with the container logs when the browser server never answers", () => {
    const result = run([], { serverUp: false });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("did not answer on port 3333");
    expect(events().some((line) => line.startsWith("engine logs "))).toBe(true);
    expect(events().some((line) => line.startsWith("yarn "))).toBe(false);
  });
});
