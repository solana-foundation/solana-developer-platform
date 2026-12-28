import { sumDecimalAmounts } from "@sdp/payments/decimal";
import type {
  CustomerLedger,
  EarnCoreSummaryPosition,
  EarnCoreTokenTotal,
  EarnCustomer,
  EarnCustomerStrategyCount,
  EarnCustomersResponse,
  EarnCustomerView,
  EarnCustomerViewTotals,
  EarnPositionsResponse,
} from "@sdp/types/earn-core";
import type { EarnCustomersSummary } from "@/app/(session)/dashboard/[projectId]/markets/earn/earn-data";
import { requiredWellKnownMint } from "./well-known-mints";

const USDC = requiredWellKnownMint("USDC", "mainnet-beta");

export const CUSTOMER_ADDRESS = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
export const OTHER_CUSTOMER_ADDRESS = "7wypbXVTaH34BPxTPJhab11GjCFfpALd9PUtZtaEgoQ8";

/** An open customer position in the Core USDC vault, worth 1 USDC. */
export function testCustomerPosition(
  overrides: Partial<EarnCoreSummaryPosition> = {}
): EarnCoreSummaryPosition {
  const { providerReference = "core" } = overrides;
  return {
    id: `position_${providerReference}`,
    ownerAddress: CUSTOMER_ADDRESS,
    provider: "kamino",
    providerReference,
    label: "Core USDC",
    tokenMint: USDC,
    shareMint: "share-mint",
    createdAt: null,
    closedAt: null,
    tokenValue: "1",
    ...overrides,
  };
}

/** The ledger record behind {@link testCustomerPosition}: 1 USDC deposited, nothing earned yet. */
export function testCustomerRecord(overrides: Partial<CustomerLedger> = {}): CustomerLedger {
  const { providerReference = "core" } = overrides;
  return {
    id: `position_${providerReference}`,
    ownerAddress: CUSTOMER_ADDRESS,
    provider: "kamino",
    providerReference,
    label: "Core USDC",
    tokenMint: USDC,
    deposits: "1",
    withdrawals: "0",
    earned: "0",
    pending: false,
    firstActivity: "2026-09-02T10:00:00.000Z",
    lastActivity: "2026-09-02T13:00:00.000Z",
    ...overrides,
  };
}

/** One customer wallet as `/v1/earn/customers` lists it, holding nothing until a test says so. */
export function testEarnCustomer(overrides: Partial<EarnCustomer> = {}): EarnCustomer {
  return {
    ownerAddress: CUSTOMER_ADDRESS,
    reference: null,
    status: "active",
    strategies: [],
    positions: [],
    history: [],
    ...overrides,
  };
}

/** One page of `/v1/earn/customers`, in the order given; `total` counts them unless overridden. */
export function testEarnCustomersPage(
  customers: EarnCustomer[],
  overrides: Partial<Omit<EarnCustomersResponse, "customers">> = {}
): EarnCustomersResponse {
  return { customers, total: customers.length, nextCursor: null, ...overrides };
}

/** What the project's customers hold in one strategy; no `value` is a position left unread. */
export interface TestStrategyHolding {
  ref: string;
  label: string;
  value?: string;
  tokenMint?: string;
  walletCount?: number;
  positionCount?: number;
}

/** A strategy as a view counts it, held by one wallet unless the holding says more. */
export function testStrategyCount({
  ref,
  label,
  tokenMint = USDC,
  walletCount = 1,
}: Omit<TestStrategyHolding, "value" | "positionCount">): EarnCustomerStrategyCount {
  return { provider: "kamino", providerReference: ref, label, tokenMint, walletCount };
}

function countOf(holdings: readonly TestStrategyHolding[], count: "walletCount" | "positionCount") {
  return holdings.reduce((sum, { [count]: value = 1 }) => sum + value, 0);
}

function tokenTotal(
  tokenMint: string,
  holdings: readonly TestStrategyHolding[]
): EarnCoreTokenTotal {
  const values = holdings.flatMap(({ value }) => (value === undefined ? [] : [value]));
  const unavailablePositionCount = holdings.length - values.length;
  return {
    tokenMint,
    walletCount: countOf(holdings, "walletCount"),
    positionCount: countOf(holdings, "positionCount"),
    unavailablePositionCount,
    tokenValue: unavailablePositionCount === 0 ? sumDecimalAmounts(values) : undefined,
    costBasis: null,
    earned: null,
  };
}

/**
 * The positions summary the Customers tab reads.
 *
 * @param holdings - What is held live, strategy by strategy; Active and All count exactly these.
 * @param views - The totals a test sets on a view. Closed is empty until it does.
 * @returns The summary.
 */
export function testCustomersSummary(
  holdings: readonly TestStrategyHolding[],
  views: Partial<Record<EarnCustomerView, Partial<EarnCustomerViewTotals>>> = {}
): EarnCustomersSummary {
  const none: EarnCustomerViewTotals = {
    walletCount: 0,
    deposits: [],
    earned: [],
    strategies: [],
    parIntermediatePositionCount: 0,
  };
  const live = {
    ...none,
    walletCount: countOf(holdings, "walletCount"),
    strategies: holdings.map(testStrategyCount),
  };
  const positionCount = countOf(holdings, "positionCount");
  const byMint = Map.groupBy(holdings, ({ tokenMint = USDC }) => tokenMint);
  return {
    costBasisCoverage: "unknown",
    unknownCostBasisPositionCount: positionCount,
    walletCount: live.walletCount,
    positionCount,
    unavailablePositionCount: holdings.filter(({ value }) => value === undefined).length,
    totalsByStrategy: holdings.map((holding) => ({
      provider: "kamino",
      providerReference: holding.ref,
      label: holding.label,
      walletCount: countOf([holding], "walletCount"),
      positionCount: countOf([holding], "positionCount"),
      totalsByToken: [tokenTotal(holding.tokenMint ?? USDC, [holding])],
    })),
    totalsByToken: Array.from(byMint, ([mint, held]) => tokenTotal(mint, held)),
    customerTotals: {
      active: { ...live, ...views.active },
      closed: { ...none, ...views.closed },
      all: { ...live, ...views.all },
    },
  };
}

/** The positions read's answer carrying `summary`, and no page of rows. */
export function testCustomersSummaryPage(summary: EarnCustomersSummary): EarnPositionsResponse {
  return {
    positions: [],
    hasMore: false,
    nextCursor: null,
    coverage: "integrated_catalogue_positions",
    summary,
  };
}

/** {@link testCustomersSummaryPage} as the dashboard route streams it back. */
export function customersSummaryResponse(summary: EarnCustomersSummary): Response {
  return Response.json({ data: testCustomersSummaryPage(summary) });
}
