import { currentClusterScope } from "@sdp/rpc/scope";
import type {
  EarnCoreSummaryPosition,
  EarnCustomerStatus,
  EarnCustomersResponse,
} from "@sdp/types/earn-core";
import { Hono, type MiddlewareHandler } from "hono";
import type { z } from "zod";
import { getDb } from "@/db/client";
import { listEarnCustomerPage } from "@/db/repositories/earn-customer-page.repository";
import { listActiveCustomerRoutes } from "@/db/repositories/earn-customer-routes.repository";
import { createPostgresEarnMovementsRepository } from "@/db/repositories/earn-movements.repository";
import { getAuth, requireProjectId } from "@/lib/auth";
import { forbidden, internalError } from "@/lib/errors";
import { invalidFields } from "@/lib/field-errors";
import { success } from "@/lib/response";
import { meteredQuota } from "@/middleware/metered-quota";
import { requireAction } from "@/middleware/require-action";
import { type ValidatedContext, validateQuery } from "@/middleware/validate";
import { type AppContext, getEarnRepository } from "@/routes/earn/context";
import { customerHistory } from "@/routes/earn/core/customer-history";
import { customerPositionRows } from "@/routes/earn/core/position-discovery";
import { hydrateEarnPositionRows } from "@/routes/earn/core/position-hydration";
import {
  collectAllEarnPositionRows,
  countsInSummary,
  toWalletPositionWire,
} from "@/routes/earn/position-summary";
import { EARN_QUOTAS } from "@/routes/earn/quotas";
import type { Env } from "@/types/env";
import { earnCustomersQuerySchema } from "./schemas";

function mayHoldPositions(status: EarnCustomerStatus): boolean {
  switch (status) {
    case "active":
      return true;
    case "closed":
      return false;
    default: {
      const exhaustive: never = status;
      throw internalError(`Unhandled Earn customer status: ${String(exhaustive)}`);
    }
  }
}

async function readEarnCustomers(
  c: AppContext,
  query: z.output<typeof earnCustomersQuerySchema>
): Promise<EarnCustomersResponse> {
  const auth = getAuth(c);
  const projectId = requireProjectId(c);
  const { environment, cluster } = currentClusterScope();
  const scope = { organizationId: auth.organizationId, projectId, environment };
  const db = getDb(c.env);
  const page = await listEarnCustomerPage(db, scope, {
    view: query.view,
    strategy:
      query.provider !== undefined && query.providerReference !== undefined
        ? { provider: query.provider, providerReference: query.providerReference }
        : null,
    search: query.search ?? null,
    ownerAddress: query.ownerAddress ?? null,
    page: query.page,
    pageSize: query.pageSize,
  });
  const response = { page: query.page, pageSize: query.pageSize, total: page.total };
  if (page.customers.length === 0) return { ...response, customers: [] };
  const owners = page.customers.map((customer) => customer.ownerAddress);
  const holders = page.customers
    .filter((customer) => mayHoldPositions(customer.status))
    .map((customer) => customer.ownerAddress);
  const repo = createPostgresEarnMovementsRepository(db);
  const routes = holders.length > 0 ? await listActiveCustomerRoutes(db, scope, holders) : [];
  const tracked =
    holders.length > 0
      ? await collectAllEarnPositionRows((before) =>
          repo.listWalletPositions({
            ...scope,
            ownerAddresses: holders,
            customerDepositRoutesOnly: true,
            before,
            limit: 100,
          })
        )
      : [];
  const catalogue =
    routes.length > 0
      ? await getEarnRepository(c).listShareMintedStrategies({ environment, hostCluster: cluster })
      : [];
  const watches = customerPositionRows(routes, catalogue, scope, tracked);
  const discoveredIds = new Set(
    [...watches.rows, ...watches.unavailable].map((holding) => holding.id)
  );
  const liveReadStartedAt = Date.now();
  const rows = [...tracked, ...watches.rows];
  const hydrated = await hydrateEarnPositionRows(c, rows, new Map(), {
    sourceType: "address",
    discoveredIds,
  });
  const { holdings, live } = hydrated;
  const positions: EarnCoreSummaryPosition[] = [
    ...holdings.filter((holding) => countsInSummary(live.get(holding.id))),
    ...watches.unavailable,
  ].map((holding) => {
    const position = toWalletPositionWire(holding, live.get(holding.id));
    return discoveredIds.has(holding.id)
      ? { ...position, createdAt: null, discovered: true }
      : position;
  });
  const { history } = await customerHistory(
    db,
    repo,
    scope,
    rows,
    hydrated,
    liveReadStartedAt,
    owners
  );
  return {
    ...response,
    customers: page.customers.map(({ ownerAddress, status }) => ({
      ownerAddress,
      reference: history.references[ownerAddress] ?? null,
      status,
      positions: positions.filter((position) => position.ownerAddress === ownerAddress),
      history: history.positions.filter((record) => record.ownerAddress === ownerAddress),
    })),
  };
}

async function listEarnCustomers(c: ValidatedContext<{ query: typeof earnCustomersQuerySchema }>) {
  return success(c, await readEarnCustomers(c, c.req.valid("query")));
}

const requireDashboardSession: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
  if (getAuth(c).authType !== "clerk") throw forbidden("Dashboard session required");
  await next();
};

export const customersRoutes = new Hono<{ Bindings: Env }>();
customersRoutes.get(
  "/",
  requireAction("earn.read"),
  requireDashboardSession,
  validateQuery(earnCustomersQuerySchema, invalidFields),
  meteredQuota(EARN_QUOTAS.positions),
  listEarnCustomers
);
