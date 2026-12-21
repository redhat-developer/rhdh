import { expect, type Page } from "@playwright/test";

export class TranslationsPage {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async open(): Promise<void> {
    await this.page.goto("/translations");
  }

  async verifyPageLoaded(): Promise<void> {
    await expect(
      this.page.getByRole("heading", { name: "Translations", exact: true }),
    ).toBeVisible();
    await expect(
      this.page.getByRole("button", {
        name: "Download default translations (English)",
      }),
    ).toBeVisible();
    await expect(this.page.getByText(/Loaded translations \(\d+\)/u)).toBeVisible();
  }

  async verifyFrenchPageLoaded(): Promise<void> {
    await expect(
      this.page.getByRole("heading", { name: "Traductions", exact: true }),
    ).toBeVisible();
    await expect(
      this.page.getByRole("button", {
        name: "Télécharger les traductions par défaut (anglais)",
      }),
    ).toBeVisible();
  }
}
