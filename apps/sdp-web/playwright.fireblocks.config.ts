import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

// This config never starts or resets the normal Playwright databases or Clerk sessions.
export default defineConfig({
  testDir: "./playwright/fireblocks",
  workers: 1,
  retries: 0,
  reporter: "list",
  outputDir: path.join(__dirname, "test-results", "fireblocks"),
  use: { trace: "off", video: "off", screenshot: "off" },
  projects: [
    { name: "fireblocks-controller", testMatch: "approvals.spec.ts" },
    {
      name: "fireblocks-live",
      testMatch: "transfers.spec.ts",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
