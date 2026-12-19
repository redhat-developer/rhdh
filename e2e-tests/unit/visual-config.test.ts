import { readFileSync } from "node:fs";

import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

async function loadConfig() {
  vi.resetModules();
  return (await import("../playwright.local-visual.config")).default;
}

/** The catalog.locations array of an app-config file, relative to this test. */
function catalogLocations(path: string): unknown[] {
  const config: unknown = parse(readFileSync(new URL(path, import.meta.url), "utf8"));
  const catalog = isRecord(config) ? config.catalog : undefined;
  return isRecord(catalog) && Array.isArray(catalog.locations) ? catalog.locations : [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("playwright.local-visual.config", () => {
  it("refuses a local run without the pinned remote browser", async () => {
    vi.stubEnv("CI", "");
    vi.stubEnv("PW_TEST_CONNECT_WS_ENDPOINT", "");
    await expect(loadConfig()).rejects.toThrow("pinned CI browser image");
  });

  it("connects to the remote browser and lets it reach the host servers", async () => {
    vi.stubEnv("CI", "");
    vi.stubEnv("PW_TEST_CONNECT_WS_ENDPOINT", "ws://127.0.0.1:3333/");
    const config = await loadConfig();
    expect(config.use?.connectOptions).toEqual({
      wsEndpoint: "ws://127.0.0.1:3333/",
      exposeNetwork: "<loopback>",
    });
  });

  it("never retries, never writes baselines implicitly and keeps one baseline per screen", async () => {
    vi.stubEnv("CI", "true");
    vi.stubEnv("PW_TEST_CONNECT_WS_ENDPOINT", "");
    const config = await loadConfig();
    expect(config.use?.connectOptions).toBeUndefined();
    expect(config.retries).toBe(0);
    expect(config.updateSnapshots).toBe("none");
    expect(config.snapshotPathTemplate).not.toContain("{platform}");
  });

  it("starts its own servers with the visual catalog and TechDocs config last", async () => {
    vi.stubEnv("CI", "true");
    const config = await loadConfig();
    const servers = Array.isArray(config.webServer) ? config.webServer : [];
    expect(servers).toHaveLength(2);
    for (const server of servers) {
      expect(server.command).toMatch(
        /--config \.\.\/\.\.\/app-config\.local-e2e\.yaml --config \.\.\/\.\.\/e2e-tests\/local-harness\/app-config\.visual\.yaml$/u,
      );
      expect(server.reuseExistingServer).toBe(false);
    }
  });

  it("keeps every catalog location of the E2E overlay, which it replaces", () => {
    const e2e = catalogLocations("../../app-config.local-e2e.yaml");
    const visual = catalogLocations("../local-harness/app-config.visual.yaml");
    expect(e2e.length).toBeGreaterThan(0);
    expect(visual).toEqual(expect.arrayContaining(e2e));
  });
});
