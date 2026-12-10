import { expect, type Page } from "@playwright/test";
import { projectHref } from "@/lib/dashboard-project-path";
import { test } from "@/playwright/support/test";
import {
  bootstrapLocalWalletFixtures,
  provisionWithAdminSession,
} from "../support/local-dashboard-bootstrap";

/** Shows the one-time secret, checks its shape, and closes it with Done. */
async function acknowledgeSecret(page: Page) {
  await expect(page.getByText("API key generated")).toBeVisible({ timeout: 120_000 });
  await expect(page.locator("#generated-key")).toHaveValue(/^sf_[0-9a-f]{16}_[0-9A-Za-z]{49}$/);
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.locator("#generated-key")).toHaveCount(0);
}

test.describe
  .serial("dashboard api keys e2e", () => {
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

    test("user can create, rotate and revoke a key, its secret shown once each time", async ({
      page,
    }) => {
      const keyName = `Playwright Key ${Date.now()}`;
      const listPath = projectHref(projectId, "/dashboard/api-keys");
      const onKeyPage = (url: URL) =>
        url.pathname.startsWith(`${listPath}/`) && !url.pathname.endsWith("/new");
      const keyRow = page.getByRole("row", { name: new RegExp(keyName) });

      await page.goto(listPath);
      await page.getByRole("link", { name: "Create key", exact: true }).click();
      await page.getByLabel("Name").fill(keyName);
      await page.getByRole("button", { name: "Continue" }).click();
      // Grants are explicit: nothing is granted until a verb is ticked.
      await expect(page.getByRole("button", { name: "Continue" })).toBeDisabled();
      await page.getByRole("checkbox", { name: "Execute on Transfers" }).check();
      await page.getByRole("button", { name: "Continue" }).click();
      await page.getByRole("radio", { name: /^Selected wallets/ }).check();
      await page
        .getByRole("checkbox", { name: /^Select / })
        .first()
        .check();
      await page.getByRole("button", { name: "Continue" }).click();
      await expect(page.getByText("Transfers: Read, Execute").first()).toBeVisible();
      await page.getByRole("button", { name: "Create key", exact: true }).click();

      await acknowledgeSecret(page);
      await expect(page).toHaveURL(onKeyPage);
      const createdPath = new URL(page.url()).pathname;

      // The list opens the key's page from its row.
      await page.goto(listPath);
      await expect(keyRow).toContainText("Transfers: Read, Execute", { timeout: 120_000 });
      await expect(keyRow).toContainText("1 wallet");
      await keyRow.getByRole("link", { name: keyName }).click();
      await expect(page).toHaveURL((url) => url.pathname === createdPath);

      // Rotation opens the replacement, and the old key leaves the list at once.
      await page.getByRole("button", { name: "Rotate key", exact: true }).click();
      await page
        .getByRole("dialog")
        .getByRole("button", { name: "Rotate key", exact: true })
        .click();
      await acknowledgeSecret(page);
      await expect(page).toHaveURL((url) => onKeyPage(url) && url.pathname !== createdPath);
      await page.goto(listPath);
      await expect(keyRow).toHaveCount(1, { timeout: 120_000 });
      await expect(keyRow).toContainText("Transfers: Read, Execute");

      // Revoking the replacement, from its Configuration tab, returns to the list without the key.
      await keyRow.getByRole("link", { name: keyName }).click();
      await page.getByRole("tab", { name: "Configuration", exact: true }).click();
      await page.getByRole("button", { name: "Revoke key…" }).click();
      await page.getByLabel("Confirm key name").fill(keyName);
      await page.getByRole("button", { name: "Revoke key", exact: true }).click();
      await expect(page).toHaveURL((url) => url.pathname === listPath);
      await expect(keyRow).toHaveCount(0, { timeout: 120_000 });
    });
  });
