import { syncDueWalletDeposits } from "@/services/payments/deposit-sync";
import { alwaysEnabled, defineCron } from "./define-cron";

/**
 * Wallet deposits: records deposits into the wallets a reader wants fresh (ADR 0015). The chain
 * watcher also wakes a watched wallet's sync as soon as it changes.
 */
export const walletDepositsCron = defineCron({
  name: "sync-wallet-deposits",
  schedule: "* * * * *",
  scope: "cluster",
  effect: "observes",
  enabled: alwaysEnabled,
  run: syncDueWalletDeposits,
});
