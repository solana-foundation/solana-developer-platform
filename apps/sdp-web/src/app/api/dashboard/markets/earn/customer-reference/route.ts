import { proxyEarnCore } from "@/app/api/dashboard/markets/earn/core-proxy";

export function PUT(request: Request) {
  return proxyEarnCore(request, "/v1/earn/customer-reference");
}
