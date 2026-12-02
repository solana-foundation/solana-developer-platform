import { type Context, Hono, type Next } from "hono";
import { unifiedAuthMiddleware } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { idempotent } from "@/middleware/idempotency";
import { meteredQuota } from "@/middleware/metered-quota";
import { replayFromRecord } from "@/middleware/movement-steps";
import { projectContextMiddleware } from "@/middleware/project-context";
import { requireAction } from "@/middleware/require-action";
import { validateBody, validateParams } from "@/middleware/validate";
import { createEarnOnboardingRoutes } from "@/routes/earn-onboarding";
import type { Env } from "@/types/env";
import { getEarnPosition } from "./core/position-detail";
import {
  authorizeEarnDeposit,
  authorizeEarnWithdrawal,
  findEarnPreparationReplay,
  prepareEarnDeposit,
  prepareEarnWithdrawal,
} from "./core/prepare";
import { listEarnDiscovery, listEarnPositions } from "./core/read";
import { earnPositionParamsSchema } from "./core/read-schemas";
import { prepareEarnDepositSchema, prepareEarnWithdrawalSchema } from "./core/schemas";
import { isEarnExitOrRead } from "./exits";

export const earnRoutes = new Hono<{ Bindings: Env }>();
const earn = new Hono<{ Bindings: Env }>();
const earnProjectContextOptions = {
  allowUnentitledProduction: (c: Context<{ Bindings: Env }>) =>
    isEarnExitOrRead(c.req.method, c.req.path),
};

async function cacheEarnCatalogue(c: Context<{ Bindings: Env }>, next: Next) {
  await next();
  if (c.res.status >= 200 && c.res.status < 300) c.header("Cache-Control", "private, max-age=30");
}

earn.use("*", unifiedAuthMiddleware());
earn.use("*", projectContextMiddleware(earnProjectContextOptions));
earn.get("/discovery", requireAction("earn.read"), cacheEarnCatalogue, listEarnDiscovery);
earn.get(
  "/positions",
  requireAction("earn.read"),
  meteredQuota({ name: "earn-chain-read", actorMax: 30, orgMax: 120 }),
  listEarnPositions
);
earn.get(
  "/positions/:positionId",
  requireAction("earn.read"),
  validateParams(earnPositionParamsSchema),
  meteredQuota({ name: "earn-chain-read", actorMax: 30, orgMax: 120 }),
  getEarnPosition
);
earn.post(
  "/deposit",
  requireAction("earn.execute"),
  validateBody(prepareEarnDepositSchema),
  authorize(authorizeEarnDeposit),
  idempotent({
    key: "required",
    serverErrors: "rerun",
    committedServerErrors: "store",
    recovery: "record",
  }),
  replayFromRecord(findEarnPreparationReplay),
  meteredQuota({ name: "earn-provider-read", actorMax: 60, orgMax: 240 }),
  prepareEarnDeposit
);
// Exit preparation stays available when deposit entitlement or quota is lost.
earn.post(
  "/withdraw",
  requireAction("earn.execute"),
  validateBody(prepareEarnWithdrawalSchema),
  authorize(authorizeEarnWithdrawal),
  idempotent({
    key: "required",
    serverErrors: "rerun",
    committedServerErrors: "store",
    recovery: "record",
  }),
  replayFromRecord(findEarnPreparationReplay),
  prepareEarnWithdrawal
);
earn.route("/onboarding/wisdomtree", createEarnOnboardingRoutes("wisdomtree"));
earnRoutes.route("/", earn);
