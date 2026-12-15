import path from "node:path";
import { defineConfig, devices, type PlaywrightTestProject } from "@playwright/test";

type Mode = "offline" | "sandbox" | "quorum";

function selectedMode(): Mode {
  if (process.env.FIREBLOCKS_SANDBOX_STEP) return "sandbox";
  if (process.env.FIREBLOCKS_LEGACY_QUORUM === "1") return "quorum";
  return "offline";
}

function projects(mode: Mode): PlaywrightTestProject[] {
  const controller = {
    name: "fireblocks-controller",
    testMatch: ["approvals.spec.ts", "guards.spec.ts"],
  };
  switch (mode) {
    case "offline":
      return [controller];
    case "sandbox":
      return [
        controller,
        {
          name: "fireblocks-sandbox",
          testMatch: "sandbox.spec.ts",
          use: { ...devices["Desktop Chrome"], baseURL: "http://localhost:3037", locale: "en-US" },
        },
      ];
    case "quorum":
      return [
        controller,
        {
          name: "fireblocks-live",
          testMatch: "transfers.spec.ts",
          use: { ...devices["Desktop Chrome"] },
        },
      ];
    default: {
      const unexpected: never = mode;
      throw new Error(`Unknown Fireblocks QA mode: ${unexpected}`);
    }
  }
}

// Bare invocations are offline, even if an old production fixture is still exported.
export default defineConfig({
  testDir: "./playwright/fireblocks",
  workers: 1,
  retries: 0,
  reporter: "list",
  outputDir: path.join(__dirname, "test-results", "fireblocks"),
  use: { trace: "off", video: "off", screenshot: "off", serviceWorkers: "block" },
  projects: projects(selectedMode()),
});
