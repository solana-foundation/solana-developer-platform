import { expect, type Locator } from "@playwright/test";
import { WELL_KNOWN_TOKENS } from "@sdp/types/well-known-tokens";
import { test } from "@/playwright/support/test";
import {
  bootstrapLocalWalletFixtures,
  gotoProjectPage,
  provisionWithAdminSession,
} from "../support/local-dashboard-bootstrap";

async function requireBox(locator: Locator) {
  const box = await locator.boundingBox();
  if (!box) {
    throw new Error("Expected the element to be rendered");
  }
  return box;
}

test.describe("overview census", () => {
  let projectId = "";

  test.beforeAll(async ({ browser }) => {
    const fixtures = await provisionWithAdminSession(browser, (session) =>
      bootstrapLocalWalletFixtures({
        identity: session.identity,
        bearerToken: session.getBearerToken,
        walletCount: 1,
      })
    );
    projectId = fixtures.projectId;
  });

  test("today's volume landing moves nothing at phone width", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    // Hold the read until the dash is measured, then answer with a figure that wrapped the
    // previous one-line census at this width.
    const volumeRead = Promise.withResolvers<void>();
    await page.route(/\/api\/dashboard\/payments\/transactions\/summary(\?|$)/, async (route) => {
      await volumeRead.promise;
      await route.fulfill({
        json: {
          data: {
            // USDC is a well-known stablecoin, so the figure prices without a balance row.
            totals: [
              {
                token: WELL_KNOWN_TOKENS.USDC.mints.devnet.address,
                amount: "123456789",
                transactionCount: 1,
              },
            ],
            transactionCount: 1,
            withoutAmountCount: 0,
            depositSync: { status: "current", syncedAt: "2026-12-15T10:00:00.000Z" },
          },
        },
      });
    });

    await gotoProjectPage(page, projectId, "/dashboard");
    const section = (name: string) => page.locator(`[data-overview-section="${name}"]`);
    const balance = section("balance");
    const network = section("network");
    const volume = balance.getByRole("link", { name: /today’s volume$/ });
    const census = volume.locator("xpath=..");
    // Measured from the balance column's top, so the quick start settling above it cannot move
    // the sections under test.
    const layout = async () => {
      const [censusBox, balanceBox, networkBox] = await Promise.all([
        requireBox(census),
        requireBox(balance),
        requireBox(network),
      ]);
      return { censusHeight: censusBox.height, networkOffset: networkBox.y - balanceBox.y };
    };

    await expect(volume).toHaveText("— today’s volume", { timeout: 120_000 });
    const loading = await layout();
    volumeRead.resolve();
    await expect(volume).toHaveText("$123,456,789.00 today’s volume", { timeout: 30_000 });
    expect(await layout()).toEqual(loading);
  });
});
