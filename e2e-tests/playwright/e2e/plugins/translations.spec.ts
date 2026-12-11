import { expect, test } from "@support/coverage/test";

import { backendUrl, frontendUrl } from "../../support/local-harness-servers";
import { SettingsPage } from "../../support/pages/settings-page";
import { TranslationsPage } from "../../support/pages/translations-page";

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Covers the in-tree translations foundation debug page (`/translations`).
 * Unit tests for the plugin stay colocated under plugins/translations (*.test.ts).
 */
test.describe("Translations plugin debug page", { tag: "@layer3-equivalent" }, () => {
  test.beforeAll(() => {
    test.info().annotations.push({
      type: "component",
      description: "plugins",
    });
  });

  test(
    "serves JSON catalogs from /api/translations",
    { tag: "@cluster-free-capable" },
    async ({ request, baseURL }) => {
      // Local harness: UI on :3000, API on :7007 (discovery uses backend.baseUrl).
      // Cluster: single origin — relative /api/translations is enough.
      // packages/app only proxies /healthcheck; do not rely on webpack /api proxy.
      const translationsUrl =
        baseURL === frontendUrl ? `${backendUrl}/api/translations` : "/api/translations";
      const response = await request.get(translationsUrl);
      expect(response.ok()).toBeTruthy();
      expect(response.headers()["content-type"] ?? "").toMatch(/json/iu);
      const body: unknown = await response.json();
      expect(isJsonObject(body)).toBeTruthy();
      if (isJsonObject(body)) {
        expect(Object.keys(body).length).toBeGreaterThan(0);
      }
    },
  );

  test(
    "loads the translations debug page for a guest user",
    { tag: "@cluster-free-capable" },
    async ({ guestPage }) => {
      const translationsPage = new TranslationsPage(guestPage);
      await translationsPage.open();
      await translationsPage.verifyPageLoaded();
    },
  );

  test(
    "updates the translations page when switching language to French",
    { tag: "@cluster-free-capable" },
    async ({ guestPage }) => {
      const settingsPage = new SettingsPage(guestPage);
      await settingsPage.open();
      await settingsPage.openLanguageSelect();
      await settingsPage.selectLanguage("Français");
      await settingsPage.verifySelectedLanguage("Français");

      const translationsPage = new TranslationsPage(guestPage);
      await translationsPage.open();
      await translationsPage.verifyFrenchPageLoaded();
    },
  );
});
