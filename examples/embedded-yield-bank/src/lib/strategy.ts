import type { YieldStrategy } from "../types";

/** Discovery reports deposit availability separately from cluster and strategy status. */
export function canDeposit(strategy: YieldStrategy): boolean {
  return (
    strategy.fundable &&
    strategy.status === "active" &&
    strategy.capabilities.deposit
  );
}
