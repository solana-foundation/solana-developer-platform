import assert from "node:assert/strict";
import { expect, type Locator, type Page } from "@playwright/test";
import { type Operation, operationResponseSchema } from "@sdp/types/operations";
import { origin } from "./sandbox-guards";

export const rehearsals = ["waiting", "expired", "denied", "cancelled"] as const;
type Outcome = (typeof rehearsals)[number];

function simulate(prepared: Operation, outcome: Outcome): Operation {
  const operation = {
    ...prepared,
    version: prepared.version + 1,
    updatedAt: new Date().toISOString(),
    canCancel: false,
    nextAction: null,
  };
  switch (outcome) {
    case "cancelled":
      return { ...operation, status: "cancelled" };
    case "denied":
      return {
        ...operation,
        status: "failed",
        error: {
          code: "CUSTODY_POLICY_REFUSED",
          message: "The custody provider rejected the transaction.",
        },
      };
    default:
      return {
        ...operation,
        status: "awaiting_signature",
        canCancel: true,
        nextAction: {
          type: "sign_in_provider",
          provider: "fireblocks",
          providerTransactionId: "rehearsal",
          expiresAt: new Date(
            Date.now() + (outcome === "waiting" ? 60_000 : -60_000)
          ).toISOString(),
          instructions: "Review the request in Fireblocks.",
          handoffUrl: "https://example.invalid/rehearsal",
        },
      };
  }
}

// Exercise the real dashboard with a synthetic response to exactly one click.
// The broad submission guard stays unarmed underneath this handler. Other
// mutations cannot fall through it, even if the product changes the request.
export async function rehearse(page: Page, button: Locator, prepared: Operation, outcome: Outcome) {
  const path = `${origin}/api/dashboard/operations/${prepared.id}/submit`;
  const operation = simulate(prepared, outcome);
  const data = operationResponseSchema.parse({ operation });
  let submissions = 0;
  await page.route(path, async (route) => {
    const req = route.request();
    assert.equal(req.method(), "POST");
    assert.deepEqual(req.postDataJSON(), {
      actionId: prepared.actionId,
      version: prepared.version,
    });
    submissions++;
    await route.fulfill({ status: 202, json: { data } });
  });
  await button.click();
  const section = page.locator("[data-earn-section-outcome]");
  const expected = {
    waiting: "Review the request in Fireblocks.",
    expired: "The approval window has closed.",
    denied: "The custody provider rejected the transaction.",
    cancelled: "Deposit cancelled",
  };
  await expect(section).toContainText(expected[outcome]);
  await expect(section).not.toContainText("Deposit confirmed");
  await expect(button).toHaveCount(0);
  if (outcome === "waiting") {
    await expect(section).toContainText("Approve by ");
    await expect(section.getByRole("link")).toBeVisible();
  } else {
    await expect(section.getByRole("link")).toHaveCount(0);
    await expect(section).not.toContainText(expected.waiting);
  }
  await expect(page.getByRole("button", { name: "Close", exact: true }).last()).toBeVisible();
  assert.equal(submissions, 1);
}
