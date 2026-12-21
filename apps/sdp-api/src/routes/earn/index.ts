import { type Context, Hono } from "hono";
import { requireModuleForOrganization } from "@/lib/private-preview";
import { unifiedAuthMiddleware } from "@/middleware/auth";
import { authorize } from "@/middleware/authorize";
import { idempotent } from "@/middleware/idempotency";
import { meteredQuota } from "@/middleware/metered-quota";
import { replayFromRecord } from "@/middleware/movement-steps";
import { projectContextMiddleware } from "@/middleware/project-context";
import { requireAction } from "@/middleware/require-action";
import { validateBody, validateParams } from "@/middleware/validate";
import { createEarnOnboardingRoutes } from "@/routes/earn-onboarding";
import { operationReplayBody } from "@/routes/operations/response";
import type { Env } from "@/types/env";
import { authorizeReference, updateCustomerReference } from "./core/customer-reference";
import { getEarnDepositEligibility } from "./core/deposit-eligibility";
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
import {
  prepareEarnDepositSchema,
  prepareEarnWithdrawalSchema,
  updateCustomerReferenceSchema,
} from "./core/schemas";
import { isEarnExitOrRead } from "./exits";

export const earnRoutes = new Hono<{ Bindings: Env }>();
const earn = new Hono<{ Bindings: Env }>();
const earnProjectContextOptions = {
  allowUnentitledProduction: (c: Context<{ Bindings: Env }>) =>
    isEarnExitOrRead(c.req.method, c.req.path),
};

earn.use("*", unifiedAuthMiddleware());
// Earn is a private preview on stable deployments: nothing below runs for an organization
// that is not allowlisted (lib/private-preview.ts).
earn.use("*", requireModuleForOrganization("earn"));
earn.use("*", projectContextMiddleware(earnProjectContextOptions));
earn.get("/discovery", requireAction("earn.read"), listEarnDiscovery);
earn.get(
  "/deposit-eligibility",
  requireAction("earn.read"),
  meteredQuota({ name: "earn-deposit-eligibility", actorMax: 30, orgMax: 120 }),
  getEarnDepositEligibility
);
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
earn.put(
  "/customer-reference",
  requireAction("earn.manage"),
  validateBody(updateCustomerReferenceSchema),
  authorize(authorizeReference),
  idempotent({ key: "accepted", serverErrors: "store" }),
  updateCustomerReference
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
    replayBody: operationReplayBody,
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
    replayBody: operationReplayBody,
    recovery: "record",
  }),
  replayFromRecord(findEarnPreparationReplay),
  prepareEarnWithdrawal
);
earn.route("/onboarding/wisdomtree", createEarnOnboardingRoutes("wisdomtree"));
earnRoutes.route("/", earn);
