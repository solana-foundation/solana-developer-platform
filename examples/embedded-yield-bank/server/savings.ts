import "server-only";

import { addDecimals, isPositiveDecimal } from "@/lib/decimal";
import { canDeposit } from "@/lib/strategy";
import type { TokenBalance, YieldPosition, YieldStrategy } from "@/types";
import { type SolanaCluster, USDC_MINTS } from "./solana";

/**
 * Northstar offers one savings product, backed by one Embedded Yield strategy.
 * `DEMO_STRATEGY_ID` pins it. Otherwise pick the first DeFi strategy that
 * accepts direct USDC deposits on the configured cluster. The API resolves
 * withdrawal routes from live provider state when the customer exits.
 */
export function pickSavingsStrategy(
  strategies: readonly YieldStrategy[],
  cluster: SolanaCluster,
  preferredId?: string
): YieldStrategy {
  if (preferredId) {
    const strategy = strategies.find((item) => item.id === preferredId);
    if (!strategy) {
      throw new Error(
        `DEMO_STRATEGY_ID ${preferredId} is not in the SDP strategy catalogue`
      );
    }
    if (strategy.hostCluster !== cluster) {
      throw new Error(
        `DEMO_STRATEGY_ID ${preferredId} is not a ${cluster} strategy`
      );
    }
    return strategy;
  }

  const strategy = strategies.find(
    (item) =>
      canDeposit(item) &&
      item.hostCluster === cluster &&
      item.sourceKind === "defi" &&
      item.depositMints[0] === USDC_MINTS[cluster]
  );
  if (!strategy) {
    throw new Error(
      `The SDP catalogue has no ${cluster} DeFi strategy accepting USDC deposits. Set DEMO_STRATEGY_ID to choose one explicitly.`
    );
  }
  return strategy;
}

export function requireDepositMint(strategy: YieldStrategy): string {
  const mint = strategy.depositMints[0];
  if (!mint)
    throw new Error(`${strategy.name} does not publish a direct deposit mint`);
  return mint;
}

export function belongsToStrategy(
  position: Pick<YieldPosition, "provider" | "providerReference">,
  strategy: Pick<YieldStrategy, "provider" | "providerReference">
): boolean {
  return (
    position.provider === strategy.provider &&
    position.providerReference === strategy.providerReference
  );
}

/** A position still holding shares, or one whose live share count is unknown. */
export function isOpenPosition(position: YieldPosition): boolean {
  return position.shares === undefined || isPositiveDecimal(position.shares);
}

/** Only these observed ledger fields enter savings arithmetic. */
export interface SavingsLedgerEntry {
  direction: "deposit" | "withdrawal";
  status: "pending" | "completed" | "failed";
  tokenAmount: string | null;
}

export interface SavingsSummary {
  balance?: string;
  earned?: string;
  total?: string;
}

/**
 * Use the API's net figure for a live position. Once the position closes,
 * the demo's completed, strategy-scoped movements report realized earnings.
 */
export function summarizeSavings(
  checking: Pick<TokenBalance, "amount">,
  position: YieldPosition | null,
  entries: readonly SavingsLedgerEntry[],
  pendingOperationWithdrawal = false,
  netReturn?: string | null
): SavingsSummary {
  const positionBalance = position ? position.tokenValue : "0";
  const queuedBalance = pendingOperationWithdrawal ? undefined : "0";
  const balance =
    positionBalance === undefined || queuedBalance === undefined
      ? undefined
      : addDecimals([positionBalance, queuedBalance]);
  return {
    balance,
    earned: savingsNetReturn(balance, position, entries, netReturn),
    total:
      balance === undefined
        ? undefined
        : addDecimals([checking.amount, balance]),
  };
}

function savingsNetReturn(
  balance: string | undefined,
  position: YieldPosition | null,
  entries: readonly SavingsLedgerEntry[],
  netReturn: string | null | undefined
): string | undefined {
  if (
    balance === undefined ||
    entries.some(({ status }) => status === "pending")
  )
    return undefined;
  if (position === null) return earnedFromLedger(balance, entries);
  if (position.discovered || position.costBasisKnown === false)
    return undefined;
  return netReturn ?? undefined;
}

export function earnedFromLedger(
  currentValue: string | undefined,
  entries: readonly SavingsLedgerEntry[]
): string | undefined {
  if (currentValue === undefined) return undefined;
  if (entries.some((entry) => entry.status === "pending")) return undefined;
  const completed = entries.filter((entry) => entry.status === "completed");
  const valued = completed.filter(
    (entry): entry is SavingsLedgerEntry & { tokenAmount: string } =>
      entry.tokenAmount !== null
  );
  if (valued.length !== completed.length) return undefined;
  return addDecimals([
    currentValue,
    ...valued.map((entry) =>
      entry.direction === "withdrawal"
        ? entry.tokenAmount
        : `-${entry.tokenAmount}`
    ),
  ]);
}
