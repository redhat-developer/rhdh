import { test, expect, type Page } from "@support/coverage/test";

import { resolveLocale } from "../e2e/localization/locale";
import { signInAsGuest } from "../support/auth/guest-auth";
import { getRhdhSidebarDrawer } from "../support/navigation/rhdh-sidebar-adapter";
import { expectVisualMatch, parkPointer } from "../support/visual/screenshot";
import { describeInBothThemes } from "../support/visual/themes";

// Backstage keeps the sidebar pin in localStorage; unpinned renders collapsed.
async function seedSidebarPinned(page: Page, pinned: boolean): Promise<void> {
  await page.addInitScript((value) => {
    window.localStorage.setItem("sidebarPinState", value);
  }, String(pinned));
}

describeInBothThemes("app shell", "core", (colorScheme) => {
  test("404 page", async ({ guestPage }) => {
    await guestPage.goto("/this-page-does-not-exist");
    await expect(guestPage.getByTestId("error")).toContainText("404");
    await parkPointer(guestPage);

    await expectVisualMatch(guestPage, `not-found-${colorScheme}.png`);
  });

  for (const pinned of [true, false]) {
    const state = pinned ? "expanded" : "collapsed";

    // Signs in by hand: the pin state must be seeded before the first load.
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
