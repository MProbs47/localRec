/**
 * Vitest never runs through `vite build`, so `__LOCALREC_BUILD__` is never
 * defined here — this is the one place that fact is asserted directly,
 * rather than merely relied upon by every caller of `buildStamp`.
 */
import { describe, expect, it } from "vitest";
import { buildStamp } from "./build";

describe("buildStamp", () => {
  it("is 'dev' when the vite define is absent (vitest, `vite`/dev server)", () => {
    expect(buildStamp).toBe("dev");
  });
});
