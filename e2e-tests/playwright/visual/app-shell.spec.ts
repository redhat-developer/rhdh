import { test, expect, type Page } from "@support/coverage/test";

import { resolveLocale } from "../e2e/localization/locale";
import { signInAsGuest } from "../support/auth/guest-auth";
import { getRhdhSidebarDrawer } from "../support/navigation/rhdh-sidebar-adapter";
import { expectVisualMatch } from "../support/visual/screenshot";

// Backstage keeps the sidebar pin in localStorage; unpinned renders collapsed.
async function seedSidebarPinned(page: Page, pinned: boolean): Promise<void> {
  await page.addInitScript((value) => {
    window.localStorage.setItem("sidebarPinState", value);
  }, String(pinned));
}

// Keep the pointer off the sidebar, which expands on hover.
async function parkPointer(page: Page): Promise<void> {
  const viewport = page.viewportSize();
  await page.mouse.move((viewport?.width ?? 1280) - 1, (viewport?.height ?? 800) - 1);
}

test.describe("Visual regression: app shell", () => {
  test.beforeAll(() => {
    test.info().annotations.push({
      type: "component",
      description: "core",
    });
  });

  for (const colorScheme of ["light", "dark"] as const) {
    test.describe(`${colorScheme} theme`, () => {
      // No theme is stored for a new session, so the app follows prefers-color-scheme.
      test.use({ colorScheme });

      test("404 page", async ({ guestPage }) => {
        await guestPage.goto("/this-page-does-not-exist");
        await expect(guestPage.getByTestId("error")).toContainText("404");
        await parkPointer(guestPage);

        await expectVisualMatch(guestPage, `not-found-${colorScheme}.png`);
      });

      for (const pinned of [true, false]) {
        const state = pinned ? "expanded" : "collapsed";

        test(`sidebar ${state}`, async ({ page, locale }) => {
          await seedSidebarPinned(page, pinned);
          await signInAsGuest(page, { locale: resolveLocale(locale) });
          await parkPointer(page);

          await expectVisualMatch(page, `sidebar-${state}-${colorScheme}.png`, {
            target: getRhdhSidebarDrawer(page),
          });
        });
      }
    });
  }
});
