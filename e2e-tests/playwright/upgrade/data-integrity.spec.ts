import { existsSync, readFileSync } from "node:fs";

import { test, expect } from "@support/coverage/test";
import {
  captureSnapshot,
  createCatalogClient,
  diffSnapshots,
  parseSnapshot,
} from "@support/upgrade/data-integrity";

// Written by `integrity-cli.ts capture` on the baseline, before the upgrade.
const snapshotFile = process.env.UPGRADE_INTEGRITY_SNAPSHOT;

test.describe("Upgrade data integrity", () => {
  test.beforeAll(() => {
    test.info().annotations.push({
      type: "component",
      description: "core",
    });
  });

  test("Catalog data from before the upgrade is intact", async ({ request }) => {
    test.skip(
      snapshotFile === undefined,
      "UPGRADE_INTEGRITY_SNAPSHOT is set only by the upgrade job",
    );
    const file = snapshotFile ?? "";
    expect(existsSync(file), `No baseline snapshot at ${file}: the capture failed`).toBe(true);
    const before = parseSnapshot(readFileSync(file, "utf8"));

    // Playwright's request context, so the project's ignoreHTTPSErrors applies.
    const client = createCatalogClient(
      process.env.BASE_URL ?? "",
      process.env.UPGRADE_INTEGRITY_TOKEN ?? "test-token",
      async (url, init) => {
        const response = await request.fetch(url, {
          method: init.method,
          headers: init.headers,
          data: init.body,
        });
        return { ok: response.ok(), status: response.status(), json: () => response.json() };
      },
    );
    const after = await captureSnapshot(client);

    expect(Object.keys(before.entities).length).toBeGreaterThan(0);
    expect(diffSnapshots(before, after)).toEqual([]);
  });
});
