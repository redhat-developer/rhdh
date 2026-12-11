import { test, expect } from "@support/coverage/test";

import { expectVisualMatch, parkPointer } from "../support/visual/screenshot";
import { describeInBothThemes } from "../support/visual/themes";
import { gotoWhenIngested } from "../support/visual/wait";

// Entities from local-harness/visual-catalog-entities.yaml: two of the four
// components are services, owned by different groups.
const SERVICES = ["payments-api", "invoice-worker"];
const FILTERED =
  "/catalog?filters%5Bkind%5D=component&filters%5Btype%5D=service&filters%5Buser%5D=all";

describeInBothThemes("catalog", "catalog", (colorScheme) => {
  test("index with filters applied", async ({ guestPage }) => {
    await gotoWhenIngested(guestPage, FILTERED, (page) =>
      SERVICES.map((name) => page.getByRole("link", { name, exact: true })),
    );
    await expect(guestPage.getByRole("link", { name: "checkout-web", exact: true })).toBeHidden();
    await parkPointer(guestPage);

    await expectVisualMatch(guestPage, `catalog-filtered-${colorScheme}.png`);
  });
});
