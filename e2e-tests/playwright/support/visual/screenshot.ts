import { expect, type Locator, type Page } from "@playwright/test";

// Content that changes between runs without a layout change; masked everywhere.
// MUI gives avatars and badges no role or test id, so classes are the only hook.
function dynamicContentMasks(page: Page): Locator[] {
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

/**
 * Waits for webfonts and eager images so the first paint is not captured.
 * Bounded: a lazy or stalled image must not hang the test; toHaveScreenshot
 * still waits for two identical frames afterwards.
 */
async function waitForStablePaint(page: Page): Promise<void> {
  await page.evaluate(async (timeoutMs) => {
    const images = [...document.images]
      .filter((image) => !image.complete && image.loading !== "lazy")
      .map(
        (image) =>
          new Promise((resolve) => {
            image.addEventListener("load", resolve, { once: true });
            image.addEventListener("error", resolve, { once: true });
          }),
      );
    await Promise.race([
      Promise.all([document.fonts.ready, ...images]),
      new Promise((resolve) => {
        setTimeout(resolve, timeoutMs);
      }),
    ]);
  }, 10_000);
}

/** Moves the pointer to the bottom-right corner, off anything that reacts to hover. */
export async function parkPointer(page: Page): Promise<void> {
  const viewport = page.viewportSize();
  await page.mouse.move((viewport?.width ?? 1280) - 1, (viewport?.height ?? 800) - 1);
}

/** A region of the viewport, in CSS pixels. */
export type Clip = { x: number; y: number; width: number; height: number };

/**
 * Compares `target` (default: the viewport, or its `clip` region) to the
 * committed baseline `name`.
 */
export async function expectVisualMatch(
  page: Page,
  name: string,
  options: { target?: Locator; clip?: Clip } = {},
): Promise<void> {
  await waitForStablePaint(page);
  const mask = dynamicContentMasks(page);
  if (options.target === undefined) {
    await expect(page).toHaveScreenshot(name, { mask, clip: options.clip });
  } else {
    await expect(options.target).toHaveScreenshot(name, { mask });
  }
}
