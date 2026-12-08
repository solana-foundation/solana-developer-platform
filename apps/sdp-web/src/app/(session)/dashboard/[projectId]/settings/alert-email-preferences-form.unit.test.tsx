// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import { dashboardRouter, resetDashboardNavigation } from "@/test/dashboard-navigation";
import { SANDBOX_PROJECT } from "@/test/projects";
import { restoreWindowLocation } from "@/test/window-location";
import * as preferences from "./alert-email-preferences";
import { AlertEmailPreferencesForm } from "./alert-email-preferences-form";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const SETTINGS_URL = `/dashboard/${SANDBOX_PROJECT.id}/settings`;

const mocks = {
  save: vi.spyOn(preferences, "saveAlertEmailPreferences"),
  toast: {
    success: vi.spyOn(toast, "success"),
    error: vi.spyOn(toast, "error"),
  },
};

function renderForm(initialMutedTopics: string[]) {
  render(
    <I18nProvider locale="en" messages={getMessages("en")}>
      <AlertEmailPreferencesForm initialMutedTopics={initialMutedTopics} />
    </I18nProvider>
  );
}

beforeEach(() => {
  resetDashboardNavigation();
  window.history.replaceState(null, "", SETTINGS_URL);
  mocks.save.mockReset();
  mocks.toast.success.mockClear();
  mocks.toast.error.mockClear();
});

afterEach(() => {
  cleanup();
  restoreWindowLocation();
});

describe("AlertEmailPreferencesForm", () => {
  it("shows the alerts always sent, with no switch for them", () => {
    renderForm([]);

    screen.getByText("Security and money alerts");
    screen.getByText("Always on");
    expect(screen.getAllByRole("switch")).toHaveLength(3);
  });

  it("turns one topic off and keeps the others as they were", async () => {
    mocks.save.mockResolvedValue({ ok: true, value: ["custody_policy", "custody_wallets"] });
    const user = userEvent.setup();
    renderForm(["custody_policy"]);

    const wallets = screen.getByRole("switch", { name: "Custody wallets" });
    expect(wallets.getAttribute("aria-checked")).toBe("true");
    expect(
      screen.getByRole("switch", { name: "Custody policy blocks" }).getAttribute("aria-checked")
    ).toBe("false");

    await user.click(wallets);

    await waitFor(() => expect(wallets.getAttribute("aria-checked")).toBe("false"));
    expect(mocks.save).toHaveBeenCalledWith(["custody_policy", "custody_wallets"]);
    expect(mocks.toast.success).toHaveBeenCalledWith("Custody wallets emails turned off");
    expect(screen.getByRole("switch", { name: "API keys" }).getAttribute("aria-checked")).toBe(
      "true"
    );
    expect(dashboardRouter.replace).toHaveBeenCalledWith(SETTINGS_URL, { scroll: false });
  });

  it("keeps the stored value after a refusal", async () => {
    mocks.save.mockResolvedValue({ ok: false, error: "forbidden" });
    const user = userEvent.setup();
    renderForm(["api_keys"]);

    const apiKeys = screen.getByRole("switch", { name: "API keys" });
    await user.click(apiKeys);

    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith(
        "Could not save your email alert settings: forbidden"
      )
    );
    expect(mocks.save).toHaveBeenCalledWith([]);
    expect(apiKeys.getAttribute("aria-checked")).toBe("false");
    expect(dashboardRouter.replace).not.toHaveBeenCalled();
  });
});
