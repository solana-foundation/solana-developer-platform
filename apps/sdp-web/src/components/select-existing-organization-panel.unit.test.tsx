// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getMessages } from "@/i18n/messages";
import { I18nProvider } from "@/i18n/provider";
import { dashboardRouter, resetDashboardNavigation } from "@/test/dashboard-navigation";
import {
  type OrganizationRefusal,
  SelectExistingOrganizationPanel,
} from "./select-existing-organization-panel";

interface InvitationFixture {
  id: string;
  publicOrganizationData: { id: string; name: string; imageUrl: string };
  accept: () => Promise<void>;
}

const mocks = vi.hoisted(() => {
  const invitations: InvitationFixture[] = [];
  const session: { activeOrganization: { id: string } | null } = { activeOrganization: null };
  return {
    session,
    isLoaded: true,
    memberships: [
      {
        organization: {
          id: "org_existing",
          name: "Existing workspace",
          imageUrl: "",
        },
      },
    ],
    invitations,
    fetchNext: vi.fn(),
    hasNextPage: false,
    isFetching: false,
    listsLoading: false,
    listsError: false,
    setActive: vi.fn(),
    revalidateMemberships: vi.fn(),
    revalidateInvitations: vi.fn(),
  };
});

vi.mock("@clerk/nextjs", () => ({
  useClerk: () => ({ setActive: mocks.setActive }),
  useOrganization: () => ({ organization: mocks.session.activeOrganization }),
  useOrganizationList: () => ({
    isLoaded: mocks.isLoaded,
    setActive: mocks.setActive,
    userMemberships: {
      data: mocks.memberships,
      fetchNext: mocks.fetchNext,
      hasNextPage: mocks.hasNextPage,
      isFetching: mocks.isFetching,
      isLoading: mocks.listsLoading,
      isError: mocks.listsError,
      revalidate: mocks.revalidateMemberships,
    },
    userInvitations: {
      data: mocks.invitations,
      isLoading: mocks.listsLoading,
      isError: false,
      revalidate: mocks.revalidateInvitations,
    },
  }),
}));

vi.mock("next/navigation", () => import("@/test/next-navigation"));

function renderPanel(props: { refusal: OrganizationRefusal | null; hasChoices: boolean }) {
  return render(
    <I18nProvider locale="en" messages={getMessages("en")}>
      <SelectExistingOrganizationPanel {...props} />
    </I18nProvider>
  );
}

describe("SelectExistingOrganizationPanel", () => {
  beforeEach(() => {
    cleanup();
    resetDashboardNavigation();
    mocks.isLoaded = true;
    mocks.memberships = [
      {
        organization: {
          id: "org_existing",
          name: "Existing workspace",
          imageUrl: "",
        },
      },
    ];
    mocks.invitations = [];
    mocks.fetchNext.mockReset();
    mocks.hasNextPage = false;
    mocks.isFetching = false;
    mocks.listsLoading = false;
    mocks.listsError = false;
    mocks.setActive.mockReset();
    mocks.setActive.mockResolvedValue(undefined);
    mocks.session.activeOrganization = null;
    mocks.revalidateMemberships.mockReset();
    mocks.revalidateInvitations.mockReset();
    vi.restoreAllMocks();
  });

  it.each<{ refusal: OrganizationRefusal | null; heading: string }>([
    { refusal: null, heading: "Name your organization" },
    { refusal: "no-access", heading: "No access to this organization" },
  ])("opens on '$heading' and the form with no choices, before Clerk's lists load", (row) => {
    mocks.memberships = [];
    mocks.listsLoading = true;
    renderPanel({ refusal: row.refusal, hasChoices: false });

    expect(screen.getByRole("heading", { name: row.heading })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Organization name" })).toBeTruthy();
    expect(screen.queryByText("Select organization")).toBeNull();
    expect(screen.queryByText("Loading…")).toBeNull();
  });

  it("offers existing memberships without an organization creation action", () => {
    renderPanel({ refusal: null, hasChoices: true });

    expect(screen.getByRole("button", { name: "Existing workspace" })).toBeTruthy();
    expect(screen.queryByText(/create organization/i)).toBeNull();
  });

  it("activates the selected membership and refreshes the server layout", async () => {
    const user = userEvent.setup();
    renderPanel({ refusal: null, hasChoices: true });

    await user.click(screen.getByRole("button", { name: "Existing workspace" }));

    expect(mocks.setActive).toHaveBeenCalledWith({ organization: "org_existing" });
    expect(dashboardRouter.refresh).toHaveBeenCalledOnce();
  });

  it("offers to create an organization when the choices are gone by the time Clerk's lists load", () => {
    mocks.memberships = [];
    renderPanel({ refusal: null, hasChoices: true });

    expect(screen.getByRole("heading", { name: "Name your organization" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Organization name" })).toBeTruthy();
  });

  it("waits for Clerk's lists before offering to create an organization", () => {
    // Clerk reports isLoaded once the user is known and serves each list as
    // empty until its request lands: a person with an organization must not be
    // asked to create one meanwhile.
    mocks.memberships = [];
    mocks.listsLoading = true;
    renderPanel({ refusal: null, hasChoices: true });

    expect(screen.getByText("Loading…")).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Organization name" })).toBeNull();
    expect(screen.queryByRole("heading", { name: "Name your organization" })).toBeNull();
  });

  it("offers a retry, not organization creation, when Clerk's lists fail to load", async () => {
    const user = userEvent.setup();
    mocks.memberships = [];
    mocks.listsError = true;
    renderPanel({ refusal: null, hasChoices: true });

    expect(screen.getByRole("heading", { name: "Could not load your organizations" })).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Organization name" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Retry" }));

    expect(mocks.revalidateMemberships).toHaveBeenCalledOnce();
    expect(mocks.revalidateInvitations).toHaveBeenCalledOnce();
  });

  it("accepts a pending invitation before activating its organization", async () => {
    const user = userEvent.setup();
    const accept = vi.fn(async () => {});
    mocks.memberships = [];
    mocks.invitations = [
      {
        id: "orginv_test",
        publicOrganizationData: { id: "org_invited", name: "Invited workspace", imageUrl: "" },
        accept,
      },
    ];
    renderPanel({ refusal: null, hasChoices: true });

    expect(screen.queryByRole("textbox", { name: "Organization name" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Join Invited workspace" }));

    expect(accept).toHaveBeenCalledOnce();
    expect(mocks.setActive).toHaveBeenCalledWith({ organization: "org_invited" });
    expect(accept.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.setActive.mock.invocationCallOrder[0]
    );
    expect(dashboardRouter.refresh).toHaveBeenCalledOnce();
  });

  it("with no access, drops the refused organization and offers the others", () => {
    mocks.memberships = [
      { organization: { id: "org_existing", name: "Existing workspace", imageUrl: "" } },
      { organization: { id: "org_other", name: "Other workspace", imageUrl: "" } },
    ];
    mocks.session.activeOrganization = { id: "org_existing" };
    renderPanel({ refusal: "no-access", hasChoices: true });

    expect(screen.getByRole("heading", { name: "No access to this organization" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Existing workspace" })).toBeNull();
    expect(screen.getByRole("button", { name: "Other workspace" })).toBeTruthy();
  });

  it("tells an invitee whose invitation expired to ask an admin for a new one", () => {
    mocks.session.activeOrganization = { id: "org_existing" };
    renderPanel({ refusal: "invitation-expired", hasChoices: true });

    expect(screen.getByRole("heading", { name: "Your invitation has expired" })).toBeTruthy();
    expect(screen.getByText(/Ask an admin of the organization to send you a new one/)).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "No access to this organization" })).toBeNull();
  });

  it("tells a member of a suspended organization to contact support", () => {
    mocks.session.activeOrganization = { id: "org_existing" };
    renderPanel({ refusal: "organization-suspended", hasChoices: true });

    expect(screen.getByRole("heading", { name: "This organization is suspended" })).toBeTruthy();
    expect(screen.getByText(/Contact SDP support to restore access/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Existing workspace" })).toBeNull();
  });

  it("keeps an accepted invitation accepted when switching to its organization fails", async () => {
    const user = userEvent.setup();
    const error = vi.spyOn(toast, "error");
    const accept = vi.fn(async () => {});
    mocks.memberships = [];
    mocks.invitations = [
      {
        id: "orginv_test",
        publicOrganizationData: { id: "org_invited", name: "Invited workspace", imageUrl: "" },
        accept,
      },
    ];
    mocks.setActive.mockRejectedValue(new Error("switch refused"));
    renderPanel({ refusal: null, hasChoices: true });

    await user.click(screen.getByRole("button", { name: "Join Invited workspace" }));

    await waitFor(() =>
      expect(error).toHaveBeenCalledWith(
        "Joined, but could not switch to the organization. Choose it from the list."
      )
    );
    expect(accept).toHaveBeenCalledOnce();
    expect(mocks.revalidateInvitations).toHaveBeenCalledOnce();
    expect(mocks.revalidateMemberships).toHaveBeenCalledOnce();
    expect(dashboardRouter.refresh).not.toHaveBeenCalled();
  });

  it("loads more existing memberships when Clerk has another page", async () => {
    const user = userEvent.setup();
    mocks.hasNextPage = true;
    renderPanel({ refusal: null, hasChoices: true });

    await user.click(screen.getByRole("button", { name: "Load more" }));

    expect(mocks.fetchNext).toHaveBeenCalledOnce();
  });
});
