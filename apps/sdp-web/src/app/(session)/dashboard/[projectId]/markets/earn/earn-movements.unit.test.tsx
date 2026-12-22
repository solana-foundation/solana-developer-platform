// @vitest-environment jsdom
import type { EarnStrategy, EarnVaultPosition } from "@sdp/types/earn";
import { isTerminalOperationStatus, type Operation } from "@sdp/types/operations";
import { earnStrategyParticipation } from "@sdp/types/provider-access";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EnglishTestI18n } from "@/app/(session)/dashboard/[projectId]/markets/test-i18n";
import * as earnOperations from "@/lib/earn-operations";
import { testCancellation, testEarnOperationsFeed } from "@/test/earn-operations";
import { requiredWellKnownMint } from "@/test/well-known-mints";
import type { EarnFundingWallet } from "./earn-funding-wallets";
import type { EarnMovementActiveFilter, EarnMovementHistoryFilter } from "./earn-movement-list";
import { EarnMovements, type EarnMovementsProps } from "./earn-movements";
import { useEarnActivityLink } from "./use-earn-activity-link";
import * as movementReads from "./use-earn-movement-reads";

vi.mock("next/navigation", () => import("@/test/next-navigation"));

/** The shared feed, as `useEarnOperations` answers it. */
const feed = testEarnOperationsFeed({
  refresh: vi.fn(async () => undefined),
  retry: vi.fn(async () => undefined),
  loadMore: vi.fn(async () => undefined),
});

/** What Activity's filtered reads answer, and every filter it asked them for. */
const reads: {
  history: ReturnType<typeof movementReads.useEarnMovementHistory>;
  active: ReturnType<typeof movementReads.useEarnActiveMovementIds>;
  historyFilters: (EarnMovementHistoryFilter | null)[];
  activeFilters: (EarnMovementActiveFilter | null)[];
} = {
  history: {
    operations: undefined,
    error: undefined,
    isLoading: false,
    hasMore: false,
    isLoadingMore: false,
    olderFailed: false,
    isRefreshing: false,
    loadMore: vi.fn(async () => undefined),
  },
  active: { ids: undefined, error: undefined },
  historyFilters: [],
  activeFilters: [],
};

const USDC = requiredWellKnownMint("USDC", "mainnet-beta");
const SHARES = "Share1111111111111111111111111111111111111";
const OWNER = "Owner11111111111111111111111111111111111111";

/** Minutes past noon on one day, so rows sort by the minute they started. */
const at = (minute: number) => new Date(Date.UTC(2026, 10, 18, 12, minute)).toISOString();

function strategy(id: string, name: string, overrides: Partial<EarnStrategy> = {}): EarnStrategy {
  return {
    ...earnStrategyParticipation("kamino"),
    id,
    name,
    provider: "kamino",
    providerReference: `vault-${id}`,
    sourceKind: "defi",
    depositMints: [USDC],
    apyType: "variable",
    liquidityTerm: "instant",
    status: "active",
    depositSlippage: null,
    withdrawalSlippage: null,
    hostCluster: "devnet",
    fundable: true,
    feeSponsored: false,
    createdAt: at(0),
    updatedAt: at(0),
    ...overrides,
  };
}

const treasury = strategy("treasury", "Treasury USDC", { shareMint: SHARES });
const reserve = strategy("reserve", "Reserve USDC");

const treasuryPosition: EarnVaultPosition = {
  id: "treasury-position",
  provider: "kamino",
  providerReference: "vault-treasury",
  label: "Treasury vault",
  custodyWalletId: "cwlt_treasury",
  tokenMint: USDC,
  shareMint: SHARES,
  createdAt: at(0),
  closedAt: null,
  feeSponsored: false,
  shares: "10",
  tokenValue: "10",
};
const reservePosition: EarnVaultPosition = {
  ...treasuryPosition,
  id: "reserve-position",
  providerReference: "vault-reserve",
  label: "Reserve vault",
  custodyWalletId: "cwlt_ops",
};

function fundingWallet(id: string, label: string, publicKey: string): EarnFundingWallet {
  return {
    id,
    walletId: `provider-${id}`,
    publicKey,
    label,
    purpose: null,
    status: "active",
    isRuntimeExecutionAllowed: true,
    balances: [],
  };
}
const treasuryWallet = fundingWallet(
  "cwlt_treasury",
  "Treasury",
  "Treasury111111111111111111111111111111111111"
);
const opsWallet = fundingWallet("cwlt_ops", "", "OpsWa11et1111111111111111111111111111111111");

function deposit(
  id: string,
  status: Operation["status"],
  overrides: Partial<Operation> = {}
): Operation {
  return {
    id,
    kind: "earn.deposit",
    status,
    environment: "sandbox",
    intent: {
      kind: "earn.deposit",
      strategyId: "treasury",
      source: { walletId: "cwlt_treasury" },
      amount: { mint: USDC, value: "100" },
    },
    actionId: "action",
    version: 1,
    nextAction: isTerminalOperationStatus(status) ? null : { type: "wait", reason: "Waiting" },
    terms: { expiresAt: null, estimate: null, minimum: null, fees: null, options: [] },
    buildRef: null,
    resourceRef: null,
    result: null,
    canCancel: false,
    cancelRequestedAt: null,
    error: null,
    createdAt: at(30),
    updatedAt: at(30),
    ...overrides,
  };
}

/** A withdrawal of everything from the treasury position, which SDP has not recorded yet. */
function withdrawal(
  id: string,
  status: Operation["status"],
  overrides: Partial<Operation> = {}
): Operation {
  return deposit(id, status, {
    kind: "earn.withdraw",
    intent: { kind: "earn.withdraw", positionId: "treasury-position", amount: { kind: "all" } },
    ...overrides,
  });
}

/** What SDP recorded once the movement settled. */
function settled(
  settlementOutcome: NonNullable<Operation["result"]>["settlementOutcome"],
  settledAmount: { mint: string; value: string } | null,
  overrides: Partial<NonNullable<Operation["result"]>> = {}
): NonNullable<Operation["result"]> {
  return {
    positionId: "treasury-position",
    strategyId: "treasury",
    source: { walletId: "cwlt_treasury" },
    signature: "signature",
    settledAmount,
    settlementOutcome,
    ...overrides,
  };
}

/** The rows the table lists, by operation id, in order. */
function rowIds(): (string | undefined)[] {
  return [...document.querySelectorAll<HTMLElement>("tr[data-earn-movement-id]")].map(
    (row) => row.dataset.earnMovementId
  );
}

function row(id: string): HTMLElement {
  const found = document.querySelector<HTMLElement>(`tr[data-earn-movement-id="${id}"]`);
  if (!found) throw new Error(`Expected the ${id} row`);
  return found;
}

type ActivityProps = Omit<EarnMovementsProps, "link">;

/** Activity as the holdings workspace mounts it, on the link the URL names. */
function LinkedActivity(props: ActivityProps) {
  return <EarnMovements link={useEarnActivityLink(true, feed.operations)} {...props} />;
}

function renderActivity(props: Partial<ActivityProps> = {}) {
  const onReview = vi.fn();
  const element = () => (
    <EnglishTestI18n>
      <LinkedActivity
        onReview={onReview}
        positions={[treasuryPosition, reservePosition]}
        shelf={[treasury, reserve]}
        strategies={[treasury, reserve]}
        wallets={[treasuryWallet, opsWallet]}
        {...props}
      />
    </EnglishTestI18n>
  );
  const view = render(element());
  return { onReview, rerender: () => view.rerender(element()), unmount: view.unmount };
}

/** Opens Filter and picks one choice; at phone width every section lists in one panel. */
async function choose(user: ReturnType<typeof userEvent.setup>, option: string) {
  await user.click(screen.getByRole("button", { name: /^Filter/ }));
  await user.click(await screen.findByRole("menuitemradio", { name: option }));
}

/** What the lookup behind a "View in Earn" link answers, and every movement it was asked for. */
const linked: { operation: Operation | null | undefined; lookups: (string | null)[] } = {
  operation: undefined,
  lookups: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(feed, {
    operations: [],
    activeIds: [],
    error: undefined,
    hasMore: false,
    isLoadingMore: false,
    isRefreshingHistory: false,
    refreshes: 0,
  });
  Object.assign(reads.history, {
    operations: undefined,
    error: undefined,
    isLoading: false,
    hasMore: false,
    isLoadingMore: false,
    olderFailed: false,
    isRefreshing: false,
  });
  reads.active.ids = undefined;
  reads.active.error = undefined;
  reads.historyFilters = [];
  reads.activeFilters = [];
  linked.operation = undefined;
  linked.lookups = [];
  vi.spyOn(earnOperations, "useEarnOperations").mockImplementation(() => feed);
  vi.spyOn(earnOperations, "useEarnLinkedOperation").mockImplementation((movementId) => {
    linked.lookups.push(movementId);
    return movementId === null ? undefined : linked.operation;
  });
  vi.spyOn(movementReads, "useEarnMovementHistory").mockImplementation((filter) => {
    reads.historyFilters.push(filter);
    if (filter !== null) return reads.history;
    return {
      operations: undefined,
      error: undefined,
      isLoading: false,
      hasMore: false,
      isLoadingMore: false,
      olderFailed: false,
      isRefreshing: false,
      loadMore: reads.history.loadMore,
    };
  });
  vi.spyOn(movementReads, "useEarnActiveMovementIds").mockImplementation((filter) => {
    reads.activeFilters.push(filter);
    return filter === null ? { ids: undefined, error: undefined } : reads.active;
  });
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  Element.prototype.scrollIntoView = vi.fn();
  window.history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Activity rows", () => {
  it("lists each movement: what moved, its signed amount, its word and why, its wallet, when", () => {
    feed.operations = [
      deposit("landed", "completed", {
        result: settled("delivered", { mint: USDC, value: "99.5" }),
        createdAt: at(3),
      }),
      withdrawal("leaving", "settling", { createdAt: at(2) }),
    ];
    renderActivity();

    expect(screen.getAllByRole("columnheader").map((header) => header.textContent?.trim())).toEqual(
      ["Movement", "Amount", "Status", "Strategy", "Wallet", "Created"]
    );
    expect(rowIds()).toEqual(["landed", "leaving"]);
    // A deposit leaves the wallet, as delivered once SDP proved it, not as asked.
    const landed = row("landed").textContent;
    expect(landed).toContain("Deposit");
    expect(landed).toContain("Treasury USDC");
    expect(landed).toContain("−99.50 USDC");
    expect(landed).not.toContain("100 USDC");
    expect(landed).toContain("Deposited");
    expect(landed).toContain("Treasury");
    // A withdrawal of everything reads as asked until it delivers, and says where it stands.
    const leaving = row("leaving").textContent;
    expect(leaving).toContain("Withdrawal");
    expect(leaving).toContain("Treasury vault");
    expect(leaving).toContain("All holdings");
    expect(leaving).toContain("Withdrawal pending");
    expect(leaving).toContain("Waiting for provider settlement");
    expect(row("leaving").querySelector("time")?.getAttribute("dateTime")).toBe(at(2));
  });

  it("cuts delivered amounts to two places and leaves an unknown payout unresolved", () => {
    const terms = {
      ...deposit("swap", "completed").terms,
      inputAmount: { mint: requiredWellKnownMint("PYUSD", "mainnet-beta"), value: "7.01" },
      swap: {
        quotedOutput: { mint: USDC, value: "7.001" },
        depositAmount: { mint: USDC, value: "7" },
      },
    };
    feed.operations = [
      withdrawal("paid", "completed", {
        result: settled("delivered", { mint: USDC, value: "6.999000" }),
      }),
      withdrawal("unknown", "completed", {
        intent: {
          kind: "earn.withdraw",
          positionId: "treasury-position",
          amount: { kind: "token", mint: USDC, value: "7" },
        },
        result: settled("delivered", null),
      }),
      deposit("swap", "completed", {
        terms,
        result: settled("delivered", { mint: USDC, value: "6.999999" }),
      }),
      deposit("swap-missing", "completed", { terms }),
    ];
    renderActivity();
    const amount = (id: string) =>
      within(row(id)).getAllByRole("cell")[1]?.firstElementChild?.textContent;
    expect(amount("paid")).toBe("+6.99 USDC");
    expect(amount("unknown")).toBe("—");
    expect(row("unknown").textContent).toContain("The exact amount is unavailable.");
    expect(amount("swap")).toBe("6.99 USDC");
    expect(amount("swap-missing")).toBe("—");
  });

  it("keeps a withdrawal one row while it is cancelled, saying where the cancellation stands", () => {
    const leaving = withdrawal("leaving", "settling", {
      resourceRef: { kind: "earn.withdrawal_request", id: "request-1" },
      cancelRequestedAt: at(31),
    });
    feed.operations = [
      testCancellation(leaving, { status: "awaiting_signature", createdAt: at(31) }),
      leaving,
    ];
    renderActivity();
    expect(rowIds()).toEqual(["leaving"]);
    expect(row("leaving").textContent).toContain("Cancelling");
    expect(row("leaving").textContent).toContain("Waiting for a signature");
  });

  it("says what a cancelled withdrawal left, never the shares it asked for", () => {
    const cancelled = withdrawal("cancelled", "cancelled", { result: settled("cancelled", null) });
    cancelled.terms.inputAmount = { mint: SHARES, value: "9.999065" };
    feed.operations = [cancelled];
    renderActivity();
    expect(row("cancelled").textContent).toContain("The shares are back in the position.");
    expect(row("cancelled").textContent).not.toContain("9.999065");
  });

  it("reads each word from the status, never from which fields are present", () => {
    feed.operations = [
      withdrawal("settling-early", "settling", {
        result: settled("delivered", { mint: USDC, value: "5" }),
        createdAt: at(5),
      }),
      withdrawal("returned", "cancelled", {
        result: settled("cancelled", { mint: SHARES, value: "10" }),
        createdAt: at(4),
      }),
      deposit("lapsed", "failed", {
        error: { code: "TRANSACTION_EXPIRED", message: "The transaction expired before signing" },
        createdAt: at(3),
      }),
      withdrawal("refused", "failed", {
        error: { code: "SIGNING_REJECTED", message: "The fee sponsor rejected this transaction." },
        createdAt: at(2),
      }),
      withdrawal("done", "completed", { createdAt: at(1) }),
    ];
    renderActivity();

    expect(row("settling-early").textContent).toContain("Withdrawal pending");
    expect(row("settling-early").textContent).not.toContain("Withdrawn");
    expect(row("returned").textContent).toContain("Cancelled");
    expect(row("returned").textContent).toContain("10.00 shares");
    expect(row("returned").textContent).not.toContain("All holdings");
    expect(row("lapsed").textContent).toContain("Expired");
    expect(row("lapsed").textContent).toContain("The transaction expired before signing");
    expect(row("refused").textContent).toContain("Withdrawal failed");
    expect(row("refused").textContent).toContain("The fee sponsor rejected this transaction.");
    expect(row("done").textContent).toContain("Withdrawn");
    // Cancelling belongs to the strategy's page, never to a row.
    expect(screen.queryByRole("button", { name: "Cancel withdrawal" })).toBeNull();
  });

  it("keeps a failure's reason under Amount, where a phone reads the status", () => {
    feed.operations = [
      withdrawal("refused", "failed", {
        error: { code: "SIGNING_REJECTED", message: "The fee sponsor rejected this transaction." },
        createdAt: at(1),
      }),
    ];
    renderActivity();

    // jsdom draws both; below `@2xl` a browser shows only the Amount cell's copy.
    const [, amount, status] = within(row("refused")).getAllByRole("cell");
    for (const cell of [amount, status]) {
      expect(cell?.textContent).toContain("Withdrawal failed");
      expect(cell?.textContent).toContain("The fee sponsor rejected this transaction.");
    }
  });

  it("opens a movement under way in its review in one click, and draws no review in its row", () => {
    const pending = withdrawal("pending", "settling", { canCancel: true });
    feed.operations = [pending];
    const { onReview } = renderActivity();

    expect(screen.queryByText(/Progress continues/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    expect(within(row("pending")).queryByRole("button", { name: "Cancel" })).toBeNull();
    const opener = within(row("pending")).getByRole("button", {
      name: "Review Withdrawal, Treasury vault",
    });
    expect(opener.getAttribute("aria-haspopup")).toBe("dialog");
    // Focus returns here, or to this movement's row once it has ended.
    expect(opener.dataset.earnActivityRow).toBe("pending");
    fireEvent.click(opener);
    expect(onReview).toHaveBeenCalledExactlyOnceWith(pending);
  });

  it("links an ended movement to its strategy's record, and leaves one no shelf lists plain", () => {
    feed.operations = [
      deposit("treasury-deposit", "completed", { createdAt: at(2) }),
      deposit("retired-deposit", "completed", {
        intent: {
          kind: "earn.deposit",
          strategyId: "retired",
          source: { walletId: "cwlt_treasury" },
          amount: { mint: USDC, value: "25" },
        },
        createdAt: at(1),
      }),
    ];
    const { onReview } = renderActivity();

    const link = within(row("treasury-deposit")).getByRole("link", { name: "Open Treasury USDC" });
    expect(link.getAttribute("href")).toBe("/dashboard/prj_test_sandbox/markets/earn/treasury");
    expect(link.dataset.earnActivityRow).toBe("treasury-deposit");
    const retired = within(row("retired-deposit"));
    expect(retired.queryByRole("link")).toBeNull();
    expect(retired.queryByRole("button")).toBeNull();
    expect(onReview).not.toHaveBeenCalled();
  });

  it("opens an ended movement SDP recorded at its transaction's page, as every activity list does", () => {
    feed.operations = [
      deposit("recorded-deposit", "completed", {
        resourceRef: { kind: "earn.movement", id: "em_recorded" },
        createdAt: at(2),
      }),
    ];
    const { onReview } = renderActivity();

    const link = within(row("recorded-deposit")).getByRole("link");
    expect(link.getAttribute("href")).toBe("/dashboard/prj_test_sandbox/activity/em_recorded");
    expect(onReview).not.toHaveBeenCalled();
  });

  it("offers every module's activity from its toolbar", () => {
    feed.operations = [deposit("treasury-deposit", "completed", { createdAt: at(2) })];
    renderActivity();

    expect(screen.getByRole("link", { name: "View all activity" }).getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/activity"
    );
  });

  it("names a custody wallet by its label, else its address, and an owner wallet by its address", () => {
    feed.operations = [
      deposit("labelled", "completed", { createdAt: at(3) }),
      deposit("unlabelled", "completed", {
        intent: {
          kind: "earn.deposit",
          strategyId: "treasury",
          source: { walletId: "cwlt_ops" },
          amount: { mint: USDC, value: "10" },
        },
        createdAt: at(2),
      }),
      deposit("owner", "completed", {
        intent: {
          kind: "earn.deposit",
          strategyId: "treasury",
          source: { ownerAddress: OWNER },
          amount: { mint: USDC, value: "10" },
        },
        createdAt: at(1),
      }),
      // SDP has not recorded this exit's source yet: its position's wallet stands in.
      withdrawal("exit", "settling", {
        intent: { kind: "earn.withdraw", positionId: "reserve-position", amount: { kind: "all" } },
        createdAt: at(0),
      }),
    ];
    renderActivity();

    const wallet = (id: string) => row(id).querySelectorAll("td")[4]?.textContent;
    expect(wallet("labelled")).toBe("Treasury");
    expect(wallet("unlabelled")).toBe("OpsWa1…111111");
    expect(wallet("owner")).toBe("Owner1…111111");
    expect(wallet("exit")).toBe("OpsWa1…111111");
    expect(row("exit").textContent).not.toContain("cwlt_");
  });

  it.each(["customers", "all"] as const)(
    "lists both embedded movements in %s after exit, with the strategy and owner",
    (scope) => {
      window.history.replaceState(null, "", `/?tab=activity&scope=${scope}`);
      const source = { ownerAddress: OWNER };
      const amount = { mint: USDC, value: "1" };
      const result = settled("delivered", amount, { source, positionId: "closed" });
      const activityWallet = { address: OWNER, externalId: "customer_12345" };
      const movements = [
        {
          ...withdrawal("exit", "completed", {
            intent: { kind: "earn.withdraw", positionId: "closed", amount: { kind: "all" } },
            result,
            createdAt: at(2),
          }),
          activityWallet,
        },
        {
          ...deposit("entry", "completed", {
            intent: { kind: "earn.deposit", strategyId: "treasury", source, amount },
            result,
            createdAt: at(1),
          }),
          activityWallet,
        },
      ];
      const custody = deposit("custody", "completed", { createdAt: at(0) });
      feed.operations = [custody];
      reads.history.operations = scope === "all" ? [...movements, custody] : movements;
      renderActivity({ positions: [] });
      expect(reads.historyFilters.at(-1)).toMatchObject({ scope, status: "movement" });
      expect(rowIds()).toEqual(scope === "all" ? ["exit", "entry", "custody"] : ["exit", "entry"]);
      for (const id of ["entry", "exit"]) {
        const [movement, , , strategy, wallet] = within(row(id)).getAllByRole("cell");
        expect(strategy.textContent).toBe("Treasury USDC");
        expect(wallet.textContent).toBe("customer_12345");
        expect(wallet.title).toBe(OWNER);
        expect(movement.textContent).toContain("Treasury USDC");
        expect(movement.textContent).toContain("customer_12345");
      }
      expect(screen.getByRole("link", { name: "View all activity" }).getAttribute("href")).toBe(
        `/dashboard/prj_test_sandbox/activity?scope=${scope}`
      );
    }
  );

  it("keeps the strategy name after a full exit removes its position", () => {
    feed.operations = [withdrawal("closed", "completed", { result: settled(null, null) })];
    renderActivity({ positions: [] });
    expect(row("closed").textContent).toContain("Treasury USDC");
  });
});

describe("Activity states", () => {
  it.each([
    [
      "organization",
      "After your organization deposits into a strategy, every deposit and withdrawal it makes appears here.",
      "View strategies",
      "/dashboard/prj_test_sandbox/markets/earn",
    ],
    [
      "customers",
      "After you prepare a deposit for a customer wallet, every deposit and withdrawal it makes appears here.",
      "Open Embed",
      "/dashboard/prj_test_sandbox/markets/earn?tab=integration",
    ],
    [
      "all",
      "After your organization or a customer wallet deposits into a strategy, every movement appears here.",
      "View strategies",
      "/dashboard/prj_test_sandbox/markets/earn",
    ],
  ] as const)(
    "says %s has no activity yet without a toolbar, and links to the tab where it starts",
    (scope, line, action, href) => {
      window.history.replaceState(null, "", `/?tab=movements&scope=${scope}`);
      renderActivity();
      expect(screen.getByText("No activity yet")).toBeDefined();
      expect(screen.getByText(line)).toBeDefined();
      expect(screen.getByRole("link", { name: action }).getAttribute("href")).toBe(href);
      expect(screen.queryByRole("button", { name: /^Filter/ })).toBeNull();
    }
  );

  it("loads in its footprint until the feed reads", () => {
    feed.operations = undefined;
    renderActivity();
    expect(document.querySelector('[data-earn-loading="movements"]')).not.toBeNull();
    expect(screen.queryByText("No activity yet")).toBeNull();
  });

  it("says Activity could not be loaded when the first read fails", () => {
    feed.operations = undefined;
    feed.error = new Error("Read unavailable");
    renderActivity();
    expect(screen.getByText("Activity could not be loaded")).toBeDefined();
    expect(screen.queryByRole("button", { name: /^Filter/ })).toBeNull();
  });

  it("keeps the rows beside a failed background refresh", () => {
    feed.operations = [withdrawal("current", "settling")];
    feed.error = new Error("Read unavailable");
    renderActivity();
    expect(rowIds()).toEqual(["current"]);
    expect(
      screen.getByText("Status could not be refreshed. Showing the last known state.")
    ).toBeDefined();
  });

  it("clamps the URL once rows arrive and never jumps past the next loaded rows", () => {
    window.history.replaceState(null, "", "/?tab=movements&activityPage=4");
    feed.operations = undefined;
    const view = renderActivity();
    expect(window.location.search).toContain("activityPage=4");

    const deposits = Array.from({ length: 55 }, (_, index) =>
      deposit(`deposit-${index}`, "completed", { createdAt: at(59 - index) })
    );
    feed.operations = deposits.slice(0, 30);
    feed.hasMore = true;
    view.rerender();
    expect(window.location.search).toContain("activityPage=2");
    expect(rowIds()[0]).toBe("deposit-25");
    feed.operations = deposits;
    view.rerender();
    expect(rowIds()[0]).toBe("deposit-25");
  });

  it("waits for the strategy shelf before showing results for a restored filter", () => {
    window.history.replaceState(null, "", "/?tab=movements&activityStrategy=reserve");
    feed.operations = [deposit("other", "completed")];
    const props: Partial<ActivityProps> = { shelf: undefined };
    const view = renderActivity(props);
    expect(rowIds()).toEqual([]);
    expect(window.location.search).toContain("activityStrategy=reserve");
    props.shelf = [treasury, reserve];
    view.rerender();
    expect(reads.historyFilters.at(-1)?.strategyId).toBe("reserve");
    expect(window.location.search).toContain("activityStrategy=reserve");
  });

  it("drops a retired strategy from the URL before it can filter the history", () => {
    window.history.replaceState(null, "", "/?tab=movements&activityStrategy=gone&activityPage=4");
    feed.operations = [deposit("current", "completed")];
    renderActivity();
    expect(window.location.search).toBe("?tab=movements");
    expect(reads.historyFilters.every((filter) => !filter?.strategyId)).toBe(true);
    expect(rowIds()).toEqual(["current"]);
  });

  it("filters immediately but debounces search changes in the URL", () => {
    vi.useFakeTimers();
    try {
      feed.operations = [deposit("one", "completed")];
      renderActivity();
      fireEvent.change(screen.getByRole("searchbox"), { target: { value: "missing" } });
      expect(rowIds()).toEqual([]);
      expect(window.location.search).not.toContain("activitySearch");
      act(() => {
        vi.advanceTimersByTime(260);
      });
      expect(window.location.search).toContain("activitySearch=missing");
    } finally {
      vi.useRealTimers();
    }
  });

  it("pages 25 at a time and loads older history from the last page", async () => {
    feed.operations = Array.from({ length: 30 }, (_, index) =>
      deposit(`deposit-${index}`, "completed", { createdAt: at(59 - index) })
    );
    feed.hasMore = true;
    renderActivity();
    const user = userEvent.setup();

    expect(rowIds()).toHaveLength(25);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Next page" }));
    expect(rowIds()).toEqual(Array.from({ length: 5 }, (_, index) => `deposit-${index + 25}`));
    await user.click(screen.getByRole("button", { name: "Load more" }));
    expect(feed.loadMore).toHaveBeenCalledOnce();
  });

  it("restores the filtered Activity page after navigating to an entity and back", async () => {
    feed.operations = Array.from({ length: 30 }, (_, index) =>
      deposit(`deposit-${index}`, "completed", { createdAt: at(59 - index) })
    );
    const view = renderActivity();
    const user = userEvent.setup();
    await choose(user, "Deposit");
    await user.type(screen.getByRole("searchbox"), "deposit");
    await user.click(screen.getByRole("button", { name: "Next page" }));
    const rows = rowIds();
    expect(rows).toHaveLength(5);
    view.unmount();
    renderActivity();
    expect(screen.getByDisplayValue("deposit")).toBeDefined();
    expect(new URLSearchParams(window.location.search).get("activityKind")).toBe("earn.deposit");
    expect(rowIds()).toEqual(rows);
  });

  it("goes back to the newest rows when a refresh starts, filtered or not", async () => {
    feed.operations = Array.from({ length: 30 }, (_, index) =>
      deposit(`deposit-${index}`, "completed", { createdAt: at(59 - index) })
    );
    const { rerender } = renderActivity();
    const user = userEvent.setup();
    const newest = Array.from({ length: 25 }, (_, index) => `deposit-${index}`);

    await user.click(screen.getByRole("button", { name: "Next page" }));
    expect(rowIds()).toHaveLength(5);
    feed.refreshes += 1;
    rerender();
    expect(rowIds()).toEqual(newest);

    await choose(user, "Deposit");
    await user.click(screen.getByRole("button", { name: "Next page" }));
    expect(rowIds()).toHaveLength(5);
    feed.refreshes += 1;
    rerender();
    expect(rowIds()).toEqual(newest);
  });
});

describe("Activity filter and search", () => {
  it("narrows to one direction through a server read of that direction's history", async () => {
    feed.operations = [
      deposit("in", "completed", { createdAt: at(2) }),
      withdrawal("out", "completed", { createdAt: at(1) }),
    ];
    reads.history.operations = [deposit("older-in", "completed", { createdAt: at(0) })];
    renderActivity();

    await choose(userEvent.setup(), "Deposit");
    expect(reads.historyFilters.at(-1)).toEqual({
      kind: "earn.deposit",
      status: "movement",
      strategyId: undefined,
      word: undefined,
    });
    expect(reads.activeFilters.at(-1)).toBeNull();
    expect(rowIds()).toEqual(["in", "older-in"]);
  });

  it("lists every pending withdrawal across pages, from the feed alone", async () => {
    // The feed holds all active work, the oldest exits included, beside its newest history.
    const exits = Array.from({ length: 30 }, (_, index) =>
      withdrawal(`exit-${index}`, "settling", { createdAt: at(59 - index) })
    );
    feed.operations = [
      deposit("depositing", "submitted"),
      ...exits,
      withdrawal("old", "completed"),
    ];
    feed.activeIds = ["depositing", ...exits.map(({ id }) => id)];
    feed.hasMore = true;
    renderActivity();
    const user = userEvent.setup();

    await choose(user, "Withdrawal pending");
    expect(reads.historyFilters.at(-1)).toBeNull();
    expect(reads.activeFilters.at(-1)).toBeNull();
    expect(rowIds()).toEqual(exits.slice(0, 25).map(({ id }) => id));
    await user.click(screen.getByRole("button", { name: "Next page" }));
    expect(rowIds()).toEqual(exits.slice(25).map(({ id }) => id));
    // The active set is whole, so there is nothing older to load.
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("lists a strategy's movements: deposits into it and withdrawals the API places there", async () => {
    feed.operations = [
      deposit("into-treasury", "completed", { createdAt: at(5) }),
      deposit("into-reserve", "completed", {
        intent: {
          kind: "earn.deposit",
          strategyId: "reserve",
          source: { walletId: "cwlt_treasury" },
          amount: { mint: USDC, value: "1" },
        },
        createdAt: at(4),
      }),
      // Neither exit names its strategy yet; the API's reads place them.
      withdrawal("active-exit", "settling", { createdAt: at(3) }),
      withdrawal("unplaced-exit", "settling", { createdAt: at(2) }),
    ];
    feed.activeIds = ["active-exit", "unplaced-exit"];
    reads.history.operations = [withdrawal("ended-exit", "failed", { createdAt: at(1) })];
    reads.active.ids = new Set(["active-exit"]);
    renderActivity();

    await choose(userEvent.setup(), "Treasury USDC");
    expect(reads.historyFilters.at(-1)).toEqual({
      kind: undefined,
      status: "movement",
      strategyId: "treasury",
      word: undefined,
    });
    expect(reads.activeFilters.at(-1)).toEqual({ kind: undefined, strategyId: "treasury" });
    expect(rowIds()).toEqual(["into-treasury", "active-exit", "ended-exit"]);
  });

  it("never says nothing matches while older history remains, and clears all from a dead end", async () => {
    feed.operations = [deposit("in", "completed")];
    reads.history.operations = [];
    reads.history.hasMore = true;
    const view = renderActivity();
    const user = userEvent.setup();

    await choose(user, "Withdrawn");
    expect(screen.getByText("No movements match")).toBeDefined();
    expect(
      screen.getByText(
        "No movement read so far matches. Load more to look further back, or drop a filter."
      )
    ).toBeDefined();
    await user.click(screen.getByRole("button", { name: "Load more" }));
    expect(reads.history.loadMore).toHaveBeenCalledOnce();

    reads.history.hasMore = false;
    view.rerender();
    expect(screen.getByText("Drop a filter or change the search to widen the list.")).toBeDefined();
    expect(screen.queryByRole("link", { name: "View strategies" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Clear all" }));
    expect(reads.historyFilters.at(-1)).toBeNull();
    expect(rowIds()).toEqual(["in"]);
  });

  it("searches the rows loaded by movement, strategy or wallet, without a read", async () => {
    feed.operations = [
      deposit("treasury-in", "completed", { createdAt: at(2) }),
      deposit("reserve-in", "completed", {
        intent: {
          kind: "earn.deposit",
          strategyId: "reserve",
          source: { walletId: "cwlt_ops" },
          amount: { mint: USDC, value: "1" },
        },
        createdAt: at(1),
      }),
    ];
    renderActivity();
    const user = userEvent.setup();
    const search = screen.getByRole("searchbox", { name: "Search movement, strategy or wallet" });
    expect(search.getAttribute("placeholder")).toBe("Search activity");

    await user.type(search, "reserve");
    expect(rowIds()).toEqual(["reserve-in"]);
    await user.clear(search);
    await user.type(search, "treasury");
    expect(rowIds()).toEqual(["treasury-in"]);
    expect(reads.historyFilters.every((filter) => filter === null)).toBe(true);
    expect(reads.activeFilters.every((filter) => filter === null)).toBe(true);
  });

  it("holds the table's place while a filter reads, and says when it could not", async () => {
    feed.operations = [deposit("in", "completed")];
    reads.history.isLoading = true;
    const view = renderActivity();
    const user = userEvent.setup();

    await choose(user, "Deposited");
    expect(document.querySelector('[data-earn-loading="table"]')).not.toBeNull();
    expect(rowIds()).toEqual([]);

    reads.history.isLoading = false;
    reads.history.error = new Error("Read unavailable");
    view.rerender();
    // The feed's own row still matches, so the list says only that it may be short.
    expect(rowIds()).toEqual(["in"]);
    expect(
      screen.getByText("Not all activity for this filter could be read. Refresh to try again.")
    ).toBeDefined();
  });
});

describe("View in Earn links", () => {
  it("marks and scrolls to the linked movement once, then lets the link go", () => {
    window.history.replaceState(null, "", "/?tab=movements&transaction=movement-linked");
    feed.operations = [
      withdrawal("linked", "completed", {
        resourceRef: { kind: "earn.movement", id: "movement-linked" },
      }),
      withdrawal("other", "completed"),
    ];
    const view = renderActivity();

    expect(document.querySelectorAll('tr[aria-current="true"]')).toHaveLength(1);
    expect(row("linked").getAttribute("aria-current")).toBe("true");
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "center" });
    // The feed holds the row, so nothing is looked up, and an ended movement opens no review.
    expect(linked.lookups.every((movementId) => movementId === null)).toBe(true);
    expect(view.onReview).not.toHaveBeenCalled();
    // The URL drops the spent link while this visit keeps the row marked.
    expect(window.location.search).toBe("?tab=movements");

    // A later visit to Activity opens on the list, not on the old row.
    view.unmount();
    renderActivity();
    expect(document.querySelectorAll('tr[aria-current="true"]')).toHaveLength(0);
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledOnce();
  });

  it("marks linked work under way and leaves its review to the workspace", () => {
    window.history.replaceState(null, "", "/?tab=movements&transaction=pending");
    feed.operations = [withdrawal("pending", "settling")];
    feed.activeIds = ["pending"];
    const { onReview } = renderActivity();

    expect(row("pending").getAttribute("aria-current")).toBe("true");
    expect(onReview).not.toHaveBeenCalled();
  });

  it("spends a link to a preparation, which Activity never lists", () => {
    window.history.replaceState(null, "", "/?tab=movements&transaction=under-review");
    feed.operations = [
      withdrawal("under-review", "prepared", { nextAction: { type: "submit" } }),
      withdrawal("other", "completed"),
    ];
    feed.activeIds = ["under-review"];
    renderActivity();

    expect(rowIds()).toEqual(["other"]);
    expect(document.querySelectorAll('tr[aria-current="true"]')).toHaveLength(0);
    expect(window.location.search).toBe("?tab=movements");
  });

  it("clears the Filter and search, and turns to the linked row's page", async () => {
    feed.operations = Array.from({ length: 30 }, (_, index) =>
      deposit(`deposit-${index}`, "completed", { createdAt: at(59 - index) })
    );
    const view = renderActivity();
    const user = userEvent.setup();
    await user.type(screen.getByRole("searchbox"), "nothing like this");
    expect(rowIds()).toEqual([]);

    window.history.replaceState(null, "", "/?tab=movements&transaction=deposit-27");
    view.rerender();
    expect(screen.getByRole<HTMLInputElement>("searchbox").value).toBe("");
    expect(rowIds()).toEqual(Array.from({ length: 5 }, (_, index) => `deposit-${index + 25}`));
    expect(row("deposit-27").getAttribute("aria-current")).toBe("true");
    expect(window.location.search).toBe("?tab=movements&activityPage=2");
    view.unmount();
    renderActivity();
    expect(rowIds()).toContain("deposit-27");
  });

  it("turns to the linked row's page in the cleared list, not the one its Filter showed", async () => {
    feed.operations = Array.from({ length: 60 }, (_, index) =>
      (index % 2 === 0 ? deposit : withdrawal)(`move-${index}`, "completed", {
        createdAt: at(59 - index),
      })
    );
    const view = renderActivity();
    await choose(userEvent.setup(), "Deposit");
    // move-30 is the 16th deposit, on the Filter's first page, and the 31st movement.
    expect(rowIds()).toContain("move-30");

    window.history.replaceState(null, "", "/?tab=movements&transaction=move-30");
    view.rerender();
    expect(rowIds()).toEqual(Array.from({ length: 25 }, (_, index) => `move-${index + 25}`));
    expect(row("move-30").getAttribute("aria-current")).toBe("true");
  });

  it("looks up a link the feed lacks once it has read, then lists the row by date and marks it", () => {
    window.history.replaceState(null, "", "/?tab=movements&transaction=movement-old");
    feed.operations = undefined;
    const view = renderActivity();
    expect(linked.lookups.every((movementId) => movementId === null)).toBe(true);

    // Active work can be older than the linked row, so the row goes by date, not last.
    feed.operations = [
      withdrawal("recent", "completed", { createdAt: at(50) }),
      withdrawal("pending", "settling", { createdAt: at(10) }),
    ];
    linked.operation = withdrawal("old", "completed", {
      resourceRef: { kind: "earn.movement", id: "movement-old" },
      createdAt: at(20),
    });
    view.rerender();
    expect(linked.lookups.at(-1)).toBe("movement-old");
    expect(rowIds()).toEqual(["recent", "old", "pending"]);
    expect(row("old").getAttribute("aria-current")).toBe("true");
    expect(Element.prototype.scrollIntoView).toHaveBeenCalledOnce();
    expect(feed.loadMore).not.toHaveBeenCalled();
  });

  it("marks a queued payout's withdrawal once, which the feed holds under its request", () => {
    window.history.replaceState(
      null,
      "",
      "/?tab=movements&transaction=earn_queue_fulfillment_request"
    );
    const payout = withdrawal("payout", "completed", {
      resourceRef: { kind: "earn.withdrawal_request", id: "request" },
    });
    feed.operations = [payout, withdrawal("other", "completed")];
    linked.operation = payout;
    renderActivity();
    expect(rowIds()).toHaveLength(2);
    expect(document.querySelectorAll('tr[aria-current="true"]')).toHaveLength(1);
  });

  it("opens a fulfilled queued withdrawal's recorded payout, or its strategy before then", () => {
    const payout = (movementId?: string) =>
      withdrawal("payout", "completed", {
        resourceRef: { kind: "earn.withdrawal_request", id: "request" },
        result: settled(
          "delivered",
          { mint: USDC, value: "4.1" },
          movementId ? { movementId } : {}
        ),
      });
    feed.operations = [payout("earn_queue_fulfillment_request")];
    const view = renderActivity();
    expect(within(row("payout")).getByRole("link").getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/activity/earn_queue_fulfillment_request"
    );
    view.unmount();

    feed.operations = [payout()];
    renderActivity();
    expect(within(row("payout")).getByRole("link").getAttribute("href")).toBe(
      "/dashboard/prj_test_sandbox/markets/earn/treasury"
    );
  });

  it("lets a search take over an unresolved link even if its movement arrives later", async () => {
    window.history.replaceState(null, "", "/?tab=movements&transaction=missing&activitySearch=old");
    feed.operations = [withdrawal("recent", "completed"), deposit("entry", "completed")];
    const view = renderActivity();
    const search = screen.getByRole("searchbox");
    await userEvent.setup().type(search, "deposit");
    expect(window.location.search).not.toContain("transaction=");
    expect(rowIds()).toEqual(["entry"]);
    linked.operation = withdrawal("missing", "completed");
    view.rerender();
    expect(rowIds()).toEqual(["entry"]);
    expect(screen.getByDisplayValue("deposit")).toBeDefined();
  });

  it("lets a direction filter take over when a linked movement is unavailable", async () => {
    window.history.replaceState(null, "", "/?tab=movements&transaction=missing");
    feed.operations = [withdrawal("recent", "completed"), deposit("entry", "completed")];
    linked.operation = null;
    renderActivity();
    await choose(userEvent.setup(), "Deposit");
    expect(window.location.search).not.toContain("transaction=");
    expect(reads.historyFilters.at(-1)?.kind).toBe("earn.deposit");
    expect(rowIds()).toEqual(["entry"]);
  });

  it("names nothing and keeps the link when no operation is behind its movement", () => {
    window.history.replaceState(null, "", "/?tab=movements&transaction=older-movement");
    feed.operations = [withdrawal("recent", "completed")];
    feed.hasMore = true;
    linked.operation = null;
    const { onReview } = renderActivity();
    expect(rowIds()).toHaveLength(1);
    expect(document.querySelectorAll('tr[aria-current="true"]')).toHaveLength(0);
    expect(window.location.search).toBe("?tab=movements&transaction=older-movement");
    expect(feed.loadMore).not.toHaveBeenCalled();
    expect(onReview).not.toHaveBeenCalled();
  });
});
