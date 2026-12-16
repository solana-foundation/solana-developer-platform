import { proxyEarnCore } from "@/app/api/dashboard/markets/earn/core-proxy";

export function GET(request: Request) {
  return proxyEarnCore(request, "/v1/earn/deposit-eligibility", [
    "strategyId",
    "walletId",
    "swapMints",
  ]);
}
