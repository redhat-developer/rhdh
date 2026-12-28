import { test, expect } from "@support/coverage/test";

import { expectVisualMatch, parkPointer } from "../support/visual/screenshot";
import { describeInBothThemes } from "../support/visual/themes";

// The header and the top of the page under it: enough to see a menu that
// overlaps, or hides behind, the header (RHDHBUGS-2935, RHDHBUGS-379).
const HEADER_REGION_HEIGHT = 260;

const MENUS = [
  { button: "Application launcher", screen: "app-launcher" },
  { button: "Settings", screen: "profile-menu" },
] as const;

describeInBothThemes("global header", "core", (colorScheme) => {
  for (const { button, screen } of MENUS) {
    test(`${screen} open`, async ({ guestPage }) => {
      // The home page card under the clipped region loads after the header.
      await expect(guestPage.getByText("Explore Templates")).toBeVisible();
      await guestPage.getByRole("button", { name: button, exact: true }).click();
      await expect(guestPage.getByRole("menu")).toBeVisible();
      await parkPointer(guestPage);

      await expectVisualMatch(guestPage, `header-${screen}-${colorScheme}.png`, {
        clip: {
          x: 0,
          y: 0,
          width: guestPage.viewportSize()?.width ?? 0,
          height: HEADER_REGION_HEIGHT,
        },
      });
    });
  }
});
