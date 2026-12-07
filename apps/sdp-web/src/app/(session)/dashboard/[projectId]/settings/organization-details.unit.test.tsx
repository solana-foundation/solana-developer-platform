// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import { resetDashboardNavigation } from "@/test/dashboard-navigation";
import { SANDBOX_PROJECT } from "@/test/projects";
import { restoreWindowLocation } from "@/test/window-location";
import { OrganizationDetails } from "./organization-details";
import * as organizationSettings from "./organization-settings";

const clerk = vi.hoisted(() => ({
  organization: { id: "org_clerk", name: "Acme Labs", reload: vi.fn() },
}));

vi.mock("@clerk/nextjs", () => ({ useOrganization: () => ({ organization: clerk.organization }) }));
vi.mock("next/navigation", () => import("@/test/next-navigation"));

const mocks = {
  save: vi.spyOn(organizationSettings, "saveOrganizationName"),
  toast: { success: vi.spyOn(toast, "success"), error: vi.spyOn(toast, "error") },
};

function renderDetails(rename: { organizationId: string; name: string } | null) {
  render(
    <I18nProvider locale="en" messages={getMessages("en")}>
      <OrganizationDetails rename={rename} />
    </I18nProvider>
  );
}

beforeEach(() => {
  resetDashboardNavigation();
  window.history.replaceState(null, "", `/dashboard/${SANDBOX_PROJECT.id}/settings`);
  mocks.save.mockReset();
  mocks.toast.success.mockClear();
  mocks.toast.error.mockClear();
  clerk.organization.reload.mockReset();
});

afterEach(() => {
  cleanup();
  restoreWindowLocation();
});

describe("OrganizationDetails", () => {
  it("offers no rename to a member", () => {
    renderDetails(null);

    screen.getByText("Acme Labs");
    expect(screen.queryByRole("button", { name: "Rename organization" })).toBeNull();
  });

  it("renames the organization with the trimmed name and reloads Clerk's copy", async () => {
    mocks.save.mockResolvedValue({ ok: true, value: "Acme Holdings" });
    const user = userEvent.setup();
    renderDetails({ organizationId: "org_sdp", name: "Acme Labs" });

    await user.click(screen.getByRole("button", { name: "Rename organization" }));
    const input = screen.getByLabelText("Name");
    await user.clear(input);
    await user.type(input, "  Acme Holdings ");
    await user.click(screen.getByRole("button", { name: /^Save/ }));

    await waitFor(() => screen.getByText("Acme Holdings"));
    expect(mocks.save).toHaveBeenCalledWith("org_sdp", "Acme Holdings", expect.any(String));
    expect(clerk.organization.reload).toHaveBeenCalled();
    expect(mocks.toast.success).toHaveBeenCalledWith("Organization renamed");
  });

  it("keeps the draft open and retries with the same key after a failed save", async () => {
    mocks.save.mockResolvedValueOnce({ ok: false, error: "Service unavailable" });
    mocks.save.mockResolvedValueOnce({ ok: true, value: "Acme Holdings" });
    const user = userEvent.setup();
    renderDetails({ organizationId: "org_sdp", name: "Acme Labs" });

    await user.click(screen.getByRole("button", { name: "Rename organization" }));
    const input = screen.getByLabelText("Name");
    await user.clear(input);
    await user.type(input, "Acme Holdings");
    await user.click(screen.getByRole("button", { name: /^Save/ }));

    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith(
        "Could not rename the organization: Service unavailable"
      )
    );
    expect(screen.getByLabelText("Name")).toHaveProperty("value", "Acme Holdings");

    await user.click(screen.getByRole("button", { name: /^Save/ }));
    await waitFor(() => screen.getByText("Acme Holdings"));
    const [first, second] = mocks.save.mock.calls;
    expect(second?.[2]).toBe(first?.[2]);
  });

  it("does not save an empty name, and Cancel restores the saved one", async () => {
    const user = userEvent.setup();
    renderDetails({ organizationId: "org_sdp", name: "Acme Labs" });

    await user.click(screen.getByRole("button", { name: "Rename organization" }));
    await user.clear(screen.getByLabelText("Name"));
    expect(screen.getByRole("button", { name: /^Save/ })).toHaveProperty("disabled", true);

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    screen.getByText("Acme Labs");
    expect(mocks.save).not.toHaveBeenCalled();
  });
});
