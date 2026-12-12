import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/ui",
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 90000,
  expect: { timeout: 6500 },
  reporter: "list",
  outputDir: "target/playwright",
  use: {
    baseURL: "http://127.0.0.1:1436",
    locale: "zh-CN",
    actionTimeout: 10000,
    timezoneId: "Asia/Hong_Kong",
    viewport: { width: 1040, height: 760 },
    launchOptions: {
      executablePath: process.env.LISTCOVE_CHROMIUM || undefined,
    },
  },
  webServer: {
    command:
      process.env.LISTCOVE_TEST_PRODUCTION === "1"
        ? "npm run build && npm exec -- vite preview --host 127.0.0.1 --port 1436 --strictPort"
        : "npm run dev -- --port 1436",
    url: "http://127.0.0.1:1436",
    reuseExistingServer: false,
    timeout: 30000,
  },
});
