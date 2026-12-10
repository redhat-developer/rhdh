import { test, expect } from "@support/coverage/test";

import { resolveLocale } from "../e2e/localization/locale";
import { signInAsGuest } from "../support/auth/guest-auth";
import { expectVisualMatch, parkPointer } from "../support/visual/screenshot";

// Prebuilt site from local-harness/visual-techdocs: one page with a long table of
// contents next to the reader's navigation (RHDHBUGS-3461).
const DOCS_PAGE = "/docs/default/component/payments-api";

test.describe("Visual regression: TechDocs", () => {
  test.beforeAll(() => {
    test.info().annotations.push({
      type: "component",
      description: "techdocs",
    });
  });

  for (const colorScheme of ["light", "dark"] as const) {
    test.describe(`${colorScheme} theme`, () => {
      test.use({ colorScheme });

      test("page with a long table of contents", async ({ page, locale }) => {
        await signInAsGuest(page, { locale: resolveLocale(locale) });
        // Same reason as the catalog spec: the entity may not be ingested yet.
        await expect(async () => {
          await page.goto(DOCS_PAGE);
          // The last entry of the table of contents: the whole page has rendered.
          const toc = page.getByRole("navigation", { name: "Table of contents" });
          await expect(toc.getByRole("link", { name: "Support", exact: true })).toBeVisible({
            timeout: 30_000,
          });
        }).toPass({ timeout: 90_000 });
        await parkPointer(page);

        await expectVisualMatch(page, `techdocs-long-toc-${colorScheme}.png`);
      });
    });
  }
});
