import { proxyEarnCore } from "@/app/api/dashboard/markets/earn/core-proxy";

export function GET(request: Request) {
  return proxyEarnCore(request, "/v1/earn/customers", [
    "view",
    "provider",
    "providerReference",
    "search",
    "ownerAddress",
    "page",
    "pageSize",
  ]);
}
