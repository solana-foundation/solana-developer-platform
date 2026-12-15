import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("external Playwright API hosts", () => {
  beforeEach(() => {
    // getE2EEnv caches the first successful configuration.
    vi.resetModules();
    // Ignore local Clerk credentials in .env.local and .env.preview.
    vi.spyOn(fs, "existsSync").mockReturnValue(false);
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PLAYWRIGHT_USE_EXTERNAL_API", "1");
    vi.stubEnv("PLAYWRIGHT_USE_NEXT_START", "1");
    vi.stubEnv("PLAYWRIGHT_BASE_URL", undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("rejects the retired stage host before requiring Clerk credentials", async () => {
    vi.stubEnv("PLAYWRIGHT_API_URL", "https://sdp-api-preview.solana.com");
    vi.stubEnv("CLERK_SECRET_KEY", undefined);
    vi.stubEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", undefined);
    const { getE2EEnv } = await import("@/playwright/env");

    expect(getE2EEnv).toThrow(
      /External GCP smoke only accepts .*received https:\/\/sdp-api-preview\.solana\.com/
    );
  });

  it.each(["https://api-preview.solana.com", "https://sdp-api-dev.solana.com"])(
    "accepts %s",
    async (url) => {
      vi.stubEnv("PLAYWRIGHT_API_URL", url);
      vi.stubEnv("CLERK_SECRET_KEY", "test-secret");
      vi.stubEnv("NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY", "test-publishable");
      vi.stubEnv("E2E_CLERK_TICKET_AUTH", "0");
      vi.stubEnv("E2E_CLERK_ORG_ID", "org_test");
      vi.stubEnv("E2E_CLERK_TEST_EMAIL", "smoke@example.com");
      vi.stubEnv("E2E_SDP_PROJECT_ID", "project_test");
      const { getE2EEnv } = await import("@/playwright/env");

      expect(getE2EEnv().sdpApiBaseUrl).toBe(url);
    }
  );
});
