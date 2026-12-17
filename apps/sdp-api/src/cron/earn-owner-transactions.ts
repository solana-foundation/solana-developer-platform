import { isEarnServed } from "@/lib/private-preview";
import { observeOwnerTransactions } from "@/services/earn/observe-owner-transactions";
import { defineCron } from "./define-cron";
import { whileEarnServed } from "./earn-served";

/** Receipt history uses a separate queue so a slow RPC cannot stall balances. */
export const observeOwnerTransactionsCron = defineCron({
  name: "observe-earn-owner-transactions",
  schedule: "* * * * *",
  scope: "cluster",
  effect: "observes",
  enabled: isEarnServed,
  run: whileEarnServed("observe-earn-owner-transactions", observeOwnerTransactions),
});
