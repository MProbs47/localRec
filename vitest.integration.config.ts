import { defineConfig } from "vitest/config";

// Tests that need a real service; run by `just check-slow`, not by `just check`.
export default defineConfig({
  test: {
    include: ["src/**/*.int.test.ts"],
    fileParallelism: false,
  },
});
