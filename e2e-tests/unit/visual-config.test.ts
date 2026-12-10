import { afterEach, describe, expect, it, vi } from "vitest";

async function loadConfig() {
  vi.resetModules();
  return (await import("../playwright.local-visual.config")).default;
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

  it("starts its own backend with the visual catalog and TechDocs config last", async () => {
    vi.stubEnv("CI", "true");
    const config = await loadConfig();
    const servers = Array.isArray(config.webServer) ? config.webServer : [];
    const backend = servers.find((server) => server.cwd === "../packages/backend");
    expect(backend?.reuseExistingServer).toBe(false);
    expect(backend?.command).toMatch(
      /--config \.\.\/\.\.\/app-config\.local-e2e\.yaml --config \.\.\/\.\.\/e2e-tests\/local-harness\/app-config\.visual\.yaml$/u,
    );
    expect(servers.every((server) => server.reuseExistingServer === false)).toBe(true);
  });
});
