import { describe, expect, it } from "vitest";

import { runtimeImageArch } from "../playwright/utils/runtime-images";

describe("runtimeImageArch", () => {
  it("uses the target architecture of an architecture-variant job", () => {
    expect(runtimeImageArch("arm64")).toBe("arm64");
  });

  it("defaults to amd64 for jobs without an architecture cluster variant", () => {
    expect(runtimeImageArch("")).toBe("amd64");
    expect(runtimeImageArch("amd64")).toBe("amd64");
  });
});
