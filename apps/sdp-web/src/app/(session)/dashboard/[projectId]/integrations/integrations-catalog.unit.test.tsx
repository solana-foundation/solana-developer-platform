// @vitest-environment jsdom

import type { Integrations } from "@sdp/types/integrations";
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DashboardHeaderTabsHideContext,
  DashboardHeaderTabsTrailingContext,
} from "@/components/dashboard-header-tabs-context";
import { setDashboardUrl } from "@/test/dashboard-navigation";
import { EnglishI18n } from "@/test/i18n";
import { SANDBOX_PROJECT } from "@/test/projects";
import { projectProviderAvailability } from "@/test/provider-availability";
import { IntegrationsCatalog } from "./integrations-catalog";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

// Every other custody provider is listed with no mode and Stripe as unavailable, so the
// catalog leaves them out.
const CATALOG_INPUT = {
  project: SANDBOX_PROJECT,
  custody: [
    { provider: "privy", modes: ["byok"] },
    { provider: "fireblocks", modes: ["byok"] },
  ],
  connected: ["privy"],
  ramps: ["moonpay"],
  earn: ["kamino"],
  rpc: ["helius", "triton"],
} satisfies Parameters<typeof projectProviderAvailability>[0];
const INTEGRATIONS = projectProviderAvailability(CATALOG_INPUT);
const INTEGRATIONS_WITHOUT_RAMPS = projectProviderAvailability({ ...CATALOG_INPUT, ramps: [] });

function renderCatalog(): void {
  render(<IntegrationsCatalog integrations={INTEGRATIONS} />, { wrapper: EnglishI18n });
}

function sectionTitles(): (string | null)[] {
  return screen.queryAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
}

function section(title: string): HTMLElement {
  const container = screen.getByRole("heading", { level: 2, name: title }).closest("section");
  assert(container !== null);
  return container;
}

function row(sectionTitle: string, label: string): HTMLElement {
  const item = within(section(sectionTitle)).getByText(label).closest("li");
  assert(item !== null);
  return item;
}

describe("IntegrationsCatalog", () => {
  beforeEach(() => {
    setDashboardUrl(`/dashboard/${SANDBOX_PROJECT.id}/integrations`, {});
    renderCatalog();
  });

  afterEach(() => {
    cleanup();
  });

  it("renders one section per family with a listed provider, in the catalog's order", () => {
    expect(sectionTitles()).toEqual(["Custody", "RPC", "Ramps"]);
  });

  it("labels each row with its state", () => {
    expect(within(row("Custody", "Privy")).getByText("Connected")).toBeTruthy();
    expect(within(row("Custody", "Fireblocks")).getByText("Not configured")).toBeTruthy();
    expect(within(row("RPC", "Helius")).getByText("Provided by SDP")).toBeTruthy();
    expect(within(row("Ramps", "MoonPay")).getByText("Provided by SDP")).toBeTruthy();
  });

  it("counts connected rows only on sections with something to configure", () => {
    expect(within(section("Custody")).getByText("1 of 2 connected")).toBeTruthy();
    expect(within(section("Ramps")).queryByText(/connected$/)).toBeNull();
  });

  it("shows each custody provider's category", () => {
    expect(within(row("Custody", "Privy")).getByText("API")).toBeTruthy();
    expect(within(row("Custody", "Fireblocks")).getByText("Institutional")).toBeTruthy();
  });

  it("links only the rows a project can configure, each to its page in this project", () => {
    expect(
      screen.getAllByRole("link").map((link) => [link.textContent, link.getAttribute("href")])
    ).toEqual([
      ["Privy", `/dashboard/${SANDBOX_PROJECT.id}/integrations/privy`],
      ["Fireblocks", `/dashboard/${SANDBOX_PROJECT.id}/integrations/fireblocks`],
    ]);
  });
});

describe("IntegrationsCatalog tabs and search", () => {
  const catalogUrl = `/dashboard/${SANDBOX_PROJECT.id}/integrations`;
  let slot: HTMLDivElement;
  const hideTabs = vi.fn<(tabIds: readonly string[] | null) => void>();

  function openCatalog(search: string, integrations: Integrations): void {
    window.history.replaceState(null, "", `${catalogUrl}${search}`);
    setDashboardUrl(`${catalogUrl}${search}`, {});
    render(<IntegrationsCatalog integrations={integrations} />, {
      wrapper: ({ children }: { children: ReactNode }) => (
        <EnglishI18n>
          <DashboardHeaderTabsHideContext.Provider value={hideTabs}>
            <DashboardHeaderTabsTrailingContext.Provider value={slot}>
              {children}
            </DashboardHeaderTabsTrailingContext.Provider>
          </DashboardHeaderTabsHideContext.Provider>
        </EnglishI18n>
      ),
    });
  }

  beforeEach(() => {
    hideTabs.mockClear();
    slot = document.createElement("div");
    document.body.append(slot);
  });

  afterEach(() => {
    cleanup();
    slot.remove();
    window.history.replaceState(null, "", "/");
  });

  it("shows only the section a family tab names", () => {
    openCatalog("?tab=ramps", INTEGRATIONS);

    expect(sectionTitles()).toEqual(["Ramps"]);
  });

  it("hides the tab of every family with nothing for the project while it is mounted", () => {
    openCatalog("", INTEGRATIONS_WITHOUT_RAMPS);
    expect(hideTabs).toHaveBeenLastCalledWith(["ramps"]);

    cleanup();
    expect(hideTabs).toHaveBeenLastCalledWith(null);
  });

  it("lands on All when a family tab names a family with nothing for the project", () => {
    openCatalog("?tab=ramps", INTEGRATIONS_WITHOUT_RAMPS);

    expect(sectionTitles()).toEqual(["Custody", "RPC"]);
  });

  it("filters rows by provider name or id, hiding sections without a match", async () => {
    const user = userEvent.setup();
    openCatalog("", INTEGRATIONS);
    const search = screen.getByRole("searchbox", { name: "Search integrations" });

    await user.type(search, "fire");
    expect(sectionTitles()).toEqual(["Custody"]);
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
      expect.stringContaining("Fireblocks"),
    ]);

    await user.clear(search);
    await user.type(search, "triton");
    expect(sectionTitles()).toEqual(["RPC"]);
  });

  it("offers to clear a search nothing matches, restoring every section", async () => {
    const user = userEvent.setup();
    openCatalog("", INTEGRATIONS);

    await user.type(screen.getByRole("searchbox"), "no-such-provider");
    expect(sectionTitles()).toEqual([]);
    expect(screen.getByText("No integrations match")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Clear search" }));
    expect(sectionTitles()).toEqual(["Custody", "RPC", "Ramps"]);
  });
});
