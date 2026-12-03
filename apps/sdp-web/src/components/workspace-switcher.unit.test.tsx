// @vitest-environment jsdom

import type { Project } from "@sdp/types/projects";
import type { OrganizationRole } from "@sdp/types/roles";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as workspaceContext from "@/contexts/dashboard-workspace-context";
import { resolveDashboardAccess } from "@/lib/dashboard-access";
import { setDashboardUrl } from "@/test/dashboard-navigation";
import { EnglishI18n } from "@/test/i18n";
import { PRODUCTION_PROJECT, SANDBOX_PROJECT } from "@/test/projects";
import { dashboardFlagsAt } from "@/test/release-channel-flags";
import { WorkspaceSwitcher } from "./workspace-switcher";

const mocks = vi.hoisted(() => {
  const workspace: {
    sandboxProject: Project | null;
    productionProject: Project | null;
    sdpEnvironment: Project["environment"];
    selectedProjectId: string;
    isProjectSwitching: boolean;
  } = {
    sandboxProject: null,
    productionProject: null,
    sdpEnvironment: "sandbox",
    selectedProjectId: "",
    isProjectSwitching: false,
  };
  const member: { role: OrganizationRole } = { role: "admin" };
  const flags = { sandboxOnBeta: false };
  const deployment = { sandboxOnly: false };
  return {
    workspace,
    deployment,
    member,
    flags,
    organizationLoaded: true,
    selectProject: vi.fn(),
    setActive: vi.fn<(params: { organization: string }) => Promise<void>>(),
    switching: vi.fn<(isSwitching: boolean) => void>(),
    acme: { id: "org_test_acme", name: "Acme", imageUrl: null },
    globex: { id: "org_test_globex", name: "Globex", imageUrl: null },
  };
});

vi.mock("next/navigation", () => import("@/test/next-navigation"));
vi.mock("@/lib/deployment-sandbox-only", () => ({
  useDeploymentSandboxOnly: () => mocks.deployment.sandboxOnly,
}));
vi.mock("@clerk/nextjs", () => ({
  useOrganization: () => ({ isLoaded: mocks.organizationLoaded, organization: mocks.acme }),
  useOrganizationList: () => ({
    isLoaded: true,
    setActive: mocks.setActive,
    userMemberships: { data: [{ organization: mocks.acme }, { organization: mocks.globex }] },
  }),
}));

function showProject(project: Project) {
  setDashboardUrl(`/dashboard/${project.id}/payments`, {});
  mocks.workspace.selectedProjectId = project.id;
  mocks.workspace.sdpEnvironment = project.environment;
}

function renderSwitcher() {
  render(<WorkspaceSwitcher onOrganizationSwitchingChange={mocks.switching} />, {
    wrapper: EnglishI18n,
  });
}

async function openSwitcher() {
  const user = userEvent.setup();
  renderSwitcher();
  const trigger = screen.getByRole("button", { name: "Acme" });
  await user.click(trigger);
  return { user, trigger };
}

beforeEach(() => {
  mocks.workspace.sandboxProject = SANDBOX_PROJECT;
  mocks.workspace.productionProject = PRODUCTION_PROJECT;
  mocks.member.role = "admin";
  mocks.flags.sandboxOnBeta = false;
  mocks.deployment.sandboxOnly = false;
  mocks.organizationLoaded = true;
  mocks.selectProject.mockReset();
  mocks.switching.mockReset();
  mocks.setActive.mockReset();
  mocks.setActive.mockResolvedValue(undefined);
  vi.mocked(vi.spyOn(workspaceContext, "useDashboardWorkspace"), {
    partial: true,
  }).mockImplementation(() => ({
    ...mocks.workspace,
    dashboardAccess: resolveDashboardAccess(mocks.member.role),
    flags: { ...dashboardFlagsAt("stable"), sandboxOnBeta: mocks.flags.sandboxOnBeta },
    selectProject: mocks.selectProject,
    // The provider's switch: it records the request, then asks Clerk.
    switchOrganization: (organization: string) => mocks.setActive({ organization }),
  }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("WorkspaceSwitcher", () => {
  it("marks the active organization and environment, and switches to the other environment", async () => {
    showProject(PRODUCTION_PROJECT);
    const { user, trigger } = await openSwitcher();

    expect(within(trigger).getByText("Production")).toBeDefined();
    expect(screen.getByRole("menuitem", { name: /Acme$/ }).getAttribute("aria-current")).toBe(
      "true"
    );
    expect(
      screen.getByRole("menuitem", { name: /Globex$/ }).getAttribute("aria-current")
    ).toBeNull();
    expect(screen.getByText("Environments of Acme")).toBeDefined();
    const production = screen.getByRole("menuitem", { name: /^Production/ });
    const sandbox = screen.getByRole("menuitem", { name: /^Sandbox/ });
    expect(within(production).getByText("Mainnet · real funds")).toBeDefined();
    expect(production.getAttribute("aria-current")).toBe("true");
    expect(within(sandbox).getByText("Devnet · test tokens")).toBeDefined();
    expect(sandbox.getAttribute("aria-current")).toBeNull();

    await user.click(sandbox);

    expect(mocks.selectProject).toHaveBeenCalledExactlyOnceWith(SANDBOX_PROJECT.id);
  });

  it("links an admin from a locked Production to mainnet access while the organization has no production project", async () => {
    mocks.workspace.productionProject = null;
    showProject(SANDBOX_PROJECT);
    const { trigger } = await openSwitcher();

    expect(within(trigger).getByText("Sandbox")).toBeDefined();
    expect(screen.getByRole("menuitem", { name: /^Sandbox/ }).getAttribute("aria-current")).toBe(
      "true"
    );
    const production = screen.getByRole("menuitem", { name: /^Production/ });
    expect(within(production).getByText("Mainnet · after review")).toBeDefined();
    expect(within(production).getByText("Request access")).toBeDefined();
    expect(production.getAttribute("href")).toBe(
      `/dashboard/${SANDBOX_PROJECT.id}/settings#mainnet-access`
    );
  });

  it("links sandbox members directly to mainnet sign-up on the hosted sandbox", async () => {
    mocks.workspace.productionProject = null;
    mocks.deployment.sandboxOnly = true;
    mocks.member.role = "member";
    showProject(SANDBOX_PROJECT);
    await openSwitcher();

    const production = screen.getByRole("menuitem", { name: /^Production/ });
    expect(within(production).getByText("Mainnet sign-up · platform.solana.com")).toBeDefined();
    expect(within(production).queryByText("Request access")).toBeNull();
    expect(production.getAttribute("href")).toBe("https://platform.solana.com/sign-up");
    expect(production.getAttribute("target")).toBe("_blank");
  });

  it("links to the hosted sandbox where the deployment serves mainnet only", async () => {
    mocks.workspace.sandboxProject = null;
    mocks.flags.sandboxOnBeta = true;
    showProject(PRODUCTION_PROJECT);
    await openSwitcher();

    const sandbox = screen.getByRole("menuitem", { name: /^Sandbox/ });
    expect(within(sandbox).getByText("Devnet · platform-devnet.solana.com")).toBeDefined();
    expect(sandbox.getAttribute("href")).toBe("https://platform-devnet.solana.com");
    expect(sandbox.getAttribute("target")).toBe("_blank");
  });

  it("offers no hosted sandbox while the flag is off", async () => {
    mocks.workspace.sandboxProject = null;
    showProject(PRODUCTION_PROJECT);
    await openSwitcher();

    expect(screen.queryByRole("menuitem", { name: /^Sandbox/ })).toBeNull();
  });

  it("disables a locked Production for a member and says only an admin can request access", async () => {
    mocks.workspace.productionProject = null;
    mocks.member.role = "member";
    showProject(SANDBOX_PROJECT);
    await openSwitcher();

    const production = screen.getByRole("menuitem", {
      name: /^Production.*Only an admin can request mainnet access\.$/,
    });
    expect(production.getAttribute("aria-disabled")).toBe("true");
    expect(production.getAttribute("href")).toBeNull();
  });

  it("links Organization settings inside the URL's Project", async () => {
    showProject(SANDBOX_PROJECT);
    await openSwitcher();

    expect(
      screen.getByRole("menuitem", { name: "Organization settings" }).getAttribute("href")
    ).toBe(`/dashboard/${SANDBOX_PROJECT.id}/settings`);
  });

  it("shows a loading placeholder while Clerk resolves the organization", () => {
    mocks.organizationLoaded = false;
    showProject(SANDBOX_PROJECT);
    renderSwitcher();

    expect(screen.getByRole("status").getAttribute("aria-busy")).toBe("true");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("keeps the current organization without restarting the workspace", async () => {
    showProject(SANDBOX_PROJECT);
    const { user } = await openSwitcher();

    await user.click(screen.getByRole("menuitem", { name: /Acme$/ }));

    expect(mocks.setActive).not.toHaveBeenCalled();
    expect(mocks.switching).not.toHaveBeenCalled();
  });

  it("shows a pending switch until Clerk has made the organization active", async () => {
    const pending = Promise.withResolvers<void>();
    mocks.setActive.mockReturnValue(pending.promise);
    showProject(SANDBOX_PROJECT);
    const { user, trigger } = await openSwitcher();

    await user.click(screen.getByRole("menuitem", { name: /Globex$/ }));

    expect(mocks.setActive).toHaveBeenCalledExactlyOnceWith({ organization: mocks.globex.id });
    expect(trigger.getAttribute("aria-busy")).toBe("true");
    expect(mocks.switching.mock.calls).toEqual([[true]]);
    pending.resolve();
    await waitFor(() => expect(mocks.switching.mock.calls).toEqual([[true], [false]]));
  });

  it("holds every menu item, Organization settings included, while a switch is pending", async () => {
    mocks.setActive.mockReturnValue(Promise.withResolvers<void>().promise);
    showProject(SANDBOX_PROJECT);
    const { user, trigger } = await openSwitcher();

    await user.click(screen.getByRole("menuitem", { name: /Globex$/ }));
    await user.click(trigger);

    expect(
      [/Acme$/, /^Sandbox/, "Organization settings"].map((name) =>
        screen.getByRole("menuitem", { name }).getAttribute("aria-disabled")
      )
    ).toEqual(["true", "true", "true"]);
  });

  it("reports a refused switch and makes the current workspace usable again", async () => {
    const toastError = vi.spyOn(toast, "error");
    mocks.setActive.mockRejectedValue(new Error("Switch refused"));
    showProject(SANDBOX_PROJECT);
    const { user, trigger } = await openSwitcher();

    await user.click(screen.getByRole("menuitem", { name: /Globex$/ }));

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith("Could not switch organizations. Try again.")
    );
    expect(mocks.switching.mock.calls).toEqual([[true], [false]]);
    expect(trigger.getAttribute("aria-busy")).toBe("false");
  });
});
