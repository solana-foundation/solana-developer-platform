import path from "node:path";
import { defineConfig, devices } from "@playwright/test";

// Bare invocations are offline, even if an old production fixture is still exported.
export default defineConfig({
  testDir: "./playwright/fireblocks",
  workers: 1,
  retries: 0,
  reporter: "list",
  outputDir: path.join(__dirname, "test-results", "fireblocks"),
  use: { trace: "off", video: "off", screenshot: "off", serviceWorkers: "block" },
  projects: [
    { name: "fireblocks-controller", testMatch: ["approvals.spec.ts", "guards.spec.ts"] },
    ...(process.env.FIREBLOCKS_SANDBOX_STEP
      ? [
          {
            name: "fireblocks-sandbox",
            testMatch: "sandbox.spec.ts",
            use: {
              ...devices["Desktop Chrome"],
              baseURL: "http://localhost:3037",
              locale: "en-US",
            },
          },
        ]
      : process.env.FIREBLOCKS_LEGACY_QUORUM === "1"
        ? [
            {
              name: "fireblocks-live",
              testMatch: "transfers.spec.ts",
              use: { ...devices["Desktop Chrome"] },
            },
          ]
        : []),
  ],
});
