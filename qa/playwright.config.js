import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: ".", testMatch: "*.spec.js", workers: 1, retries: 0,
  timeout: 240000, globalTimeout: 600000, forbidOnly: true,
  outputDir: "../private/browser-results",
  reporter: [["list"], ["json", { outputFile: "../private/browser-results/report.json" }]],
  use: { baseURL: "http://127.0.0.1:8767", browserName: "chromium", screenshot: "only-on-failure", trace: "retain-on-failure" },
  webServer: { command: "node server.js", url: "http://127.0.0.1:8767/api/status", reuseExistingServer: false,
    timeout: 15000, gracefulShutdown: { signal: "SIGTERM", timeout: 3000 } },
});
