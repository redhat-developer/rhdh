import { test, expect } from "@playwright/test";
import { UIhelper } from "../../utils/ui-helper";
import { Common } from "../../utils/common";

test.describe("Verify TLS configuration with external PostgreSQL DB", () => {
  test.beforeAll(async () => {
    test.info().annotations.push(
      {
        type: "component",
        description: "data-management",
      },
      {
        type: "namespace",
        description: process.env.NAME_SPACE_RBAC || "showcase-rbac",
      },
    );
  });

  test("Verify successful DB connection", async ({ page }) => {
    const uiHelper = new UIhelper(page);
    const common = new Common(page);
    await common.loginAsKeycloakUser(
      process.env.KEYCLOAK_USER2,
      process.env.KEYCLOAK_USER2_PASS,
    );
    await uiHelper.verifyHeading("Welcome back!");
    await page.getByLabel("Catalog").first().click();
    await uiHelper.selectMuiBox("Kind", "Component");
    await expect(async () => {
      await uiHelper.clickByDataTestId("user-picker-all");
      await uiHelper.verifyRowsInTable(["test-rhdh-qe-2-team-owned"]);
    }).toPass({
      intervals: [1_000, 2_000],
      timeout: 15_000,
    });
  });
});
