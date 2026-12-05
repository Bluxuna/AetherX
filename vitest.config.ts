import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["packages/*/tests/**/*.test.ts", "apps/*/tests/**/*.test.ts", "infra/*/tests/**/*.test.ts"],
    environment: "node",
    testTimeout: 5000
  }
});
