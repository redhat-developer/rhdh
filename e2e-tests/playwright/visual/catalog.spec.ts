import { test, expect } from "@support/coverage/test";

import { resolveLocale } from "../e2e/localization/locale";
import { signInAsGuest } from "../support/auth/guest-auth";
import { expectVisualMatch, parkPointer } from "../support/visual/screenshot";

// Entities from local-harness/visual-catalog-entities.yaml: two of the four
// components are services, owned by different groups.
const SERVICES = ["payments-api", "invoice-worker"];
const FILTERED =
  "/catalog?filters%5Bkind%5D=component&filters%5Btype%5D=service&filters%5Buser%5D=all";

test.describe("Visual regression: catalog", () => {
  test.beforeAll(() => {
    test.info().annotations.push({
      type: "component",
      description: "catalog",
    });
  });

  for (const colorScheme of ["light", "dark"] as const) {
    test.describe(`${colorScheme} theme`, () => {
      test.use({ colorScheme });

      test("index with filters applied", async ({ page, locale }) => {
        await signInAsGuest(page, { locale: resolveLocale(locale) });
        // The catalog page does not refresh on its own, and ingestion of the file
        // location can finish after the first load: reload until both rows show.
        await expect(async () => {
          await page.goto(FILTERED);
          for (const name of SERVICES) {
            await expect(page.getByRole("link", { name, exact: true })).toBeVisible({
              timeout: 5_000,
            });
          }
        }).toPass({ timeout: 60_000 });
        await expect(page.getByRole("link", { name: "checkout-web", exact: true })).toBeHidden();
        await parkPointer(page);

        await expectVisualMatch(page, `catalog-filtered-${colorScheme}.png`);
      });
    });
  }
});
