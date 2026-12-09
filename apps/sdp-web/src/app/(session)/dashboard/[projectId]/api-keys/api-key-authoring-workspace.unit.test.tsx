// @vitest-environment jsdom

import type { PaymentsDashboardWallet } from "@sdp/types/payments";
import { isModuleInReleaseChannel, SDP_RAMP_PROVIDER_MATURITY } from "@sdp/types/release-channels";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  dashboardDataResponse,
  type SentDashboardRequest,
  sentDashboardRequests,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import { dashboardRouter, resetDashboardNavigation } from "@/test/dashboard-navigation";
import { EnglishI18n } from "@/test/i18n";
import { required } from "@/test/required";
import { FreshSWRCache } from "@/test/swr";
import { syntheticWalletAddress } from "@/test/wallets";
import {
  type ApiKeyAuthoringExistingKey,
  everythingGrants,
  grantableActionsInChannel,
} from "./api-key-authoring";
import { ApiKeyAuthoringWorkspace } from "./api-key-authoring-workspace";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

vi.mock("@/contexts/dashboard-workspace-context", () => ({
  useDashboardWorkspace: () => ({
    sdpEnvironment: "sandbox",
    dashboardCacheScope: { orgId: "org_test", userId: "user_test" },
    selectedProjectId: "prj_test_sandbox",
  }),
}));

const WALLET_A: PaymentsDashboardWallet = {
  id: "wallet_a",
  walletId: "wallet_a",
  publicKey: syntheticWalletAddress(1),
  label: "Treasury",
  isRuntimeExecutionAllowed: true,
};
const WALLET_B: PaymentsDashboardWallet = {
  ...WALLET_A,
  id: "wallet_b",
  walletId: "wallet_b",
  publicKey: syntheticWalletAddress(2),
  label: "Ops",
};
const WALLETS = [WALLET_A, WALLET_B];

const EXISTING_KEY: ApiKeyAuthoringExistingKey = {
  id: "key_1",
  name: "Payouts",
  environment: "sandbox",
  grants: ["transfers.execute"],
  expiresAt: null,
  walletScope: "all",
  walletIds: [],
  allowedIps: null,
};

// A stable deployment, as production runs (code standards: gate with stable-capped flags).
const STABLE_ACTIONS = grantableActionsInChannel((module) =>
  isModuleInReleaseChannel("stable", module, SDP_RAMP_PROVIDER_MATURITY)
);

const NEW_KEY_SECRET = "sf_test_new_key_secret";

function Providers({ children }: { children: ReactNode }) {
  return (
    <EnglishI18n>
      <FreshSWRCache>{children}</FreshSWRCache>
    </EnglishI18n>
  );
}

/** The one request the workspace sent. */
function sentWrite(fetchMock: Parameters<typeof sentDashboardRequests>[0]): SentDashboardRequest {
  const [write, ...more] = sentDashboardRequests(fetchMock);
  expect(more).toEqual([]);
  return required(write);
}

async function openPermissionsStep() {
  const user = userEvent.setup();
  render(
    <ApiKeyAuthoringWorkspace mode="create" wallets={WALLETS} offeredActions={STABLE_ACTIONS} />,
    { wrapper: Providers }
  );
  await user.type(screen.getByLabelText("Name"), "Partner backend");
  await user.click(screen.getByRole("button", { name: "Continue" }));
  return user;
}

async function openAccessStep() {
  const user = await openPermissionsStep();
  await user.click(screen.getByRole("checkbox", { name: "Execute on Transfers" }));
  await user.click(screen.getByRole("button", { name: "Continue" }));
  return user;
}

beforeEach(() => {
  resetDashboardNavigation();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("ApiKeyAuthoringWorkspace permissions", () => {
  it("shows one row per module in the release channel, and none outside it", async () => {
    await openPermissionsStep();

    expect(screen.getByRole("group", { name: "Transfers" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Recurring payments" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Issuance" })).toBeNull();
    expect(screen.queryByRole("group", { name: "API keys" })).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /Configure on/ })).toBeNull();
  });

  it("offers only each module's own verbs", async () => {
    await openPermissionsStep();

    const transfers = within(screen.getByRole("group", { name: "Transfers" }));
    expect(transfers.getAllByRole("checkbox").map((box) => box.getAttribute("aria-label"))).toEqual(
      ["Read on Transfers", "Execute on Transfers"]
    );
  });

  it("blocks Continue until something is granted, then shows read as included", async () => {
    const user = await openPermissionsStep();
    const continueButton = screen.getByRole("button", { name: "Continue" });
    expect(continueButton.hasAttribute("disabled")).toBe(true);

    await user.click(screen.getByRole("checkbox", { name: "Manage on Recurring payments" }));
    await user.click(screen.getByRole("checkbox", { name: "Execute on Recurring payments" }));

    const read = screen.getByRole("checkbox", { name: "Read on Recurring payments" });
    expect(read).toHaveProperty("checked", true);
    expect(read.hasAttribute("disabled")).toBe(true);
    expect(continueButton.hasAttribute("disabled")).toBe(false);
  });

  it("saves Everything as the explicit list of offered actions, less included reads", async () => {
    const fetchMock = stubDashboardFetch(() =>
      dashboardDataResponse(201, {
        apiKey: { id: "key_new", name: "Partner backend", key: NEW_KEY_SECRET, keyPrefix: "sf_t" },
      })
    );
    const user = await openPermissionsStep();
    await user.click(screen.getByRole("button", { name: "Everything" }));
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(screen.getByRole("radio", { name: /All wallets/ }));
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(screen.getByRole("button", { name: "Create key" }));
    await screen.findByDisplayValue(NEW_KEY_SECRET);

    // `everythingGrants` is pinned on its own; this proves the button saves what it returns.
    expect(
      z.object({ grants: z.array(z.string()) }).parse(sentWrite(fetchMock).body).grants
    ).toEqual(everythingGrants(STABLE_ACTIONS));
  });

  it("opens an existing key on its own grants", async () => {
    const user = userEvent.setup();
    render(
      <ApiKeyAuthoringWorkspace
        mode="edit"
        wallets={WALLETS}
        offeredActions={STABLE_ACTIONS}
        initialKey={EXISTING_KEY}
      />,
      { wrapper: Providers }
    );
    await user.click(screen.getByRole("button", { name: "Continue" }));

    const execute = screen.getByRole("checkbox", { name: "Execute on Transfers" });
    expect(execute).toHaveProperty("checked", true);
  });

  it("allows an execute key to keep zero selected signing wallets", async () => {
    await openAccessStep();
    expect(screen.getByRole("radio", { name: /Selected wallets/ })).toHaveProperty("checked", true);
    expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBe(false);
  });
});

describe("ApiKeyAuthoringWorkspace saving", () => {
  it("creates the key on the wallets picked, shows its secret once, and Done opens the new key", async () => {
    const fetchMock = stubDashboardFetch(() =>
      dashboardDataResponse(201, {
        apiKey: { id: "key_new", name: "Partner backend", key: NEW_KEY_SECRET, keyPrefix: "sf_t" },
      })
    );
    const user = await openAccessStep();
    await user.click(screen.getByRole("checkbox", { name: /Ops/ }));
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(screen.getByRole("button", { name: "Create key" }));

    expect(await screen.findByDisplayValue(NEW_KEY_SECRET)).toBeTruthy();
    expect(sentWrite(fetchMock)).toEqual({
      path: "/api/dashboard/api-keys",
      method: "POST",
      idempotencyKey: expect.any(String),
      body: {
        name: "Partner backend",
        grants: ["transfers.execute"],
        walletScope: "selected",
        walletIds: [WALLET_B.id],
      },
    });

    await user.click(screen.getByRole("button", { name: "Done" }));

    expect(screen.queryByDisplayValue(NEW_KEY_SECRET)).toBeNull();
    expect(dashboardRouter.push).toHaveBeenCalledExactlyOnceWith(
      "/dashboard/prj_test_sandbox/api-keys/key_new"
    );
  });

  it("saves an edit without the grants it never touched, then opens the key", async () => {
    const fetchMock = stubDashboardFetch(() => dashboardDataResponse(200, { success: true }));
    const user = userEvent.setup();
    render(
      <ApiKeyAuthoringWorkspace
        mode="edit"
        wallets={WALLETS}
        offeredActions={STABLE_ACTIONS}
        initialKey={EXISTING_KEY}
      />,
      { wrapper: Providers }
    );
    // Details, permissions and wallets pass unchanged to the review.
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    await vi.waitFor(() =>
      expect(dashboardRouter.push).toHaveBeenCalledExactlyOnceWith(
        "/dashboard/prj_test_sandbox/api-keys/key_1"
      )
    );
    expect(sentWrite(fetchMock)).toEqual({
      path: "/api/dashboard/api-keys/key_1",
      method: "PATCH",
      idempotencyKey: expect.any(String),
      body: { name: "Payouts", expiresAt: null, allowedIps: null, walletScope: "all" },
    });
  });
});
