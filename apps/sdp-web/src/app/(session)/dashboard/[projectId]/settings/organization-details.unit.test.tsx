// @vitest-environment jsdom
import * as clerkSdk from "@clerk/nextjs";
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
import type { OrganizationNameLoad } from "./organization-settings-load";

const organization = { id: "org_clerk", name: "Acme Labs", reload: vi.fn() };

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const mocks = {
  useOrganization: vi
    .mocked(vi.spyOn(clerkSdk, "useOrganization"), { partial: true })
    .mockImplementation(() => ({ organization })),
  save: vi.spyOn(organizationSettings, "saveOrganizationName"),
  toast: { success: vi.spyOn(toast, "success"), error: vi.spyOn(toast, "error") },
};

function details(rename: OrganizationNameLoad | null) {
  return (
    <I18nProvider locale="en" messages={getMessages("en")}>
      <OrganizationDetails rename={rename} />
    </I18nProvider>
  );
}

function renderDetails(rename: OrganizationNameLoad | null) {
  return render(details(rename));
}

beforeEach(() => {
  resetDashboardNavigation();
  window.history.replaceState(null, "", `/dashboard/${SANDBOX_PROJECT.id}/settings`);
  mocks.save.mockReset();
  mocks.toast.success.mockClear();
  mocks.toast.error.mockClear();
  organization.reload.mockReset().mockResolvedValue(undefined);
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
    renderDetails({ ok: true, organizationId: "org_sdp", name: "Acme Labs" });

    await user.click(screen.getByRole("button", { name: "Rename organization" }));
    const input = screen.getByLabelText("Name");
    await user.clear(input);
    await user.type(input, "  Acme Holdings ");
    await user.click(screen.getByRole("button", { name: /^Save/ }));

    await waitFor(() => screen.getByText("Acme Holdings"));
    expect(mocks.save).toHaveBeenCalledWith("org_sdp", "Acme Holdings", expect.any(String));
    expect(organization.reload).toHaveBeenCalled();
    expect(mocks.toast.success).toHaveBeenCalledWith("Organization renamed");
  });

  it("keeps the saved name and logs it when Clerk's copy fails to reload", async () => {
    mocks.save.mockResolvedValue({ ok: true, value: "Acme Holdings" });
    const failure = new Error("offline");
    organization.reload.mockRejectedValueOnce(failure);
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const user = userEvent.setup();
    renderDetails({ ok: true, organizationId: "org_sdp", name: "Acme Labs" });

    await user.click(screen.getByRole("button", { name: "Rename organization" }));
    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Acme Holdings");
    await user.click(screen.getByRole("button", { name: /^Save/ }));

    await waitFor(() =>
      expect(consoleError).toHaveBeenCalledWith(
        "Could not reload the organization after a rename",
        failure
      )
    );
    screen.getByText("Acme Holdings");
    consoleError.mockRestore();
  });

  it("keeps the draft open and retries with the same key after a failed save", async () => {
    mocks.save.mockResolvedValueOnce({ ok: false, error: "Service unavailable" });
    mocks.save.mockResolvedValueOnce({ ok: true, value: "Acme Holdings" });
    const user = userEvent.setup();
    renderDetails({ ok: true, organizationId: "org_sdp", name: "Acme Labs" });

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
    renderDetails({ ok: true, organizationId: "org_sdp", name: "Acme Labs" });

    await user.click(screen.getByRole("button", { name: "Rename organization" }));
    await user.clear(screen.getByLabelText("Name"));
    expect(screen.getByRole("button", { name: /^Save/ })).toHaveProperty("disabled", true);

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    screen.getByText("Acme Labs");
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it("tells an admin the name could not be read instead of offering Clerk's", () => {
    renderDetails({ ok: false, error: "Service unavailable" });

    expect(screen.getByRole("alert").textContent).toBe(
      "Could not load the organization name: Service unavailable"
    );
    expect(screen.queryByText("Acme Labs")).toBeNull();
    expect(screen.queryByRole("button", { name: "Rename organization" })).toBeNull();
  });

  it("shows another admin's later rename over this page's save", async () => {
    mocks.save.mockResolvedValue({ ok: true, value: "Acme Holdings" });
    const user = userEvent.setup();
    const view = renderDetails({ ok: true, organizationId: "org_sdp", name: "Acme Labs" });

    await user.click(screen.getByRole("button", { name: "Rename organization" }));
    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Acme Holdings");
    await user.click(screen.getByRole("button", { name: /^Save/ }));
    await waitFor(() => screen.getByText("Acme Holdings"));

    view.rerender(details({ ok: true, organizationId: "org_sdp", name: "Acme Group" }));
    screen.getByText("Acme Group");
  });

  it("shows another admin's rename back to the name this page's save replaced", async () => {
    mocks.save.mockResolvedValue({ ok: true, value: "Acme Holdings" });
    const user = userEvent.setup();
    const view = renderDetails({ ok: true, organizationId: "org_sdp", name: "Acme Labs" });

    await user.click(screen.getByRole("button", { name: "Rename organization" }));
    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "Acme Holdings");
    await user.click(screen.getByRole("button", { name: /^Save/ }));
    await waitFor(() => screen.getByText("Acme Holdings"));

    view.rerender(details({ ok: true, organizationId: "org_sdp", name: "Acme Holdings" }));
    view.rerender(details({ ok: true, organizationId: "org_sdp", name: "Acme Labs" }));
    screen.getByText("Acme Labs");
  });
});
