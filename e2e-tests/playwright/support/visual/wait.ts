import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Opens `path` until `ready` shows. Catalog pages do not refresh by themselves,
 * and the harness may still be ingesting the visual entities on the first load.
 */
export async function gotoWhenIngested(
  page: Page,
  path: string,
  ready: (page: Page) => Locator[],
): Promise<void> {
  await expect(async () => {
    await page.goto(path);
    for (const locator of ready(page)) {
      await expect(locator).toBeVisible({ timeout: 15_000 });
    }
  }).toPass({ timeout: 60_000 });
}
