import { test, expect } from "@support/coverage/test";

import { resolveLocale } from "../e2e/localization/locale";
import { signInAsGuest } from "../support/auth/guest-auth";
import { expectVisualMatch, parkPointer } from "../support/visual/screenshot";

// The header and the top of the page under it: enough to see a menu that
// overlaps, or hides behind, the header (RHDHBUGS-2935, RHDHBUGS-379).
const HEADER_REGION_HEIGHT = 260;

const MENUS = [
  { button: "Application launcher", screen: "app-launcher" },
  { button: "Settings", screen: "profile-menu" },
] as const;

test.describe("Visual regression: global header", () => {
  test.beforeAll(() => {
    test.info().annotations.push({
      type: "component",
      description: "core",
    });
  });

  for (const colorScheme of ["light", "dark"] as const) {
    test.describe(`${colorScheme} theme`, () => {
      test.use({ colorScheme });

      for (const { button, screen } of MENUS) {
        test(`${screen} open`, async ({ page, locale }) => {
          await signInAsGuest(page, { locale: resolveLocale(locale) });
          await page.getByRole("button", { name: button, exact: true }).click();
          await expect(page.getByRole("menu")).toBeVisible();
          await parkPointer(page);

          await expectVisualMatch(page, `header-${screen}-${colorScheme}.png`, {
            clip: {
              x: 0,
              y: 0,
              width: page.viewportSize()?.width ?? 0,
              height: HEADER_REGION_HEIGHT,
            },
          });
        });
      }
    });
  }
});
