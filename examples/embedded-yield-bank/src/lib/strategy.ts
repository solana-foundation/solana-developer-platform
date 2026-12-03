import type { YieldStrategy } from "@/types";

/** Discovery reports deposit availability separately from cluster and strategy status. */
export function canDeposit(strategy: YieldStrategy): boolean {
  return (
    strategy.fundable &&
    strategy.status === "active" &&
    strategy.capabilities.deposit
  );
}

/**
 * The strategy's provider-reported APY as a decimal fraction, when known.
 *
 * @param strategy - A discovery strategy.
 * @returns The rate's value, else the older `currentApy`, else `undefined`.
 */
export function strategyApy(strategy: YieldStrategy): string | undefined {
  if (strategy.rate) return strategy.rate.value ?? undefined;
  return strategy.currentApy;
}
