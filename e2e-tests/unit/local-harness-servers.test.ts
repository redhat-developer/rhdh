import { describe, expect, it } from "vitest";

import { harnessConfigArgs } from "../playwright/support/local-harness-servers";

describe("harnessConfigArgs", () => {
  it("layers the generated plugin config and the E2E overlay on app-config.yaml", () => {
    expect(harnessConfigArgs()).toBe(
      "--config ../../app-config.yaml --config ../../dynamic-plugins-root/app-config.dynamic-plugins.yaml --config ../../app-config.local-e2e.yaml",
    );
  });

  it("appends extra repo-root configs after the overlay, in order", () => {
    expect(harnessConfigArgs(["a.yaml", "b/c.yaml"])).toMatch(
      /app-config\.local-e2e\.yaml --config \.\.\/\.\.\/a\.yaml --config \.\.\/\.\.\/b\/c\.yaml$/u,
    );
  });
});
