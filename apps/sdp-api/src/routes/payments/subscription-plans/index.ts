import { Hono } from "hono";
import { authorize } from "@/middleware/authorize";
import { idempotent } from "@/middleware/idempotency";
import { requireAction } from "@/middleware/require-action";
import { validateBody, validateParams } from "@/middleware/validate";
import {
  authorizeSubscriptionPlanCreate,
  authorizeSubscriptionPlanUpdate,
} from "@/routes/payments/access";
import { canonicalizePaymentBody } from "@/routes/payments/fingerprint";
import type { Env } from "@/types/env";
import {
  createSubscriptionPlan,
  getSubscriptionPlan,
  listSubscriptionPlans,
  prepareCreateSubscriptionPlan,
  updateSubscriptionPlan,
} from "./handlers";
import {
  createSubscriptionPlanSchema,
  prepareSubscriptionPlanCreateSchema,
  subscriptionPlanIdParamsSchema,
  updateSubscriptionPlanSchema,
} from "./schemas";

export const subscriptionPlans = new Hono<{ Bindings: Env }>();

subscriptionPlans.post(
  "/",
  requireAction("subscriptions.execute"),
  validateBody(createSubscriptionPlanSchema),
  authorize(authorizeSubscriptionPlanCreate),
  idempotent({ key: "accepted", serverErrors: "store", canonicalize: canonicalizePaymentBody }),
  createSubscriptionPlan
);
subscriptionPlans.get("/", requireAction("subscriptions.read"), listSubscriptionPlans);
subscriptionPlans.post(
  "/:planId/create/build-unsigned-transaction",
  requireAction("subscriptions.execute"),
  validateBody(prepareSubscriptionPlanCreateSchema),
  prepareCreateSubscriptionPlan
);
subscriptionPlans.get("/:planId", requireAction("subscriptions.read"), getSubscriptionPlan);
subscriptionPlans.patch(
  "/:planId",
  requireAction("subscriptions.execute"),
  validateParams(subscriptionPlanIdParamsSchema),
  validateBody(updateSubscriptionPlanSchema),
  authorize(authorizeSubscriptionPlanUpdate),
  idempotent({ key: "accepted", serverErrors: "store", canonicalize: canonicalizePaymentBody }),
  updateSubscriptionPlan
);
