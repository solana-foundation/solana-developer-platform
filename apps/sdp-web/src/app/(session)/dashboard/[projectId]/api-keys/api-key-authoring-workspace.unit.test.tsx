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
  dashboardErrorResponse,
  sentDashboardWrites,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import { dashboardRouter, resetDashboardNavigation } from "@/test/dashboard-navigation";
import { EnglishI18n } from "@/test/i18n";
import { required } from "@/test/required";
import { stubResizeObserver } from "@/test/resize-observer";
import { FreshSWRCache } from "@/test/swr";
import { syntheticWalletAddress } from "@/test/wallets";
import { everythingGrants, grantableActionsInChannel } from "./api-key-authoring";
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

/** Answers the background wallet read with the seeded wallets, and every write with `write`. */
function answerWalletsAnd(write: () => Response) {
  return stubDashboardFetch(({ method }) =>
    method === "GET" ? Response.json({ data: { wallets: WALLETS } }) : write()
  );
}

async function openPermissionsStep() {
  const user = userEvent.setup();
  render(<ApiKeyAuthoringWorkspace initialWallets={WALLETS} offeredActions={STABLE_ACTIONS} />, {
    wrapper: Providers,
  });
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
  answerWalletsAnd(() => dashboardErrorResponse(400, "No write expected"));
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("ApiKeyAuthoringWorkspace permissions", () => {
  it("shows one row per module in the release channel, and none outside it", async () => {
    await openPermissionsStep();

    expect(screen.getByRole("group", { name: "Transfers" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Recurring payments" })).toBeTruthy();
    expect(screen.queryByRole("group", { name: "Issuance" })).toBeNull();
  });

  it("offers only each module's own verbs", async () => {
    await openPermissionsStep();

    const transfers = within(screen.getByRole("group", { name: "Transfers" }));
    expect(transfers.getAllByRole("checkbox").map((box) => box.getAttribute("aria-label"))).toEqual(
      ["Read on Transfers", "Execute on Transfers"]
    );
  });

  it("blocks Continue until something is granted, then locks the Read a write includes", async () => {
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
    const fetchMock = answerWalletsAnd(() =>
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
    const [write, ...more] = sentDashboardWrites(fetchMock);
    expect(more).toEqual([]);
    expect(z.object({ grants: z.array(z.string()) }).parse(required(write).body).grants).toEqual(
      everythingGrants(STABLE_ACTIONS)
    );
  });

  it("allows an execute key to keep zero selected signing wallets", async () => {
    await openAccessStep();
    expect(screen.getByRole("radio", { name: /Selected wallets/ })).toHaveProperty("checked", true);
    expect(screen.getByRole("button", { name: "Continue" }).hasAttribute("disabled")).toBe(false);
  });
});

describe("ApiKeyAuthoringWorkspace saving", () => {
  it("shows a picked expiry in the viewer's time zone and sends it in UTC", async () => {
    vi.stubEnv("TZ", "America/Toronto");
    vi.setSystemTime(new Date("2026-03-01T12:00:00.000Z"));
    stubResizeObserver();
    const fetchMock = answerWalletsAnd(() =>
      dashboardDataResponse(201, {
        apiKey: { id: "key_new", name: "Partner backend", key: NEW_KEY_SECRET, keyPrefix: "sf_t" },
      })
    );
    const user = userEvent.setup();
    render(<ApiKeyAuthoringWorkspace initialWallets={WALLETS} offeredActions={STABLE_ACTIONS} />, {
      wrapper: Providers,
    });

    await user.type(screen.getByLabelText("Name"), "Partner backend");
    await user.click(screen.getByLabelText("Expiration (optional)"));
    await user.click(screen.getByRole("button", { name: /March 8th, 2026/ }));
    await user.click(screen.getByRole("combobox", { name: "Time Hours" }));
    await user.click(screen.getByRole("option", { name: "03" }));
    await user.click(screen.getByRole("button", { name: "Done" }));
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(screen.getByRole("checkbox", { name: "Execute on Transfers" }));
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(screen.getByRole("button", { name: "Continue" }));

    expect(screen.getByText(/Mar 08, 2026.*03:00 AM EDT/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Create key" }));

    expect(await screen.findByDisplayValue(NEW_KEY_SECRET)).toBeTruthy();
    expect(sentDashboardWrites(fetchMock)).toEqual([
      expect.objectContaining({
        body: expect.objectContaining({ expiresAt: "2026-03-08T07:00:00.000Z" }),
      }),
    ]);
  });

  it("creates the key on the wallets picked, shows its secret once, and Done opens the new key", async () => {
    const fetchMock = answerWalletsAnd(() =>
      dashboardDataResponse(201, {
        apiKey: { id: "key_new", name: "Partner backend", key: NEW_KEY_SECRET, keyPrefix: "sf_t" },
      })
    );
    const user = await openAccessStep();
    await user.click(screen.getByRole("checkbox", { name: /Ops/ }));
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(screen.getByRole("button", { name: "Create key" }));

    expect(await screen.findByDisplayValue(NEW_KEY_SECRET)).toBeTruthy();
    expect(sentDashboardWrites(fetchMock)).toEqual([
      {
        path: "/api/dashboard/api-keys",
        method: "POST",
        idempotencyKey: expect.any(String),
        body: {
          name: "Partner backend",
          grants: ["transfers.execute"],
          walletScope: "selected",
          walletIds: [WALLET_B.id],
        },
      },
    ]);

    await user.click(screen.getByRole("button", { name: "Done" }));

    expect(screen.queryByDisplayValue(NEW_KEY_SECRET)).toBeNull();
    expect(dashboardRouter.push).toHaveBeenCalledExactlyOnceWith(
      "/dashboard/prj_test_sandbox/api-keys/key_new"
    );
  });

  it("tells the user to check the list when a create's answer is lost", async () => {
    answerWalletsAnd(() => dashboardErrorResponse(503, "Service unavailable"));
    const user = await openAccessStep();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    await user.click(screen.getByRole("button", { name: "Create key" }));

    expect((await screen.findByRole("alert")).textContent).toBe(
      "We couldn’t confirm whether this was created — check the list before trying again."
    );
    expect(dashboardRouter.push).not.toHaveBeenCalled();
  });
});
