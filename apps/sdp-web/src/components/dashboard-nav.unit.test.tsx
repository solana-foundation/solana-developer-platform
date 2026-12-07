import type { ComponentProps } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetDashboardNavigation } from "@/test/dashboard-navigation";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

vi.mock("@/i18n/provider", () => ({
  useTranslations: () => (key: string) => key,
}));

vi.mock("next/link", () => ({
  default: ({ children, ...props }: ComponentProps<"a">) => <a {...props}>{children}</a>,
}));

vi.mock("@/components/workspace-switcher", () => ({
  WorkspaceSwitcher: () => <div data-workspace-switcher="true" />,
}));

vi.mock("@/components/sidebar-user-menu", () => ({
  SidebarUserMenu: () => <div data-sidebar-user-menu="true" />,
}));

import { required } from "@/test/required";
import {
  findCurrentNavRow,
  getNavSections,
  withSubnavOpen,
  withSubnavToggled,
} from "./dashboard-nav";

type Translate = Parameters<typeof getNavSections>[0];
const t = ((key: string) => key) as Translate;

beforeEach(() => {
  resetDashboardNavigation();
});

function navOptions(overrides: Partial<Parameters<typeof getNavSections>[1]>) {
  return {
    complianceEnabled: true,
    custodyEnabled: true,
    dvpEnabled: false,
    earnEnabled: false,
    heliusRingsEnabled: false,
    issuanceEnabled: true,
    marketsEnabled: false,
    paymentsEnabled: true,
    privateChannelsEnabled: false,
    rampsEnabled: true,
    subscriptionsEnabled: false,
    canWrite: true,
    ...overrides,
  };
}

function findManageItem(options: ReturnType<typeof navOptions>, label: string) {
  return getNavSections(t, options)
    .find((section) => section.title === "Shared.dashboardShell.manage")
    ?.items.find((item) => item.label === label);
}

describe("Markets dashboard navigation", () => {
  const findMarketsItem = (options: ReturnType<typeof navOptions>) =>
    findManageItem(options, "Shared.dashboardShell.markets");

  it("adds the ordered Treasury and Embedded Yield destinations when enabled", () => {
    const markets = findMarketsItem(navOptions({ marketsEnabled: true, earnEnabled: true }));

    expect(markets?.href).toBe("/dashboard/markets");
    expect(markets?.subnavKey).toBe("markets");
    expect(markets?.children).toEqual([
      {
        label: "Shared.dashboardShell.treasurySolutions",
        href: "/dashboard/markets/treasury-solutions",
      },
      {
        label: "Shared.dashboardShell.embeddedYield",
        href: "/dashboard/markets/embedded-yield",
      },
    ]);
  });

  it("hides the Markets group when the module flag is off, whatever the sub-module says", () => {
    const options = navOptions({ marketsEnabled: false, earnEnabled: true });

    expect(findMarketsItem(options)).toBeUndefined();
    expect(JSON.stringify(getNavSections(t, options))).not.toContain("dashboardShell.markets");
  });

  it("still lists Treasury when every sub-module flag is off", () => {
    const markets = findMarketsItem(
      navOptions({ marketsEnabled: true, earnEnabled: false, dvpEnabled: false })
    );

    expect(markets?.children?.map((child) => child.href)).toEqual([
      "/dashboard/markets/treasury-solutions",
    ]);
  });

  it("shows Markets for a DvP-only organization", () => {
    const markets = findMarketsItem(
      navOptions({ marketsEnabled: true, earnEnabled: false, dvpEnabled: true })
    );

    expect(markets).toBeDefined();
    expect(markets?.children?.map((child) => child.href)).toEqual([
      "/dashboard/markets/treasury-solutions",
      "/dashboard/markets/dvp",
    ]);
  });

  it("omits DvP from the sub-nav when its own flag is off", () => {
    const markets = findMarketsItem(
      navOptions({ marketsEnabled: true, earnEnabled: true, dvpEnabled: false })
    );

    expect(markets?.children?.map((child) => child.href)).not.toContain("/dashboard/markets/dvp");
  });
});

describe("Helius Rings dashboard navigation", () => {
  const findHeliusRingsItem = (options: ReturnType<typeof navOptions>) =>
    findManageItem(options, "Shared.dashboardShell.heliusRings");

  it("shows the entry under Manage when the flag is on", () => {
    const item = findHeliusRingsItem(navOptions({ heliusRingsEnabled: true }));

    expect(item?.href).toBe("/dashboard/helius-rings");
    expect(item?.children).toBeUndefined();
  });

  it("hides the entry when the flag is off", () => {
    expect(findHeliusRingsItem(navOptions({ heliusRingsEnabled: false }))).toBeUndefined();
    expect(JSON.stringify(getNavSections(t, navOptions({})))).not.toContain(
      "Shared.dashboardShell.heliusRings"
    );
  });
});

describe("Payments dashboard navigation", () => {
  const findPaymentsItem = (options: ReturnType<typeof navOptions>) =>
    findManageItem(options, "Shared.dashboardShell.payments");

  it("shows the entry with its ordered subnav under Manage when the flag is on", () => {
    const item = findPaymentsItem(navOptions({}));

    expect(item?.href).toBe("/dashboard/payments");
    expect(item?.subnavKey).toBe("payments");
    expect(item?.children?.map((child) => child.label)).toEqual([
      "Shared.dashboardShell.transactions",
      "Shared.dashboardShell.contacts",
      "Shared.dashboardShell.pay",
      "Shared.dashboardShell.deposit",
      "Shared.dashboardShell.requests",
      "Shared.dashboardShell.newDesign.recurring",
    ]);
  });

  it("lists Subscriptions last only where the release channel runs it", () => {
    const hrefs = (subscriptionsEnabled: boolean) =>
      findPaymentsItem(navOptions({ subscriptionsEnabled }))?.children?.map((child) => child.href);

    expect(hrefs(true)?.at(-1)).toBe("/dashboard/payments/subscriptions");
    expect(hrefs(false)).not.toContain("/dashboard/payments/subscriptions");
    expect(findPaymentsItem(navOptions({}))?.children?.map((child) => child.href)).not.toContain(
      "/dashboard/payments/subscriptions"
    );
  });

  it("drops the entry and every payments destination when the flag is off", () => {
    const options = navOptions({ paymentsEnabled: false });

    expect(findPaymentsItem(options)).toBeUndefined();
    expect(JSON.stringify(getNavSections(t, options))).not.toContain("dashboardShell.payments");
  });
});

describe("Payments navigation for a read-only member", () => {
  it("leaves out Pay and keeps Deposit", () => {
    const hrefs = (canWrite: boolean) =>
      findManageItem(navOptions({ canWrite }), "Shared.dashboardShell.payments")?.children?.map(
        (child) => child.href
      );

    expect(hrefs(true)).toContain("/dashboard/payments/pay");
    expect(hrefs(false)).not.toContain("/dashboard/payments/pay");
    expect(hrefs(false)).toContain("/dashboard/payments/deposit");
  });
});

describe("module entries", () => {
  it.each([
    { options: { custodyEnabled: false }, label: "Shared.dashboardShell.wallets" },
    { options: { issuanceEnabled: false }, label: "Shared.dashboardShell.issuance" },
  ])("drops $label when its module is disabled", ({ options, label }) => {
    expect(JSON.stringify(getNavSections(t, navOptions(options)))).not.toContain(label);
  });
});

describe("Removed Policies and Approvals navigation", () => {
  it("lists neither Policies nor Approvals, and keeps API Keys", () => {
    const navigation = JSON.stringify(getNavSections(t, navOptions({})));

    expect(navigation).not.toContain("Shared.dashboardShell.policies");
    expect(navigation).not.toContain("Shared.dashboardShell.approvals");
    expect(navigation).toContain("Shared.dashboardShell.apiKeys");
  });
});

describe("subnav open state", () => {
  const closed = { wallets: false, integrations: false, payments: false, markets: false } as const;

  it("opens a section when its top-level item is followed", () => {
    expect(withSubnavOpen(closed, "payments")).toEqual({
      wallets: false,
      integrations: false,
      payments: true,
      markets: false,
    });
  });

  it("never closes the section being navigated into", () => {
    // The whole reason this is not a toggle. A second click on the section you
    // are already inside would otherwise hide the pages you are looking at.
    const open = { wallets: false, integrations: false, payments: true, markets: false };
    expect(withSubnavOpen(open, "payments").payments).toBe(true);
  });

  it("returns the same object when the section is already open", () => {
    // Held in React state, so a click that decides nothing must not re-render
    // the whole shell.
    const open = { wallets: false, integrations: false, payments: true, markets: false };
    expect(withSubnavOpen(open, "payments")).toBe(open);
  });

  it("leaves other sections alone", () => {
    expect(
      withSubnavOpen(
        { wallets: false, integrations: false, payments: false, markets: true },
        "payments"
      )
    ).toEqual({
      wallets: false,
      integrations: false,
      payments: true,
      markets: true,
    });
  });

  it("still flips both ways for the chevron", () => {
    expect(withSubnavToggled(closed, "markets").markets).toBe(true);
    expect(
      withSubnavToggled(
        { wallets: false, integrations: false, payments: false, markets: true },
        "markets"
      ).markets
    ).toBe(false);
  });
});

describe("pinned wallets", () => {
  const pinned = [
    { label: "Off ramp demo wallet", href: "/dashboard/wallets/wa-1", leading: <span /> },
    { label: "KMS", href: "/dashboard/wallets/para-1", leading: <span /> },
  ];
  const walletsItem = (overrides: Partial<Parameters<typeof getNavSections>[1]> = {}) =>
    getNavSections(t, navOptions(overrides))[0]?.items.find(
      (item) => item.href === "/dashboard/wallets"
    );

  it("lists pinned wallets under Wallets as a collapsible group, in pin order", () => {
    const wallets = walletsItem({ walletFavorites: pinned });
    expect(wallets?.subnavKey).toBe("wallets");
    expect(wallets?.children?.map((child) => child.label)).toEqual(["Off ramp demo wallet", "KMS"]);
  });

  it("keeps Wallets a plain link until something is pinned", () => {
    const wallets = walletsItem({ walletFavorites: [] });
    expect(wallets?.children).toBeUndefined();
    expect(wallets?.subnavKey).toBeUndefined();
  });

  it("drops the pins with the Wallets module", () => {
    expect(walletsItem({ custodyEnabled: false, walletFavorites: pinned })).toBeUndefined();
  });
});

describe("current row", () => {
  const payments = required(findManageItem(navOptions({}), "Shared.dashboardShell.payments"));
  const transactions = required(payments.children?.[0]);
  const kms = { label: "KMS", href: "/dashboard/wallets/para-1" };
  const wallets = required(
    getNavSections(t, navOptions({ walletFavorites: [kms] }))[0]?.items.find(
      (item) => item.href === "/dashboard/wallets"
    )
  );

  it("marks the open page's row, not its section", () => {
    expect(findCurrentNavRow("/dashboard/payments/transactions", payments, true)).toBe(
      transactions
    );
    expect(findCurrentNavRow("/dashboard/wallets/para-1", wallets, true)).toBe(kms);
  });

  // Folded, or with the rail at its icon width.
  it("marks the section while its rows are hidden", () => {
    expect(findCurrentNavRow("/dashboard/payments/transactions", payments, false)).toBe(payments);
  });

  it("marks the section on its own page", () => {
    expect(findCurrentNavRow("/dashboard/payments", payments, true)).toBe(payments);
  });

  it("marks Wallets on a wallet that is not pinned", () => {
    expect(findCurrentNavRow("/dashboard/wallets/wa-9", wallets, true)).toBe(wallets);
  });

  it("never marks a locked row", () => {
    const locked = {
      ...payments,
      children: [{ ...transactions, disabled: true }],
    };
    expect(findCurrentNavRow("/dashboard/payments/transactions", locked, true)).toBe(locked);
  });

  it("marks nothing for a screen elsewhere", () => {
    expect(findCurrentNavRow("/dashboard/api-keys", payments, true)).toBeUndefined();
  });
});
