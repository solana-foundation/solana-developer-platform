// @vitest-environment jsdom

import type { OrganizationRole } from "@sdp/types/roles";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  waitForElementToBeRemoved,
  within,
} from "@testing-library/react";
import { type ReactNode, Suspense } from "react";
import { Toaster } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardHeaderTabsTrailingContext } from "@/components/dashboard-header-tabs-trailing-context";
import { DashboardReadSeeds } from "@/lib/dashboard-read-seed";
import { seedDashboardRead } from "@/lib/seed-dashboard-read";
import { readWalletFavorites, walletFavoritesKey } from "@/lib/wallet-favorites";
import { stubClerkSession } from "@/test/clerk";
import {
  dashboardDataResponse,
  dashboardErrorResponse,
  sentDashboardRequests,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import {
  dashboardRouter,
  resetDashboardNavigation,
  setDashboardUrl,
} from "@/test/dashboard-navigation";
import { SANDBOX_PROJECT } from "@/test/projects";
import { required } from "@/test/required";
import { syntheticWalletAddress, walletsWorkspace } from "@/test/wallets";
import { custodyQueryKeys } from "./custody-query-key";
import type { WalletListEntry } from "./wallet-list-schema";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const { WalletsOverview } = await import("./wallets-overview");

const WALLETS_PATH = `/dashboard/${SANDBOX_PROJECT.id}/wallets`;
const LIST_PATH = "/api/dashboard/wallets";
const BALANCES_PATH = "/api/dashboard/wallets?includeBalances=true&view=summary";

/** A listed wallet with every field present, so the same value seeds the list and answers it. */
type ListedWallet = Required<WalletListEntry>;

function favoritesKey(): string {
  const key = walletFavoritesKey({ userId: "user_test", orgId: "org_test" }, SANDBOX_PROJECT.id);
  if (key === null) throw new Error("The Sandbox Project has no favorites key");
  return key;
}

function makeWallet(overrides: Partial<ListedWallet>): ListedWallet {
  return {
    provider: "fireblocks",
    isRuntimeExecutionAllowed: true,
    walletId: "fb_wallet",
    publicKey: syntheticWalletAddress(1),
    label: "Settlement Fireblocks",
    purpose: "transfer",
    status: "active",
    ...overrides,
  };
}

const SETTLEMENT = makeWallet({});
const OFF_RAMP = makeWallet({
  provider: "dfns",
  walletId: "wa-offramp",
  publicKey: syntheticWalletAddress(2),
  label: "Off ramp demo wallet",
  purpose: "root",
});
const WALLETS = [SETTLEMENT, OFF_RAMP];

let slot: HTMLDivElement;
let fetchMock: ReturnType<typeof stubDashboardFetch>;
let answerList: () => Response;
let answerBalances: () => Response | Promise<Response>;

function balancesOf(wallets: readonly ListedWallet[]): Response {
  return dashboardDataResponse(200, {
    wallets: wallets.map(({ walletId }) => ({ walletId, balances: [] })),
  });
}

/** The browser's list read answers with `wallets`, and the cards' balances read covers them. */
function serve(wallets: ListedWallet[]) {
  answerList = () => dashboardDataResponse(200, { wallets });
  answerBalances = () => balancesOf(wallets);
}

function openOverview(search = "") {
  setDashboardUrl(`${WALLETS_PATH}${search}`, {});
  window.history.replaceState(null, "", `${WALLETS_PATH}${search}`);
}

/** Mounts the overview with the list seeded as the page seeds it, or with no seed. */
async function mount(seeded: ListedWallet[] | null, role: OrganizationRole) {
  const Workspace = walletsWorkspace(role);
  const seeds =
    seeded === null ? [] : [seedDashboardRead(custodyQueryKeys.wallets(), Promise.resolve(seeded))];
  await act(async () => {
    render(<WalletsOverview canManageCustody={role === "admin"} configsError={null} />, {
      wrapper: ({ children }: { children: ReactNode }) => (
        <Workspace>
          <DashboardReadSeeds seeds={seeds}>
            <DashboardHeaderTabsTrailingContext.Provider value={slot}>
              <Suspense fallback={null}>{children}</Suspense>
            </DashboardHeaderTabsTrailingContext.Provider>
          </DashboardReadSeeds>
          <Toaster />
        </Workspace>
      ),
    });
  });
}

async function renderListed(wallets: ListedWallet[], role: OrganizationRole) {
  serve(wallets);
  await mount(wallets, role);
}

/** No seed, and the browser's own read of the list fails: the list has never answered. */
async function renderUnread() {
  answerList = () => dashboardErrorResponse(503, "Upstream timed out");
  await mount(null, "admin");
}

/**
 * Presses Undo on the toast titled `title`, and waits for the toast to close. Sonner removes a
 * closed toast on a timer that unmounting does not cancel; one still running when the suite ends
 * fires after the DOM is gone.
 */
async function undoFrom(title: string): Promise<void> {
  const toast = required(
    (await screen.findByText(title)).closest<HTMLElement>("[data-sonner-toast]")
  );
  fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
  await waitForElementToBeRemoved(toast);
}

function walletLinks(): HTMLElement[] {
  return screen.queryAllByRole("link", { name: /^Open / });
}

function sentPaths(): string[] {
  return sentDashboardRequests(fetchMock).map((request) => request.path);
}

beforeEach(() => {
  stubClerkSession();
  resetDashboardNavigation();
  openOverview();
  window.localStorage.clear();
  slot = document.createElement("div");
  document.body.append(slot);
  fetchMock = stubDashboardFetch((request) => {
    switch (request.path) {
      case LIST_PATH:
        return answerList();
      case BALANCES_PATH:
        return answerBalances();
      default:
        throw new Error(`No answer for ${request.path}`);
    }
  });
});
afterEach(() => {
  cleanup();
  slot.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState(null, "", "/");
});

describe("wallet cards", () => {
  it("names each wallet with its purpose and provider, root wallets included", async () => {
    await renderListed(WALLETS, "admin");
    const settlement = await screen.findByRole("link", { name: "Open Settlement Fireblocks" });
    const offRamp = screen.getByRole("link", { name: "Open Off ramp demo wallet" });
    expect(screen.getByText("Transfers · Fireblocks")).not.toBeNull();
    expect(screen.getByText("Root wallet · DFNS")).not.toBeNull();
    expect(settlement.getAttribute("href")).toBe(`${WALLETS_PATH}/fb_wallet`);
    expect(offRamp.getAttribute("href")).toBe(`${WALLETS_PATH}/wa-offramp`);
  });

  it("marks only a wallet whose signing is restricted", async () => {
    await renderListed([{ ...SETTLEMENT, isRuntimeExecutionAllowed: false }, OFF_RAMP], "admin");
    await screen.findByRole("link", { name: "Open Off ramp demo wallet" });
    expect(screen.getAllByText(/Restricted/)).toHaveLength(1);
  });

  it("re-reads the list and the card balances from the tab row, without reloading the page", async () => {
    await renderListed(WALLETS, "admin");
    // The list is seeded, so the page itself reads only the cards' balances.
    await waitFor(() => expect(sentPaths()).toEqual([BALANCES_PATH]));

    fireEvent.click(within(slot).getByRole("button", { name: "Refresh wallets and balances" }));

    await waitFor(() => expect(sentPaths().slice(1).sort()).toEqual([LIST_PATH, BALANCES_PATH]));
    expect(dashboardRouter.refresh).not.toHaveBeenCalled();
  });

  it("switches to the list view from the tab row", async () => {
    await renderListed(WALLETS, "admin");
    const list = await within(slot).findByRole("radio", { name: "List" });
    act(() => {
      fireEvent.click(list);
    });
    expect(window.location.search).toBe("?view=list");
  });

  it("says when the balances arrived, and nothing before they have", async () => {
    const balances = Promise.withResolvers<Response>();
    serve(WALLETS);
    answerBalances = () => balances.promise;
    await mount(WALLETS, "admin");
    await screen.findByRole("link", { name: "Open Settlement Fireblocks" });
    expect(slot.querySelector("time")).toBeNull();

    balances.resolve(balancesOf(WALLETS));
    const time = await waitFor(() => required(slot.querySelector("time")));
    expect(time.getAttribute("dateTime")).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("leaves the tab row alone on the API Playground tab", async () => {
    openOverview("?tab=playground");
    await renderListed(WALLETS, "admin");
    await screen.findByRole("link", { name: "Open Settlement Fireblocks" });
    expect(slot.childElementCount).toBe(0);
  });

  it("lists the wallets as rows when the list view is chosen", async () => {
    openOverview("?view=list");
    await renderListed(WALLETS, "admin");
    const [, settlementRow, offRampRow] = await screen.findAllByRole("row");
    expect(within(settlementRow).getByText("Transfers · Fireblocks")).not.toBeNull();
    expect(within(offRampRow).getByText("Root wallet · DFNS")).not.toBeNull();
  });
});

describe("search", () => {
  it("shows no field for a handful of wallets, and ignores a search left in the URL", async () => {
    openOverview("?query=offramp");
    await renderListed(WALLETS, "admin");
    await screen.findByRole("link", { name: "Open Settlement Fireblocks" });
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(walletLinks()).toHaveLength(2);
  });

  it("filters a long list by the search in the URL", async () => {
    openOverview("?query=vault-7");
    const many = Array.from({ length: 8 }, (_, index) =>
      makeWallet({
        walletId: `vault-${index}`,
        publicKey: syntheticWalletAddress(10 + index),
        label: `Vault ${index}`,
      })
    );
    await renderListed(many, "admin");
    expect(await screen.findByRole("searchbox")).toHaveProperty("value", "vault-7");
    expect(walletLinks().map((link) => link.getAttribute("href"))).toEqual([
      `${WALLETS_PATH}/vault-7`,
    ]);
  });
});

describe("empty and failed lists", () => {
  it("sends an admin with no wallets to the setup flow", async () => {
    await renderListed([], "admin");
    const create = await screen.findByRole("link", { name: "Create wallet" });
    expect(create.getAttribute("href")).toBe(`${WALLETS_PATH}/setup`);
  });

  it("offers a member with no wallets nothing to create", async () => {
    await renderListed([], "member");
    expect(await screen.findByText("No wallets available")).not.toBeNull();
    expect(screen.queryByRole("link", { name: "Create wallet" })).toBeNull();
  });

  it("reports a list that has never been read instead of an empty project", async () => {
    await renderUnread();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Unable to load wallets");
    expect(alert.textContent).toContain("Upstream timed out");
    expect(screen.queryByRole("link", { name: "Create wallet" })).toBeNull();
    expect(walletLinks()).toHaveLength(0);
  });

  it("keeps the last list when a refresh fails, and says it may be behind", async () => {
    serve(WALLETS);
    answerList = () => dashboardErrorResponse(503, "Upstream timed out");
    await mount(WALLETS, "admin");
    fireEvent.click(within(slot).getByRole("button", { name: "Refresh wallets and balances" }));
    expect(
      await screen.findByText(
        "The wallets could not be refreshed. Showing the last list read, which may be out of date."
      )
    ).not.toBeNull();
    expect(walletLinks()).toHaveLength(2);
  });

  // The loading view holds the tab row; a row that came and went would move the page.
  it.each<[string, () => Promise<HTMLElement>]>([
    [
      "no wallets",
      async () => {
        await renderListed([], "admin");
        return screen.findByRole("link", { name: "Create wallet" });
      },
    ],
    [
      "a list never read",
      async () => {
        await renderUnread();
        return screen.findByRole("alert");
      },
    ],
  ])("keeps the tab row's place with %s, where there is no toolbar", async (_state, settle) => {
    await settle();
    expect(slot.childElementCount).toBe(1);
    expect(within(slot).queryAllByRole("button")).toHaveLength(0);
  });
});

describe("favorites", () => {
  it("pins a wallet to the sidebar and undoes it from the toast", async () => {
    await renderListed(WALLETS, "admin");
    fireEvent.click(
      await screen.findByRole("button", { name: "Add Off ramp demo wallet to favorites" })
    );

    expect(readWalletFavorites(favoritesKey())).toEqual([
      { walletId: "wa-offramp", name: "Off ramp demo wallet", provider: "dfns" },
    ]);
    expect(
      screen
        .getByRole("button", { name: "Remove Off ramp demo wallet from favorites" })
        .getAttribute("aria-pressed")
    ).toBe("true");

    await undoFrom("Added to favorites");
    expect(readWalletFavorites(favoritesKey())).toEqual([]);
  });

  it("unpins a wallet, and Undo puts it back in its place", async () => {
    await renderListed(WALLETS, "admin");
    fireEvent.click(
      await screen.findByRole("button", { name: "Add Settlement Fireblocks to favorites" })
    );
    fireEvent.click(screen.getByRole("button", { name: "Add Off ramp demo wallet to favorites" }));
    fireEvent.click(
      screen.getByRole("button", { name: "Remove Settlement Fireblocks from favorites" })
    );

    expect(readWalletFavorites(favoritesKey()).map((favorite) => favorite.walletId)).toEqual([
      "wa-offramp",
    ]);
    await undoFrom("Removed from favorites");
    expect(readWalletFavorites(favoritesKey()).map((favorite) => favorite.walletId)).toEqual([
      "fb_wallet",
      "wa-offramp",
    ]);
  });

  it("renames pins and drops wallets that are gone when the list loads", async () => {
    window.localStorage.setItem(
      favoritesKey(),
      JSON.stringify([
        { walletId: "wa-offramp", name: "Old name", provider: "dfns" },
        { walletId: "deleted", name: "Gone", provider: "para" },
      ])
    );
    await renderListed(WALLETS, "admin");
    await screen.findByRole("link", { name: "Open Off ramp demo wallet" });
    expect(readWalletFavorites(favoritesKey())).toEqual([
      { walletId: "wa-offramp", name: "Off ramp demo wallet", provider: "dfns" },
    ]);
  });

  it("keeps the pins when the list failed to load", async () => {
    const stored = [{ walletId: "deleted", name: "Gone", provider: "para" }];
    window.localStorage.setItem(favoritesKey(), JSON.stringify(stored));
    await renderUnread();
    await screen.findByRole("alert");
    expect(readWalletFavorites(favoritesKey())).toEqual(stored);
  });
});
