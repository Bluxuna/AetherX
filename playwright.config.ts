import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "apps/web/e2e",
  testMatch: "**/*.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 30_000,
  reporter: [["list"]],
  use: {
    baseURL: "http://127.0.0.1:4106",
    browserName: "chromium",
    trace: "off",
    screenshot: "off",
    video: "off"
  },
  webServer: {
    command: "pnpm exec tsx apps/web/e2e/server.ts",
    url: "http://127.0.0.1:4106/fixture-health",
    reuseExistingServer: false,
    timeout: 30_000,
    env: { AETHERX_S5_FIXTURE: "1", AETHERX_S5_TEST_PORT: "4106" },
    gracefulShutdown: { signal: "SIGTERM", timeout: 10_000 }
  }
});
