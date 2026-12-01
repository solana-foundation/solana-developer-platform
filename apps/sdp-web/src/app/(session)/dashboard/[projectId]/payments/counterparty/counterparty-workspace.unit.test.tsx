// @vitest-environment jsdom

import type { OrganizationRole } from "@sdp/types/roles";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Suspense } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { paymentsQueryKeys } from "@/app/(session)/dashboard/[projectId]/payments/payments-query-key";
import { DashboardReadSeeds } from "@/lib/dashboard-read-seed";
import { seedDashboardRead } from "@/lib/seed-dashboard-read";
import { stubClerkSession } from "@/test/clerk";
import {
  dashboardDataResponse,
  dashboardErrorResponse,
  sentDashboardRequests,
  stubDashboardFetch,
} from "@/test/dashboard-fetch";
import { dashboardRouter, resetDashboardNavigation } from "@/test/dashboard-navigation";
import { stubMatchMedia } from "@/test/media-queries";
import { refreshFailedLine } from "@/test/read-status";
import { CachedRead, refocusAfterThrottle } from "@/test/swr";
import { syntheticWalletAddress, walletsWorkspace } from "@/test/wallets";
import { filterDirectory } from "./counterparty-directory-filter";
import {
  type CounterpartyDirectory,
  type DirectoryAddress,
  type DirectoryCounterparty,
  fetchCounterpartyDirectoryFromBrowser,
} from "./counterparty-page.data";
import { CounterpartyWorkspace } from "./counterparty-workspace";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

const CONTACTS_PATH = "/api/dashboard/counterparty?page=1&pageSize=100";
const ADDRESSES_PATH = "/api/dashboard/counterparty/accounts?page=1&pageSize=100";

function contact(id: string, displayName: string): DirectoryCounterparty {
  return {
    id,
    displayName,
    entityType: "individual",
    externalId: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

const withAddress = contact("cpty_with", "Has Wallet");
const withoutAddress = contact("cpty_without", "No Wallet");
const savedAddress: DirectoryAddress = {
  counterpartyId: withAddress.id,
  address: syntheticWalletAddress(1),
};

function directoryOf(counterparties: DirectoryCounterparty[]): CounterpartyDirectory {
  return {
    counterparties,
    total: counterparties.length,
    addresses: { status: "read", accounts: [savedAddress], total: 1 },
  };
}

let answerContacts: () => Response;
let answerAddresses: () => Response;
let fetchMock: ReturnType<typeof stubDashboardFetch>;

/** The browser's directory read answers with `directory`. */
function serve(directory: CounterpartyDirectory) {
  answerContacts = () =>
    dashboardDataResponse(200, {
      counterparties: directory.counterparties,
      total: directory.total,
    });
  answerAddresses = () =>
    dashboardDataResponse(200, {
      accounts: directory.addresses.accounts,
      total: directory.addresses.total,
    });
}

/**
 * Mounts the list with its read seeded as its page seeds it, or with no seed, beside the
 * pickers' contacts a Pay or Deposit screen left cached.
 */
async function mount(seeded: CounterpartyDirectory | null, role: OrganizationRole = "member") {
  const Workspace = walletsWorkspace(role);
  const seeds =
    seeded === null
      ? []
      : [seedDashboardRead(paymentsQueryKeys.counterpartyDirectory(), Promise.resolve(seeded))];
  await act(async () => {
    render(
      <Workspace>
        <DashboardReadSeeds seeds={seeds}>
          <Suspense fallback={null}>
            <CounterpartyWorkspace />
          </Suspense>
        </DashboardReadSeeds>
        <CachedRead name="Pickers' contacts" swrKey={paymentsQueryKeys.actionCounterparties()} />
      </Workspace>
    );
  });
}

function contactLinks(): (string | null)[] {
  return screen.queryAllByRole("link", { name: /Wallet$/ }).map((link) => link.textContent);
}

beforeEach(() => {
  stubClerkSession();
  stubMatchMedia();
  resetDashboardNavigation();
  serve(directoryOf([withAddress, withoutAddress]));
  fetchMock = stubDashboardFetch((request) => {
    if (request.path === CONTACTS_PATH) return answerContacts();
    if (request.path === ADDRESSES_PATH) return answerAddresses();
    if (request.method === "DELETE") return dashboardDataResponse(200, { id: withAddress.id });
    throw new Error(`No answer for ${request.method} ${request.path}`);
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("filterDirectory", () => {
  const addresses = new Map([[withAddress.id, [savedAddress.address]]]);

  it("narrows by the address filter only when one is passed", () => {
    const all = [withAddress, withoutAddress];
    expect(filterDirectory(all, addresses, { query: "", addressFilter: "with" })).toEqual([
      withAddress,
    ]);
    expect(filterDirectory(all, addresses, { query: "", addressFilter: "without" })).toEqual([
      withoutAddress,
    ]);
    expect(filterDirectory(all, addresses, { query: "" })).toEqual(all);
  });

  it("searches saved addresses alongside the name", () => {
    const needle = savedAddress.address.slice(0, 6).toLowerCase();
    expect(filterDirectory([withAddress, withoutAddress], addresses, { query: needle })).toEqual([
      withAddress,
    ]);
  });
});

describe("fetchCounterpartyDirectoryFromBrowser", () => {
  it("keeps the contacts and the addresses already read when an address page's body is cut off", async () => {
    const firstPage = Array.from({ length: 100 }, (_, index) => ({
      counterpartyId: withAddress.id,
      address: syntheticWalletAddress(index),
    }));
    answerAddresses = () => dashboardDataResponse(200, { accounts: firstPage, total: 150 });
    stubDashboardFetch((request) => {
      if (request.path === CONTACTS_PATH) return answerContacts();
      if (request.path === ADDRESSES_PATH) return answerAddresses();
      if (request.path === "/api/dashboard/counterparty/accounts?page=2&pageSize=100") {
        return new Response('{"data":{"accounts":[', { status: 200 });
      }
      throw new Error(`No answer for ${request.method} ${request.path}`);
    });

    await expect(fetchCounterpartyDirectoryFromBrowser()).resolves.toEqual({
      counterparties: [withAddress, withoutAddress],
      total: 2,
      addresses: { status: "failed", accounts: firstPage, total: 150 },
    });
  });

  it("rejects an address page whose body breaks the schema", async () => {
    answerAddresses = () => dashboardDataResponse(200, { accounts: "unreadable", total: 1 });

    await expect(fetchCounterpartyDirectoryFromBrowser()).rejects.toBeInstanceOf(ZodError);
  });
});

describe("CounterpartyWorkspace read", () => {
  it("says contacts never read could not be loaded, and reads them again on Retry", async () => {
    answerContacts = () => dashboardErrorResponse(503, "unavailable");
    await mount(null);

    const failed = await screen.findByRole("alert");
    expect(failed.textContent).toContain("Contacts could not be loaded");
    expect(screen.queryByRole("link", { name: "Add a contact" })).toBeNull();
    serve(directoryOf([withAddress, withoutAddress]));
    await userEvent.click(within(failed).getByRole("button", { name: "Retry" }));

    await waitFor(() => expect(contactLinks()).toEqual(["Has Wallet", "No Wallet"]));
  });

  it.each<[OrganizationRole, boolean]>([
    ["member", true],
    ["viewer", false],
  ])("offers a %s with no contacts the first one to add: %s", async (role, offered) => {
    await mount(directoryOf([]), role);

    expect(await screen.findByText("You haven't added a contact yet")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Add a contact" }) !== null).toBe(offered);
  });

  it("keeps the contacts when a refresh fails, and says when they were last read", async () => {
    await mount(directoryOf([withAddress, withoutAddress]));
    await waitFor(() => expect(contactLinks()).toEqual(["Has Wallet", "No Wallet"]));
    answerContacts = () => dashboardErrorResponse(503, "unavailable");

    refocusAfterThrottle();

    expect(await screen.findByText(refreshFailedLine())).toBeTruthy();
    expect(contactLinks()).toEqual(["Has Wallet", "No Wallet"]);
  });

  it("says a refresh failed over an empty list, and still shows the empty state", async () => {
    await mount(directoryOf([]));
    await screen.findByText("You haven't added a contact yet");
    answerContacts = () => dashboardErrorResponse(503, "unavailable");

    refocusAfterThrottle();

    expect(await screen.findByText(refreshFailedLine())).toBeTruthy();
    expect(screen.getByText("You haven't added a contact yet")).toBeTruthy();
  });

  it("stops applying a selected address filter once a refresh cannot read the addresses", async () => {
    // A phone's filter menu shows each filter's choices in one panel.
    stubMatchMedia(() => true);
    const user = userEvent.setup();
    await mount(directoryOf([withAddress, withoutAddress]));
    await user.click(await screen.findByRole("button", { name: "Filter" }));
    await user.click(screen.getByRole("menuitemradio", { name: "Has an address" }));
    await waitFor(() => expect(contactLinks()).toEqual(["Has Wallet"]));
    answerAddresses = () => dashboardErrorResponse(503, "unavailable");

    refocusAfterThrottle();

    expect(await screen.findByText(/^Saved addresses could not all be loaded/)).toBeTruthy();
    expect(contactLinks()).toEqual(["Has Wallet", "No Wallet"]);
    // The address filter is no longer offered, so nothing counts as selected.
    expect(screen.getByRole("button", { name: "Filter" })).toBeTruthy();
  });
});

describe("CounterpartyWorkspace delete", () => {
  it("re-reads the list in place and drops the pickers' contacts, without reloading the page", async () => {
    const user = userEvent.setup();
    await mount(directoryOf([withAddress]));
    await waitFor(() =>
      expect(screen.getByLabelText("Pickers' contacts").textContent).toBe("cached")
    );
    serve(directoryOf([]));

    await user.click(await screen.findByRole("button", { name: "Counterparty actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Delete counterparty" }));
    const confirm = within(await screen.findByRole("dialog", { name: "Delete counterparty" }));
    await user.click(confirm.getByRole("button", { name: "Delete" }));

    expect(await screen.findByText("You haven't added a contact yet")).toBeTruthy();
    const sent = sentDashboardRequests(fetchMock).map(({ method, path }) => `${method} ${path}`);
    expect(sent[0]).toBe("DELETE /api/dashboard/counterparty/cpty_with");
    expect(sent.slice(1).sort()).toEqual([`GET ${ADDRESSES_PATH}`, `GET ${CONTACTS_PATH}`]);
    expect(screen.getByLabelText("Pickers' contacts").textContent).toBe("dropped");
    expect(dashboardRouter.refresh).not.toHaveBeenCalled();
  });
});
