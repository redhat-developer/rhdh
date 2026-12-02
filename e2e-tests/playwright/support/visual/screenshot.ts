import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Content that changes between runs without a layout change. Masked in every
 * visual assertion, so a spec never needs its own ad-hoc mask for these.
 */
export function dynamicContentMasks(page: Page): Locator[] {
  return [
    // timestamps and relative dates
    page.locator("time"),
    page.locator("[datetime]"),
    // avatars (images or initials)
    page.locator(".MuiAvatar-root"),
    // counters (notifications, badges)
    page.locator(".MuiBadge-badge"),
  ];
}

/** Waits for webfonts and pending images so the first paint is not captured. */
async function waitForStablePaint(page: Page): Promise<void> {
  await page.waitForLoadState("networkidle");
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(
      [...document.images]
        .filter((image) => !image.complete)
        .map(
          (image) =>
            new Promise((resolve) => {
              image.addEventListener("load", resolve, { once: true });
              image.addEventListener("error", resolve, { once: true });
            }),
        ),
    );
  });
}

/**
 * Compares `target` (the whole viewport by default) to the committed baseline
 * `name`, masking dynamic content. Comparison options live in
 * playwright.local-visual.config.ts.
 */
export async function expectVisualMatch(
  page: Page,
  name: string,
  options: { target?: Locator; mask?: Locator[] } = {},
): Promise<void> {
  await waitForStablePaint(page);
  const mask = [...dynamicContentMasks(page), ...(options.mask ?? [])];
  if (options.target === undefined) {
    await expect(page).toHaveScreenshot(name, { mask });
  } else {
    await expect(options.target).toHaveScreenshot(name, { mask });
  }
}
