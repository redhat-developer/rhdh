import { test } from "@support/coverage/test";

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
    await parkPointer(guestPage);

    await expectVisualMatch(guestPage, `techdocs-long-toc-${colorScheme}.png`);
  });
});
