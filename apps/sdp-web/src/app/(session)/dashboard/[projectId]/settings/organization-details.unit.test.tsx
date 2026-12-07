// @vitest-environment jsdom
import * as clerkSdk from "@clerk/nextjs";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import { FreshSWRCache } from "@/test/swr";
import { OrganizationDetails } from "./organization-details";
import * as organizationSettings from "./organization-settings";

const mocks = {
  read: vi.spyOn(organizationSettings, "readOrganizationName"),
  save: vi.spyOn(organizationSettings, "saveOrganizationName"),
  reloadClerkOrganization: vi.fn(),
  revalidateMemberships: vi.fn(),
  toast: {
    success: vi.spyOn(toast, "success"),
    error: vi.spyOn(toast, "error"),
  },
};

function renderDetails(canRename: boolean) {
  render(
    <I18nProvider locale="en" messages={getMessages("en")}>
      <FreshSWRCache>
        <OrganizationDetails
          organizationId="org_sdp"
          clerkOrganizationId="org_clerk_test"
          canRename={canRename}
        />
      </FreshSWRCache>
    </I18nProvider>
  );
}

// The exact name waits out a save in flight: a loading button reads "Save Loading".
async function rename(user: ReturnType<typeof userEvent.setup>, name: string) {
  const save = await screen.findByRole("button", { name: "Save" });
  const field = screen.getByRole("textbox", { name: "Name" });
  await user.clear(field);
  await user.type(field, name);
  await user.click(save);
}

beforeEach(() => {
  mocks.read.mockReset();
  mocks.read.mockResolvedValue("Acme");
  mocks.save.mockReset();
  mocks.reloadClerkOrganization.mockReset();
  mocks.reloadClerkOrganization.mockResolvedValue(undefined);
  mocks.revalidateMemberships.mockReset();
  mocks.revalidateMemberships.mockResolvedValue(undefined);
  mocks.toast.success.mockClear();
  mocks.toast.error.mockClear();
  vi.mocked(vi.spyOn(clerkSdk, "useOrganization"), { partial: true, deep: true }).mockReturnValue({
    organization: { reload: mocks.reloadClerkOrganization },
  });
  vi.mocked(vi.spyOn(clerkSdk, "useOrganizationList"), {
    partial: true,
    deep: true,
  }).mockReturnValue({ userMemberships: { revalidate: mocks.revalidateMemberships } });
});

afterEach(() => {
  cleanup();
});

describe("OrganizationDetails", () => {
  it("offers no rename to a member who may not rename", async () => {
    renderDetails(false);

    await screen.findByText("Acme");
    expect(screen.queryByRole("button", { name: "Rename" })).toBeNull();
  });

  it("shows why the name could not be read", async () => {
    mocks.read.mockRejectedValue(new Error("forbidden"));
    renderDetails(true);

    expect((await screen.findByRole("alert")).textContent).toBe(
      "Could not load the organization: forbidden"
    );
    expect(screen.queryByRole("button", { name: "Rename" })).toBeNull();
  });

  it("saves the trimmed name and shows the API's answer without reading it again", async () => {
    mocks.save.mockResolvedValue({ ok: true, value: "Acme Labs Inc." });
    const user = userEvent.setup();
    renderDetails(true);

    await user.click(await screen.findByRole("button", { name: "Rename" }));
    await rename(user, "  Acme Labs  ");

    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledWith("Organization renamed"));
    expect(mocks.save).toHaveBeenCalledWith("org_sdp", "Acme Labs", expect.any(String));
    screen.getByText("Acme Labs Inc.");
    expect(screen.queryByRole("textbox", { name: "Name" })).toBeNull();
    expect(mocks.read).toHaveBeenCalledOnce();
    expect(mocks.reloadClerkOrganization).toHaveBeenCalledOnce();
    expect(mocks.revalidateMemberships).toHaveBeenCalledOnce();
  });

  it("keeps the draft after a refusal, retrying it with the same key and a new name with a new one", async () => {
    mocks.save
      .mockResolvedValueOnce({ ok: false, error: "conflict" })
      .mockResolvedValueOnce({ ok: false, error: "conflict" })
      .mockResolvedValueOnce({ ok: true, value: "Acme Group" });
    const user = userEvent.setup();
    renderDetails(true);

    await user.click(await screen.findByRole("button", { name: "Rename" }));
    await rename(user, "Acme Labs");
    await waitFor(() =>
      expect(mocks.toast.error).toHaveBeenCalledWith("Could not rename the organization: conflict")
    );
    screen.getByDisplayValue("Acme Labs");

    await user.click(await screen.findByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledTimes(2));
    await rename(user, "Acme Group");
    await waitFor(() => screen.getByText("Acme Group"));

    const [first, retry, other] = mocks.save.mock.calls;
    expect([first[1], retry[1], other[1]]).toEqual(["Acme Labs", "Acme Labs", "Acme Group"]);
    expect(retry[2]).toBe(first[2]);
    expect(other[2]).not.toBe(first[2]);
  });

  it.each([
    ["the active organization", "reloadClerkOrganization"],
    ["the membership list", "revalidateMemberships"],
  ] as const)("tells the admin to reload when %s cannot be refreshed", async (_, refresh) => {
    mocks.save.mockResolvedValue({ ok: true, value: "Acme Labs" });
    mocks[refresh].mockRejectedValue(new Error("offline"));
    const user = userEvent.setup();
    renderDetails(true);

    await user.click(await screen.findByRole("button", { name: "Rename" }));
    await rename(user, "Acme Labs");

    await waitFor(() =>
      expect(mocks.toast.success).toHaveBeenCalledWith(
        "Organization renamed. Reload the page to see the new name in the organization switcher."
      )
    );
    expect(mocks.toast.success).toHaveBeenCalledOnce();
    screen.getByText("Acme Labs");
  });
});
