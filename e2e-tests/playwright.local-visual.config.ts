import { defineConfig } from "@playwright/test";

import base from "./playwright.local.config";
import { harnessReporters, isCI } from "./playwright/support/local-harness-servers";

/**
 * Visual regression on the cluster-free harness (RHIDP-16227).
 *
 *   yarn --cwd e2e-tests e2e:local:visual:container   # local, browser in the CI image
 *   yarn --cwd e2e-tests e2e:local:visual             # CI (already in that image)
 *
 * Baselines are only meaningful when rendered by the browser CI uses: the
 * pinned Playwright image of .github/workflows/e2e-cluster-free.yaml. Outside
 * CI the browser must run in that image (local-harness/visual-browser.sh sets
 * PW_TEST_CONNECT_WS_ENDPOINT); a host browser renders different fonts.
 */

const remoteBrowser = process.env.PW_TEST_CONNECT_WS_ENDPOINT;
if (!isCI && (remoteBrowser === undefined || remoteBrowser === "")) {
  throw new Error(
    "Visual tests must render in the pinned CI browser image. Run them through " +
      "`yarn e2e:local:visual:container` (local-harness/visual-browser.sh).",
  );
}

export default defineConfig({
  ...base,
  testDir: "./playwright/visual",
  testMatch: ["**/*.spec.ts"],
  grep: undefined,
  // A retry would hide exactly the flake this suite has to prove absent.
  retries: 0,
  reporter: harnessReporters("local-visual"),
  // No {platform} suffix: one platform (the pinned image) renders every baseline.
  snapshotPathTemplate: "{testDir}/__screenshots__/{testFilePath}/{arg}{ext}",
  use: {
    ...base.use,
    viewport: { width: 1280, height: 800 },
    // The browser in the container reaches the host dev servers through the client.
    connectOptions:
      remoteBrowser === undefined || remoteBrowser === ""
        ? undefined
        : { wsEndpoint: remoteBrowser, exposeNetwork: "<loopback>" },
  },
  expect: {
    ...base.expect,
    toHaveScreenshot: {
      animations: "disabled",
      caret: "hide",
      scale: "css",
      stylePath: "./playwright/visual/screenshot.css",
    },
  },
});
