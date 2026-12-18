import { Hono } from "hono";
import { authorize } from "@/middleware/authorize";
import { idempotent } from "@/middleware/idempotency";
import { meteredQuota } from "@/middleware/metered-quota";
import { requireAction } from "@/middleware/require-action";
import { validateBody, validateParams } from "@/middleware/validate";
import {
  authorizeSubscriptionPlanActivate,
  authorizeSubscriptionPlanCreate,
  authorizeSubscriptionPlanUpdate,
} from "@/routes/payments/access";
import { canonicalizePaymentBody } from "@/routes/payments/fingerprint";
import type { Env } from "@/types/env";
import {
  activateSubscriptionPlanRoute,
  createSubscriptionPlan,
  getSubscriptionPlan,
  listSubscriptionPlans,
  updateSubscriptionPlan,
} from "./handlers";
import {
  activateSubscriptionPlanSchema,
  createSubscriptionPlanSchema,
  subscriptionPlanIdParamsSchema,
  updateSubscriptionPlanSchema,
} from "./schemas";

/** Activation asks the owner wallet's custody and the sponsor to sign. */
const PLAN_ACTIVATION_QUOTA = { name: "subscription-plan-activation", actorMax: 10, orgMax: 30 };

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
subscriptionPlans.post(
  "/:planId/activate",
  requireAction("subscriptions.execute"),
  validateParams(subscriptionPlanIdParamsSchema),
  validateBody(activateSubscriptionPlanSchema),
  authorize(authorizeSubscriptionPlanActivate),
  // It signs and sends, so a retry needs the key. Activation settles a saved send before it
  // makes another, so a 5xx re-runs safely.
  idempotent({ key: "required", serverErrors: "rerun" }),
  // Meters only new work: a replay has answered by now (ADR 0009).
  meteredQuota(PLAN_ACTIVATION_QUOTA),
  activateSubscriptionPlanRoute
);
