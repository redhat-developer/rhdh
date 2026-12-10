import { defineConfig } from "@playwright/test";

import base from "./playwright.local.config";
import {
  backendWebServer,
  frontendWebServer,
  harnessReporters,
  isCI,
} from "./playwright/support/local-harness-servers";

// Visual regression (RHIDP-16227). Baselines come from the CI image's browser, so
// outside CI a remote browser is required (local-harness/visual-browser.sh).
const endpoint = process.env.PW_TEST_CONNECT_WS_ENDPOINT;
const remoteBrowser = endpoint === undefined || endpoint === "" ? undefined : endpoint;
if (!isCI && remoteBrowser === undefined) {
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
  // Never write a missing baseline implicitly; only --update-snapshots renders one.
  updateSnapshots: "none",
  reporter: harnessReporters("local-visual"),
  // Own servers: the backend adds the catalog entities the catalog screens show.
  webServer: [
    backendWebServer({ reuseExistingServer: false }, [
      "e2e-tests/local-harness/app-config.visual.yaml",
    ]),
    frontendWebServer({ reuseExistingServer: false }),
  ],
  // No {platform} suffix: one platform (the pinned image) renders every baseline.
  snapshotPathTemplate: "{testDir}/__screenshots__/{testFilePath}/{arg}{ext}",
  use: {
    ...base.use,
    viewport: { width: 1280, height: 800 },
    // The browser in the container reaches the host dev servers through the client.
    connectOptions:
      remoteBrowser === undefined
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
