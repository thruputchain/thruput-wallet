import { defineConfig } from "vitest/config";
import { WxtVitest } from "wxt/testing/vitest-plugin";

export default defineConfig({
  plugins: [WxtVitest()],
  test: {
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    // Remove when GH-717 adds the first unit tests.
    passWithNoTests: true,
  },
});
