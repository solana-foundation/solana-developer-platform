import { proxyEarnCore } from "@/app/api/dashboard/markets/earn/core-proxy";

export function GET(request: Request) {
  return proxyEarnCore(request, "/v1/operations", [
    "scope",
    "includeLegacy",
    "operationIds",
    "kind",
    "status",
    "ownerAddress",
    "walletId",
    "positionId",
    "strategyId",
    "movementId",
    "limit",
    "cursor",
  ]);
}
