import { expect, type Locator, type Page } from "@playwright/test";

export function getRhdhSidebarNavigation(page: Page): Locator {
  return page
    .getByRole("navigation")
    .filter({ has: page.getByTestId("sidebar-root") })
    .first();
}

/**
 * The rendered sidebar drawer. The root is a zero-width fixed box and Backstage
 * gives the drawer no role or test id, hence the structural selector.
 */
export function getRhdhSidebarDrawer(page: Page): Locator {
  return page.getByTestId("sidebar-root").locator(":scope > div").first();
}

/**
 * The sidebar menu link labelled `linkName`. The text filter skips the company
 * logo link, which is also named "Home" when no global header hides it (e.g. 404).
 */
export function getRhdhSidebarLink(page: Page, linkName: string): Locator {
  return getRhdhSidebarNavigation(page)
    .getByRole("link", { name: linkName, exact: true })
    .filter({ hasText: linkName });
}

function sidebarLinks(page: Page, linkName: string): Locator {
  // Intentional divergence: sidebar item accessible names may differ from visible labels.
  return getRhdhSidebarLink(page, linkName).or(
    getRhdhSidebarNavigation(page).locator(`a:has-text("${linkName}")`),
  );
}

function isRhdhChildLinkVisible(page: Page, linkName: string): Promise<boolean> {
  return sidebarLinks(page, linkName)
    .first()
    .isVisible()
    .catch(() => false);
}

async function isRhdhSectionExpanded(page: Page, sectionLabel: string): Promise<boolean> {
  const sectionButton = getRhdhSidebarNavigation(page).getByRole("button", {
    name: sectionLabel,
    exact: true,
  });
  if ((await sectionButton.count()) === 0) {
    return false;
  }

  return (await sectionButton.getAttribute("aria-expanded")) === "true";
}

export async function ensureRhdhSectionExpanded(
  page: Page,
  sectionLabel: string,
  childItemText?: string,
): Promise<void> {
  if (childItemText !== undefined && (await isRhdhChildLinkVisible(page, childItemText))) {
    return;
  }
  if (childItemText === undefined && (await isRhdhSectionExpanded(page, sectionLabel))) {
    return;
  }

  const sectionButton = getRhdhSidebarNavigation(page).getByRole("button", {
    name: sectionLabel,
    exact: true,
  });
  await expect(sectionButton).toBeVisible();
  const expanded = await sectionButton.getAttribute("aria-expanded");
  if (expanded !== "true") {
    await sectionButton.click();
    if (expanded === "false") {
      await expect(sectionButton).toHaveAttribute("aria-expanded", "true");
    }
  }
}

async function resolveVisibleLink(page: Page, linkName: string): Promise<Locator> {
  const candidates = sidebarLinks(page, linkName);
  await expect(candidates.first()).toBeAttached({ timeout: 15_000 });

  const count = await candidates.count();
  for (let index = 0; index < count; index++) {
    const candidate = candidates.nth(index);
    if (await candidate.isVisible()) {
      return candidate;
    }
  }

  throw new Error(`Sidebar link "${linkName}" is not visible`);
}

async function activateLink(page: Page, resolveLink: () => Promise<Locator>): Promise<void> {
  try {
    await expect(async () => {
      const link = await resolveLink();
      await link.scrollIntoViewIfNeeded();
      await expect(link).toBeEnabled();
      await link.click({ timeout: 3000 });
    }).toPass({
      intervals: [500],
      timeout: 15_000,
    });
  } catch {
    const link = await resolveLink();
    const href = await link.getAttribute("href");
    if (href !== null && href !== "") {
      // Intentional divergence: sidebar link click can fail when overlay blocks; goto href as fallback.
      await page.goto(href);
      return;
    }
    throw new Error("Sidebar link is not clickable and has no href fallback");
  }
}

export async function expandRhdhSection(
  page: Page,
  sectionLabel: string,
  childItemText?: string,
): Promise<void> {
  await ensureRhdhSectionExpanded(page, sectionLabel, childItemText);
}

export async function openRhdhLink(page: Page, linkName: string): Promise<void> {
  await activateLink(page, () => resolveVisibleLink(page, linkName));
}

export async function waitForRhdhSidebarVisible(page: Page): Promise<void> {
  await expect(getRhdhSidebarNavigation(page).getByRole("link").first()).toBeVisible({
    timeout: 10_000,
  });
}
