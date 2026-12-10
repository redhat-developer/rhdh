import { test, expect } from "@support/coverage/test";

import { expectVisualMatch, parkPointer } from "../support/visual/screenshot";
import { describeInBothThemes } from "../support/visual/themes";
import { gotoWhenIngested } from "../support/visual/wait";

// Prebuilt site from local-harness/visual-techdocs: one page with a long table of
// contents next to the reader's navigation (RHDHBUGS-3461).
const DOCS_PAGE = "/docs/default/component/payments-api";

describeInBothThemes("TechDocs", "techdocs", (colorScheme) => {
  test("page with a long table of contents", async ({ guestPage }) => {
    // The last table of contents entry: the whole page has rendered.
    await gotoWhenIngested(guestPage, DOCS_PAGE, (page) => [
      page
        .getByRole("navigation", { name: "Table of contents" })
        .getByRole("link", { name: "Support", exact: true }),
    ]);
    // The reader places the table of contents after the page renders; until then
    // it can sit over the header. Both columns start level once it is placed.
    const top = async (name: string): Promise<number> =>
      (await guestPage.getByRole("navigation", { name, exact: true }).boundingBox())?.y ??
      Number.NaN;
    await expect
      .poll(async () => Math.abs((await top("Table of contents")) - (await top("Navigation"))))
      .toBeLessThan(2);
    await parkPointer(guestPage);

    await expectVisualMatch(guestPage, `techdocs-long-toc-${colorScheme}.png`);
  });
});
